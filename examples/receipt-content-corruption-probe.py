#!/usr/bin/env python3
import importlib.util,json,os,sqlite3,tempfile
from pathlib import Path
"""Use a disposable SQLite copy to test same-shape receipt corruption after restart."""
root=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('demo',root/'examples'/'temporal-recovery.py');demo=importlib.util.module_from_spec(spec);spec.loader.exec_module(demo)
os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
with tempfile.TemporaryDirectory(prefix='cortex-content-receipt-') as work:
 p=Path(work);db=p/'memory.db'
 args={'content':'Synthetic tungsten marker initial','topic':'receipt-content','request_id':'receipt-content'}
 with demo.server(p,db,'initial') as first:
  receipt=first.write(**args);assert first.stats()['commits']==1
 with sqlite3.connect(db) as con:
  stored=con.execute('SELECT after_json FROM commit_ops WHERE commit_id=? AND seq=0',(receipt['commit']['id'],)).fetchone()[0]
  image=json.loads(stored)
  assert image['id']==receipt['id'] and image['content']==args['content']
  image['content']='Synthetic cobalt marker changed'
  con.execute('UPDATE commit_ops SET after_json=? WHERE commit_id=? AND seq=0',(json.dumps(image),receipt['commit']['id']))
 with demo.server(p,db,'reopened') as replayed:
  try:
   retry=replayed.write(**args)
   raise AssertionError('Corrupted receipt content returned as success')
  except demo.CortexDBError as e:
   assert e.status != 0 and replayed.stats()['commits']==1
   print(json.dumps({'replay_refused':True,'status':e.status,'unchanged_commit_count':True}))
