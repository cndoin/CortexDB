#!/usr/bin/env python3
"""Bounded local HTTP disconnect/partial-body recovery with real search workers."""
import contextlib,importlib.util,json,os,re,secrets,socket,subprocess,tempfile,time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from datetime import datetime,timedelta
from sqlite3 import connect
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('demo',ROOT/'examples/temporal-recovery.py');demo=importlib.util.module_from_spec(spec);spec.loader.exec_module(demo)
Client=demo.Client;CortexDBError=demo.CortexDBError;CLI=ROOT/'dist/cli.js'
@contextlib.contextmanager
def server(root,db,label):
    env={k:v for k,v in os.environ.items() if not k.startswith('CORTEXDB_')};token=secrets.token_urlsafe(24)
    env.update(HOME=str(root),USERPROFILE=str(root),CORTEXDB_NEURAL='0',CORTEXDB_HTTP_TOKEN=token,CORTEXDB_SEARCH_WORKERS='1',CORTEXDB_MAX_INFLIGHT='2',CORTEXDB_MAX_QUEUED='8')
    log=root/(label+'.log')
    with log.open('wb') as out:
        proc=subprocess.Popen(['node',str(CLI),'serve','--host','127.0.0.1','--port','0','--db',str(db)],cwd=root,env=env,stdout=out,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                if proc.poll() is not None:raise RuntimeError('Service stopped')
                m=re.search(r'http://127\.0\.0\.1:(\d+)',log.read_text())
                if m:
                    client=Client(m.group(),token=token,timeout=4)
                    if client.health()['ok']:yield proc,client,int(m.group(1)),token;return
                time.sleep(.025)
            raise RuntimeError('Service not healthy')
        finally:
            if proc.poll() is None:proc.terminate()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:proc.kill();proc.wait(timeout=10)
def disconnect(port,token,partial,index):
    path='/v1/write' if partial else '/v1/search'
    payload=json.dumps({'content':f'Synthetic incomplete request {index}','request_id':f'incomplete-{index}'} if partial else {'query':'synthetic shared marker','top_k':10}).encode()
    header=f'POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {len(payload)+(512 if partial else 0)}\r\nConnection: close\r\n\r\n'.encode()
    try:
        with socket.create_connection(('127.0.0.1',port),timeout=3) as sock:sock.sendall(header+(payload[:8] if partial else payload))
    except OSError as e:
        # Count transport outcomes, don't pretend every request arrived.
        return type(e).__name__
    return 'sent_then_closed'
def run():
    os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost';start=time.monotonic();waves=[];attempts=0;reads=0
    with tempfile.TemporaryDirectory(prefix='cortex-disconnect-') as work:
        root=Path(work);db=root/'memory.db'
        with server(root,db,'initial') as (_,c,port,token):
            for i in range(64):c.write(f'Synthetic shared marker filler {i}',topic=f'filler-{i}',request_id=f'filler-{i}')
            original=c.write('Synthetic shared marker route previous',topic='route',request_id='route-0');prev=original;history=[original];requests=[]
            for wave in range(6):
                jobs=[(j%3==0,wave*48+j) for j in range(48)]
                with ThreadPoolExecutor(max_workers=12) as pool:outcomes=list(pool.map(lambda job:disconnect(port,token,*job),jobs))
                attempts+=len(jobs);recovery_start=time.monotonic();deadline=recovery_start+5;statuses=[]
                # A bounded queue-full refusal is observable and counted, not hidden.
                while True:
                    try:
                        found=c.search('synthetic shared marker route',topic='route')['ranked'];assert [r['id'] for r in found]==[prev['id']];break
                    except CortexDBError as e:
                        statuses.append(e.status)
                        assert e.status==503 and time.monotonic()<deadline,(statuses,str(e))
                        time.sleep(.05)
                recovery=round((time.monotonic()-recovery_start)*1000,3);reads+=1
                expected=65+wave;assert c.stats()['commits']==expected
                req=dict(content=f'Synthetic shared marker route corrected {wave}',topic='route',request_id=f'route-{wave+1}',replaces=[prev['id']],strict_replaces=True)
                new=c.write(**req);assert c.write(**req)==new and c.stats()['commits']==expected+1
                prev=new;history.append(new);requests.append(req)
                assert [r['id'] for r in c.search('synthetic shared marker route',topic='route')['ranked']]==[new['id']];reads+=1
                waves.append(dict(wave=wave,partial_body_attempts=16,complete_query_disconnect_attempts=32,send_outcomes={s:outcomes.count(s) for s in set(outcomes)},queue_full_observed=len(statuses),recovery_ms=recovery,commits=expected+1))
        with server(root,db,'reopened') as (_,c,_,_):
            for i,(req,receipt) in enumerate(zip(requests,history[1:])):
                assert c.write(**req)==receipt
                at=(datetime.fromisoformat(receipt['valid_from'].replace('Z','+00:00'))-timedelta(milliseconds=1)).isoformat()
                assert [r['id'] for r in c.search('synthetic shared marker route',topic='route',as_of=at)['ranked']]==[history[i]['id']];reads+=1
            assert [r['id'] for r in c.search('synthetic shared marker route',topic='route')['ranked']]==[history[-1]['id']];reads+=1
            stats=c.stats();assert stats['commits']==71 and stats['nodes']==71 and stats['live']==65 and stats['invalidated']==stats['edges']==6
        with connect(db) as con:assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)] and con.execute('PRAGMA foreign_key_check').fetchall()==[]
    return dict(waves=waves,disconnect_attempts=attempts,read_checks=reads,restart_replays=len(requests),stats=stats,quick_check='ok',foreign_key_check='empty',elapsed_s=round(time.monotonic()-start,3))
if __name__=='__main__':print(json.dumps(run(),indent=2))
