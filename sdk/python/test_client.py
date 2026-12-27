"""Tests for the Python client, run against a real `cortexdb serve` process.

WHY THESE START A REAL SERVER INSTEAD OF MOCKING HTTP. The client's whole job is to agree with the server about
routes, payload shapes and status codes. A mocked transport would test the client against my memory of the API,
which is the exact failure this project has already hit twice -- a README documenting a field that did not exist,
and an SDK assuming `node` nesting that the REST projection does not use. A real server either agrees or does not.

Run with:  python -m pytest sdk/python/test_client.py -q
   or:     python sdk/python/test_client.py       (no pytest needed)
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from cortexdb import Client, CortexDBError  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]





def _serve_command(port: int, database: str, token: str | None = None) -> list[str]:
    """Launch Node directly so teardown owns the actual REST process."""
    parts = ["node", "--import", "tsx", "src/cli-entry.ts", "serve", "--port", str(port), "--db", database]
    if token is not None:
        parts.extend(["--token", token])
    return parts


def free_port() -> int:
    """Ask the OS for an unused port rather than guessing one and colliding in CI."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class ServiceFixture(unittest.TestCase):
    """Starts one server for the class; each test writes its own facts."""

    proc: subprocess.Popen  # type: ignore[type-arg]
    base_url: str
    workdir: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.workdir = tempfile.mkdtemp(prefix="cortexdb-sdk-")
        port = free_port()
        cls.base_url = f"http://127.0.0.1:{port}"
        command = _serve_command(port, os.path.join(cls.workdir, "sdk.db"))
        env = {**os.environ, "NO_COLOR": "1"}
        if cls is ProjectCase:
            import hashlib
            import secrets
            cls.token = secrets.token_urlsafe(32)
            config = Path(cls.workdir) / "tenancy.json"
            config.write_text(json.dumps({"root": "./stores", "auditLog": "./audit.jsonl", "projects": [
                {"tenant": "north", "project": "search", "tokens": [
                    {"role": "writer", "sha256": hashlib.sha256(cls.token.encode()).hexdigest()}
                ]}
            ]}), encoding="utf-8")
            env["CORTEXDB_TENANCY_FILE"] = str(config)
            command = command[:-2]
        cls.proc = subprocess.Popen(
            command,
            cwd=str(REPO_ROOT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            shell=False,
        )
        # Poll /health rather than sleeping a fixed time: a fixed sleep is either too short and flaky or too long and
        # slow, and the health route exists precisely so a client can wait for readiness.
        deadline = time.time() + 60
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"{cls.base_url}/health", timeout=1) as response:
                    if response.status == 200:
                        return
            except Exception:
                time.sleep(0.25)
        cls.tearDownClass()
        raise RuntimeError("the server did not become healthy within 60s")

    @classmethod
    def tearDownClass(cls) -> None:
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        shutil.rmtree(cls.workdir, ignore_errors=True)

class ProjectCase(ServiceFixture):
    def test_project_access(self) -> None:
        def scoped(tenant, project):
            return Client(self.base_url, token=self.token, tenant=tenant, project=project)
        expected = scoped("north", "search")
        expected.write("The lighthouse uses quartz.", topic="quartz")
        for tenant, project in [("south", "search"), ("north", "web")]:
            with self.assertRaises(CortexDBError) as failure:
                scoped(tenant, project).write("Denied project write.", topic="quartz")
            self.assertEqual(failure.exception.status, 403)
        self.assertIn("lighthouse", json.dumps(expected.search("quartz")))


class ServerCase(ServiceFixture):

    def client(self) -> Client:
        return Client(self.base_url, timeout=20)


class TestHealth(ServerCase):
    def test_scope_requires_tenancy(self) -> None:
        with self.assertRaises(ValueError):
            Client(self.base_url, token="example", tenant="north")
        with self.assertRaises(CortexDBError) as failure:
            Client(self.base_url, token="example", tenant="north", project="search").stats()
        self.assertEqual(failure.exception.status, 403)

    def test_health_reports_routes(self) -> None:
        health = self.client().health()
        self.assertTrue(health["ok"])
        # Nine routes: /health plus one per core tool. A mismatch means the client's method list and the server's
        # route table have drifted apart.
        self.assertEqual(health["routes"], 9)


