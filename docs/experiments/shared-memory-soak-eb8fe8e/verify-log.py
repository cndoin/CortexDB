#!/usr/bin/env python3
"""Read-only independent verification of a finished synthetic soak run."""
import collections, hashlib, json, pathlib, sqlite3, sys
run = pathlib.Path(sys.argv[1]).resolve()
summary = json.loads((run / "summary.json").read_text())
raw = (run / "wire-events.jsonl").read_bytes()
assert hashlib.sha256(raw).hexdigest() == summary["log_sha256"]
events = [json.loads(line) for line in raw.splitlines()]
assert not [e for e in events if e["type"] in ("failure","unexpected_tool","protocol_non_json")]
tools=[e for e in events if e["type"]=="tool"]
writes=[e for e in tools if e["name"]=="memory_write" and not e["error"]]
rejected=[e for e in tools if e["name"]=="memory_write" and e["error"]]
receipts={}
replays=0
new_writes=collections.Counter()
for w in writes:
    key=w["args"]["request_id"]
    if key in receipts:
        assert receipts[key]["args"]==w["args"] and receipts[key]["body"]==w["body"]
        replays+=1
    else:
        receipts[key]=w
        new_writes[w["target"]]+=1
for r in rejected:
    assert r["args"]["request_id"].startswith("stale-")
    assert "strict_replaces" in r["body"]["error"] and "predecessor already invalidated" in r["body"]["error"]
assert len({r["body"]["commit"]["id"] for r in receipts.values()})==len(receipts)
lookup={}
for k,v in receipts.items():
    lookup.setdefault(v["args"]["topic"],{})[k.split("-")[0]]=v["body"]["id"]
assert all(set(v)=={"old","new"} for v in lookup.values())
search=collections.Counter()
for e in tools:
    if e["name"]=="memory_search":
        assert not e["error"]
        v=lookup[e["args"]["topic"]]
        ids={r["id"] for r in e["body"]["ranked"]}
        if "as_of" in e["args"]:
            assert v["old"] in ids and v["new"] not in ids
            search["historical"]+=1
        else:
            assert v["new"] in ids and v["old"] not in ids
            search["latest"]+=1
    elif e["name"]=="memory_history":
        assert not e["error"]
        matching=next(v for v in lookup.values() if v["old"]==e["args"]["id"])
        rows={r["id"]:r for r in e["body"]["versions"]}
        assert rows[matching["old"]]["current"] is False and rows[matching["new"]]["current"] is True
        assert matching["new"] in e["body"]["replacements"]
        search["chain"]+=1
started=[(e["target"],e["pid"]) for e in events if e["type"]=="child_ready"]
closed=[(e["target"],e["pid"]) for e in events if e["type"]=="child_closed"]
assert sorted(started)==sorted(closed)
restarts=collections.Counter(e["target"] for e in events if e["type"]=="restart_verified")
rotation=[restarts[t] for t in summary["targets"]]
assert max(rotation)-min(rotation)<=1
metrics=summary["metrics"]
assert len(lookup)==metrics["cycles"]
assert len(receipts)==metrics["writes"]==len(lookup)*2
assert replays==metrics["replays"]
assert len(rejected)==metrics["strictStaleRejected"]
assert len(tools)==metrics["wireCalls"]
assert search["historical"]==metrics["historicalReads"] and search["latest"]==metrics["latestReads"] and search["chain"]==metrics["chainReads"]
assert sum(restarts.values())==metrics["restarts"]
with sqlite3.connect(run.as_uri()+"/shared-synthetic.db?mode=ro",uri=True) as db:
    assert db.execute("pragma integrity_check").fetchall()==[("ok",)]
    assert db.execute("pragma foreign_key_check").fetchall()==[]
    for table,expected in [('memory_nodes',metrics["writes"]),('memory_commits',metrics["writes"]),('memory_write_requests',metrics["writes"])]:
        assert db.execute("select count(*) from "+table).fetchone()[0]==expected
    expected_edges={(v["old"],v["new"]) for v in lookup.values()}
    actual_edges=set(db.execute("select from_id,to_id from memory_edges where kind='REPLACED_BY'"))
    assert actual_edges==expected_edges
    rows=dict(db.execute("select id,invalidated_at is null from memory_nodes"))
    for v in lookup.values():
        assert rows[v["old"]]==0 and rows[v["new"]]==1
result={"passed":True,"events":len(events),"unique_writes":len(receipts),"replays":replays,"cycles":len(lookup),"new_writes_by_target":dict(new_writes),"reads":dict(search),"restarts":dict(restarts),"child_count":len(started),"full_integrity_check":"ok","foreign_key_check":"ok","log_sha256":summary["log_sha256"]}
print(json.dumps(result,indent=2))
