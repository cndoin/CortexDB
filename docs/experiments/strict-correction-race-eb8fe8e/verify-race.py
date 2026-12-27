#!/usr/bin/env python3
"""Independent log/DB consistency verifier for completed competing stdio test."""
import collections, datetime, hashlib, json, pathlib, sqlite3, sys
root=pathlib.Path(sys.argv[1]).resolve()
summary=json.loads((root/'summary.json').read_text()); raw=(root/'wire-events.jsonl').read_bytes()
assert hashlib.sha256(raw).hexdigest()==summary['log_sha256']
events=[json.loads(line) for line in raw.splitlines()]
assert not any(e['type'] in ('failure','unexpected_tool','protocol_non_json') for e in events)
dispatch={e['group']:e for e in events if e['type']=='race_dispatch'}
verified={e['group']:e for e in events if e['type']=='race_verified'}
race=collections.defaultdict(list)
for e in events:
    if e['type']=='race_result': race[int(e['args']['request_id'].split('-')[1])].append(e)
assert set(dispatch)==set(verified)==set(race)
tools=[e for e in events if e['type']=='tool']
olds={e['args']['request_id']:e for e in tools if e['name']=='memory_write' and not e['error'] and e['args']['request_id'].startswith('old-')}
winners={}; losers={}; overlap=0; winners_by_target=collections.Counter(); groups_by_topic={}
for n, contenders in race.items():
    assert len(contenders)==3 and set(e['target'] for e in contenders)==set(summary['targets'])
    assert {e['args']['request_id'] for e in contenders}==set(dispatch[n]['keys'])
    assert all(e['args']['strict_replaces'] and e['args']['replaces']==[dispatch[n]['predecessor']] for e in contenders)
    success=[e for e in contenders if not e['error']]
    failed=[e for e in contenders if e['error']]
    assert len(success)==1 and len(failed)==2
    if max(e['startedAt'] for e in contenders)<=min(e['at'] for e in contenders): overlap+=1
    winner=success[0]; key=winner['args']['request_id']; old=olds[f'old-{n}']
    assert winner['body']['replacement_outcomes']==[{'id':old['body']['id'],'status':'superseded'}]
    assert verified[n]['winner']==winner['target'] and verified[n]['winningKey']==key
    assert verified[n]['winnerId']==winner['body']['id'] and verified[n]['oldId']==old['body']['id']
    assert set(verified[n]['loserKeys'])=={e['args']['request_id'] for e in failed}
    winners[key]=winner;winners_by_target[winner['target']]+=1
    for e in failed:
        assert e['errorKind']=='tool_error' and 'strict_replaces' in e['body']['error'] and 'predecessor already invalidated' in e['body']['error']
        losers[e['args']['request_id']]=e
    groups_by_topic[winner['args']['topic']]=(old['body']['id'],winner['body']['id'])
replays=collections.Counter();replayed_from=collections.defaultdict(set);loser_retries=collections.Counter();reads=collections.Counter()
for e in tools:
    if e['name']=='memory_write':
        key=e['args']['request_id']
        if key in winners:
            assert not e['error'] and e['args']==winners[key]['args'] and e['body']==winners[key]['body']
            replays[key]+=1;replayed_from[key].add(e['target'])
        elif key in losers:
            assert e['error'] and e['args']==losers[key]['args'] and 'strict_replaces' in e['body']['error'] and 'predecessor already invalidated' in e['body']['error']
            loser_retries[key]+=1
        else:
            assert key in olds and not e['error']
    elif e['name']=='memory_search':
        old,new=groups_by_topic[e['args']['topic']]
        expected=old if 'as_of' in e['args'] else new
        assert [x['id'] for x in e['body']['ranked']]==[expected]
        reads['historical' if 'as_of' in e['args'] else 'latest']+=1
    elif e['name']=='memory_history':
        old,new=next(v for v in groups_by_topic.values() if v[0]==e['args']['id'])
        assert {x['id'] for x in e['body']['versions']}=={old,new}
        assert new in e['body']['replacements']
        assert {x['id']:x['current'] for x in e['body']['versions']}=={old:False,new:True}
        reads['chain']+=1
assert all(replays[key]>=2 and set(summary['targets'])-{w['target']}<=replayed_from[key] for key,w in winners.items())
assert all(loser_retries[key]==1 for key in losers)
starts=collections.Counter((e['target'],e['pid']) for e in events if e['type']=='child_ready')
closes=collections.Counter((e['target'],e['pid']) for e in events if e['type']=='child_closed')
assert starts==closes
restarts=collections.Counter(e['target'] for e in events if e['type']=='restart_verified')
metrics=summary['metrics']; groups=len(race)
assert groups==metrics['groups'] and len(winners)==metrics['raceWinners']==groups and len(losers)==metrics['raceStrictLosers']==groups*2
assert groups*3==metrics['raceContenders'] and sum(replays.values())==metrics['replays'] and sum(loser_retries.values())==metrics['loserKeyRetries']
assert reads['latest']==metrics['latestReads'] and reads['historical']==metrics['historicalReads'] and reads['chain']==metrics['chainReads']
assert len(tools)+groups*3==metrics['wireCalls'] and sum(restarts.values())==metrics['restarts']
expected_keys=set(olds)|set(winners)
assert not expected_keys&set(losers)
with sqlite3.connect((root/'shared-synthetic.db').as_uri()+'?mode=ro',uri=True) as db:
    assert db.execute('pragma integrity_check').fetchall()==[('ok',)]
    assert db.execute('pragma foreign_key_check').fetchall()==[]
    actual_keys={r[0] for r in db.execute('select request_id from memory_write_requests')}
    assert actual_keys==expected_keys and not actual_keys&set(losers)
    assert db.execute('select count(*) from memory_commits').fetchone()[0]==groups*2
    expected_edges=set(groups_by_topic.values())
    assert set(db.execute("select from_id,to_id from memory_edges where kind='REPLACED_BY'"))==expected_edges
    rows=dict(db.execute('select id,invalidated_at is null from memory_nodes'))
    assert rows=={id:(i==1) for v in groups_by_topic.values() for i,id in enumerate(v)}
out={'passed':True,'groups':groups,'contenders':groups*3,'winners':len(winners),'strict_tool_error_losers':len(losers),'loser_key_retries_rejected':sum(loser_retries.values()),'loser_receipts_in_db':0,'durable_receipts':len(expected_keys),'exact_replays':sum(replays.values()),'request_windows_overlapped_groups':overlap,'winner_counts_by_target':dict(winners_by_target),'reads':dict(reads),'child_processes_closed':sum(closes.values()),'restarts_by_target':dict(restarts),'full_integrity_check':'ok','foreign_key_check':'ok','original_log_sha256':summary['log_sha256']}
print(json.dumps(out,indent=2))