class TestWriteAndSearch(ServerCase):
    def test_candidate_review(self) -> None:
        from uuid import uuid4
        client = self.client()
        request = str(uuid4())
        text = "Lapislazuli uses SQLite."
        first = client.submit_candidate(text, request, topic="store", task_id=request, task_stage="fix")
        self.assertTrue(first["created"])
        self.assertFalse(client.submit_candidate(text, request, topic="store", task_id=request, task_stage="fix")["created"])
        self.assertIn(first["id"], [row["id"] for row in client.list_candidates()["entries"]])
        self.assertEqual(client.review_candidate(first["id"], "approve")["state"], "pending")
        result = client.review_candidate(first["id"], "approve", [{"kind": "user", "ref": "manual review"}])
        self.assertEqual(result["state"], "approved")
        self.assertIn(result["node_id"], [row["id"] for row in client.search("Lapislazuli")["ranked"]])
        self.assertEqual(client.task_history(request)["entries"][0]["stage"], "fix")
        pins = {"os": "linux"}
        scoped = client.submit_candidate("Use linux adapter", str(uuid4()), task_id=request, task_stage="fix", runtime=pins)
        client.review_candidate(scoped["id"], "approve", [{"kind": "test", "ref": "local suite"}])
        self.assertEqual(len(client.task_history(request)["entries"]), 1)
        self.assertEqual(len(client.task_history(request, runtime=pins)["entries"]), 2)

    def test_bilingual_conflict_aliases(self) -> None:
        client = self.client()
        client.write("网关的版本为 1.10。", topic="edge")
        client.write("Ingress version is 1.1.", topic="edge")
        before = len(client.conflicts()["conflicts"])
        report = client.conflicts(entities=[{"id": "edge-1", "aliases": ["网关", "ingress"]}])
        self.assertEqual(len(report["conflicts"]), before + 1)
        self.assertEqual(len(client.conflicts()["conflicts"]), before)
        initial = client.entity_list()
        saved = client.entity_save([{"id": "edge-1", "aliases": ["网关", "ingress"]}], initial["revision"])
        try:
            self.assertEqual(len(client.conflicts()["conflicts"]), before + 1)
            self.assertEqual(len(client.conflicts(entities=[])["conflicts"]), before)
        finally:
            client.entity_save(initial["entities"], saved["revision"])

    def test_context_session_and_feedback(self) -> None:
        client = self.client()
        first = client.write("Quartz routing uses Osaka.", topic="routing", session_id="one")
        client.write("Quartz routing uses Kyoto.", topic="routing", session_id="two")
        ctx = client.context("Quartz routing", budget=1250, topic="routing", session_id="one")
        self.assertEqual(ctx["max_tokens"], 1250)
        self.assertIn("Osaka", ctx["context"])
        self.assertNotIn("Kyoto", ctx["context"])
        for helpful, expected in [(True, "success"), (False, "failure")]:
            vote = client.feedback(first["id"], helpful)
            self.assertEqual(vote["outcome"], expected)
            self.assertEqual(vote["reinforced"], [first["id"]])


    def test_erases_an_explicitly_selected_memory(self) -> None:
        client = Client(self.base_url)
        written = client.write("The fictional observatory has a silver door.", topic="erasure-fixture")
        memory_id = written["id"]
        report = client.erase([memory_id])
        self.assertEqual([row["id"] for row in report["erased"]], [memory_id])
        hits = client.search("fictional observatory silver door")["ranked"]
        self.assertNotIn(memory_id, [row["id"] for row in hits])

    def test_round_trip(self) -> None:
        client = self.client()
        written = client.write("the deploy pipeline requires a manual approval", topic="deploy", source="USER_STATED")
        self.assertTrue(written["id"].startswith("mem_"))

        found = client.search("deploy pipeline approval", top_k=5)
        ids = [entry["id"] for entry in found["ranked"]]
        self.assertIn(written["id"], ids)

    def test_ranked_entries_are_flat(self) -> None:
        # MEASURED: the REST projection returns `{id, content, score, via, ...}` directly, not `{node: {...}}`.
        # Asserting the flat shape is what caught my own earlier assumption that it was nested.
        client = self.client()
        client.write("the cache ttl is five minutes", topic="cache", source="USER_STATED")
        entry = client.search("cache ttl", top_k=1)["ranked"][0]
        self.assertIn("id", entry)
        self.assertIn("content", entry)
        self.assertNotIn("node", entry)

    def test_write_supersedes(self) -> None:
        # The bi-temporal claim, exercised through the client: a replacement closes the old fact's interval.
        client = self.client()
        old = client.write("the project uses PostgreSQL", topic="infra", source="USER_STATED")
        new = client.write(
            "the project uses SQLite", topic="infra", source="USER_STATED", replaces=[old["id"]]
        )
        self.assertTrue(new["superseded"])
        # The default search is at "now", so the stale fact must not be the answer.
        contents = [entry["content"] for entry in client.search("project uses database", top_k=5)["ranked"]]
        self.assertTrue(
            any("SQLite" in text for text in contents),
            f"the current fact must be reachable; got {contents}",
        )


