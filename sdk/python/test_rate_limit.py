"""A 429 is a wait, not a failure.

WHY THIS TEST EXISTS AT ALL. The server gained rate limiting in the round before this one, and the Python SDK was
written before that -- so a caller that hit the limit got a `CortexDBError(429)`. That is not wrong, exactly; the
request really was refused. But every other status the SDK distinguishes means "fix something": a 400 means the field,
401 means the token, 404 means the route. A 429 means "wait", and an agent that treats waits as failures disables the
protection it was given, or worse, a retry loop turns one refusal into a flood.

THE DISTINCTION THE SDK HAS TO PRESERVE: `CortexDBError` for a request that must change, `RateLimited` for a request
that was fine and can be repeated. A caller that cannot tell them apart will retry the first forever.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
import urllib.error
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cortexdb import Client, CortexDBError, RateLimited  # noqa: E402


def _http_error(status: int, body: dict, headers: dict | None = None) -> urllib.error.HTTPError:
    """An HTTPError shaped like the real one, without needing a server."""
    payload = json.dumps(body).encode("utf-8")
    return urllib.error.HTTPError(
        url="http://127.0.0.1:7399/v1/search",
        code=status,
        msg=str(status),
        hdrs={k.lower(): v for k, v in (headers or {}).items()},  # type: ignore[arg-type]
        fp=None,  # read() is patched below
    )


class TestRateLimited(unittest.TestCase):
    def setUp(self) -> None:
        self.client = Client("http://127.0.0.1:7399", token="t0k", timeout=5)

    def test_429_raises_a_distinct_type_with_the_interval(self):
        """The whole point: a caller must be able to tell "wait" from "fix"."""
        error = _http_error(
            429,
            {
                "error": "rate limited",
                "limit": 2,
                "retry_after_ms": 1500,
                "interpretation": "the request was not executed",
            },
            {"retry-after": "2", "x-ratelimit-limit": "2"},
        )
        # HTTPError.read() is what the client calls to get the body.
        error.read = lambda: json.dumps({  # type: ignore[method-assign]
            "error": "rate limited",
            "limit": 2,
            "retry_after_ms": 1500,
        }).encode("utf-8")

        with mock.patch("urllib.request.OpenerDirector.open", side_effect=error):
            with self.assertRaises(RateLimited) as caught:
                self.client.search("anything")

        limited = caught.exception
        self.assertEqual(limited.status, 429)
        self.assertEqual(limited.retry_after_ms, 1500)
        self.assertEqual(limited.limit, 2)
        # It is still a CortexDBError, so an existing `except CortexDBError` keeps working.
        self.assertIsInstance(limited, CortexDBError)

    def test_429_states_that_the_request_was_not_executed(self):
        """A caller must not have to guess whether a refused WRITE landed."""
        error = _http_error(429, {"error": "rate limited", "retry_after_ms": 500, "limit": 1})
        error.read = lambda: json.dumps({"error": "rate limited", "retry_after_ms": 500, "limit": 1}).encode()  # type: ignore[method-assign]

        with mock.patch("urllib.request.OpenerDirector.open", side_effect=error):
            with self.assertRaises(RateLimited) as caught:
                self.client.write("a fact", topic="test")

        self.assertIn("not executed", str(caught.exception).lower())

    def test_the_retry_after_header_is_used_when_the_body_omits_it(self):
        """Header and body are written by the same server but read by different clients; either alone must work."""
        error = _http_error(429, {"error": "rate limited"}, {"retry-after": "3"})
        error.read = lambda: json.dumps({"error": "rate limited"}).encode()  # type: ignore[method-assign]

        with mock.patch("urllib.request.OpenerDirector.open", side_effect=error):
            with self.assertRaises(RateLimited) as caught:
                self.client.search("anything")

        self.assertEqual(caught.exception.retry_after_ms, 3000, "3 seconds in the header becomes 3000 ms")

    def test_a_400_is_still_an_ordinary_error(self):
        """The control: a mistake must NOT become a retryable wait, or a caller would loop on a bad request."""
        error = _http_error(400, {"error": "query is required"})
        error.read = lambda: json.dumps({"error": "query is required"}).encode()  # type: ignore[method-assign]

        with mock.patch("urllib.request.OpenerDirector.open", side_effect=error):
            with self.assertRaises(CortexDBError) as caught:
                self.client.search("")

        self.assertNotIsInstance(caught.exception, RateLimited)
        self.assertEqual(caught.exception.status, 400)

    def test_a_503_is_still_an_ordinary_error(self):
        """A deadline is a server fault, not a client allowance -- retrying blindly would not help."""
        error = _http_error(503, {"error": "request timed out", "timeout_ms": 60})
        error.read = lambda: json.dumps({"error": "request timed out", "timeout_ms": 60}).encode()  # type: ignore[method-assign]

        with mock.patch("urllib.request.OpenerDirector.open", side_effect=error):
            with self.assertRaises(CortexDBError) as caught:
                self.client.search("anything")

        self.assertNotIsInstance(caught.exception, RateLimited)
        self.assertEqual(caught.exception.status, 503)


class TestRetryingAgainstARealServer(unittest.TestCase):
    """The same property with a real `cortexdb serve` that is actually limiting.

    A MOCKED 429 proves the client parses a body. It does not prove the client works against the server that emits one,
    and the two were written a round apart -- which is exactly how the gap being fixed here appeared.
    """

    @classmethod
    def setUpClass(cls) -> None:
        import subprocess
        import socket
        import tempfile
        import time

        cls.dir = tempfile.mkdtemp(prefix="cortexdb-sdk-429-")
        cls.db = os.path.join(cls.dir, "r.db")

        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            cls.port = probe.getsockname()[1]

        env = dict(os.environ)
        env["CORTEXDB_HTTP_RATE_LIMIT"] = "2"
        env["CORTEXDB_HTTP_RATE_WINDOW_MS"] = "60000"
        env["NO_COLOR"] = "1"

        cls.proc = subprocess.Popen(
            ["node", "--import", "tsx", "src/cli-entry.ts", "serve", "--port", str(cls.port), "--db", cls.db, "--token", "sdk429"],
            cwd=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            shell=False,
        )
        cls.base = f"http://127.0.0.1:{cls.port}"
        deadline = time.time() + 60
        while time.time() < deadline:
            try:
                cls.client = Client(cls.base, token="sdk429", timeout=10)
                if cls.client.health().get("ok"):
                    return
            except CortexDBError:
                pass
            time.sleep(0.5)
        raise AssertionError("the rate-limited server did not start")

    @classmethod
    def tearDownClass(cls) -> None:
        import shutil

        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=10)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_the_third_request_reports_a_wait_with_a_usable_interval(self):
        """Against the real limiter, configured at 2: the first two pass, the third says how long to wait."""
        client = Client(self.base, token="sdk429", timeout=10)
        # This test may not be the first to touch the server, so drain the allowance deterministically rather than
        # assuming a starting state: call until a RateLimited appears, at most a handful of times.
        limited = None
        for _ in range(6):
            try:
                client.search("anything at all")
            except RateLimited as error:
                limited = error
                break

        self.assertIsNotNone(limited, "the server is configured to limit and the client must see it")
        assert limited is not None
        self.assertEqual(limited.status, 429)
        self.assertGreater(limited.retry_after_ms, 0, "a wait must say how long")
        self.assertEqual(limited.limit, 2)
        self.assertEqual(limited.code, "rate_limited")
        self.assertEqual(limited.outcome, "rejected")
        self.assertEqual(limited.recovery, "bounded_backoff")


if __name__ == "__main__":
    unittest.main(verbosity=2)
