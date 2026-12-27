#!/usr/bin/env python3
"""A self-contained, synthetic CortexDB correction and restart demo (no model or real database)."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "dist" / "cli.js"
sys.path.insert(0, str(ROOT / "sdk" / "python"))
from cortexdb import Client, CortexDBError  # noqa: E402


def require(condition: bool, description: str) -> None:
    if not condition:
        raise RuntimeError(description)


@contextmanager
def server(workdir: Path, database: Path, label: str):
    """Run the packaged CLI on an OS-assigned loopback port with an isolated home."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("CORTEXDB_")}
    home = workdir / "home"
    home.mkdir(exist_ok=True)
    token = secrets.token_urlsafe(24)
    env.update({"HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home),
                "LOCALAPPDATA": str(home), "XDG_CONFIG_HOME": str(home), "XDG_DATA_HOME": str(home),
                "CORTEXDB_NEURAL": "0", "CORTEXDB_HTTP_TOKEN": token, "NO_COLOR": "1"})
    log = workdir / (label + ".log")
    with log.open("wb") as output:
        proc = subprocess.Popen(
            ["node", str(CLI), "serve", "--host", "127.0.0.1", "--port", "0", "--db", str(database)],
            cwd=workdir, env=env, stdout=output, stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise RuntimeError(f"Local CortexDB stopped with exit {proc.returncode}")
                match = re.search(r"http://127\.0\.0\.1:(\d+)", log.read_text(encoding="utf-8", errors="replace"))
                if match:
                    client = Client(match.group(0), token=token, timeout=3)
                    try:
                        healthy = bool(client.health().get("ok"))
                    except CortexDBError:
                        healthy = False
                    if healthy:
                        yield client
                        return
                time.sleep(0.05)
            raise RuntimeError("Local CortexDB did not report healthy within 30 seconds")
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=10)


def run_demo() -> dict:
    require(CLI.is_file(), "Build the CLI first: npm run build:cli")
    # Keep loopback calls local even when the caller uses a global proxy.
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost"
    query = "fictional lantern observatory roof"
    topic = "temporal-demo"
    before_text = "The fictional lantern observatory roof is timber."
    after_text = "The fictional lantern observatory roof is copper."
    with tempfile.TemporaryDirectory(prefix="cortexdb-temporal-demo-") as directory:
        root = Path(directory)
        db = root / "example.db"
        with server(root, db, "initial") as first:
            old = first.write(before_text, topic=topic, request_id="demo-old")
            before = first.stats()["commits"]
            require([row["id"] for row in first.search(query, topic=topic)["ranked"]] == [old["id"]],
                    "The original fact was not the only current result")
            time.sleep(0.02)  # Separate the two effective timestamps.
            def correction(client: Client) -> dict:
                return client.write(after_text, topic=topic,
                                    replaces=[old["id"]], request_id="demo-correction")
            new = correction(first)
            require(old["source"] == new["source"] == "AI_INFERRED", "Remote writes must not self-elevate trust")
            committed = first.stats()
            require(committed["commits"] == before + 1, "Correction should add exactly one commit")
            require(new["superseded"] == [old["id"]], "Correction did not supersede precisely the original fact")
        with server(root, db, "restarted") as restarted:
            require(correction(restarted) == new, "Same request key did not replay its original receipt")
            require(restarted.stats() == committed, "Replaying the correction changed database statistics")
            effective = datetime.fromisoformat(new["valid_from"].replace("Z", "+00:00"))
            previous = effective - timedelta(milliseconds=1)
            times = [("Current", {}, new), ("Before correction", {"as_of": previous.isoformat()}, old),
                     ("At correction", {"as_of": new["valid_from"]}, new)]
            views = []
            for name, options, expected in times:
                rows = restarted.search(query, topic=topic, **options)["ranked"]
                require([row["id"] for row in rows] == [expected["id"]], f"Unexpected result: {name}")
                views.append({"view": name, "content": rows[0]["content"], "id": rows[0]["id"]})
            return {"synthetic": True, "embedding": "sparse (neural disabled)", "service_restart": True,
                    "exact_receipt_replayed": True, "recorded_source": new["source"], "correction_commits_added": 1,
                    "retry_commits_added": 0, "views": views}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="Emit the verified results as JSON")
    options = parser.parse_args()
    result = run_demo()
    if options.json:
        print(json.dumps(result, indent=2))
        return
    print("CortexDB | Synthetic temporal recovery demo")
    for view in result["views"]:
        print(f"{view['view']:20} {view['content']}")
    print("Correction commits: +1 | Same-key retry after restart: +0 | Exact receipt: yes")
    print("PASS: both temporal views verified; temporary database removed.")


if __name__ == "__main__":
    main()
