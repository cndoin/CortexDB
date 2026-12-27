#!/usr/bin/env python3
"""Disposable loopback online SQLite snapshot and restore validation."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timedelta
import importlib.util,json,os,sqlite3,subprocess,tempfile,time,threading
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("demo",Path(__file__).with_name("temporal-recovery.py"))
demo=importlib.util.module_from_spec(spec)
spec.loader.exec_module(demo)
CLI=ROOT/"dist"/"cli.js"

def run():
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    count=120
    rows=[]
    with tempfile.TemporaryDirectory(prefix="cortex-snapshot-probe-") as tmp:
        root=Path(tmp);db=root/"source.db"
        env={k:v for k,v in os.environ.items() if not k.startswith("CORTEXDB_")}
        env.update(HOME=str(root),USERPROFILE=str(root),CORTEXDB_NEURAL="0")
        def cli(*args, expect=True):
            p=subprocess.run(["node",str(CLI),*map(str,args)], cwd=root,env=env,capture_output=True,text=True,timeout=60)
            if expect: assert p.returncode==0,p.stderr or p.stdout
            else: assert p.returncode!=0
            return p
        def snapstats(path):
            with sqlite3.connect(path) as con:
                assert con.execute("PRAGMA quick_check").fetchall()==[("ok",)]
                assert con.execute("PRAGMA foreign_key_check").fetchall()==[]
                ids={row[0] for row in con.execute("SELECT id FROM memory_nodes").fetchall()}
                keys={row[0] for row in con.execute("SELECT request_id FROM memory_write_requests").fetchall()}
                commits=con.execute("SELECT count(*) FROM memory_commits").fetchone()[0]
                return ids,keys,commits
        with demo.server(root,db,"source-a") as a,demo.server(root,db,"source-b") as b:
            clients=(a,b)
            def seed(i):
                return clients[i%2].write(f"Synthetic optical probe {i} previous alloy zinc",topic=f"probe-{i}",request_id=f"seed-{i}")
            with ThreadPoolExecutor(max_workers=8) as pool:
                originals=list(pool.map(seed,range(count)))
            assert a.stats()["commits"]==count
            first=threading.Event()
            def correct(i):
                receipt=clients[(i+1)%2].write(f"Synthetic optical probe {i} replacement alloy tin",topic=f"probe-{i}",replaces=[originals[i]["id"]],request_id=f"correction-{i}")
                if i==0:first.set()
                time.sleep(.015)
                return receipt
            def all_correct():
                # Sequential correction stream (other readers can overlap)
                return [correct(i) for i in range(count)]
            with ThreadPoolExecutor(max_workers=1) as worker:
                future=worker.submit(all_correct)
                assert first.wait(10)
                for k in range(3):
                    snap=root/f"snapshot-{k}.db"
                    before=a.stats()["commits"]
                    cli("db-backup",snap,"--db",db)
                    after=a.stats()["commits"]
                    ids,keys,commits=snapstats(snap)
                    assert before<=commits<=after,(before,commits,after)
                    assert len(keys)==commits==len(ids)
                    assert not any(Path(str(snap)+suffix).exists() for suffix in ("-wal","-shm","-journal"))
                    rows.append((k,snap,ids,keys,commits,before,after))
                new=future.result()
            assert a.stats()["commits"]==2*count
        results=[]
        for k,snap,ids,keys,commits,before,after in rows:
            target=root/f"restored-{k}.db"
            cli("db-restore",snap,"--db",target)
            snapshot_hash=snap.read_bytes()
            assert snapstats(target)==(ids,keys,commits)
            cli("db-restore",snap,"--db",target,expect=False)
            assert snap.read_bytes()==snapshot_hash
            assert snapstats(target)==(ids,keys,commits)
            with demo.server(root,target,f"restored-{k}") as reader:
                def verify(i):
                    expected=new[i] if f"correction-{i}" in keys else originals[i]
                    assert expected["id"] in ids
                    query=f"synthetic optical probe {i}"
                    current=reader.search(query,topic=f"probe-{i}")["ranked"]
                    assert [r["id"] for r in current]==[expected["id"]]
                    if expected is new[i]:
                        effective=datetime.fromisoformat(new[i]["valid_from"].replace("Z","+00:00"))
                        historic=reader.search(query,topic=f"probe-{i}",as_of=(effective-timedelta(milliseconds=1)).isoformat())["ranked"]
                        assert [r["id"] for r in historic]==[originals[i]["id"]]
                        returned=reader.write(f"Synthetic optical probe {i} replacement alloy tin",topic=f"probe-{i}",replaces=[originals[i]["id"]],request_id=f"correction-{i}")
                        assert returned==new[i]
                with ThreadPoolExecutor(max_workers=8) as pool:
                    list(pool.map(verify,range(count)))
                assert reader.stats()["commits"]==commits
            results.append(dict(snapshot=k,before=before,snapshot_commits=commits,after=after,current_reads=count,historical_reads=commits-count,exact_replays=commits-count))
        return dict(seeds=count,corrections=count,source_commits=2*count,snapshots=results,quick_check="ok",foreign_key_check="empty",elapsed_s=round(time.monotonic()-t0,2))

if __name__=="__main__":
    print(json.dumps(run(),indent=2))
