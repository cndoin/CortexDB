#!/usr/bin/env python3
"""Disposable, instrumented CLI heap/RSS probe with a matched idle control.

Node is explicitly run with --expose-gc only for this diagnostic. No product
code, default GC settings, real information or heap snapshot is modified/saved.
"""
import argparse,contextlib,importlib.util,json,os,pathlib,re,secrets,subprocess,tempfile,time
from concurrent.futures import ThreadPoolExecutor
from sqlite3 import connect
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('crash',ROOT/'examples/crash-replay-probe.py')
crash=importlib.util.module_from_spec(spec);spec.loader.exec_module(crash)
PRELOAD=r'''
const fs = require('node:fs');
const v8 = require('node:v8');
const {setTimeout:delay} = require('node:timers/promises');
const commandFile=process.env.CDB_DIAG_COMMAND;
const sampleFile=process.env.CDB_DIAG_SAMPLES;
const started=process.hrtime.bigint();
let last='',busy=false;
function snapshot(id,phase){
  const result={id,phase,elapsed_ms:Number(process.hrtime.bigint()-started)/1e6,memory:process.memoryUsage(),heap:v8.getHeapStatistics(),spaces:v8.getHeapSpaceStatistics(),code:v8.getHeapCodeStatistics()};
  fs.appendFileSync(sampleFile,JSON.stringify(result)+'\n');
}
function check(){
  if(busy)return;
  let cmd;try{cmd=JSON.parse(fs.readFileSync(commandFile,'utf8'));}catch{return;}
  if(cmd.id===last)return;
  last=cmd.id;busy=true;
  (async()=>{
    try{
      snapshot(cmd.id,'pre_gc');
      global.gc();await delay(100);global.gc();await delay(100);
      snapshot(cmd.id,'post_gc');
    }catch(error){fs.appendFileSync(sampleFile,JSON.stringify({id:cmd.id,error:String(error)})+'\n');}
    finally{busy=false;}
  })();
}
if(typeof global.gc!=='function')throw Error('Diagnostic requires --expose-gc');
setInterval(check,100).unref();
'''

