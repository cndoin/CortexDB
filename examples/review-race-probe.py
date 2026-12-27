#!/usr/bin/env python3
"""Race admin approve/reject for isolated synthetic candidates across local processes."""
import argparse,importlib.util,json,os,pathlib,tempfile,threading,uuid,time
from concurrent.futures import ThreadPoolExecutor
from sqlite3 import connect
root=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('scope',root/'examples'/'scoped-review-probe.py');scope=importlib.util.module_from_spec(spec);spec.loader.exec_module(scope)
Client=scope.Client;CortexDBError=scope.CortexDBError
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--allow-generic-500',action='store_true',help='Audit legacy status mapping while asserting atomic state')
options=parser.parse_args()
os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
with tempfile.TemporaryDirectory(prefix='cortex-review-race-') as work:
 p=pathlib.Path(work);cfg=p/'tenancy.json';admin,ar=scope.credential('admin');writer,wr=scope.credential('writer');reader,rr=scope.credential('reader')
 cfg.write_text(json.dumps({'root':'stores','auditLog':'audit.jsonl','projects':[{'tenant':'synthetic','project':'review','requireReview':True,'tokens':[ar,wr,rr]}]}))
 t0=time.monotonic();result={'approved':0,'rejected':0,'conflicting_decisions_refused':0,'same_decision_replays':0,'current_checks':0,'refusal_statuses':{}}
 cases=30
 with scope.server(p,cfg,'a') as a,scope.server(p,cfg,'b') as b:
  bases=(a,b)
  def client(token,i):return Client(bases[i],token=token,tenant='synthetic',project='review',timeout=10)
  for i in range(cases):
   content=f'Synthetic spectral marker {i} zircon'; topic=f'marker-{i}'
   candidate=client(writer,i%2).submit_candidate(content,str(uuid.uuid4()),topic=topic)
   barrier=threading.Barrier(4)
   def race(j):
    decision='approve' if j%2==0 else 'reject'
    barrier.wait(timeout=5)
    try:
     if j%2 != i%2:time.sleep(0.004)
     return (decision,client(admin,j%2).review_candidate(candidate['id'],decision,evidence=[{'kind':'test','ref':'synthetic evidence'}]),None)
    except CortexDBError as e:return decision,None,e
   # Alternate preferred decision ordering while both services contend.
   with ThreadPoolExecutor(max_workers=4) as pool:attempts=list(pool.map(race,range(4)))
   ok=[r for d,r,e in attempts if r is not None];err=[e for d,r,e in attempts if e is not None]
   assert len(ok)==len(err)==2,[(d,r and r['state'],e and str(e)) for d,r,e in attempts]
   assert all((options.allow_generic_500 and e.status==500) or (e.status==409 and 'different decision' in str(e)) for e in err),[str(e) for e in err]
   assert ok[0]['state']==ok[1]['state'] and ok[0]['node_id']==ok[1]['node_id'] and ok[0]['reviewed_at']==ok[1]['reviewed_at']
   for e in err:
    statuses=result['refusal_statuses'];statuses[e.status]=statuses.get(e.status,0)+1
   state=ok[0]['state'];result[state]+=1;result['conflicting_decisions_refused']+=2;result['same_decision_replays']+=1
   for idx in (0,1):
    c=client(reader,idx);ranked=c.search(content,topic=topic)['ranked']
    assert [r['id'] for r in ranked]==([ok[0]['node_id']] if state=='approved' else [])
    assert c.stats()['commits']==result['approved'];result['current_checks']+=1
  for idx in (0,1):
   c=client(admin,idx)
   assert len(c.list_candidates('approved',limit=100)['entries'])==result['approved']
   assert len(c.list_candidates('rejected',limit=100)['entries'])==result['rejected']
   assert c.list_candidates('pending')['entries']==[]
 with scope.server(p,cfg,'reopen') as base:
  c=Client(base,token=admin,tenant='synthetic',project='review',timeout=10)
  assert c.stats()['commits']==result['approved']
  assert len(c.list_candidates('approved',limit=100)['entries'])==result['approved']
  assert len(c.list_candidates('rejected',limit=100)['entries'])==result['rejected']
  assert c.list_candidates('pending')['entries']==[]
 dbs=list((p/'stores').rglob('*.db'));assert len(dbs)==1,dbs
 with connect(dbs[0]) as con:
  assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)]
  assert con.execute('PRAGMA foreign_key_check').fetchall()==[]
 result.update(candidates=cases,decision_attempts=4*cases,elapsed_s=round(time.monotonic()-t0,3),quick_check='ok',foreign_key_check='empty')
 print(json.dumps(result,indent=2))
