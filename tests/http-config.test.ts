/**
 * Transport configuration from the environment (module 16's deployable service, module 20's coverage gate).
 *
 * WHY THIS IS A PURE FUNCTION AND WHY THAT MATTERS. `httpOptionsFromEnv(env)` takes the environment as a PARAMETER
 * rather than reading `process.env` internally, which is what makes it testable at all. A module that reads the
 * environment at import time can only be tested by mutating global state, and its branches are the ones that go
 * untested -- exactly what the coverage report showed here.
 *
 * THE VALIDATION IS THE POINT. A port of `"seven"` or `70000` has to fail at configuration time with a message naming
 * the variable, not later as a bind error with an errno. And the TOKEN HAS TO COME FROM THE ENVIRONMENT, never from an
 * argument, because an argument is visible in the process list to every user on the machine.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { httpOptionsFromEnv } from "../src/mcp/http.js";

describe("no port means no transport", () => {
  it("returns null when the port variable is absent", () => {
    // STDIO IS THE DEFAULT. Returning a default port instead would make every desktop spawn also open a socket, which
    // is a security surprise and a port collision waiting to happen.
    assert.equal(httpOptionsFromEnv({}), null);
  });

  it("returns null even when other transport variables are set", () => {
    // A host and token without a port is a half-configuration. Starting nothing is the honest reading; silently
    // picking a port would ignore what the operator wrote.
    assert.equal(httpOptionsFromEnv({ CORTEXDB_HTTP_HOST: "0.0.0.0", CORTEXDB_HTTP_TOKEN: "abc" }), null);
  });
});

describe("a malformed port is refused with the variable named", () => {
  it("refuses a non-numeric port", () => {
    // An error that names CORTEXDB_HTTP_PORT and echoes the value is fixable in one step; an EADDRINUSE or a
    // "port must be a number" from somewhere else is not.
    assert.throws(
      () => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "seven" }),
      // MEASURED: the message JSON-quotes the value now. `got seven` cannot distinguish an absent value from an empty
      // one from one with trailing whitespace, and the whole reason this check exists is to make the mistake fixable.
      /CORTEXDB_HTTP_PORT must be a port number, got "seven"/,
    );
  });

  it("refuses a port above 65535", () => {
    assert.throws(() => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "70000" }), /must be a port number/);
  });

  it("refuses a negative port", () => {
    assert.throws(() => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "-1" }), /must be a port number/);
  });

  it("refuses a fractional port", () => {
    // `Number.isInteger` is the check that catches this: "80.5" parses to a number and would otherwise reach `listen`.
    assert.throws(() => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "80.5" }), /must be a port number/);
  });

  it("refuses an empty port", () => {
    // `Number("")` is 0, which is a valid ephemeral port -- so an empty string would silently become "pick one for me"
    // rather than the configuration error it is.
    assert.throws(() => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "" }), /must be a port number/);
  });
});

describe("a valid configuration resolves with its defaults", () => {
  it("defaults the host to loopback", () => {
    // THE SAFE DEFAULT. Binding all interfaces exposes a writable memory store to the network; loopback does not.
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399" });
    assert.equal(options?.port, 7399);
    assert.equal(options?.host, "127.0.0.1");
  });

  it("honours an explicit host", () => {
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399", CORTEXDB_HTTP_HOST: "0.0.0.0" });
    assert.equal(options?.host, "0.0.0.0");
  });

  it("accepts port 0 as 'choose an ephemeral port'", () => {
    // Port 0 is legitimate and is what a test uses. The range check must allow it while rejecting negatives.
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "0" });
    assert.equal(options?.port, 0);
  });

  it("omits token and path entirely when unset, rather than setting them to undefined", () => {
    // The difference matters: `{ token: undefined }` and `{}` behave differently under a spread or an `in` check, and
    // the rest server treats a PRESENT token as "auth required". A key with an undefined value would make every
    // deployment think a token was configured.
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399" });
    assert.equal(Object.hasOwn(options as object, "token"), false);
    assert.equal(Object.hasOwn(options as object, "path"), false);
  });

  it("carries a token when one is set", () => {
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399", CORTEXDB_HTTP_TOKEN: "s3cret" });
    assert.equal(options?.token, "s3cret");
  });

  it("carries an explicit path when one is set", () => {
    // A deployment behind a reverse proxy needs a prefix; the default is the root.
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399", CORTEXDB_HTTP_PATH: "/cortex/mcp" });
    assert.equal(options?.path, "/cortex/mcp");
  });

  it("treats an empty token as configured, which forces auth with an empty secret", () => {
    // NOT a no-op: `CORTEXDB_HTTP_TOKEN=""` is a value, so the spread includes it and the transport requires a bearer
    // token that is the empty string. Whether that is useful is the operator's business; what matters is that the
    // function does not quietly reinterpret an empty value as absence.
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7399", CORTEXDB_HTTP_TOKEN: "" });
    assert.equal(Object.hasOwn(options as object, "token"), true);
    assert.equal(options?.token, "");
  });
});

it("accepts explicit positive integer legacy session capacity and idle timeout",()=>{
  const options=httpOptionsFromEnv({CORTEXDB_HTTP_PORT:"7334",CORTEXDB_HTTP_MAX_SESSIONS:"32",CORTEXDB_HTTP_IDLE_SESSION_MS:"60000"});
  assert.equal(options?.maxSessions,32);
  assert.equal(options?.idleSessionMs,60000);
  for(const name of ["CORTEXDB_HTTP_MAX_SESSIONS","CORTEXDB_HTTP_IDLE_SESSION_MS"]){
    for(const value of ["","0","-1","1.5","NaN","9007199254740992"]){
      assert.throws(()=>httpOptionsFromEnv({CORTEXDB_HTTP_PORT:"7334",[name]:value}),new RegExp(name));
    }
  }
});
