import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveStoredProviderApiKey } from "./discovery-cache.js";
import { resolveOutboundTransport } from "./outbound-transport.js";

// Use in Arc 03 rows 7 and 14 (review of #1016, P2): an account behind a router that is off in Arc stops unprefixed
// sends through the router's plain pool, but not the router's model discovery. `/v1/models` is answered from the
// router's own registry and reaches no account, so the connection's key still reads it. Claude router copies stand in.

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture

const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  keyRef: { source: "vault", provider: "player-one", id: "k" },
  accountKind: "subscription",
  servedModels: ["claude-opus-5-5"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      "anthropic:via:cliproxy:a1": routerCopy("a1"),
      "anthropic:via:cliproxy:a2": routerCopy("a2"),
    },
    arcUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: "2026-12-06T16:00:00.000Z" } },
  } as unknown as AuthProfileStore;
}

describe("a router's discovery while an account behind it is off in Arc", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-router-pool-key-"));
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("still reads the router's model list with the connection's key", async () => {
    await expect(
      resolveStoredProviderApiKey({ provider: "cliproxy", cfg: {}, store: store(), agentDir }),
    ).resolves.toBe(ROUTER_KEY);
  });

  it("while an unprefixed send through the same connection is still refused", () => {
    expect(resolveOutboundTransport(store(), "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "not_used_in_arc",
    });
  });
});