@contextlib.contextmanager
def service(root,preload,label):
    directory=root/label;directory.mkdir();home=directory/'home';home.mkdir()
    db=directory/'memory.db';command=directory/'command.json';samples=directory/'samples.jsonl';log=directory/'server.log'
    token=secrets.token_urlsafe(24)
    env={k:v for k,v in os.environ.items() if not k.startswith('CORTEXDB_') and not k.startswith('CDB_DIAG_') and k!='NODE_OPTIONS'}
    env.update(HOME=str(home),USERPROFILE=str(home),APPDATA=str(home),LOCALAPPDATA=str(home),XDG_CONFIG_HOME=str(home),XDG_DATA_HOME=str(home),CORTEXDB_NEURAL='0',CORTEXDB_HTTP_TOKEN=token,NO_COLOR='1',CDB_DIAG_COMMAND=str(command),CDB_DIAG_SAMPLES=str(samples))
    with log.open('wb') as out:
        proc=subprocess.Popen(['node','--expose-gc','--require',str(preload),str(ROOT/'dist/cli.js'),'serve','--host','127.0.0.1','--port','0','--db',str(db)],cwd=directory,env=env,stdout=out,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                if proc.poll() is not None:raise RuntimeError('Disposable diagnostic service exited')
                match=re.search(r'http://127\.0\.0\.1:\d+',log.read_text())
                if match:
                    client=crash.Client(match.group(0),token=token,timeout=5)
                    try:
                        if client.health()['ok']:
                            yield dict(client=client,db=db,command=command,samples=samples,proc=proc)
                            return
                    except crash.CortexDBError:pass
                time.sleep(.03)
            raise RuntimeError('Diagnostic service did not start')
        finally:
            if proc.poll() is None:proc.terminate()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:proc.kill();proc.wait(timeout=10)

def mark_pair(services,label):
    for entry in services:
        temp=entry['command'].with_suffix('.tmp')
        temp.write_text(json.dumps({'id':label}));os.replace(temp,entry['command'])
    deadline=time.monotonic()+20
    while time.monotonic()<deadline:
        records=[]
        for entry in services:
            if entry['proc'].poll() is not None:raise RuntimeError('Diagnostic service stopped')
            try:rows=[json.loads(line) for line in entry['samples'].read_text().splitlines() if line]
            except (OSError,json.JSONDecodeError):break
            matching=[r for r in rows if r['id']==label]
            if any('error' in row for row in matching):raise RuntimeError('Diagnostic sampler failed')
            if len(matching)!=2:break
            assert [r['phase'] for r in matching]==['pre_gc','post_gc']
            records.append(matching)
        if len(records)==len(services):return {'label':label,'query':records[0],'idle_control':records[1]}
        time.sleep(.03)
    raise RuntimeError('Memory sampling command did not complete')

def run(stages,stage_seconds,idle_seconds,interval):
    os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
    t0=time.monotonic();n=24;read_checks=rounds=0;timeline=[];stage_results=[]
    with tempfile.TemporaryDirectory(prefix='cortex-memory-attribution-') as work:
        root=pathlib.Path(work);preload=root/'diagnostic.cjs';preload.write_text(PRELOAD)
        with service(root,preload,'query') as live,service(root,preload,'control') as control:
            originals=[]
            for entry in (live,control):
                original=[];client=entry['client']
                for i in range(n):original.append(client.write(f'Synthetic fixed corpus marker {i}',topic=f'fixed-{i}',request_id=f'fixed-{i}'))
                assert client.stats()['commits']==n and client.stats()['live']==n
                originals.append(original)
            expected=[entry['client'].stats() for entry in (live,control)]
            assert expected[0]==expected[1]
            original=originals[0];client=live['client'];timeline.append(mark_pair((live,control),'baseline'))
            with ThreadPoolExecutor(max_workers=4) as pool:
                for stage in range(stages):
                    start=time.monotonic();deadline=start+stage_seconds;stage_reads=0
                    while time.monotonic()<deadline:
                        tick=time.monotonic()
                        def check(j):
                            i=(rounds*17+j*5)%n
                            options={} if j%2==0 else {'as_of':original[i]['valid_from']}
                            result=client.search(f'synthetic fixed corpus marker {i}',topic=f'fixed-{i}',**options)['ranked']
                            assert [r['id'] for r in result]==[original[i]['id']]
                        list(pool.map(check,range(4)))
                        rounds+=1;read_checks+=4;stage_reads+=4
                        time.sleep(max(0,interval-(time.monotonic()-tick)))
                    stage_results.append(dict(stage=stage+1,elapsed_s=round(time.monotonic()-start,3),read_checks=stage_reads))
                    timeline.append(mark_pair((live,control),f'query-{stage+1}'))
            idle_start=time.monotonic();time.sleep(idle_seconds)
            timeline.append(mark_pair((live,control),'final-idle'))
            actual_idle=round(time.monotonic()-idle_start,3)
            assert [entry['client'].stats() for entry in (live,control)]==expected
        for entry in (live,control):
            with connect(entry['db']) as con:
                assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)]
                assert con.execute('PRAGMA foreign_key_check').fetchall()==[]
    return dict(stages=stages,stage_seconds=stage_seconds,idle_seconds=idle_seconds,actual_idle_with_sampling_s=actual_idle,interval_s=interval,fixed_nodes_per_service=n,new_fact_writes_during_measurement=0,read_checks=read_checks,rounds=rounds,stages_observed=stage_results,timeline=timeline,stats=expected,quick_check='ok',foreign_key_check='empty',elapsed_s=round(time.monotonic()-t0,3))

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--stages',type=int,default=6);p.add_argument('--stage-seconds',type=int,default=90);p.add_argument('--idle-seconds',type=int,default=120);p.add_argument('--interval',type=float,default=.5)
    args=p.parse_args()
    if not 1<=args.stages<=12 or not 10<=args.stage_seconds<=180 or not 10<=args.idle_seconds<=300 or not .25<=args.interval<=5:p.error('bounded parameters invalid')
    print(json.dumps(run(args.stages,args.stage_seconds,args.idle_seconds,args.interval),indent=2))
