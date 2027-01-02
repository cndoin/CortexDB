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
    def test_client_rejects_invalid_server_configuration(self):
        for base_url in ("file:///tmp/example", "https://user:pass@localhost", "not a URL", "http://localhost?x=1", "http://localhost:0"):
            with self.subTest(base_url=base_url), self.assertRaises(ValueError):
                Client(base_url)
        for timeout in (0, -1, True, float("nan"), float("inf"), 10**100):
            with self.subTest(timeout=timeout), self.assertRaises(ValueError):
                Client(timeout=timeout)

    def test_non_finite_wire_input_never_sends_a_request(self):
        with response_server(b'{"result":{}}') as (client, received):
            with self.assertRaisesRegex(ValueError, "finite JSON; no request sent"):
                client.search("synthetic fact", top_k=float("nan"))
            self.assertEqual(received, [])

    def assert_unknown_write(self, body, *, content_length=None, stall=False, reason):
        with response_server(body, content_length=content_length, stall=stall) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic fact")
            self.assertEqual(caught.exception.status, 0)
            self.assertEqual(caught.exception.outcome, "unknown")
            self.assertEqual(caught.exception.recovery, "verify_outcome")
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

    def test_overflowed_json_number_is_not_a_write_receipt(self):
        # parse_constant only rejects literal NaN/Infinity; a valid JSON
        # exponent outside the finite float range also becomes infinity.
        for number in (b"1e309", b"-1e309"):
            with self.subTest(number=number):
                self.assert_unknown_write(
                    b'{"result":{"id":"synthetic","value":' + number + b'}}',
                    reason="non-finite")
        with response_server(b'{"result":{"value":1.25e-3}}') as (client, received):
            self.assertEqual(client.write("synthetic"), {"value": 0.00125})
            self.assertEqual(len(received), 1)

    def test_excessive_json_nesting_is_typed_and_preserves_known_http_status(self):
        # A bounded 20 KiB synthetic document is enough to hit CPython's
        # parser nesting guard. A runtime that can parse it need not reject it.
        depth = 10000
        nested = b"[" * depth + b"0" + b"]" * depth
        try:
            json.loads(nested)
        except RecursionError:
            pass
        else:
            self.skipTest("this runtime accepts the bounded nested document")
        self.assert_unknown_write(b'{"result":' + nested + b'}', reason="json")
        with response_server(b'{"nested":' + nested + b'}', status=400) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.search("synthetic")
            self.assertEqual(caught.exception.status, 400)
            self.assertEqual(len(received), 1)
        self.assert_rate_limit(b'{"nested":' + nested + b'}',
                               {"Retry-After":"2", "X-RateLimit-Limit":"3"}, 2000, 3)

    def test_non_object_success_response_has_typed_error(self):
        for body in (b"null", b"[]", b"true", b'"unexpected"'):
            with self.subTest(body=body):
                self.assert_unknown_write(body, reason="object")

    def test_strict_conflict_is_distinct_from_unknown_outcome_and_never_retried(self):
        message = "strict_replaces predecessor: predecessor already invalidated"
        with response_server(json.dumps({"error": message}).encode(), status=409) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic correction", replaces=["predecessor"],
                             request_id="correction", strict_replaces=True)
            self.assertEqual(caught.exception.status, 409)
            self.assertEqual(caught.exception.message, message)
            self.assertEqual(len(received), 1)
            self.assertTrue(received[0][1]["strict_replaces"])

    def test_versioned_rejection_metadata_is_conservative(self):
        message = "strict_replaces predecessor: predecessor already invalidated"
        info = {"version": 1, "code": "strict_replacement_conflict",
                "outcome": "rejected", "recovery": "refresh_state"}
        cases = [
            (409, {"error": message, "error_info": info}, True),
            (409, {"error": message}, False),
            (500, {"error": message, "error_info": info}, False),
            (409, {"error": message, "error_info": {**info, "version": True}}, False),
            (409, {"error": message, "error_info": {**info, "version": 2}}, False),
            (409, {"error": message, "error_info": {**info, "code": "candidate_decision_conflict"}}, False),
            (409, {"error": message, "error_info": {**info, "recovery": "bounded_backoff"}}, False),
            (409, {"error": message, "error_info": {**info, "outcome": "unknown"}}, False),
        ]
        for status, payload, known in cases:
            with self.subTest(status=status, payload=payload), response_server(json.dumps(payload).encode(), status=status) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    client.write("synthetic correction", replaces=["predecessor"], request_id="once", strict_replaces=True)
                error = caught.exception
                self.assertEqual(error.status, status)
                self.assertEqual(error.message, message)
                self.assertEqual(error.code, info["code"] if known else None)
                self.assertEqual(error.outcome, "rejected" if known else "unknown")
                self.assertEqual(error.recovery, "refresh_state" if known else "verify_outcome")
                self.assertEqual(len(received), 1)

    def test_wrong_operation_or_truncated_error_never_proves_rejection(self):
        info = {"version": 1, "code": "strict_replacement_conflict", "outcome": "rejected", "recovery": "refresh_state"}
        response = json.dumps({"error": "synthetic conflict", "error_info": info}).encode()
        for truncated in (False, True):
            with response_server(response, status=409, content_length=len(response)+10 if truncated else None) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    if truncated:
                        client.write("synthetic correction", replaces=["old"], strict_replaces=True)
                    else:
                        client.search("synthetic")
                self.assertEqual(caught.exception.outcome, "unknown")
                self.assertEqual(len(received), 1)

    def test_non_json_or_duplicate_error_metadata_is_not_proof(self):
        info = {"version": 1, "code": "strict_replacement_conflict", "outcome": "rejected", "recovery": "refresh_state"}
        raw = json.dumps({"error": "synthetic conflict", "error_info": info}).encode()
        for body in (raw[:-1] + b',"extra":NaN}', raw[:-1] + b',"error":"duplicate"}',
                     raw.replace(b"synthetic conflict", b"synthetic \xff conflict")):
            with response_server(body, status=409) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    client.write("synthetic correction", replaces=["old"], strict_replaces=True)
                self.assertEqual(caught.exception.outcome, "unknown")
                self.assertEqual(len(received), 1)

    def test_database_busy_on_search_does_not_prove_rejection(self):
        body = {"error": "busy", "error_info": {"version": 1, "code": "database_busy",
                "outcome": "rejected", "recovery": "bounded_backoff"}}
        with response_server(json.dumps(body).encode(), status=503) as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.search("synthetic")
            self.assertEqual(caught.exception.outcome, "unknown")
            self.assertEqual(caught.exception.recovery, "verify_outcome")
            self.assertEqual(len(received), 1)

    def test_generic_503_and_rate_limit_vs_known_admission_rejection(self):
        for status, code, include, known in ((503, "request_queue_full", True, True),
                                               (503, "request_queue_full", False, False),
                                               (503, "database_busy", True, True),
                                               (500, "database_busy", True, False),
                                               (503, "database_busy", False, False),
                                               (429, "rate_limited", True, True),
                                               (429, "rate_limited", False, False)):
            info = {"version": 1, "code": code, "outcome": "rejected", "recovery": "bounded_backoff"}
            response = {"error": "synthetic rejection"}
            if include:
                response["error_info"] = info
            with self.subTest(code=code, include=include), response_server(json.dumps(response).encode(), status=status) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    client.write("synthetic")
                self.assertEqual(caught.exception.outcome, "rejected" if known else "unknown")
                self.assertEqual(caught.exception.recovery, "bounded_backoff" if known else "verify_outcome")
                self.assertEqual(isinstance(caught.exception, RateLimited), status == 429)
                self.assertEqual(len(received), 1)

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

    def assert_rate_limit(self, body, headers, retry_after_ms, limit, *, unknown=False):
        with response_server(body, status=429, headers=headers) as (client, received):
            with self.assertRaises(RateLimited) as caught:
                client.write("synthetic")
            self.assertEqual(caught.exception.status, 429)
            self.assertEqual(caught.exception.retry_after_ms, retry_after_ms)
            self.assertEqual(caught.exception.limit, limit)
            if unknown:
                self.assertIn("unknown", caught.exception.message.lower())
                self.assertNotIn("retry after 0 ms", caught.exception.message.lower())
            self.assertEqual(len(received), 1)

    def test_invalid_rate_limit_body_numbers_fall_back_independently(self):
        for value in (b"NaN", b"Infinity", b"1e309", b"-1", b"true",
                      b"0.5", b"9007199254740992", b'"3"', b"null"):
            with self.subTest(value=value):
                self.assert_rate_limit(
                    b'{"error":"limited","retry_after_ms":' + value + b',"limit":' + value + b'}',
                    {"Retry-After": "2", "X-RateLimit-Limit": "5"}, 2000, 5)

    def test_invalid_rate_limit_headers_keep_typed_unknown_interval(self):
        for value in ("NaN", "Infinity", "-3", "0", "1.25", "1e9", "+3", "1_000",
                      "9" * 5000, "9007199254741", "not a number"):
            with self.subTest(value=value):
                self.assert_rate_limit(b'{"error":"limited"}',
                                       {"Retry-After": value, "X-RateLimit-Limit": "-5"},
                                       0, 0, unknown=True)

    def test_rate_limit_body_precedence_and_independent_header_fallback(self):
        self.assert_rate_limit(b'{"retry_after_ms":1500,"limit":2}',
                               {"Retry-After":"3","X-RateLimit-Limit":"8"}, 1500, 2)
        self.assert_rate_limit(b'{"retry_after_ms":1500.0,"limit":false}',
                               {"Retry-After":"3","X-RateLimit-Limit":"8"}, 1500, 8)
        self.assert_rate_limit(b'{"retry_after_ms":false,"limit":2}',
                               {"Retry-After":"003","X-RateLimit-Limit":"8"}, 3000, 2)

    def test_invalid_limit_header_does_not_discard_valid_retry(self):
        for value in ("NaN", "Infinity", "-3", "1.5", "+3", "1_000",
                      "9007199254740992", "9" * 5000):
            with self.subTest(value=value):
                self.assert_rate_limit(b'{"error":"limited"}',
                                       {"Retry-After":"2","X-RateLimit-Limit":value},
                                       2000, 0)

    def test_excessive_json_integer_does_not_obscure_http_status(self):
        self.assert_rate_limit(b'{"retry_after_ms":' + b"9" * 5000 + b'}',
                               {"Retry-After":"2","X-RateLimit-Limit":"3"}, 2000, 3)

    def test_http_date_is_not_interpreted_as_zero_wait(self):
        self.assert_rate_limit(b'{"error":"limited"}',
                               {"Retry-After":"Fri, 31 Dec 2099 23:59:59 GMT"},
                               0, 0, unknown=True)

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

    def test_keyed_write_requires_a_complete_typed_receipt(self):
        full = {"id": "synthetic-id", "content": "synthetic fact",
                "valid_from": "2026-01-01T00:00:00.000Z", "memory_type": "SEMANTIC",
                "superseded": [], "source": "AI_INFERRED",
                "commit": {"id": 4, "hash": "synthetic-hash"}}
        malformed = [None, [], {}, {"error": "synthetic refusal"}]
        for field in full:
            malformed.append({key: value for key, value in full.items() if key != field})
        malformed.extend([
            {**full, "id": ""},
            {**full, "content": False},
            {**full, "valid_from": "not an instant"},
            {**full, "valid_from": "2026-01-01"},
            {**full, "memory_type": []},
            {**full, "superseded": "not a list"},
            {**full, "superseded": [3]},
            {**full, "source": ["AI_INFERRED"]},
            *[{**full, "commit": {"id": value, "hash": "synthetic-hash"}}
              for value in (0, -1, True, 1.5, 9007199254740992, "4")],
            {**full, "commit": {"id": 4, "hash": ""}},
            {**full, "commit": []},
        ])
        for receipt in malformed:
            with self.subTest(receipt=receipt):
                with response_server(json.dumps({"result": receipt}).encode()) as (client, received):
                    with self.assertRaises(CortexDBError) as caught:
                        client.write("synthetic fact", request_id="fixture-key")
                    self.assertEqual(caught.exception.status, 0)
                    self.assertIn("outcome is unknown", caught.exception.message)
                    self.assertIn("receipt", caught.exception.message)
                    self.assertEqual(len(received), 1)
                    self.assertEqual(received[0][1]["request_id"], "fixture-key")
        # Even error-shaped unwrapped 200 responses are ambiguous, not receipts.
        with response_server(b'{"error":"synthetic refusal"}') as (client, received):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic fact", request_id="fixture-key")
            self.assertEqual(caught.exception.status, 0)
            self.assertEqual(len(received), 1)

    def test_duplicate_success_receipt_is_unknown_not_success(self):
        receipt = {"id": "new", "content": "Corrected fact",
                   "valid_from": "2026-12-27T12:00:00Z", "memory_type": "SEMANTIC",
                   "superseded": ["old"], "source": "AI_INFERRED",
                   "replacement_outcomes": [{"id": "old", "status": "superseded"}],
                   "commit": {"id": 4, "hash": "hash"}}
        raw = json.dumps({"result": receipt}, separators=(",", ":")).encode()
        cases = [
            raw.replace(b'"id":"new"', b'"id":"false-id","id":"new"'),
            raw.replace(b'"commit":{"id":4', b'"commit":{"id":7,"id":4'),
            raw.replace(b'"status":"superseded"',
                        b'"status":"historical_link","status":"superseded"'),
            raw.replace(b'"id":"new"', br'"\u0069d":"false-id","id":"new"'),
            b'{"result":null,' + raw[1:],
        ]
        for response in cases:
            with self.subTest(response=response), response_server(response) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    client.write("Corrected fact", replaces=["old"],
                                 request_id="synthetic-key", strict_replaces=True)
                self.assertEqual(caught.exception.status, 0)
                self.assertEqual(caught.exception.outcome, "unknown")
                self.assertEqual(caught.exception.recovery, "verify_outcome")
                self.assertEqual(len(received), 1)
                self.assertEqual(received[0][1]["request_id"], "synthetic-key")

    def test_keyed_write_accepts_complete_wrapped_and_unwrapped_receipts(self):
        receipt = {"id": "synthetic-id", "content": "synthetic fact",
                   "valid_from": "2026-01-01T00:00:00.123Z", "memory_type": "SEMANTIC",
                   "superseded": ["old-id"], "source": "AI_INFERRED",
                   "commit": {"id": 4, "hash": "synthetic-hash"}}
        for response in ({"result": receipt}, receipt):
            with self.subTest(response=response):
                with response_server(json.dumps(response).encode()) as (client, received):
                    self.assertEqual(client.write("synthetic fact", request_id="fixture-key"), receipt)
                    self.assertEqual(len(received), 1)
        # Preserve deliberate legacy no-key semantics.
        with response_server(b'{"result":null}') as (client, received):
            self.assertIsNone(client.write("synthetic fact"))
            self.assertEqual(len(received), 1)

    def test_strict_replacement_requires_matching_receipt(self):
        receipt = {"id":"new", "content":"Corrected fact", "valid_from":"2026-12-27T12:00:00Z",
                   "memory_type":"SEMANTIC", "superseded":["old"], "source":"AI_INFERRED",
                   "commit":{"id":4,"hash":"hash"}}
        for value in (receipt, {**receipt,"replacement_outcomes":[{"id":"old","status":"historical_link"}]},
                      {**receipt,"replacement_outcomes":[{"id":"other","status":"superseded"}]}):
            with response_server(json.dumps({"result":value}).encode()) as (client, received):
                with self.assertRaises(CortexDBError) as caught:
                    client.write("Corrected fact",replaces=["old"],strict_replaces=True)
                self.assertEqual(caught.exception.status,0)
                self.assertTrue(received[0][1]["strict_replaces"])
        valid={**receipt,"replacement_outcomes":[{"id":"old","status":"superseded"}]}
        with response_server(json.dumps({"result":valid}).encode()) as (client,received):
            with self.assertRaises(ValueError):
                client.write("Corrected fact",replaces=["old","old"],strict_replaces=True)
            self.assertEqual(len(received),0)
            self.assertEqual(client.write("Corrected fact",replaces=["old"],strict_replaces=True),valid)

    def test_malformed_response_does_not_echo_memory_content(self):
        with response_server(b'broken synthetic-secret-content') as (client, _):
            with self.assertRaises(CortexDBError) as caught:
                client.write("synthetic fact")
            self.assertNotIn("synthetic-secret-content", str(caught.exception))
            self.assertNotIn("synthetic fact", str(caught.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
