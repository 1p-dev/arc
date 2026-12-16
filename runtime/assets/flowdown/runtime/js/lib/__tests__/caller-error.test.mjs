// #599. #597 made the bridge answer a permanent caller-input error with a 422
// and a machine code instead of an opaque 500 -- but the artifact could not act
// on it, because both transports do `if (!response.ok) throw` and a 4xx threw
// identically to a 500. The flow crashed and a healing pass ran that could not
// help.
//
// These pin what an artifact's ON ERROR handler can now see.
//
// Run: node --test flowdown/runtime/js/lib/__tests__/caller-error.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

const { HttpJsonGatewayTransport } = await import("../../flowdown-runtime.mjs");

// The HTTP transport directly: FlowdownRuntime picks a transport from its
// options and would otherwise spawn the CLI, which is a different code path
// from the one under test.
function transportWith(status, body) {
  return new HttpJsonGatewayTransport({
    url: "http://127.0.0.1:1/never",
    fetchImpl: async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }),
  });
}

test("a 4xx carrying a machine code arrives as a catchable, structured refusal", async () => {
  const rt = transportWith(422, {
    ok: false,
    error: { error: "session_target_not_found", message: "target chat does not exist" },
  });

  await assert.rejects(
    () => rt.request("flow.runtime.injectIntoSession", { sessionKey: "agent:main:gone", message: "hi" }),
    (err) => {
      // Discriminated by `name`, the way this codebase already identifies a
      // typed error across a package boundary -- an artifact needs no import.
      assert.equal(err.name, "FlowRuntimeCallerError");
      assert.equal(err.error, "session_target_not_found");
      assert.equal(err.status, 422);
      assert.match(err.message, /target chat does not exist/);
      return true;
    },
  );
});

test("a 5xx is unchanged, which is the inversion that must not move", async () => {
  const rt = transportWith(500, { ok: false, error: { message: "boom" } });

  await assert.rejects(
    () => rt.request("flow.runtime.injectIntoSession", { sessionKey: "agent:main:x", message: "hi" }),
    (err) => {
      assert.notEqual(err.name, "FlowRuntimeCallerError");
      assert.match(err.message, /500/);
      return true;
    },
  );
});

test("a 4xx with no machine code stays a plain throw rather than a false refusal", async () => {
  // Only a code the bridge deliberately named is a refusal an artifact can act
  // on. A bare 4xx is still an error, not a contract.
  const rt = transportWith(400, { ok: false, error: { message: "malformed" } });

  await assert.rejects(
    () => rt.request("flow.runtime.injectIntoSession", { sessionKey: "agent:main:x", message: "hi" }),
    (err) => {
      assert.notEqual(err.name, "FlowRuntimeCallerError");
      return true;
    },
  );
});

test("a 5xx carrying a machine code is still NOT a refusal", async () => {
  // The range guard, pinned. Without this the "4xx only" check can be deleted
  // and every other case still passes: an internal fault that happens to name a
  // code would be handed to the flow as something it could act on, and the flow
  // would swallow a server error as if it were its own mistake.
  const rt = transportWith(500, {
    ok: false,
    error: { error: "session_target_not_found", message: "target chat does not exist" },
  });

  await assert.rejects(
    () => rt.request("flow.runtime.injectIntoSession", { sessionKey: "agent:main:x", message: "hi" }),
    (err) => {
      assert.notEqual(err.name, "FlowRuntimeCallerError");
      assert.match(err.message, /500/);
      return true;
    },
  );
});