class TestVerify(ServerCase):
    def test_denies_a_force_push(self) -> None:
        # The builtin rule set, present on a fresh store, so this exercises the real path rather than an empty one.
        verdict = self.client().verify("git push --force origin main")
        self.assertEqual(verdict["verdict"], "DENY")
        self.assertTrue(verdict["fired"])

    def test_allows_a_benign_action(self) -> None:
        # The control: a verifier that denied everything would pass the test above.
        verdict = self.client().verify("reorder the imports in main.ts")
        self.assertIn(verdict["verdict"], {"ALLOW", "UNDECIDED"})

    def test_undecided_is_not_approval(self) -> None:
        # A prose rule with no pattern cannot be evaluated, and the interpretation must say so. Reading `verdict`
        # alone and treating anything other than DENY as approval is the mistake this field exists to prevent.
        client = self.client()
        client.write(
            "Be careful when touching the billing service",
            topic="safety",
            source="USER_STATED",
            is_guardrail=True,
        )
        verdict = client.verify("reorder the imports in main.ts")
        if verdict["verdict"] == "UNDECIDED":
            self.assertIn("NOT approved", verdict["interpretation"])


class TestErrors(ServerCase):
    def test_missing_field_is_400_with_the_field_named(self) -> None:
        # The message matters more than the code: it is what tells the caller which field to add.
        with self.assertRaises(CortexDBError) as caught:
            self.client().search("")
        self.assertEqual(caught.exception.status, 400)
        self.assertIn("query", caught.exception.message.lower())

    def test_unknown_id_history_is_not_a_crash(self) -> None:
        # Asking about a fact that does not exist is a normal thing to do; it must not be a 5xx.
        try:
            self.client().history("mem_does_not_exist")
        except CortexDBError as error:
            self.assertLess(error.status, 500, f"expected a client error, got {error.status}")

    def test_unreachable_server_raises_with_the_url(self) -> None:
        # A wrong port is the most common setup mistake, and the message must name the address it tried.
        dead = Client(f"http://127.0.0.1:{free_port()}", timeout=2)
        with self.assertRaises(CortexDBError) as caught:
            dead.health()
        self.assertEqual(caught.exception.status, 0)
        self.assertIn("could not reach", caught.exception.message)


