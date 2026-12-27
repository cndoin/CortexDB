#!/usr/bin/env python3
"""Disposable two-project Python SDK scope/review/live-revocation probe.

This script creates ephemeral test credentials in RAM and a local temporary
tenancy config with digests; it never prints tokens or connects off-machine.
"""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import hashlib,json,os,re,secrets,subprocess,sys,tempfile,time,uuid

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"sdk"/"python"))
from cortexdb import Client,CortexDBError
CLI=ROOT/"dist"/"cli.js"

@contextmanager
def server(root,config,label):
    env={k:v for k,v in os.environ.items() if not k.startswith("CORTEXDB_")}
    env.update(HOME=str(root),USERPROFILE=str(root),CORTEXDB_TENANCY_FILE=str(config),CORTEXDB_NEURAL="0")
    log=root/(label+".log")
    with log.open("wb") as out:
        proc=subprocess.Popen(["node",str(CLI),"serve","--host","127.0.0.1","--port","0"],cwd=root,env=env,stdout=out,stderr=subprocess.STDOUT)
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                if proc.poll() is not None:raise RuntimeError("Service stopped")
                match=re.search(r"http://127\.0\.0\.1:\d+",log.read_text())
                if match:
                    base=match.group(0)
                    if Client(base,timeout=3).health()["ok"]:
                        yield base
                        return
                time.sleep(.025)
            raise RuntimeError("Service did not become healthy")
        finally:
            if proc.poll() is None:proc.terminate()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill();proc.wait(timeout=10)

def credential(role):
    token=secrets.token_urlsafe(32)
    return token,{"role":role,"sha256":hashlib.sha256(token.encode()).hexdigest()}

def run():
    os.environ["NO_PROXY"]=os.environ["no_proxy"]="127.0.0.1,localhost"
    t0=time.monotonic()
    n=16
    with tempfile.TemporaryDirectory(prefix="cortex-scoped-review-") as tmp:
        root=Path(tmp);config=root/"tenancy.json"
        tenants=("synthetic-a","synthetic-b")
        roles=("reader","writer","admin")
        tokens={(tenant,role):credential(role) for tenant in tenants for role in roles}
        def settings():
            return {"root":"stores","auditLog":"audit.jsonl","projects":[{"tenant":tenant,"project":"review","requireReview":True,"tokens":[tokens[(tenant,role)][1] for role in roles]} for tenant in tenants]}
        def publish():
            temp=root/"tenancy-new.json"
            temp.write_text(json.dumps(settings()))
            os.replace(temp,config)
        publish()
        identifiers=[str(uuid.uuid4()) for _ in range(n)]
        rejected=0
        with server(root,config,"a") as a,server(root,config,"b") as b:
            bases=(a,b)
            def mkclient(tenant,role,serveridx):
                return Client(bases[serveridx],token=tokens[(tenant,role)][0],tenant=tenant,project="review",timeout=10)
            def denied(call,status):
                nonlocal rejected
                try:call()
                except CortexDBError as e:
                    assert e.status==status,(e.status,str(e))
                    rejected+=1
                else:raise AssertionError("operation should be denied")
            def write(i,tenant):
                content=f"Synthetic {tenant} research marker {i} tungsten"
                return mkclient(tenant,"writer",i%2).submit_candidate(content,identifiers[i],topic=f"marker-{i}")
            jobs=[(i,tenant) for i in range(n) for tenant in tenants]
            with ThreadPoolExecutor(max_workers=8) as pool:
                receipts=list(pool.map(lambda job:write(*job),jobs))
            candidates=dict(zip(jobs,receipts))
            for i,tenant in jobs:
                r=write(i,tenant)
                assert r["id"]==candidates[(i,tenant)]["id"]
                assert r["created"] is False
            for tenant in tenants:
                reader=mkclient(tenant,"reader",0);writer=mkclient(tenant,"writer",1)
                assert reader.stats()["commits"]==0
                denied(lambda:writer.write("Direct synthetic write refused in review mode"),403)
                denied(lambda:reader.write("Reader cannot write"),403)
                denied(lambda:writer.review_candidate(candidates[(0,tenant)]["id"],"approve",evidence=[{"kind":"test","ref":"fixture"}]),403)
            def approve(i,tenant):
                return mkclient(tenant,"admin",(i+1)%2).review_candidate(candidates[(i,tenant)]["id"],"approve",evidence=[{"kind":"test","ref":"synthetic-run"}])
            with ThreadPoolExecutor(max_workers=8) as pool:
                approved=dict(zip(jobs,pool.map(lambda j:approve(*j),jobs)))
            assert all(v["state"]=="approved" for v in approved.values())
            for i,tenant in jobs:
                other=tenants[1-tenants.index(tenant)]
                id=approved[(i,tenant)]["node_id"]
                query=f"synthetic {tenant} research marker {i}"
                for serveridx in (0,1):
                    current=mkclient(tenant,"reader",serveridx).search(query,topic=f"marker-{i}")["ranked"]
                    assert [r["id"] for r in current]==[id]
                    cross=mkclient(other,"reader",serveridx).search(query,topic=f"marker-{i}")["ranked"]
                    assert all(r["id"]!=id and tenant not in r["content"] for r in cross)
            for tenant in tenants:assert mkclient(tenant,"reader",0).stats()["commits"]==n
            # Rotate the writer credential without restarting either service.
            retired=[mkclient(tenants[0],"writer",i) for i in (0,1)]
            oldtoken=tokens[(tenants[0],"writer")][0]
            tokens[(tenants[0],"writer")]=credential("writer")
            publish()
            for client in retired:denied(client.stats,401)
            assert all(mkclient(tenants[0],"writer",i).stats()["commits"]==n for i in (0,1))
            mismatch=Client(a,token=tokens[(tenants[0],"writer")][0],tenant=tenants[1],project="review")
            denied(mismatch.stats,403)
            for i in (0,1):assert mkclient(tenants[1],"reader",i).stats()["commits"]==n
            audit=(root/"audit.jsonl").read_text()
            events=[json.loads(line) for line in audit.splitlines()]
            assert all(token not in audit and record["sha256"] not in audit for token,record in tokens.values())
            assert oldtoken not in audit and "research marker" not in audit
            assert sum(ev.get("operation")=="candidate_review" and ev.get("stage")=="returned" for ev in events)==2*n
            return dict(projects=2,unique_candidates=2*n,exact_duplicate_candidates=2*n,admin_approvals=2*n,current_reads=4*n,cross_project_isolation_reads=4*n,denied_requests=rejected,revoked_writer_processes=2,audit_events=len(events),project_commits=n,elapsed_s=round(time.monotonic()-t0,2))

if __name__=="__main__":
    print(json.dumps(run(),indent=2))
