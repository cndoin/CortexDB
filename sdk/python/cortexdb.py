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

import json
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional


class CortexDBError(Exception):
    """Raised when the server answers with a non-200 status.

    The four cases worth distinguishing are kept distinguishable: a 400 means the request was wrong and the message
    says which field, a 401 means auth, a 404/405 means the route, and a 5xx means the server. Collapsing them into
    one exception would make a caller retry a request that will never succeed.
    """

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"{status}: {message}")
        self.status = status
        self.message = message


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
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    # ------------------------------------------------------------------ transport

    def _call(self, method: str, path: str, payload: Optional[Dict[str, Any]] = None) -> Any:
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(f"{self.base_url}{path}", data=body, method=method)
        if body is not None:
            request.add_header("content-type", "application/json")
        if self.token is not None:
            request.add_header("authorization", f"Bearer {self.token}")

        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            # The server's own message is the useful part; it names the field that was wrong.
            raw = error.read().decode("utf-8", errors="replace")
            try:
                message = json.loads(raw).get("error", raw)
            except json.JSONDecodeError:
                message = raw
            raise CortexDBError(error.code, str(message)) from None
        except urllib.error.URLError as error:
            raise CortexDBError(0, f"could not reach {self.base_url}: {error.reason}") from None

        if not raw:
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            # A non-JSON body from a JSON API means a proxy or a wrong port, and saying so beats a decode error.
            raise CortexDBError(0, f"server returned non-JSON: {raw[:200]}") from None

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
    ) -> Dict[str, Any]:
        """Store a fact, optionally superseding others.

        `source` defaults to `AI_INFERRED` rather than `USER_STATED` on purpose: an agent writing through this
        client has not verified anything, and a fact that claims to be user-stated when it is not is exactly the
        confusion the authority field exists to prevent.
        """
        payload: Dict[str, Any] = {
            "content": content,
            "topic": topic,
            "source": source,
            "is_guardrail": is_guardrail,
        }
        if replaces:
            payload["replaces"] = list(replaces)
        return self._post("/v1/write", payload)

    def context(self, task: str, budget: int = 2000, **options: Any) -> Dict[str, Any]:
        """Compile a task context under a token budget."""
        payload: Dict[str, Any] = {"task": task, "budget": budget}
        payload.update(options)
        return self._post("/v1/context", payload)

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
        return self._post("/v1/feedback", {"id": memory_id, "helpful": helpful, "note": note})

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

    def conflicts(self) -> Dict[str, Any]:
        """Facts whose values are incompatible with each other."""
        return self._post("/v1/manage", {"op": "conflicts"})

    def erase(self, memory_ids: List[str]) -> Dict[str, Any]:
        """Destroy facts, including their history.

        Erasure is not invalidation. An invalidated fact keeps its history on purpose; an erased one does not,
        because a user who asked for deletion did not ask for a version trail.
        """
        return self._post("/v1/manage", {"op": "erase", "ids": list(memory_ids)})

    # ------------------------------------------------------------------ context manager

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc: Any) -> None:
        # Nothing to close: each request opens and closes its own connection. Present so `with Client() as c:` works
        # and so a future connection pool can be added without breaking callers.
        return None
