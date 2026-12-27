#!/usr/bin/env python3
"""Strictly correct disposable synthetic facts during Linux CLI termination.

Proves observed process-level recovery, not physical power loss or production SLA.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timedelta
import importlib.util,json,os,signal,sqlite3,tempfile,threading,time
from pathlib import Path

spec=importlib.util.spec_from_file_location("crash",Path(__file__).with_name("crash-replay-probe.py"))
crash=importlib.util.module_from_spec(spec)
spec.loader.exec_module(crash)

def run(cycles,batch):
    assert os.name=="posix","POSIX process-signal probe only"
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    acknowledged=unknown=exact_replayed=read_checks=lost_ack_commit_count=0
    phases=[]
    with tempfile.TemporaryDirectory(prefix="cortex-strict-crash-") as tmp:
        root=Path(tmp);db=root/"strict-crash.db"
        for cycle in range(cycles):
            with crash.service(root,db,f"before-{cycle}") as (proc,client):
                before=client.stats()["commits"]
                predecessors=[];requests=[]
                for j in range(batch):
                    topic=f"route-{cycle}-{j}"
                    content=f"Synthetic route marker {cycle} {j} previous state"
                    previous=client.write(content,topic=topic,request_id=f"old-{cycle}-{j}")
                    predecessors.append(previous)
                    requests.append(dict(content=f"Synthetic route marker {cycle} {j} corrected state",topic=topic,
                        request_id=f"correction-{cycle}-{j}",replaces=[previous["id"]],strict_replaces=True))
                assert client.stats()["commits"]==before+batch
                gate=threading.Event()
                def submit(j):
                    gate.wait()
                    try:return j,client.write(**requests[j]),None
                    except crash.CortexDBError as exc:return j,None,exc.status
                with ThreadPoolExecutor(max_workers=8) as pool:
                    futures=[pool.submit(submit,j) for j in range(batch)]
                    gate.set()
                    # Some requests may finish before the kill; no fixed expected count.
                    time.sleep((cycle%5)*.006+.002)
                    proc.kill();proc.wait(timeout=10)
                    assert proc.returncode==-signal.SIGKILL
                    outcomes=[f.result() for f in futures]
                ack=sum(r is not None for _,r,_ in outcomes)
                # Every exception must be a transport-unknown outcome, no server conflict accepted.
                assert all(status in (None,0) for _,_,status in outcomes),outcomes
                acknowledged+=ack;unknown+=batch-ack
            with crash.service(root,db,f"after-{cycle}") as (_,reopened):
                before_retry=reopened.stats()["commits"]
                committed_before_restart=before_retry-before-batch
                assert ack<=committed_before_restart<=batch
                lost_ack_commit_count+=committed_before_restart-ack
                for j,old_receipt,_ in outcomes:
                    receipt=reopened.write(**requests[j])
                    if old_receipt is not None:
                        assert receipt==old_receipt
                        exact_replayed+=1
                    assert receipt["superseded"]==[predecessors[j]["id"]]
                    assert receipt["replacement_outcomes"]==[{"id":predecessors[j]["id"],"status":"superseded"}]
                    assert reopened.write(**requests[j])==receipt
                    topic=requests[j]["topic"]
                    current=reopened.search(f"synthetic route marker {cycle} {j}",topic=topic)["ranked"]
                    assert [r["id"] for r in current]==[receipt["id"]]
                    effective=datetime.fromisoformat(receipt["valid_from"].replace("Z","+00:00"))
                    previous=reopened.search(f"synthetic route marker {cycle} {j}",topic=topic,as_of=(effective-timedelta(milliseconds=1)).isoformat())["ranked"]
                    assert [r["id"] for r in previous]==[predecessors[j]["id"]]
                    read_checks+=2
                assert reopened.stats()["commits"]==before+2*batch
                phases.append(dict(cycle=cycle,ack=ack,unknown=batch-ack,persisted_before_replay=committed_before_restart,commits_after_replay=before+2*batch))
                final=reopened.stats()
        n=cycles*batch
        assert final["nodes"]==final["commits"]==2*n and final["live"]==final["invalidated"]==final["edges"]==n
        with sqlite3.connect(db) as con:
            assert con.execute("PRAGMA quick_check").fetchall()==[("ok",)]
            assert con.execute("PRAGMA foreign_key_check").fetchall()==[]
        return dict(cycles=cycles,batch=batch,attempted_strict_corrections=n,acknowledged=acknowledged,unknown=unknown,
            independently_committed_without_ack=lost_ack_commit_count,exact_ack_receipts=exact_replayed,
            same_key_replay_checks=n,current_and_historical_checks=read_checks,stats=final,
            elapsed_s=round(time.monotonic()-t0,2),quick_check="ok",foreign_key_check="empty",phases=phases)

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cycles",type=int,default=12)
    parser.add_argument("--batch",type=int,default=16)
    args=parser.parse_args()
    if not 1<=args.cycles<=30 or not 1<=args.batch<=50:parser.error("cycles 1–30, batch 1–50")
    print(json.dumps(run(args.cycles,args.batch),indent=2))
