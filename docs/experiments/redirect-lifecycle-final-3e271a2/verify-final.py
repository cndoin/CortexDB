#!/usr/bin/env python3
"""Independent read-only reconciliation of the compiled stdio lifecycle matrix."""
import collections,hashlib,json,pathlib,sqlite3,sys
root=pathlib.Path(sys.argv[1]).resolve()
summary=json.loads((root/'summary.json').read_text()); raw=(root/'wire-events.jsonl').read_bytes()
assert hashlib.sha256(raw).hexdigest()==summary['log_sha256']
events=[json.loads(line) for line in raw.splitlines()]
assert not any(e['type'] in ('failure','unexpected_tool','protocol_non_json') for e in events)
tools=[e for e in events if e['type']=='tool']
assert len(tools)==summary['metrics']['wireCalls']
successful={}
failed=collections.defaultdict(list)
reads=collections.defaultdict(list)
for e in tools:
 if e['name']=='memory_write':
  key=e['args']['request_id']
  if e['error']: failed[key].append(e)
  elif key in successful: assert successful[key]['body']==e['body']
  else: successful[key]=e
 if e['name']=='memory_search':
  assert not e['error']
  reads[e['args']['topic']].append(e)
erased={};rolled_back={}
for key,e in successful.items():
 topic=e['args']['topic']
 if topic.startswith(('erase-replay-','erase-strict-','import-race-')):
  erased[key]=e['body']['id']
 elif topic.startswith('rollback-') and key.startswith('new-'):
  rolled_back[key]=e['body']['id']
m=summary['metrics']
assert summary['commit']=='3e271a2cbb49167916c18bdbe7518b8ea118c093'
assert summary['tree']=='6bbfed1719648c4841bdb2677c6fd226a6d33afc'
modern_events=[e for e in events if e['type']=='modern_coordinate_verified']
assert len(modern_events)==1 and m['modernCoordinateRepair']==1
modern=modern_events[0]
assert modern['original']==modern['restored'] and modern['detected'] and modern['rebuild']['cycles']==[]
assert len(erased)==m['eraseReplayGroups']+m['eraseStrictGroups']+m['strictBeforeEraseAccepted']+m['importEraseGroups']
assert len(rolled_back)==m['rollbackGroups']
for key in erased: assert any('privacy-erased' in str(e['body'].get('error')) for e in failed[key])
for key in rolled_back: assert any('rolled-back write' in str(e['body'].get('error')) for e in failed[key])
for key,errors in failed.items():
 if key.startswith('new-erase-strict-') and key not in successful:
  assert all('strict_replaces' in e['body']['error'] and 'not found' in e['body']['error'] for e in errors)
assert len([key for key in failed if key.startswith('new-erase-strict-') and key not in successful])==m['strictAfterEraseRejected']
for topic,topic_events in reads.items():
 if topic.startswith(('erase-replay-','erase-strict-','import-race-')):
  assert not topic_events[-1]['body']['ranked']
 elif topic.startswith('rollback-'):
  old=successful[f'old-{topic}']['body']['id']
  assert [x['id'] for x in topic_events[-1]['body']['ranked']]==[old]
visible=reads['import-visible']
assert len([e for e in visible if e['body']['ranked']])==6
for e in visible:
 if e['body']['ranked']:
  assert [x['id'] for x in e['body']['ranked']]==['fixture-prior' if 'as_of' in e['args'] else 'fixture-next']
graph=[e for e in tools if e['name']=='memory_manage' and e['args'].get('op')=='related']
assert len(graph)==3 and all(not e['error'] and [x['id'] for x in e['body']['nodes']]==['fixture-next'] for e in graph)
if m.get('lockRetries'):
 assert any('locked' in e['body']['error'].lower() or 'busy' in e['body']['error'].lower() for e in failed['locked-once'])
 assert 'locked-once' in successful
starts=collections.Counter((e['target'],e['pid']) for e in events if e['type']=='child_ready')
closes=collections.Counter((e['target'],e['pid']) for e in events if e['type']=='child_closed')
assert starts==closes
with sqlite3.connect((root/'shared-synthetic.db').as_uri()+'?mode=ro',uri=True) as db:
 assert db.execute('pragma integrity_check').fetchall()==[('ok',)]
 assert db.execute('pragma foreign_key_check').fetchall()==[]
 for key,id in {**erased,**rolled_back}.items():
  assert db.execute('select count(*) from memory_nodes where id=?',(id,)).fetchone()[0]==0
  assert db.execute('select count(*) from memory_edges where from_id=? or to_id=?',(id,id)).fetchone()[0]==0
  assert db.execute('select count(*) from memory_redirects where from_id=? or to_id=?',(id,id)).fetchone()[0]==0
  assert db.execute('select count(*) from memory_fts where id=?',(id,)).fetchone()[0]==0
  assert db.execute('select count(*) from memory_ids where id=?',(id,)).fetchone()[0]==1
  if key in erased:
   assert db.execute('select count(*) from memory_erased_ids where id=?',(id,)).fetchone()[0]==1
   assert db.execute('select fingerprint from memory_write_requests where request_id=?',(key,)).fetchone()[0]=='privacy-erased'
   rows=db.execute("select before_json,after_json from commit_ops where target_kind='node' and target_id=?",(id,)).fetchall()
   assert rows and all(x is None or x=='{"erased":true}' for row in rows for x in row)
  else:
   assert db.execute('select c.reverted from memory_write_requests r join memory_commits c on c.id=r.commit_id where r.request_id=?',(key,)).fetchone()[0]==1
 for key in failed:
  if key.startswith('new-erase-strict-') and key not in successful:
   assert db.execute('select count(*) from memory_write_requests where request_id=?',(key,)).fetchone()[0]==0
 assert set(db.execute('select request_id from memory_write_requests'))=={(key,) for key in successful}
 assert set(db.execute("select from_id,to_id from memory_edges where kind='REPLACED_BY'"))==set(db.execute("select from_id,to_id from memory_redirects"))
 coordinate=db.execute("select from_id,to_id,effective_at,recorded_at from memory_redirects where from_id=?",(modern['original']['from_id'],)).fetchone()
 assert coordinate==tuple(modern['original'][key] for key in ('from_id','to_id','effective_at','recorded_at'))
 counts={table:db.execute("select count(*) from "+table).fetchone()[0] for table in ['memory_nodes','memory_commits','memory_write_requests']}
 assert counts['memory_nodes']==summary['integrity']['nodes'] and counts['memory_commits']==summary['integrity']['commits'] and counts['memory_write_requests']==summary['integrity']['receipts']
result={'passed':True,'log_sha256':summary['log_sha256'],'events':len(events),'tool_calls':len(tools),'unique_successful_keys':len(successful),'privacy_erased_receipts':len(erased),'rolled_back_receipts':len(rolled_back),'failed_strict_keys_without_receipt':m['strictAfterEraseRejected'],'warm_stdio_import_visibility':len(graph),'lock_retry_verified':m.get('lockRetries',0),'modern_coordinate_repair_verified':True,'closed_processes':sum(closes.values()),'database_counts':counts,'redirect_graph_consistent':True,'integrity_check':'ok','foreign_key_check':'ok'}
print(json.dumps(result,indent=2))
