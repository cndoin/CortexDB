#!/usr/bin/env python3
"""Disposable Linux process-kill / request replay stress probe.

No model, real credentials or existing DB. Killing a subprocess is not power-loss
durability; acknowledge/unknown outcomes are observed, not assumed.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import argparse, json, os, re, secrets, signal, sqlite3, subprocess, tempfile, time
from pathlib import Path
import sys, threading

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"sdk"/"python"))
from cortexdb import Client,CortexDBError
CLI=ROOT/"dist"/"cli.js"

@contextmanager
def service(root,db,label):
    env={k:v for k,v in os.environ.items() if not k.startswith("CORTEXDB_")}
    home=root/"home"; home.mkdir(exist_ok=True)
    token=secrets.token_urlsafe(24)
    env.update(HOME=str(home),USERPROFILE=str(home),APPDATA=str(home),LOCALAPPDATA=str(home),
               XDG_CONFIG_HOME=str(home),XDG_DATA_HOME=str(home),CORTEXDB_NEURAL="0",
               CORTEXDB_HTTP_TOKEN=token,NO_COLOR="1")
    logfile=root/(label+".log")
    with logfile.open("wb") as out:
        proc=subprocess.Popen(["node",str(CLI),"serve","--host","127.0.0.1","--port","0","--db",str(db)],cwd=root,env=env,stdout=out,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                if proc.poll() is not None: raise RuntimeError("service stopped: "+logfile.read_text())
                match=re.search(r"http://127\.0\.0\.1:\d+",logfile.read_text())
                if match:
                    client=Client(match.group(0),token=token,timeout=3)
                    try:
                        if client.health()["ok"]:
                            yield proc,client
                            return
                    except CortexDBError: pass
                time.sleep(.03)
            raise RuntimeError("service did not become healthy")
        finally:
            if proc.poll() is None: proc.terminate()
            try: proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill();proc.wait(timeout=10)

def run(cycles,batch):
    assert os.name=="posix", "Linux/Unix process-signal probe only"
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    ack,uncertain,replayed,total=0,0,0,0
    phases=[]
    with tempfile.TemporaryDirectory(prefix="cortex-crash-replay-") as tmp:
        root=Path(tmp);db=root/"memory.db"
        for cycle in range(cycles):
            with service(root,db,f"before-{cycle}") as (proc,client):
                count_before=client.stats()["commits"]
                # Acknowledged anchor flushed before the crash.
                ref=client.write(f"Synthetic service anchor cycle {cycle}",topic=f"anchor-{cycle}",request_id=f"anchor-{cycle}")
                gate=threading.Event()
                def write(j):
                    gate.wait()
                    try:
                        value=client.write(f"Synthetic crash request {cycle} {j}",topic=f"probe-{cycle}",request_id=f"key-{cycle}-{j}")
                        return (j,value)
                    except CortexDBError:
                        return (j,None)
                with ThreadPoolExecutor(max_workers=8) as pool:
                    pending=[pool.submit(write,j) for j in range(batch)]
                    gate.set()
                    # Vary delay intentionally; never assume how many are committed.
                    time.sleep((cycle%5)*.006+.002)
                    proc.kill()
                    proc.wait(timeout=10)
                    assert proc.returncode==-signal.SIGKILL
                    results=dict(f.result() for f in pending)
                a=sum(v is not None for v in results.values()); u=batch-a
                ack+=a;uncertain+=u
            with service(root,db,f"after-{cycle}") as (_,other):
                before_retry=other.stats()["commits"]
                assert count_before+1<=before_retry<=count_before+batch+1
                assert other.write(f"Synthetic service anchor cycle {cycle}",topic=f"anchor-{cycle}",request_id=f"anchor-{cycle}")==ref
                for j,old in results.items():
                    new=other.write(f"Synthetic crash request {cycle} {j}",topic=f"probe-{cycle}",request_id=f"key-{cycle}-{j}")
                    if old is not None:
                        assert old==new,(cycle,j,"acknowledged receipt changed")
                        replayed+=1
                assert other.stats()["commits"]==count_before+batch+1
                committed_before_crash=before_retry-count_before-1
                assert committed_before_crash>=a
                total+=batch+1
                phases.append(dict(cycle=cycle,ack=a,unknown=u,committed_before_crash=committed_before_crash,commits_after_replay=other.stats()["commits"]))
        with sqlite3.connect(db) as con:
            assert con.execute("PRAGMA quick_check").fetchall()==[("ok",)]
            assert con.execute("PRAGMA foreign_key_check").fetchall()==[]
        return dict(cycles=cycles,batch=batch,acknowledged=ack,unknown=uncertain,exact_ack_receipts=replayed,anchor_replays=cycles,commits=total,quick_check="ok",foreign_key_check="empty",elapsed_s=round(time.monotonic()-t0,2),phases=phases)
if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--cycles",type=int,default=10)
    p.add_argument("--batch",type=int,default=20)
    args=p.parse_args()
    if not 1<=args.cycles<=100 or not 1<=args.batch<=100: p.error("cycles/batch must be 1–100")
    print(json.dumps(run(args.cycles,args.batch),indent=2))
