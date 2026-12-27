"""Exercise the dependency-free SDK against fault-injected loopback HTTP.

The Node server tests cover the actual CortexDB API. They cannot deliberately
truncate or corrupt a response without modifying the server, so the fixture
below uses the real urllib HTTP transport with small synthetic responses.
"""

from __future__ import annotations

import json
import threading
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

from cortexdb import Client, CortexDBError, RateLimited


@contextmanager
def response_server(body, *, status=200, content_length=None, stall=False, headers=None):
    received = []
    release = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            received.append((self.path, json.loads(self.rfile.read(length))))
            self.respond()

        def do_GET(self):
            received.append((self.path, None))
            self.respond()

        def respond(self):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length",
                             str(len(body) if content_length is None else content_length))
            self.send_header("Connection", "close")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.flush()
            if stall:
                # A body read timeout, not merely an unreachable port.
                release.wait(timeout=5)
            else:
                self.wfile.write(body)

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01},
                                  daemon=True)
        thread.start()
        try:
            yield Client(f"http://127.0.0.1:{server.server_port}", timeout=0.5 if stall else 3), received
        finally:
            release.set()
            server.shutdown()
            thread.join(timeout=5)


class TestResponseIntegrity(unittest.TestCase):
    def assert_unknown_write(self, body, *, content_length=None, stall=False, reason):
        with response_server(body, content_length=content_length, stall=stall) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic fact")
            self.assertEqual(caught.exception.status, 0)
            self.assertIn(reason, caught.exception.message.lower())
            self.assertIn("outcome", caught.exception.message.lower())
            self.assertIn("unknown", caught.exception.message.lower())
            self.assertIn("verify", caught.exception.message.lower())
            # The server received the mutation. The SDK must not silently
            # return success or retry it when the acknowledgement is lost.
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0][0], "/v1/write")
            self.assertEqual(received[0][1]["content"], "synthetic fact")

    def test_empty_success_response_is_not_a_write_success(self):
        self.assert_unknown_write(b"", reason="empty")

    def test_non_utf8_success_response_has_typed_error(self):
        self.assert_unknown_write(b"\xff", reason="utf-8")

    def test_truncated_success_response_has_typed_error(self):
        self.assert_unknown_write(b'{"result":', content_length=100, reason="read")

    def test_body_timeout_has_typed_error(self):
        self.assert_unknown_write(b"", content_length=100, stall=True, reason="read")

    def test_malformed_json_response_has_typed_error(self):
        for body in (b'{"result":', b'{"result":NaN}'):
            with self.subTest(body=body):
                self.assert_unknown_write(body, reason="non-json")

    def test_non_object_success_response_has_typed_error(self):
        for body in (b"null", b"[]", b"true", b'"unexpected"'):
            with self.subTest(body=body):
                self.assert_unknown_write(body, reason="object")

    def test_http_error_status_survives_incomplete_body(self):
        with response_server(b'{"error":', status=400, content_length=100) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.search("synthetic")
            self.assertEqual(caught.exception.status, 400)
            self.assertIn("read", caught.exception.message.lower())
            self.assertEqual(len(received), 1)

    def test_rate_limit_headers_survive_incomplete_body(self):
        with response_server(b'{"error":', status=429, content_length=100,
                             headers={"Retry-After": "2", "X-RateLimit-Limit": "3"}) as (client, received):
            with self.assertRaises(RateLimited) as caught:
                client.write("synthetic")
            self.assertEqual(caught.exception.status, 429)
            self.assertEqual(caught.exception.retry_after_ms, 2000)
            self.assertEqual(caught.exception.limit, 3)
            self.assertIn("not executed", caught.exception.message)
            self.assertEqual(len(received), 1)

    def test_valid_json_response_and_existing_unwrapped_object_compatible(self):
        with response_server(b'{"result":{"id":"syn-1","created":true}}') as (client, received):
            self.assertEqual(client.write("synthetic"), {"id": "syn-1", "created": True})
            self.assertEqual(len(received), 1)
        with response_server(b'{"ranked":[]}') as (client, _):
            self.assertEqual(client.search("synthetic"), {"ranked": []})
        with response_server(b'{"ok":true}') as (client, _):
            self.assertEqual(client.health(), {"ok": True})
        # Do not reinterpret a legitimate value inside the server's envelope.
        with response_server(b'{"result":null}') as (client, _):
            self.assertIsNone(client.history("synthetic-id"))

    def test_malformed_response_does_not_echo_memory_content(self):
        with response_server(b'broken synthetic-secret-content') as (client, _):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic fact")
            self.assertNotIn("synthetic-secret-content", str(caught.exception))
            self.assertNotIn("synthetic fact", str(caught.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
