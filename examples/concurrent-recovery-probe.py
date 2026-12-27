#!/usr/bin/env python3
"""Deterministic disposable loopback stress probe; no real memory or model."""
import argparse
import concurrent.futures
from datetime import datetime, timedelta
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import statistics

spec=importlib.util.spec_from_file_location("demo",Path(__file__).with_name("temporal-recovery.py"))
demo=importlib.util.module_from_spec(spec)
spec.loader.exec_module(demo)
Client,CortexDBError=demo.Client,demo.CortexDBError

def parallel(items,func,n=8):
    with concurrent.futures.ThreadPoolExecutor(max_workers=n) as pool:
        return list(pool.map(func,items))

def main(n=81):
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    # Odd count ensures each duplicate hits the opposite service.
    interleaved=[k for i in range(n) for k in (i,i+n)]
    dur=[]
    start_stats=None
    with tempfile.TemporaryDirectory(prefix="cortex-concurrent-probe-") as directory:
        root=Path(directory)
        db=root/"probe.db"
        with demo.server(root,db,"serviceA") as a, demo.server(root,db,"serviceB") as b:
            clients=(a,b)
            start_stats=a.stats()
            def write(i):
                start=time.monotonic()
                j=i%n
                client=clients[i%2]
                content=f"Synthetic laboratory prism marker {j} initial value aluminum"
                value=client.write(content,topic=f"probe-{j}",request_id=f"seed-{j}",source="USER_STATED")
                dur.append((time.monotonic()-start)*1000)
                assert value["source"]=="AI_INFERRED"
                return value
            # Interleaved duplicate on BOTH servers, including simultaneous first calls.
            original_by_request=dict(zip(interleaved,parallel(interleaved,write)))
            original=[original_by_request[i] for i in range(2*n)]
            assert original[:n]==original[n:]
            assert a.stats()["commits"]==start_stats["commits"]+n
            def query(item):
                index,server,expected,options=item
                topic=f"probe-{index}"
                actual=clients[server].search(f"synthetic laboratory prism marker {index}",topic=topic,**options)["ranked"]
                assert [r["id"] for r in actual]==[expected], (index,server,options,[r["id"] for r in actual],expected)
            def check_all(expected,options=lambda i:{}):
                parallel([(i,s,expected[i]["id"],options(i)) for i in range(n) for s in (0,1)],query)
            check_all(original)
            time.sleep(.02)
            def correct(i):
                j=i%n
                return clients[(i+1)%2].write(f"Synthetic laboratory prism marker {j} current value copper",topic=f"probe-{j}",replaces=[original[j]["id"]],request_id=f"correct-{j}")
            new_by_request=dict(zip(interleaved,parallel(interleaved,correct)))
            new=[new_by_request[i] for i in range(2*n)]
            assert new[:n]==new[n:]
            assert all(v["superseded"]==[original[i]["id"]] for i,v in enumerate(new[:n]))
            end=a.stats()
            assert end["commits"]==start_stats["commits"]+2*n
            assert end==b.stats()
            check_all(new)
            def before(i):
                effective=datetime.fromisoformat(new[i]["valid_from"].replace("Z","+00:00"))
                return {"as_of":(effective-timedelta(milliseconds=1)).isoformat()}
            check_all(original,before)
            # Same request key with a different write must never change the database.
            rejected=0
            for i in range(20):
                try:
                    clients[i%2].write("different",topic=f"probe-{i}",request_id=f"correct-{i}")
                except CortexDBError as ex:
                    assert ex.status in (400,409), (ex.status,str(ex))
                    rejected+=1
            assert rejected==20
            assert a.stats()==end
        with demo.server(root,db,"restartA") as restarted, demo.server(root,db,"restartB") as restarted2:
            clients=(restarted,restarted2)
            assert parallel(range(n),correct)==new[:n]
            assert restarted.stats()==end==restarted2.stats()
            check_all(new)
            check_all(original,before)
        with sqlite3.connect(db) as con:
            checks=con.execute("PRAGMA quick_check").fetchall()
            assert checks==[("ok",)], checks
            assert len(con.execute("PRAGMA foreign_key_check").fetchall())==0
        print(json.dumps(dict(seed_unique=n,seed_attempts=2*n,correction_unique=n,correction_attempts=2*n,exact_post_restart_receipts=n,historical_and_current_reads=10*n,key_conflicts_rejected=rejected,sqlite_quick_check=checks[0][0],stats=end,latency_ms_seed_p50=round(statistics.median(dur),3),latency_ms_seed_p95=round(sorted(dur)[int(len(dur)*.95)-1],3),elapsed_seconds=round(time.monotonic()-t0,2)),indent=2))
if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keys",type=int,default=81,help="odd number of unique seed/correction keys (21–1001)")
    args=parser.parse_args()
    if not 21<=args.keys<=1001 or args.keys%2!=1: parser.error("--keys must be odd and between 21 and 1001")
    main(args.keys)
