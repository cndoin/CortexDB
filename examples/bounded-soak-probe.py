#!/usr/bin/env python3
"""Paced, disposable synthetic multi-process soak with planned normal restarts.

Measures actual observed requests and Linux RSS, not a production throughput claim.
"""
import argparse,json,os,tempfile,time,importlib.util,statistics
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timedelta
from pathlib import Path

spec=importlib.util.spec_from_file_location("crash",Path(__file__).with_name("crash-replay-probe.py"))
crash=importlib.util.module_from_spec(spec)
spec.loader.exec_module(crash)
from sqlite3 import connect

def rss(pid):
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):return int(line.split()[1])
    except OSError: pass
    return None

def run(seconds,interval,restart_every,strict=False):
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    start=time.monotonic()
    n=24
    with tempfile.TemporaryDirectory(prefix="cortex-bounded-soak-") as tmp:
        root=Path(tmp);db=root/"soak.db"
        read_count=0;write_count=0;replay_count=0;iterations=0;epochs=[];latencies=[]
        versions={};anchor_receipts={}
        with crash.service(root,db,"anchor") as (anchor_proc,anchor):
            for i in range(n):
                receipt=anchor.write(f"Synthetic optical marker {i} state initial",topic=f"marker-{i}",request_id=f"seed-{i}")
                versions[i]=[receipt];anchor_receipts[i]=receipt
            expected=n
            anchor_samples=[rss(anchor_proc.pid)]
            deadline=time.monotonic()+seconds
            with ThreadPoolExecutor(max_workers=4) as pool:
                epoch=0
                while time.monotonic()<deadline:
                    epoch+=1
                    with crash.service(root,db,f"worker-{epoch}") as (worker_proc,worker):
                        epoch_start=time.monotonic()
                        epoch_iterations=0
                        worker_samples=[rss(worker_proc.pid)]
                        assert anchor.stats()["commits"]==worker.stats()["commits"]==expected
                        # Same-key seed receipt from a different process after reopening.
                        i=epoch%n
                        assert worker.write(f"Synthetic optical marker {i} state initial",topic=f"marker-{i}",request_id=f"seed-{i}")==anchor_receipts[i]
                        replay_count+=1
                        while time.monotonic()<min(deadline,epoch_start+restart_every):
                            tick=time.monotonic()
                            i=(iterations*17+iterations//12)%n if strict else iterations%n
                            if iterations%12==0:
                                prev=versions[i][-1]
                                stage=len(versions[i])
                                content=f"Synthetic optical marker {i} state stage {stage}"
                                args=dict(topic=f"marker-{i}",request_id=f"marker-{i}-stage-{stage}",replaces=[prev["id"]])
                                if strict:args["strict_replaces"]=True
                                new=worker.write(content,**args)
                                assert new["superseded"]==[prev["id"]]
                                if strict:assert new["replacement_outcomes"]==[{"id":prev["id"],"status":"superseded"}]
                                assert anchor.write(content,**args)==new
                                versions[i].append(new)
                                write_count+=1;replay_count+=1;expected+=1
                            expect=versions[i][-1]["id"]
                            def verify(args):
                                client,mode=args
                                options={}
                                target=expect
                                if mode=="historical" and len(versions[i])>1:
                                    effective=datetime.fromisoformat(versions[i][-1]["valid_from"].replace("Z","+00:00"))
                                    options["as_of"]=(effective-timedelta(milliseconds=1)).isoformat()
                                    target=versions[i][-2]["id"]
                                t=time.monotonic()
                                result=client.search(f"synthetic optical marker {i}",topic=f"marker-{i}",**options)["ranked"]
                                assert [r["id"] for r in result]==[target],(i,mode,target,[r["id"] for r in result])
                                return (time.monotonic()-t)*1000
                            latencies.extend(pool.map(verify,[(client,mode) for client in (anchor,worker) for mode in ("current","historical")]))
                            read_count+=4;iterations+=1;epoch_iterations+=1
                            if iterations%12==0:
                                assert anchor.stats()["commits"]==worker.stats()["commits"]==expected
                                anchor_samples.append(rss(anchor_proc.pid));worker_samples.append(rss(worker_proc.pid))
                            time.sleep(max(0,interval-(time.monotonic()-tick)))
                        epochs.append(dict(epoch=epoch,iterations=epoch_iterations,worker_rss_kib_max=max((r for r in worker_samples if r is not None),default=None)))
            final=anchor.stats()
            assert final["commits"]==expected
            assert final["nodes"]==n+write_count
            assert final["live"]==n and final["invalidated"]==write_count
            assert final["edges"]==write_count
        with connect(db) as con:
            assert con.execute("PRAGMA quick_check").fetchall()==[("ok",)]
            assert con.execute("PRAGMA foreign_key_check").fetchall()==[]
        return dict(configured_seconds=seconds,interval_s=interval,planned_restart_period_s=restart_every,strict_corrections=strict,
                    elapsed_s=round(time.monotonic()-start,2),iterations=iterations,read_checks=read_count,
                    correction_writes=write_count,exact_replays=replay_count,epochs=epochs,
                    observed_worker_restarts=max(0,len(epochs)-1),anchor_rss_kib_first=anchor_samples[0],
                    anchor_rss_kib_peak=max((r for r in anchor_samples if r is not None),default=None),
                    seed_count=n,topics_corrected=sum(len(v)>1 for v in versions.values()),stats=final,search_p50_ms=round(statistics.median(latencies),3) if latencies else None,
                    search_p95_ms=round(sorted(latencies)[int(len(latencies)*.95)-1],3) if latencies else None,
                    quick_check="ok",foreign_key_check="empty")
if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--seconds",type=int,default=120)
    p.add_argument("--interval",type=float,default=.5)
    p.add_argument("--restart-every",type=int,default=60)
    p.add_argument("--strict",action="store_true",help="Use strict current-replacement receipts on compatible builds; rotate corrected topics")
    args=p.parse_args()
    if not 10<=args.seconds<=1800 or not .25<=args.interval<=5 or not 10<=args.restart_every<=600:p.error("invalid bounded parameters")
    print(json.dumps(run(args.seconds,args.interval,args.restart_every,args.strict),indent=2))