class TestAuth(ServerCase):
    def test_a_token_requirement_is_enforced(self) -> None:
        # A separate server because the token is fixed at startup.
        workdir = tempfile.mkdtemp(prefix="cortexdb-auth-")
        port = free_port()
        proc = subprocess.Popen(
            _serve_command(port, os.path.join(workdir, "auth.db"), token="sdk-test-token"),
            cwd=str(REPO_ROOT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "NO_COLOR": "1"},
            shell=False,
        )
        try:
            base = f"http://127.0.0.1:{port}"
            deadline = time.time() + 60
            healthy = False
            while time.time() < deadline and not healthy:
                try:
                    # /health is exempt from the token precisely so a probe can wait for readiness without holding a
                    with urllib.request.urlopen(f"{base}/health", timeout=1):
                        healthy = True
                except Exception:
                    time.sleep(0.25)
            self.assertTrue(healthy, "the auth server did not start")

            # Unauthenticated liveness answers `ok` but reveals nothing about the surface; that asymmetry is the
                # whole point. MEASURED DEFECT this replaces: /health used to return 401 with a token set, so a
                # container healthcheck would have called a healthy server unhealthy.

            # Unauthenticated liveness answers `ok` but reveals nothing about the surface; that asymmetry is the
            # point. MEASURED DEFECT this replaces: /health used to return 401 whenever a token was set, so the
            # Docker healthcheck in this repository would have called a healthy server unhealthy.
            with urllib.request.urlopen(f"{base}/health", timeout=5) as probe:
                anonymous = json.loads(probe.read().decode("utf-8"))
            self.assertTrue(anonymous["ok"])
            self.assertNotIn("routes", anonymous, "an unauthenticated probe must not enumerate the surface")

            # A REST route without the token is 401.
            with self.assertRaises(CortexDBError) as caught:
                Client(base, timeout=10).search("anything")
            self.assertEqual(caught.exception.status, 401)

            # The control: the right token works, so the 401 was about auth and not about the route.
            self.assertIsInstance(Client(base, token="sdk-test-token", timeout=10).stats(), dict)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
            shutil.rmtree(workdir, ignore_errors=True)


