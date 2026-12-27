#!/usr/bin/env python3
"""Opt-in strict correction race test across two actual CLI REST services."""
import argparse
import concurrent.futures
import importlib.util,json,os,tempfile,threading,time
from datetime import datetime,timedelta
from pathlib import Path
import sqlite3

spec=importlib.util.spec_from_file_location("demo",Path(__file__).with_name("temporal-recovery.py"))
demo=importlib.util.module_from_spec(spec)
spec.loader.exec_module(demo)
CortexDBError=demo.CortexDBError

def run(allow_generic_500=False):
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    n=40;contenders=4;winners=[];refusals=0;key_mismatches=0;historic=0;error_statuses={}
    with tempfile.TemporaryDirectory(prefix="cortex-strict-race-") as tmp:
        root=Path(tmp);db=root/"strict.db"
        with demo.server(root,db,"a") as a,demo.server(root,db,"b") as b:
            clients=(a,b)
            old=[clients[i%2].write(f"Synthetic route marker {i} previous state",topic=f"strict-{i}",request_id=f"old-{i}") for i in range(n)]
            assert a.stats()["commits"]==n
            for i in range(n):
                barrier=threading.Barrier(contenders)
                def race(j):
                    barrier.wait(timeout=5)
                    args=dict(content=f"Synthetic route marker {i} contender {j}",topic=f"strict-{i}",replaces=[old[i]["id"]],strict_replaces=True,request_id=f"strict-{i}-{j}")
                    try:
                        return (j,args,clients[j%2].write(**args))
                    except CortexDBError as e:
                        assert (e.status == 409 and "already invalidated" in str(e)) or (allow_generic_500 and e.status==500),(e.status,str(e))
                        return (j,args,e)
                with concurrent.futures.ThreadPoolExecutor(max_workers=contenders) as pool:
                    attempts=list(pool.map(race,range(contenders)))
                accepted=[(j,args,r) for j,args,r in attempts if isinstance(r,dict)]
                assert len(accepted)==1,(i,attempts)
                j,args,receipt=accepted[0]
                assert receipt["replacement_outcomes"]==[{"id":old[i]["id"],"status":"superseded"}]
                assert receipt["superseded"]==[old[i]["id"]]
                winners.append((args,receipt))
                refusals+=contenders-1
                for _,_,r in attempts:
                    if isinstance(r,CortexDBError):error_statuses[r.status]=error_statuses.get(r.status,0)+1
                assert clients[(j+1)%2].write(**args)==receipt
                try:
                    clients[j%2].write(**{**args,"strict_replaces":False})
                except CortexDBError as e:
                    assert "different input" in str(e)
                    key_mismatches+=1
                else:raise AssertionError("strict identity did not include flag")
                for client in clients:
                    q=f"synthetic route marker {i}"
                    assert [r["id"] for r in client.search(q,topic=f"strict-{i}")["ranked"]]==[receipt["id"]]
                    prev=(datetime.fromisoformat(receipt["valid_from"].replace("Z","+00:00"))-timedelta(milliseconds=1)).isoformat()
                    assert [r["id"] for r in client.search(q,topic=f"strict-{i}",as_of=prev)["ranked"]]==[old[i]["id"]]
                    historic+=1
            final=a.stats()
            assert final==b.stats()
            assert final["commits"]==2*n and final["live"]==n and final["invalidated"]==n
        with demo.server(root,db,"reopened") as reopened:
            for args,receipt in winners:
                assert reopened.write(**args)==receipt
            assert reopened.stats()==final
        with sqlite3.connect(db) as con:
            assert con.execute("PRAGMA quick_check").fetchall()==[("ok",)]
            assert con.execute("PRAGMA foreign_key_check").fetchall()==[]
        return dict(predecessors=n,competing_attempts=n*contenders,winners=n,refused_stale_with_no_extra_commit=refusals,refusal_statuses=error_statuses,key_flag_mismatch_refused=key_mismatches,cross_process_replays=n,restart_replays=n,current_checks=historic,historical_checks=historic,stats=final,elapsed_s=round(time.monotonic()-t0,2))
if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-generic-500",action="store_true",help="Audit legacy status-mapping defect while still asserting exactly one committed successor")
    print(json.dumps(run(parser.parse_args().allow_generic_500),indent=2))
