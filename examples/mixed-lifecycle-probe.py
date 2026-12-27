#!/usr/bin/env python3
"""Synthetic multi-project, cross-topic lifecycle and ambiguous receipt gate.

Real loopback REST, two CLI processes, disposable scoped stores. The only
fault proxy forwards a selected request to a local test server then alters
its already-received successful response. No external endpoint or user data.
"""
import argparse,contextlib,hashlib,importlib.util,json,os,re,sqlite3,subprocess,tempfile,threading,time,uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timedelta
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request,urlopen
from urllib.error import HTTPError
ROOT=Path(__file__).resolve().parents[1]
def helper(name):
    spec=importlib.util.spec_from_file_location(name,ROOT/'examples'/(name+'.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
scope=helper('scoped-review-probe');demo=helper('temporal-recovery')
Client=scope.Client;CortexDBError=scope.CortexDBError;CLI=ROOT/'dist/cli.js'

def past(receipt):return (datetime.fromisoformat(receipt['valid_from'].replace('Z','+00:00'))-timedelta(milliseconds=1)).isoformat()

@contextlib.contextmanager
def fault_proxy(upstream,mode):
    assert upstream.startswith('http://127.0.0.1:')
    receipts=[];failures=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def do_POST(self):
            try:
                assert self.path=='/v1/write'
                body=self.rfile.read(int(self.headers['Content-Length']))
                headers={k:v for k,v in self.headers.items() if k.lower() not in ('host','connection','content-length','transfer-encoding')}
                with urlopen(Request(upstream+self.path,data=body,headers=headers),timeout=10) as response:
                    assert response.status==200
                    value=json.loads(response.read())
                result=value['result'];receipts.append(result)
                if mode=='truncated-json':out=b'{"result":'
                elif mode=='missing-commit':
                    result=dict(result);result.pop('commit');out=json.dumps({'result':result}).encode()
                else:
                    result=dict(result);result['replacement_outcomes']=[{'id':'synthetic-wrong-id','status':'superseded'}];out=json.dumps({'result':result}).encode()
                self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(out)));self.end_headers();self.wfile.write(out)
            except Exception as error:
                # Do not log credentials, response payload or external data.
                failures.append(type(error).__name__);self.send_error(502)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:yield f'http://127.0.0.1:{server.server_port}',receipts,failures
    finally:server.shutdown();server.server_close();thread.join(timeout=5)