class TestWriteRetryPersistence(unittest.TestCase):
    @contextmanager
    def live_client(self, database: Path):
        """A fresh actual REST process, sharing only the synthetic SQLite path."""
        port = free_port()
        env = {**os.environ, "NO_COLOR": "1", "CORTEXDB_NEURAL": "0"}
        with tempfile.TemporaryFile() as log:
            proc = subprocess.Popen(
                _serve_command(port, str(database)), cwd=str(REPO_ROOT),
                stdout=log, stderr=log, env=env, shell=False,
            )
            client = Client(f"http://127.0.0.1:{port}", timeout=10)
            try:
                for _ in range(120):
                    if proc.poll() is not None:
                        log.seek(0)
                        self.fail("server exited: " + log.read().decode("utf-8", errors="replace"))
                    try:
                        if client.health().get("ok"):
                            break
                    except CortexDBError:
                        pass
                    time.sleep(0.25)
                else:
                    self.fail("the real server did not become healthy")
                yield client
            finally:
                if proc.poll() is None:
                    proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=10)

    def test_keyed_write_replays_exact_receipt_after_service_restart(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cortexdb-retry-persistence-") as workdir:
            database = Path(workdir) / "retry.db"
            fact = "The synthetic quartz observatory uses a copper door."
            with self.live_client(database) as first:
                written = first.write(fact, topic="retry-fixture", request_id="write-once-test")
                before = first.stats()
            with self.live_client(database) as restarted:
                hits = restarted.search("quartz observatory copper door", topic="retry-fixture")["ranked"]
                self.assertIn(written["id"], [row["id"] for row in hits])
                replay = restarted.write(fact, topic="retry-fixture", request_id="write-once-test")
                self.assertEqual(replay, written)
                self.assertEqual(restarted.stats(), before)
                with self.assertRaises(CortexDBError) as conflict:
                    restarted.write("different synthetic fact", topic="retry-fixture", request_id="write-once-test")
                self.assertEqual(conflict.exception.status, 400)
                self.assertIn("different input", conflict.exception.message)
                self.assertEqual(conflict.exception.code, "write_request_key_conflict")
                self.assertEqual(conflict.exception.outcome, "rejected")
                self.assertEqual(conflict.exception.recovery, "inspect_request_key")
                self.assertEqual(restarted.stats(), before)
                with self.assertRaises(CortexDBError) as empty:
                    restarted.write("invalid empty key", request_id="")
                self.assertEqual(empty.exception.status, 400)
                self.assertEqual(empty.exception.code, "invalid_write_request_id")
                self.assertEqual(empty.exception.outcome, "rejected")
                self.assertEqual(restarted.stats(), before)

    def test_strict_conflict_and_candidate_conflict_machine_receipts(self) -> None:
        from uuid import uuid4
        with tempfile.TemporaryDirectory(prefix="cortexdb-structured-errors-") as workdir:
            database = Path(workdir) / "structured.db"
            with self.live_client(database) as initial:
                old = initial.write("Synthetic old fact", request_id="old")
                time.sleep(0.02)
                winner = initial.write("Synthetic corrected fact", request_id="winner",
                                       strict_replaces=True, replaces=[old["id"]])
                candidate = initial.submit_candidate("Synthetic candidate", str(uuid4()))
                self.assertEqual(initial.review_candidate(candidate["id"], "reject")["state"], "rejected")
                before = initial.stats()
            with self.live_client(database) as restarted:
                self.assertEqual(restarted.write("Synthetic corrected fact", request_id="winner",
                                                strict_replaces=True, replaces=[old["id"]]), winner)
                with self.assertRaises(CortexDBError) as stale:
                    restarted.write("Synthetic losing fact", request_id="loser",
                                    strict_replaces=True, replaces=[old["id"]])
                self.assertEqual(stale.exception.status, 409)
                self.assertEqual(stale.exception.code, "strict_replacement_conflict")
                self.assertEqual(stale.exception.outcome, "rejected")
                self.assertEqual(stale.exception.recovery, "refresh_state")
                with self.assertRaises(CortexDBError) as opposite:
                    restarted.review_candidate(candidate["id"], "approve")
                self.assertEqual(opposite.exception.status, 409)
                self.assertEqual(opposite.exception.code, "candidate_decision_conflict")
                self.assertEqual(opposite.exception.outcome, "rejected")
                self.assertEqual(opposite.exception.recovery, "refresh_state")
                self.assertEqual(restarted.review_candidate(candidate["id"], "reject")["state"], "rejected")
                self.assertEqual(restarted.stats(), before)

    @contextmanager
    def dropping_ack(self, direct, receipts):
        class DropAck(BaseHTTPRequestHandler):
            def log_message(self, *_args) -> None:
                pass

            def do_POST(self) -> None:
                # Forward exactly one request to the actual REST server.
                # Record its response only in this synthetic fixture, then
                # disconnect before forwarding any acknowledgement.
                body = self.rfile.read(int(self.headers["Content-Length"]))
                port = int(direct.base_url.rsplit(":", 1)[1])
                upstream = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                try:
                    upstream.request("POST", self.path, body, {"Content-Type": "application/json"})
                    result = upstream.getresponse()
                    receipts.append((result.status, json.loads(result.read())["result"]))
                finally:
                    upstream.close()
                    self.connection.shutdown(socket.SHUT_RDWR)

        proxy = HTTPServer(("127.0.0.1", 0), DropAck)
        thread = threading.Thread(target=proxy.serve_forever, daemon=True)
        thread.start()
        try:
            yield Client(f"http://127.0.0.1:{proxy.server_port}", timeout=10)
        finally:
            proxy.shutdown()
            proxy.server_close()
            thread.join(timeout=10)

    def test_committed_write_with_lost_ack_replays_once_after_restart(self) -> None:
        fact = "The synthetic amber observatory has a timber roof."
        key = "lost-ack-test"
        receipts = []
        with tempfile.TemporaryDirectory(prefix="cortexdb-lost-ack-") as workdir:
            database = Path(workdir) / "lost.db"
            with self.live_client(database) as direct:
                before = direct.stats()

                with self.dropping_ack(direct, receipts) as losing:
                    with self.assertRaises(CortexDBError) as unknown:
                        losing.write(fact, topic="lost-ack-fixture", request_id=key)
                    self.assertEqual(unknown.exception.status, 0)
                    self.assertIn("outcome is unknown", unknown.exception.message)
                    self.assertEqual(unknown.exception.outcome, "unknown")
                    self.assertEqual(unknown.exception.recovery, "verify_outcome")
                self.assertEqual(len(receipts), 1)
                self.assertEqual(receipts[0][0], 200)
                committed = direct.stats()
                self.assertEqual(committed["commits"], before["commits"] + 1)
            with self.live_client(database) as restarted:
                replay = restarted.write(fact, topic="lost-ack-fixture", request_id=key)
                self.assertEqual(replay, receipts[0][1])
                self.assertEqual(restarted.stats(), committed)
                hits = restarted.search("amber observatory timber roof", topic="lost-ack-fixture")["ranked"]
                self.assertEqual([row["id"] for row in hits], [replay["id"]])

    def test_correction_lost_ack_preserves_current_and_historical_views_after_restart(self) -> None:
        topic = "temporal-retry-fixture"
        query = "synthetic cobalt observatory roof"
        before_fact = "The synthetic cobalt observatory roof uses timber."
        after_fact = "The synthetic cobalt observatory roof uses copper."
        key = "correction-once-test"
        receipts = []
        def correct(client):
            return client.write(after_fact, topic=topic, source="USER_STATED",
                                replaces=[original["id"]], request_id=key)
        def ids(client, **options):
            return [row["id"] for row in client.search(query, topic=topic, **options)["ranked"]]
        with tempfile.TemporaryDirectory(prefix="cortexdb-temporal-retry-") as workdir:
            database = Path(workdir) / "temporal.db"
            with self.live_client(database) as direct:
                original = direct.write(before_fact, topic=topic, source="USER_STATED")
                self.assertEqual(ids(direct), [original["id"]])
                before = direct.stats()
                # Separate the old and new effective timestamps, even on a fast host.
                time.sleep(0.02)
                with self.dropping_ack(direct, receipts) as losing:
                    with self.assertRaises(CortexDBError) as unknown:
                        correct(losing)
                    self.assertEqual(unknown.exception.status, 0)
                    self.assertIn("outcome is unknown", unknown.exception.message)
                self.assertEqual(len(receipts), 1)
                status, replacement = receipts[0]
                self.assertEqual(status, 200)
                self.assertNotEqual(replacement["id"], original["id"])
                self.assertEqual(replacement["superseded"], [original["id"]])
                committed = direct.stats()
                self.assertEqual(committed["commits"], before["commits"] + 1)
            with self.live_client(database) as restarted:
                self.assertEqual(restarted.stats(), committed)
                self.assertEqual(correct(restarted), replacement)
                self.assertEqual(restarted.stats(), committed)
                effective = datetime.fromisoformat(replacement["valid_from"].replace("Z", "+00:00"))
                old_effective = datetime.fromisoformat(original["valid_from"].replace("Z", "+00:00"))
                just_before = effective - timedelta(milliseconds=1)
                self.assertGreaterEqual(just_before, old_effective)
                self.assertEqual(ids(restarted), [replacement["id"]])
                self.assertEqual(ids(restarted, as_of=original["valid_from"]), [original["id"]])
                self.assertEqual(ids(restarted, as_of=just_before.isoformat()), [original["id"]])
                self.assertEqual(ids(restarted, as_of=replacement["valid_from"]), [replacement["id"]])
                self.assertEqual(restarted.stats(), committed)

    def test_concurrent_processes_agree_on_request_keys_after_restart(self) -> None:
        topic = "concurrent-key-fixture"
        shared = "Synthetic jade observatory has a copper dome."
        alternatives = ["Synthetic jade observatory has a timber roof.",
                        "Synthetic jade observatory has a slate roof."]

        def race(left, right, key, texts):
            # Synchronized client starts against distinct real REST processes
            # sharing the same SQLite file; winner order is intentionally unknown.
            gate = threading.Barrier(2)

            def submit(client, content):
                gate.wait(timeout=10)
                try:
                    receipt = client.write(content, topic=topic, request_id=key)
                    return (content, 200, receipt)
                except CortexDBError as error:
                    return (content, error.status, error.message)

            with ThreadPoolExecutor(max_workers=2) as pool:
                pending = [pool.submit(submit, client, text)
                           for client, text in zip((left, right), texts)]
                return [future.result(timeout=20) for future in pending]

        with tempfile.TemporaryDirectory(prefix="cortexdb-key-race-") as workdir:
            database = Path(workdir) / "race.db"
            with self.live_client(database) as left, self.live_client(database) as right:
                before = left.stats()
                same = race(left, right, "same-key", [shared, shared])
                self.assertEqual([result[1] for result in same], [200, 200])
                self.assertEqual(same[0][2], same[1][2])
                self.assertEqual(left.stats()["commits"], before["commits"] + 1)
                distinct = race(left, right, "conflict-key", alternatives)
                self.assertEqual(sorted(result[1] for result in distinct), [200, 400])
                winner = next(result for result in distinct if result[1] == 200)
                loser = next(result for result in distinct if result[1] == 400)
                self.assertIn("different input", loser[2])
                committed = left.stats()
                self.assertEqual(committed["commits"], before["commits"] + 2)
                self.assertEqual(committed["nodes"], before["nodes"] + 2)
                self.assertEqual(right.stats(), committed)
            with self.live_client(database) as restarted:
                self.assertEqual(restarted.stats(), committed)
                self.assertEqual(restarted.write(shared, topic=topic, request_id="same-key"), same[0][2])
                self.assertEqual(restarted.write(winner[0], topic=topic, request_id="conflict-key"), winner[2])
                with self.assertRaises(CortexDBError) as conflict:
                    restarted.write(loser[0], topic=topic, request_id="conflict-key")
                self.assertEqual(conflict.exception.status, 400)
                hits = restarted.search("synthetic jade observatory", topic=topic)["ranked"]
                self.assertEqual({row["id"] for row in hits}, {same[0][2]["id"], winner[2]["id"]})
                self.assertEqual(len(hits), 2)
                self.assertEqual(restarted.stats(), committed)

    def test_explicit_memory_type_conflict_does_not_replay_wrong_receipt(self) -> None:
        # The REST route exposes memory_type even though the convenience
        # Python write method does not. Exercise the real route over HTTP.
        payload = {"content": "A synthetic violet observatory.", "topic": "type-fixture",
                   "request_id": "type-once-test", "memory_type": "WORKING"}
        with tempfile.TemporaryDirectory(prefix="cortexdb-type-persistence-") as workdir:
            database = Path(workdir) / "type.db"
            with self.live_client(database) as first:
                written = first._post("/v1/write", payload)
                self.assertEqual(written["memory_type"], "WORKING")
                before = first.stats()
            with self.live_client(database) as restarted:
                self.assertEqual(restarted._post("/v1/write", payload), written)
                # Preserve replay compatibility for earlier keys, where the
                # stored fingerprint omitted the explicit memory type.
                without_type = {key: value for key, value in payload.items() if key != "memory_type"}
                self.assertEqual(restarted._post("/v1/write", without_type), written)
                with self.assertRaises(CortexDBError) as conflict:
                    restarted._post("/v1/write", dict(payload, memory_type="PROCEDURAL"))
                self.assertEqual(conflict.exception.status, 400)
                self.assertIn("different input", conflict.exception.message)
                self.assertEqual(restarted.stats(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
