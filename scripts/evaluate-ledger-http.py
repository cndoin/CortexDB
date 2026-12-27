"""Actual loopback HTTP comparison for two isolated synthetic 250k-ledger copies.
Not an isolated performance lab. Never uses a user database."""
import json, time, urllib.request, statistics, sys
urls={"baseline":"http://127.0.0.1:3111","hourly":"http://127.0.0.1:3112"}
# Start separate production builds with separate copies of the synthetic fixture on these loopback ports before running.
def call(role, route, days):
    t=time.perf_counter()
    with urllib.request.urlopen(f"{urls[role]}/api/{route}?days={days}",timeout=60) as r:
        assert r.status == 200
        payload = json.load(r)
    ms=(time.perf_counter()-t)*1000
    if route=="activity-heatmap":
        assert len(payload["cells"])==days*24
        counts={"commits":sum(c["commits"] for c in payload["cells"] if c is not None),"operations":sum(c["operations"] for c in payload["cells"] if c is not None),"unplaced":payload["unplaced"]}
    else:
        assert len(payload["rows"])==7 and all(len(x["cells"])==days for x in payload["rows"])
        counts={**payload["totals"],"excluded":payload["excluded"],"ledgerCommits":payload["ledgerCommits"]}
    return payload, {"role":role,"ms":round(ms,3),"asOf":payload["asOf"],"counts":counts}
results=[]
for route in ["activity-heatmap","activity-distribution"]:
    for days in [7,30]:
        # Each is a real first request for that endpoint/window; OS cache is not evicted.
        warm=[]
        for role in urls:
            _, row=call(role,route,days);warm.append(row)
        pairs=[]
        for i in range(3):
            order=["baseline","hourly"] if i%2==0 else ["hourly","baseline"]
            p={}; rec={}
            for role in order:
                p[role],rec[role]=call(role,route,days)
            a,b=({k:v for k,v in p[role].items() if k!="asOf"} for role in ["baseline","hourly"])
            pairs.append({"order":order,"results":rec,"equalExcludingAsOf":a==b})
        summary={"route":route,"days":days,"firstRequests":warm,"pairs":pairs,"pairedEqual":sum(p["equalExcludingAsOf"] for p in pairs),"baselineMedianMs":round(statistics.median(p["results"]["baseline"]["ms"] for p in pairs),3),"candidateMedianMs":round(statistics.median(p["results"]["hourly"]["ms"] for p in pairs),3)}
        results.append(summary)
        print(route,days,summary["pairedEqual"],summary["baselineMedianMs"],summary["candidateMedianMs"],flush=True,file=sys.stderr)
print(json.dumps({"synthetic":"250,000 ledger-only commits, 1,007,500 ops, zero business nodes; two disposable database copies","scope":"actual local HTTP GET, separate production Next processes, alternating request order, 3 warm pairs, shared host, real moving UTC response clocks, no production SLA","results":results},indent=2))