@contextlib.contextmanager
def scoped_server(root,config,label,search_workers):
    if search_workers==0:
        with scope.server(root,config,label) as base:yield base
        return
    env={k:v for k,v in os.environ.items() if not k.startswith('CORTEXDB_')}
    env.update(HOME=str(root),USERPROFILE=str(root),CORTEXDB_TENANCY_FILE=str(config),CORTEXDB_NEURAL='0',CORTEXDB_SEARCH_WORKERS=str(search_workers))
    log=root/(label+'.log')
    with log.open('wb') as out:
        proc=subprocess.Popen(['node',str(CLI),'serve','--host','127.0.0.1','--port','0'],cwd=root,env=env,stdout=out,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                if proc.poll() is not None:raise RuntimeError('Scoped search-worker service stopped')
                found=re.search(r'http://127\.0\.0\.1:\d+',log.read_text())
                if found and Client(found.group(0),timeout=3).health()['ok']:
                    yield found.group(0);return
                time.sleep(.025)
            raise RuntimeError('Scoped search-worker service not healthy')
        finally:
            if proc.poll() is None:proc.terminate()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:proc.kill();proc.wait(timeout=10)

def run(rounds,markers,pace,search_workers=0):
    os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
    t0=time.monotonic();direct=('alpha','beta');tenants=(*direct,'review');roles=('reader','writer','admin');project='mixed';counts=dict(current_reads=0,historical_reads=0,cross_topic_empty_reads=0,cross_scope_reads=0,exact_replays=0,stale_conflicts=0,key_conflicts=0,denied_requests=0,ambiguous_receipts=0,review_approvals=0,review_rejections=0);snapshots=[];fault_modes=[];lock=threading.Lock()
    def inc(**values):
        with lock:
            for k,v in values.items():counts[k]+=v
    with tempfile.TemporaryDirectory(prefix='cortex-mixed-lifecycle-') as work:
        root=Path(work);config=root/'tenancy.json';tokens={(t,r):scope.credential(r) for t in tenants for r in roles};versions={t:[[] for _ in range(markers)] for t in direct};requests={t:[[] for _ in range(markers)] for t in direct}
        old_tokens=[];review_ids=[]
        def publish():
            value={'root':'stores','auditLog':'audit.jsonl','projects':[{'tenant':t,'project':project,'requireReview':t=='review','tokens':[tokens[t,r][1] for r in roles]} for t in tenants]}
            new=root/'new-config.json';new.write_text(json.dumps(value));os.replace(new,config)
        publish()
        def mk(t,r,base,token=None):return Client(base,token=tokens[t,r][0] if token is None else token,tenant=t,project=project,timeout=12)
        def deny(call,status,key='denied_requests'):
            try:call()
            except CortexDBError as e:assert e.status==status,(e.status,status,str(e));inc(**{key:1})
            else:raise AssertionError(f'Expected refusal HTTP {status}')
        def args(t,i,s,prev=None):
            # Shared key and topic namespaces across tenants, but distinct facts.
            out=dict(content=f'Synthetic {t} optical marker {i} version {s} tungsten',topic=f'marker-{i}-stage-{s%3}',request_id=f'key-{i}-stage-{s}')
            if prev:out.update(replaces=[prev['id']],strict_replaces=True)
            return out
        def cli(*argv,expect=True):
            env={k:v for k,v in os.environ.items() if not k.startswith('CORTEXDB_')};env.update(HOME=str(root),USERPROFILE=str(root),CORTEXDB_NEURAL='0')
            p=subprocess.run(['node',str(CLI),*map(str,argv)],cwd=root,env=env,capture_output=True,text=True,timeout=60)
            assert (p.returncode==0)==expect,p.stderr or p.stdout
            return p
        def db(t):return root/'stores'/f'tenant-{t}'/f'project-{project}'/'memory.db'
        def inspect(path):
            with sqlite3.connect(path) as con:
                assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)]
                assert con.execute('PRAGMA foreign_key_check').fetchall()==[]
                keys={r[0] for r in con.execute('SELECT request_id FROM memory_write_requests')}
                commits=con.execute('SELECT count(*) FROM memory_commits').fetchone()[0]
                return keys,commits
        def scoped_checks(bases):
            # Roles and scope claims cannot be widened by headers.
            deny(lambda:mk('alpha','reader',bases[0]).write('Synthetic forbidden reader write'),403)
            deny(lambda:mk('beta','writer',bases[1],token=tokens['alpha','writer'][0]).stats(),403)
            deny(lambda:mk('review','writer',bases[0]).write('Synthetic forbidden direct review write'),403)
        def review_step(s,bases):
            writer=mk('review','writer',bases[s%2]);admin=mk('review','admin',bases[(s+1)%2]);id_=str(uuid.uuid4())
            content=f'Synthetic review queue marker {s} zircon'
            entry=writer.submit_candidate(content,id_,topic=f'review-{s}');again=mk('review','writer',bases[(s+1)%2]).submit_candidate(content,id_,topic=f'review-{s}')
            assert again['id']==entry['id'] and again['created'] is False
            if s==0:deny(lambda:writer.review_candidate(entry['id'],'approve',evidence=[{'kind':'test','ref':'synthetic'}]),403)
            decision='reject' if s%3==0 else 'approve';evidence=[{'kind':'test','ref':'synthetic-lifecycle'}]
            result=admin.review_candidate(entry['id'],decision,evidence=evidence)
            replay=mk('review','admin',bases[s%2]).review_candidate(entry['id'],decision,evidence=evidence)
            assert result['state']==replay['state']==('approved' if decision=='approve' else 'rejected') and result['node_id']==replay['node_id']
            deny(lambda:admin.review_candidate(entry['id'],'reject' if decision=='approve' else 'approve',evidence=evidence),409)
            expected=[result['node_id']] if decision=='approve' else []
            assert [r['id'] for r in mk('review','reader',bases[0]).search(content,topic=f'review-{s}')['ranked']]==expected
            review_ids.append(result['id']);inc(current_reads=1,**{'review_approvals' if decision=='approve' else 'review_rejections':1})
        with scoped_server(root,config,'a',search_workers) as a:
            for epoch in range(2):
                with scoped_server(root,config,f'b-{epoch}',search_workers) as b:
                    bases=(a,b);scoped_checks(bases)
                    if epoch==0:
                        for t in direct:
                            for i in range(markers):
                                request=args(t,i,0);receipt=mk(t,'writer',bases[i%2]).write(**request)
                                versions[t][i].append(receipt);requests[t][i].append(request)
                                assert mk(t,'writer',bases[(i+1)%2]).write(**request)==receipt;inc(exact_replays=1)
                        for i in range(markers):assert versions['alpha'][i][0]['id']!=versions['beta'][i][0]['id']
                        deny(lambda:mk('beta','writer',b).write('Synthetic foreign predecessor',topic='bad',replaces=[versions['alpha'][0][0]['id']],strict_replaces=True,request_id='foreign-predecessor'),409)
                    else:
                        for t in direct:
                            for i in range(markers):assert mk(t,'writer',b).write(**requests[t][i][-1])==versions[t][i][-1];inc(exact_replays=1)
                        retired=[mk('alpha','writer',base) for base in bases];old_tokens.append(tokens['alpha','writer'][0]);tokens['alpha','writer']=scope.credential('writer');publish()
                        for client in retired:deny(client.stats,401)
                    start_round=1 if epoch==0 else rounds//2+1;end_round=rounds//2 if epoch==0 else rounds
                    for s in range(start_round,end_round+1):
                        tick=time.monotonic();snapshot_now=s in (1,rounds//2+1,rounds)
                        first=threading.Event();jobs=[(t,i) for t in direct for i in range(markers)]
                        def step(job):
                            t,i=job;prev=versions[t][i][-1];request=args(t,i,s,prev);base=bases[(s+i)%2];writer=mk(t,'writer',base)
                            # A successful upstream write with malformed caller acknowledgement.
                            if t=='alpha' and i==0 and s in (1,rounds//2+1,rounds):
                                mode=['truncated-json','missing-commit','wrong-outcome'][(1,rounds//2+1,rounds).index(s)]
                                with fault_proxy(base,mode) as (url,saved,failures):
                                    deny(lambda:mk(t,'writer',url).write(**request),0,'ambiguous_receipts')
                                    assert len(saved)==1 and not failures
                                    receipt=mk(t,'writer',bases[(s+i+1)%2]).write(**request)
                                    assert receipt==saved[0];fault_modes.append(mode);inc(exact_replays=1)
                            else:receipt=writer.write(**request)
                            assert receipt['superseded']==[prev['id']] and receipt['replacement_outcomes']==[{'id':prev['id'],'status':'superseded'}]
                            versions[t][i].append(receipt);requests[t][i].append(request)
                            if t=='alpha' and i==0:first.set()
                            assert mk(t,'writer',bases[(s+i+1)%2]).write(**request)==receipt
                            query=f'synthetic optical marker {i}';reader=mk(t,'reader',bases[(s+i+1)%2]);prior_topic=requests[t][i][-2]['topic']
                            assert [r['id'] for r in reader.search(query,topic=request['topic'])['ranked']]==[receipt['id']]
                            assert reader.search(query,topic=prior_topic)['ranked']==[]
                            assert [r['id'] for r in reader.search(query,topic=prior_topic,as_of=past(receipt))['ranked']]==[prev['id']]
                            other='beta' if t=='alpha' else 'alpha'
                            assert all(not r['content'].startswith(f'Synthetic {t} ') and r['id']!=receipt['id'] for r in mk(other,'reader',base).search(query,topic=request['topic'])['ranked'])
                            inc(exact_replays=1,current_reads=1,historical_reads=1,cross_topic_empty_reads=1,cross_scope_reads=1)
                            if t=='alpha' and i==0:
                                deny(lambda:writer.write(**{**request,'request_id':f'stale-{s}'}),409,'stale_conflicts')
                                deny(lambda:writer.write(**{**request,'content':'Synthetic different keyed input'}),400,'key_conflicts')
                            if snapshot_now:time.sleep(.05)
                        if snapshot_now:
                            def sequence():
                                for job in jobs:step(job)
                            with ThreadPoolExecutor(max_workers=1) as pool:
                                future=pool.submit(sequence);assert first.wait(20)
                                path=root/f'snapshot-{s}.db';before=mk('alpha','reader',a).stats()['commits'];cli('db-backup',path,'--db',db('alpha'));after=mk('alpha','reader',a).stats()['commits'];keys,commits=inspect(path);assert before<=commits<=after and len(keys)==commits
                                snapshots.append(dict(round=s,path=path,keys=keys,commits=commits,before=before,after=after));future.result()
                        else:
                            with ThreadPoolExecutor(max_workers=8) as pool:list(pool.map(step,jobs))
                        review_step(s,bases)
                        for t in direct:
                            expected=markers*(s+1);assert mk(t,'reader',a).stats()['commits']==expected==mk(t,'reader',b).stats()['commits']
                        assert mk('review','reader',a).stats()['commits']==counts['review_approvals']
                        time.sleep(max(0,pace-(time.monotonic()-tick)))
            # A stays live through both epochs; B was normally restarted.
            assert mk('alpha','reader',a).stats()['commits']==markers*(rounds+1)
        result_snapshots=[]
        for record in snapshots:
            restored=root/f'restored-{record["round"]}.db';path=record['path'];snapshot_digest=hashlib.sha256(path.read_bytes()).hexdigest();cli('db-restore',path,'--db',restored);cli('db-restore',path,'--db',restored,expect=False)
            assert inspect(restored)==(record['keys'],record['commits']) and hashlib.sha256(path.read_bytes()).hexdigest()==snapshot_digest
            with sqlite3.connect(restored) as con:assert all(row[0].startswith('Synthetic alpha ') for row in con.execute('SELECT content FROM memory_nodes'))
            reads=replays=0
            with demo.server(root,restored,f'restore-{record["round"]}') as reader:
                for i in range(markers):
                    index=max(s for s,req in enumerate(requests['alpha'][i]) if req['request_id'] in record['keys']);req=requests['alpha'][i][index];receipt=versions['alpha'][i][index];q=f'synthetic optical marker {i}'
                    assert [r['id'] for r in reader.search(q,topic=req['topic'])['ranked']]==[receipt['id']]
                    reads+=1
                    if index:
                        assert [r['id'] for r in reader.search(q,topic=requests['alpha'][i][index-1]['topic'],as_of=past(receipt))['ranked']]==[versions['alpha'][i][index-1]['id']]
                        reads+=1
                    assert reader.write(**req)==receipt;replays+=1
                assert reader.stats()['commits']==record['commits']
            result_snapshots.append({**{k:record[k] for k in ('round','before','after','commits')},'restored_reads':reads,'restored_replays':replays})
        assert any(r['before']<r['after'] for r in result_snapshots),'No snapshot overlapped actual write progress'
        for t in tenants:inspect(db(t))
        audit=(root/'audit.jsonl').read_text();assert all(token not in audit and digest['sha256'] not in audit for token,digest in tokens.values());assert all(token not in audit for token in old_tokens);assert 'optical marker' not in audit and 'review queue marker' not in audit
        audits=len([json.loads(line) for line in audit.splitlines()])
        return dict(rounds=rounds,markers_per_direct_scope=markers,pace_s=pace,search_workers_per_service=search_workers,stats=counts,direct_commits_per_scope=markers*(rounds+1),review_commits=counts['review_approvals'],normal_worker_restarts=1,receipt_fault_modes=fault_modes,snapshots=result_snapshots,audit_events=audits,quick_check='ok',foreign_key_check='empty',elapsed_s=round(time.monotonic()-t0,3))

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--rounds',type=int,default=6);p.add_argument('--markers',type=int,default=8);p.add_argument('--pace',type=float,default=0);p.add_argument('--search-workers',type=int,default=0)
    a=p.parse_args()
    if not 4<=a.rounds<=120 or not 2<=a.markers<=30 or not 0<=a.pace<=30 or not 0<=a.search_workers<=8:p.error('bounded parameters invalid')
    print(json.dumps(run(a.rounds,a.markers,a.pace,a.search_workers),indent=2))
