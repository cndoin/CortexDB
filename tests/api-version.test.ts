/**
 * API version negotiation (module 16).
 *
 * The plan lists "API 版本管理" as a module 16 task. Before this file there was none: the routes were already prefixed
 * `/v1/`, and nothing read the prefix or a version header, so a caller pinning a version had no way to be told it was talking
 * to a different one.
 *
 * THE DECISION THIS ENCODES. A client that asks for a version this build does not serve is REFUSED with 400, not silently
 * served the current contract. The alternative is tempting -- "we only have v1, so answer everything with v1" -- and it is
 * wrong in a way that only shows up downstream: a caller pinning `X-API-Version: 2` believes it is receiving v2's field names
 * and semantics. Serving v1 does not fail loudly, it fails when that caller reads a field that v1 names differently, and the
 * failure surfaces as a parse error or a silently wrong value far from its cause.
 *
 * These tests cover the negotiation function directly and the server end to end, because the two can disagree: a correct
 * function that the router never calls protects nothing, and that is exactly the state the repository was in.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  API_VERSION,
  SUPPORTED_API_VERSIONS,
  negotiateApiVersion,
  openApiDocument,
  startRestServer,
} from "../src/mcp/rest.js";
import { MemoryService } from "../src/storage/service.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function context() {
  const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
  return { service, ctx: { service, now: NOW } as never };
}

describe("API version negotiation", () => {
  it("serves the version declared as current", () => {
    assert.equal(negotiateApiVersion(undefined, "/v1/search").ok, true);
    assert.equal(negotiateApiVersion(API_VERSION, "/v1/search").ok, true);
    assert.ok(SUPPORTED_API_VERSIONS.includes(API_VERSION), "the current version must be in the supported list");
  });

  it("refuses a version this build does not serve, and says which it does", () => {
    // The whole point of the feature. A silent downgrade is the failure mode this prevents.
    const result = negotiateApiVersion("2", "/v1/search");
    assert.equal(result.ok, false);
    if (result.ok) return; // narrowing, unreachable
    assert.equal(result.requested, "2");
    assert.deepEqual([...result.supported], [...SUPPORTED_API_VERSIONS], "the refusal must name what IS served");
  });

  it("takes the version from the path when no header is sent", () => {
    // A client that pins nothing still gets a consistent answer derived from the URL it chose.
    const fromPath = negotiateApiVersion(undefined, "/v2/search");
    assert.equal(fromPath.ok, false, "a /v2 path is a request for v2");

    const current = negotiateApiVersion(undefined, "/v1/search");
    assert.equal(current.ok, true);
    if (current.ok) assert.equal(current.version, "1");
  });

  it("lets the header override the path, because explicit intent wins", () => {
    // A caller may reach /v1/search while declaring a different version deliberately (a proxy rewriting paths, or a client
    // written against the documented header). Trusting the path would ignore the more specific statement.
    const result = negotiateApiVersion("2", "/v1/search");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.requested, "2");
  });

  it("serves a request with neither header nor versioned path, so /health works", () => {
    // MEASURED constraint: /health carries no version prefix. Refusing it would make the liveness probe and the Docker
    // healthcheck unusable, which is the same class of defect as requiring a token on /health.
    const result = negotiateApiVersion(undefined, "/health");
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.version, API_VERSION);
  });

  it("refuses a malformed version rather than guessing what was meant", () => {
    // `v1` with a leading v is a spelling bug. Accepting it would teach the caller that the value is free-form, and the next
    // spelling would be accepted too.
    assert.equal(negotiateApiVersion("v1", "/v1/search").ok, false);
    assert.equal(negotiateApiVersion("1.0", "/v1/search").ok, false);
    assert.equal(negotiateApiVersion("latest", "/v1/search").ok, false);
  });

  it("trims surrounding whitespace rather than failing on it", () => {
    // A header value is often padded by whatever assembled it. This is not a guess about intent -- " 1 " unambiguously means
    // "1" -- and refusing it would be pedantry that costs a debugging session.
    const result = negotiateApiVersion(" 1 ", "/v1/search");
    assert.equal(result.ok, true);
  });

  it("declares the parameter in the OpenAPI document it generates", () => {
    // A version contract that exists only in the router is invisible to every generated client.
    const document = openApiDocument() as {
      components?: { parameters?: Record<string, { name: string; schema?: { enum?: string[] } }> };
    };
    const parameter = document.components?.parameters?.apiVersion;
    assert.ok(parameter, "the generated document must declare the X-API-Version parameter");
    assert.deepEqual(parameter.schema?.enum, [...SUPPORTED_API_VERSIONS]);
  });
});

describe("API version negotiation, over HTTP", () => {
  it("refuses an unsupported version with 400 and the supported list", async () => {
    const { service, ctx } = context();
    const running = await startRestServer({ host: "127.0.0.1", port: 0, context: ctx });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-version": "2" },
        body: JSON.stringify({ query: "anything" }),
      });
      assert.equal(response.status, 400, "an unserved version must be refused, not answered");
      const body = (await response.json()) as { error: string; requested: string; supported: string[] };
      assert.equal(body.requested, "2");
      assert.deepEqual(body.supported, [...SUPPORTED_API_VERSIONS]);
      assert.match(body.error, /not served/);
    } finally {
      await running.close();
      service.close();
    }
  });

  it("echoes the served version on a successful response", async () => {
    const { service, ctx } = context();
    const running = await startRestServer({ host: "127.0.0.1", port: 0, context: ctx });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "anything" }),
      });
      assert.equal(response.headers.get("x-api-version"), API_VERSION);
    } finally {
      await running.close();
      service.close();
    }
  });

  it("refuses before authentication, so a version mistake is not reported as an auth problem", async () => {
    // ORDERING MATTERS AND IS ASSERTED. If auth ran first, a caller with a valid token and a wrong version would get the
    // version error (fine) but a caller with a wrong version and no token would get 401 and go looking for a credential
    // problem that does not exist. Negotiation has to come first for the error to point at the real cause.
    const { service, ctx } = context();
    const running = await startRestServer({ host: "127.0.0.1", port: 0, token: "secret-token", context: ctx });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-version": "9" },
        body: JSON.stringify({ query: "anything" }),
      });
      assert.equal(response.status, 400, "version is checked before the token, so this is 400 and not 401");
      assert.match((await response.text()).toString(), /not served/);
    } finally {
      await running.close();
      service.close();
    }
  });

  it("does not break /health, which carries no version prefix", async () => {
    const { service, ctx } = context();
    const running = await startRestServer({ host: "127.0.0.1", port: 0, context: ctx });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/health`);
      assert.equal(response.status, 200, "the liveness probe must keep working without a version");
      assert.equal(response.headers.get("x-api-version"), API_VERSION);
    } finally {
      await running.close();
      service.close();
    }
  });
});
