"""A dependency-free client for the CortexDB REST API.

WHY NO THIRD-PARTY DEPENDENCY. The point of a Python SDK is to let a Python agent use the engine. Requiring
`requests` or `httpx` to do that adds an install step and a version conflict for something the standard library
already does. `urllib.request` is not elegant, but it is always present, and a client that installs with
`pip install cortexdb` and nothing else is a client that will actually be used.

WHAT THIS IS NOT: a re-implementation of the engine. Every method maps to one route, the server does the work, and
the returned dicts are the server's own JSON. That is deliberate -- a client that reshaped responses would become a
second place where the semantics live, and the two would eventually disagree.

The seven methods correspond to the eight core tools. `memory_manage` is exposed as the specific operations it
supports rather than a raw escape hatch, because `op=` strings in a client API are how callers end up sending a
typo that the server interprets as something else.
"""

from __future__ import annotations

import http.client
import json
import math
import re
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from datetime import datetime
from typing import Any, Dict, List, Optional


class CortexDBError(Exception):
    """Raised when the server answers with an error or a usable response is not received.

    Status 0 denotes a transport or response-integrity error. It does not prove
    that a request (in particular a write) was never executed. Inspect outcome
    and recovery; neither a 4xx nor a 5xx alone proves non-execution.

    Known HTTP errors retain their status: a 400 means the request was wrong and the message
    says which field, a 401 means auth, a 404/405 means the route, a 409 means a current-state conflict (refresh before retry),
    and a 5xx means the server. Collapsing them into
    one exception would make a caller retry a request that will never succeed.
    """

    def __init__(self, status: int, message: str, *, error_info: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(f"{status}: {message}")
        self.status = status
        self.message = message
        self.error_info = error_info
        self.code = error_info["code"] if error_info is not None else None
        self.outcome = error_info["outcome"] if error_info is not None else "unknown"
        self.recovery = error_info["recovery"] if error_info is not None else "verify_outcome"


class RateLimited(CortexDBError):
    """The server refused this request because the client is over its allowance.

    THIS IS A SUBCLASS ON PURPOSE, so an existing `except CortexDBError` keeps working and neither old code nor old
    documentation becomes wrong. But it is a DISTINCT TYPE because the correct response is different: every other status
    means "change the request", and a 429 means "the request was fine, wait". A caller that cannot tell them apart will
    retry a bad field forever, or give up on a request that would have succeeded.

    The attributes help a caller back off: `retry_after_ms` and `limit`. Zero
    means no positive usable value was supplied; apply a bounded backoff policy
    instead of immediately retrying. CortexDB's own limiter refuses before
    execution, but a generic 429 alone cannot prove a write never ran.
    """

    def __init__(self, status: int, message: str, retry_after_ms: int = 0, limit: int = 0,
                 *, error_info: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(status, message, error_info=error_info)
        self.retry_after_ms = retry_after_ms
        self.limit = limit


# Keep this small allowlist synchronized with src/mcp/error-contract.ts and
# error-response.ts. No "safe retry" inference from a message or status alone.
_ERROR_CONTRACT = {
    "strict_replacement_conflict": (409, "refresh_state"),
    "candidate_decision_conflict": (409, "refresh_state"),
    "write_request_key_conflict": (400, "inspect_request_key"),
    "invalid_write_request_id": (400, "correct_input"),
    "request_queue_full": (503, "bounded_backoff"),
    "database_busy": (503, "bounded_backoff"),
    "rate_limited": (429, "bounded_backoff"),
}


def _rejection_info(parsed: Any, status: int, path: str,
                    request: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Decode a known version and code/status/recovery/operation combination."""
    if not isinstance(parsed, dict) or not isinstance(parsed.get("error"), str) or not parsed["error"].strip():
        return None
    info = parsed.get("error_info")
    if not isinstance(info, dict) or type(info.get("version")) is not int or info["version"] != 1:
        return None
    code = info.get("code")
    if not isinstance(code, str) or code not in _ERROR_CONTRACT:
        return None
    required_status, recovery = _ERROR_CONTRACT[code]
    if (status != required_status or info.get("outcome") != "rejected"
            or info.get("recovery") != recovery):
        return None
    request = request or {}
    if code == "database_busy" and path not in ("/v1/write", "/v1/link", "/v1/feedback"):
        if path != "/v1/manage" or request.get("op") not in (
                "entity_save", "archive", "rollback", "erase", "promote", "route_feedback",
                "candidate_submit", "candidate_review"):
            return None
    if code == "strict_replacement_conflict" and (path != "/v1/write" or request.get("strict_replaces") is not True):
        return None
    if code == "candidate_decision_conflict" and (path != "/v1/manage" or request.get("op") != "candidate_review"):
        return None
    if code == "write_request_key_conflict" and (path != "/v1/write" or not isinstance(request.get("request_id"), str)):
        return None
    if code == "invalid_write_request_id" and (path != "/v1/write" or "request_id" not in request):
        return None
    return {"version": 1, "code": code, "outcome": "rejected", "recovery": recovery}


def _unknown_outcome(message: str) -> CortexDBError:
    # Do not retry a mutation just because its acknowledgement could not be
    # read. The server might already have applied it.
    return CortexDBError(0, f"{message}. Request outcome is unknown; verify a write before retrying")


def _reject_json_constant(token: str) -> None:
    # Python accepts these non-standard values by default, unlike JSON.parse
    # on the CortexDB REST server.
    raise ValueError("non-JSON numeric constant")


def _unique_json_object(pairs) -> Dict[str, Any]:
    result: Dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON error key")
        result[key] = value
    return result


def _finite_json_float(token: str) -> float:
    # parse_constant rejects literal NaN/Infinity, but the ordinary JSON
    # token 1e309 also decodes as infinity in Python. The REST server's
    # JSON.stringify writer cannot emit such a non-finite number.
    value = float(token)
    if not math.isfinite(value):
        raise ValueError("non-finite JSON number")
    return value


# The REST server uses JavaScript numbers. Values beyond its exact integer
# range cannot be trusted as precise rate-limit metadata.
_MAX_RATE_INTEGER = (1 << 53) - 1


def _positive_rate_integer(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if not 0 < value <= _MAX_RATE_INTEGER or value % 1 != 0:
        return 0
    return int(value)


def _valid_keyed_write_receipt(receipt: Any) -> bool:
    # Keyed writes need an auditable original receipt for safe replay. Keep
    # unkeyed/other methods' legacy envelope behavior separate.
    if not isinstance(receipt, dict):
        return False
    commit = receipt.get("commit")
    superseded = receipt.get("superseded")
    timestamp = receipt.get("valid_from")
    if not (
        isinstance(receipt.get("id"), str) and receipt["id"]
        and isinstance(receipt.get("content"), str)
        and isinstance(timestamp, str)
        and isinstance(receipt.get("memory_type"), str) and receipt["memory_type"]
        and isinstance(superseded, list) and all(isinstance(id_, str) for id_ in superseded)
        and receipt.get("source") in ("USER_STATED", "AI_INFERRED")
        and isinstance(commit, dict) and _positive_rate_integer(commit.get("id")) > 0
        and isinstance(commit.get("hash"), str) and commit["hash"]
    ):
        return False
    try:
        # The server returns an absolute instant. Python versions before 3.11
        # need the explicit UTC offset instead of the trailing Z.
        normalized = timestamp[:-1] + "+00:00" if timestamp.endswith("Z") else timestamp
        return datetime.fromisoformat(normalized).tzinfo is not None
    except (ValueError, OverflowError):
        return False


def _rate_header_integer(value: Optional[str], multiplier: int = 1) -> int:
    # RFC 9110 section 10.2.3 defines delay-seconds as decimal digits.
    # CortexDB sends whole seconds; HTTP-date (also legal HTTP) is not
    # currently interpreted by this SDK.
    if not isinstance(value, str):
        return 0
    digits = value.strip()
    if not re.fullmatch(r"[0-9]+", digits):
        return 0
    # Strip leading zeros before int conversion and bound allocation, even
    # on Python versions that lack a decimal integer conversion limit.
    digits = digits.lstrip("0") or "0"
    if len(digits) > len(str(_MAX_RATE_INTEGER)):
        return 0
    return _positive_rate_integer(int(digits) * multiplier)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    """A client bound to one running `cortexdb serve` process.

    Args:
        base_url: Where the server listens, e.g. ``http://127.0.0.1:7399``.
        token: The bearer token, if the server requires one. A loopback server started without
            ``CORTEXDB_HTTP_TOKEN`` needs none.
        timeout: Per-request seconds. A memory query that takes longer than this is a bug, not a slow
            answer, so the default is deliberately short.
    """

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:7399",
        token: Optional[str] = None,
        timeout: float = 30.0,
        *,
        tenant: Optional[str] = None,
        project: Optional[str] = None,
    ) -> None:
        if not isinstance(base_url, str) or any(c.isspace() for c in base_url):
            raise ValueError("base_url must be an HTTP(S) server URL")
        try:
            parsed = urlsplit(base_url)
            valid = (parsed.scheme in ("http", "https") and bool(parsed.hostname)
                     and parsed.username is None and parsed.password is None
                     and not parsed.query and not parsed.fragment
                     and (parsed.port is None or parsed.port > 0))
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("base_url must be an HTTP(S) server URL without credentials, query or fragment")
        if (isinstance(timeout, bool) or not isinstance(timeout, (int, float))
                or not 0 < timeout <= 2_147_483):
            raise ValueError("timeout must be a positive finite number no greater than 2147483 seconds")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._scope = {}
        if tenant is not None or project is not None:
            if not (token and token.strip() and all(
                isinstance(value, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", value)
                for value in (tenant, project)
            )):
                raise ValueError("Project scope requires a bearer token and valid tenant and project IDs")
            self._scope = {"x-cortexdb-tenant": tenant, "x-cortexdb-project": project,
                           "x-cortexdb-require-scope": "1"}
        self._opener = urllib.request.build_opener(_NoRedirect)

    # ------------------------------------------------------------------ transport

    def _call(self, method: str, path: str, payload: Optional[Dict[str, Any]] = None) -> Any:
        # Invalid JSON payloads fail locally, before any ambiguous mutation.
        # Do not silently turn NaN/Infinity into a server-side invalid request.
        try:
            body = None if payload is None else json.dumps(payload, allow_nan=False).encode("utf-8")
        except (TypeError, ValueError, RecursionError):
            raise ValueError("request payload is not valid finite JSON; no request sent") from None
        request = urllib.request.Request(f"{self.base_url}{path}", data=body, method=method)
        for key, value in self._scope.items():
            request.add_header(key, value)
        if body is not None:
            request.add_header("content-type", "application/json")
        if self.token is not None:
            request.add_header("authorization", f"Bearer {self.token}")

        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                raw_bytes = response.read()
        except urllib.error.HTTPError as error:
            # The status is already known even if its error body is truncated.
            # Keep ordinary HTTP errors (and 429's headers) distinguishable.
            valid_encoding = True
            try:
                with error:
                    error_bytes = error.read()
                try:
                    raw = error_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    valid_encoding = False
                    raw = error_bytes.decode("utf-8", errors="replace")
            except (OSError, http.client.HTTPException):
                valid_encoding = False
                raw = "could not read the HTTP error response"
            try:
                parsed = json.loads(raw)
            except (ValueError, RecursionError):
                # Includes oversized integers and excessively nested JSON.
                # A response parser failure must not hide the HTTP status.
                parsed = None
            message = parsed.get("error", raw) if isinstance(parsed, dict) else raw
            info = None
            if valid_encoding and isinstance(parsed, dict) and "error_info" in parsed:
                try:
                    # Preserve legacy error text/rate fallbacks above, but do not
                    # trust malformed JSON as affirmative proof of rejection.
                    proof = json.loads(raw, parse_constant=_reject_json_constant,
                                       parse_float=_finite_json_float,
                                       object_pairs_hook=_unique_json_object)
                    info = _rejection_info(proof, error.code, path, payload)
                except (ValueError, RecursionError):
                    pass

            if error.code == 429:
                # TWO SOURCES FOR THE SAME NUMBER, either sufficient. The body carries `retry_after_ms` for a caller
                # that reads bodies; the header carries `Retry-After` in whole seconds for one that does not. Taking
                # whichever is present means a proxy that strips headers, or a body a caller does not parse, still
                # leaves the client able to back off.
                retry_after_ms = limit = 0
                if isinstance(parsed, dict):
                    retry_after_ms = _positive_rate_integer(parsed.get("retry_after_ms"))
                    limit = _positive_rate_integer(parsed.get("limit"))
                if retry_after_ms == 0:
                    header = error.headers.get("retry-after") if error.headers is not None else None
                    retry_after_ms = _rate_header_integer(header, multiplier=1000)
                if limit == 0:
                    header_limit = error.headers.get("x-ratelimit-limit") if error.headers is not None else None
                    limit = _rate_header_integer(header_limit)

                # The server's own limiter runs before the route; a proxy can
                # also return 429, so do not make an unconditional statement
                # about execution from status alone.
                wait = (f"retry after {retry_after_ms} ms" if retry_after_ms else
                        "retry interval unknown; apply bounded backoff, not an immediate retry")
                detail = f"{message}. If returned by CortexDB's own limiter, the request was not executed; {wait}."
                raise RateLimited(error.code, detail, retry_after_ms=retry_after_ms, limit=limit, error_info=info) from None

            raise CortexDBError(error.code, str(message), error_info=info) from None
        except urllib.error.URLError as error:
            raise _unknown_outcome(f"could not reach {self.base_url}: {error.reason}") from None
        except (OSError, http.client.HTTPException):
            # IncompleteRead, socket timeouts and connection resets may happen
            # after the server has already handled a write.
            raise _unknown_outcome("could not read a complete server response") from None

        if not raw_bytes:
            raise _unknown_outcome("server returned an empty JSON response")
        try:
            raw = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            raise _unknown_outcome("server returned invalid UTF-8") from None
        try:
            # A successful keyed receipt is also evidence of a write. Do not
            # let the decoder silently select the last duplicate field.
            parsed = json.loads(raw, parse_constant=_reject_json_constant,
                                parse_float=_finite_json_float,
                                object_pairs_hook=_unique_json_object)
        except RecursionError:
            raise _unknown_outcome("server JSON response exceeded parser nesting limit") from None
        except ValueError:
            # Avoid echoing a broken response that could contain memory content.
            raise _unknown_outcome("server returned non-JSON or a non-finite number") from None
        # REST uses 200 + {result: ...} and /health uses {ok: true, ...}.
        # A wrapped result (even null) or an older unwrapped object keeps its
        # existing behavior; a bare null, array or scalar is not a receipt.
        if not isinstance(parsed, dict):
            raise _unknown_outcome("server returned a non-object JSON response")
        return parsed

    def _post(self, path: str, payload: Dict[str, Any]) -> Any:
        body = self._call("POST", path, payload)
        # Every route wraps its result, so the envelope is unwrapped here once rather than at every call site.
        return body.get("result") if isinstance(body, dict) and "result" in body else body

    # ------------------------------------------------------------------ routes

    def health(self) -> Dict[str, Any]:
        """Liveness and build identity. Does not read the store, so it works during a migration."""
        return self._call("GET", "/health")

    def search(self, query: str, top_k: int = 10, **options: Any) -> Dict[str, Any]:
        """Ranked retrieval. Returns the server's trace, including `answerability`.

        Read `answerability` before trusting an empty result: it distinguishes "nothing matched" from "the
        question was not answerable from this store", which are different things to do next.
        """
        payload: Dict[str, Any] = {"query": query, "top_k": top_k}
        payload.update(options)
        return self._post("/v1/search", payload)

    def write(
        self,
        content: str,
        topic: str = "",
        source: str = "AI_INFERRED",
        replaces: Optional[List[str]] = None,
        is_guardrail: bool = False,
        session_id: str = "",
        *,
        request_id: Optional[str] = None,
        strict_replaces: bool = False,
    ) -> Dict[str, Any]:
        """Store a fact, optionally superseding others.

        `source` defaults to `AI_INFERRED` rather than `USER_STATED` on purpose: an agent writing through this
        client has not verified anything, and a fact that claims to be user-stated when it is not is exactly the
        confusion the authority field exists to prevent.

        `request_id` is the server idempotency key. Persist a unique key before
        a write and reuse it only for that exact write against the same database
        or project if the acknowledgement is ambiguous. No automatic retry.
        A malformed keyed-write receipt is a status-0 unknown outcome,
        not a definite refusal or success.
        """
        if not isinstance(strict_replaces, bool):
            raise ValueError("strict_replaces must be a boolean")
        if strict_replaces and (not replaces or not all(isinstance(x, str) and x.strip() for x in replaces)
                                or len(set(replaces)) != len(replaces)):
            raise ValueError("strict_replaces requires distinct nonempty replacement IDs")
        payload: Dict[str, Any] = {
            "content": content,
            "topic": topic,
            "source": source,
            "is_guardrail": is_guardrail,
            "session_id": session_id,
        }
        if request_id is not None:
            payload["request_id"] = request_id
        if replaces:
            payload["replaces"] = list(replaces)
        if strict_replaces:
            payload["strict_replaces"] = True
        receipt = self._post("/v1/write", payload)
        if (request_id is not None or strict_replaces) and not _valid_keyed_write_receipt(receipt):
            raise _unknown_outcome("server returned a malformed keyed write receipt")
        if strict_replaces:
            expected = [{"id": id_, "status": "superseded"} for id_ in replaces]
            if receipt.get("replacement_outcomes") != expected or receipt.get("superseded") != list(replaces):
                raise _unknown_outcome("strict replacement receipt not confirmed; verify server version and history")
        return receipt

    def context(self, task: str, budget: int = 2000, **options: Any) -> Dict[str, Any]:
        """Compile a task context under a token budget."""
        payload: Dict[str, Any] = {"query": task, "max_tokens": budget}
        payload.update(options)
        return self._post("/v1/context", payload)

    def submit_candidate(self, content: str, request_id: str, *, topic: Optional[str] = None,
                         provenance: Optional[str] = None, task_id: Optional[str] = None,
                         task_stage: Optional[str] = None, runtime: Optional[Dict[str, str]] = None,
                         evidence: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
        """Reuse the same request UUID for retries of this submission."""
        fields = {"topic": topic, "provenance": provenance, "evidence": evidence,
                  "task_id": task_id, "task_stage": task_stage, "runtime": runtime}
        return self._post("/v1/manage", {
            "op": "candidate_submit", "content": content, "request_id": request_id,
            **{key: value for key, value in fields.items() if value is not None},
        })

    def task_history(self, task_id: str, *, runtime: Optional[Dict[str, str]] = None, after_commit: int = 0, limit: int = 25) -> Dict[str, Any]:
        """Read current approved task observations in commit order."""
        return self._post("/v1/manage", {"op": "task_history", "task_id": task_id,
                                         "after_commit": after_commit, "limit": limit, **({"runtime": runtime} if runtime is not None else {})})

    def list_candidates(self, state: str = "pending", *, after: str = "", limit: int = 25) -> Dict[str, Any]:
        """Read one page. Pass a non-null next value as after for the following page."""
        return self._post("/v1/manage", {"op": "candidate_list", "state": state, "after": after, "limit": limit})

    def review_candidate(self, candidate_id: str, decision: str,
                         evidence: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
        """Check the returned state. An approval without sufficient evidence remains pending."""
        payload: Dict[str, Any] = {"op": "candidate_review", "id": candidate_id, "decision": decision}
        if evidence is not None:
            payload["evidence"] = evidence
        return self._post("/v1/manage", payload)

    def history(self, memory_id: str) -> Dict[str, Any]:
        """The versions and evidence for one fact."""
        return self._post("/v1/history", {"id": memory_id})

    def link(self, source_id: str, target_id: str, kind: str) -> Dict[str, Any]:
        """Record a typed edge. `kind` is one of the engine's edge kinds, e.g. CAUSED_BY or REPLACED_BY."""
        return self._post("/v1/link", {"from": source_id, "to": target_id, "kind": kind})

    def feedback(self, memory_id: str, helpful: bool, note: str = "") -> Dict[str, Any]:
        """Record whether a retrieved fact helped.

        Negative feedback lowers activity; it never invalidates. A fact that did not help once may be exactly right
        next time, and a single thumbs-down that retired a fact would make the store fragile.
        """
        return self._post("/v1/feedback", {"node_ids": [memory_id], "outcome": "success" if helpful else "failure", "note": note})

    def verify(self, action: str, **scope: Any) -> Dict[str, Any]:
        """Check a proposed action against every applicable guardrail.

        THE ONE METHOD WHOSE RESULT MUST NOT BE READ AS A BOOLEAN. `verdict` can be ALLOW, WARN, DENY,
        REQUIRE_CONFIRMATION or UNDECIDED, and UNDECIDED means a rule could have prevented this action but could not
        be evaluated -- it is not approval.
        """
        payload: Dict[str, Any] = {"action": action}
        payload.update(scope)
        return self._post("/v1/verify", payload)

    def stats(self) -> Dict[str, Any]:
        """Store statistics."""
        return self._post("/v1/manage", {"op": "stats"})

    def entity_list(self) -> Dict[str, Any]:
        return self._post("/v1/manage", {"op": "entity_list"})

    def entity_save(self, entities: List[Dict[str, Any]], revision: int) -> Dict[str, Any]:
        return self._post("/v1/manage", {"op": "entity_save", "revision": revision, "entities": entities})

    def conflicts(self, *, entities: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
        """Facts whose values are incompatible with each other."""
        return self._post("/v1/manage", {"op": "conflicts", **({"entities": entities} if entities is not None else {})})

    def erase(self, memory_ids: List[str]) -> Dict[str, Any]:
        """Destroy facts, including their history.

        Erasure is not invalidation. An invalidated fact keeps its history on purpose; an erased one does not,
        because a user who asked for deletion did not ask for a version trail.
        """
        return self._post("/v1/manage", {"op": "erase", "ids": list(memory_ids), "confirm": True})

    def route_feedback(
        self, query: str, path: str, helpful: bool, request_id: str
    ) -> Dict[str, Any]:
        """Rate a retrieval path in the current project. Reuse the request UUID on retry."""
        return self._post("/v1/manage", {
            "op": "route_feedback", "query": query, "path": path,
            "helpful": helpful, "request_id": request_id,
        })

    # ------------------------------------------------------------------ context manager

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc: Any) -> None:
        # Nothing to close: each request opens and closes its own connection. Present so `with Client() as c:` works
        # and so a future connection pool can be added without breaking callers.
        return None
