import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../easyclaw/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../easyclaw/src/gateway/server-methods-list.js";
import { checkOnboardStatus } from "../../easyclaw/src/agents/auth-profiles/onboard-status.js";

/**
 * U1 pins for the onboard-auth cut: the status reader and `onboard.status`.
 *
 * Written against the PLUGIN implementation, green where it sits, so the move
 * and the loader swap have something to be behaviour-preserving against.
 *
 * The semantics of the projection -- the store overlay, the provider switch,
 * vault-backed rows, the fail-open branches -- are already held by
 * `onboard-status-store-overlay.test.ts` (11 cases). This file holds the two
 * things that file cannot, and that the cut puts at risk:
 *
 *  1. A STATUS READ MUST NOT WRITE. This is operator ruling 1 in one sentence.
 *     The plugin reads the auth store with a raw `readFileSync` -- no
 *     validation, no external-CLI sync, no reconcile -- so it cannot write by
 *     construction. The gateway's loader can: its default mode syncs external
 *     CLI credentials and persists them as a side effect. The ruling is that
 *     the onboard handlers use `canonical-no-external-sync`, and this is what
 *     that buys, asserted on the bytes rather than on the mode argument.
 *
 *  2. The RPC contract: the name, the scope it resolves to, and its presence in
 *     the hello frame's `features.methods`. `onboard.status` is
 *     plugin-registered today, so it takes the WRITE default and is advertised
 *     through the plugin's registration. Becoming a core handler must change
 *     neither -- and the advertisement is the half that does not take care of
 *     itself (chunk 09 lost 31 method names to exactly this).
 */

const METHOD = "onboard.status";

let tmpDir: string;
let stateDir: string;
let agentDir: string;
let authPath: string;
const savedEnv = new Map<string, string | undefined>();

const FIXED_MTIME = new Date("2026-01-01T00:00:00.000Z");

function writeAuthStore(profiles: Record<string, unknown>): void {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    authPath,
    `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`,
    "utf-8",
  );
  fs.utimesSync(authPath, FIXED_MTIME, FIXED_MTIME);
}

function snapshotAuthStore() {
  return {
    bytes: fs.readFileSync(authPath, "utf-8"),
    mtimeMs: fs.statSync(authPath).mtimeMs,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-status-cutover-"));
  stateDir = path.join(tmpDir, "state");
  agentDir = path.join(stateDir, "agents", "default", "agent");
  authPath = path.join(agentDir, "auth-profiles.json");
  fs.mkdirSync(agentDir, { recursive: true });
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, "{}\n", "utf-8");
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a status read must not write (ruling 1)", () => {
  it("leaves the auth store byte- and mtime-identical", () => {
    writeAuthStore({
      "anthropic:default": { type: "oauth", provider: "anthropic", access: "x", refresh: "y" },
    });
    const before = snapshotAuthStore();

    const status = checkOnboardStatus(stateDir);
    expect(status).toBeDefined();

    const after = snapshotAuthStore();
    expect(after.bytes).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("leaves it alone across repeated reads, and writes no sibling files", () => {
    // The external-CLI sync the default load mode performs writes the store
    // AND can add rows; a reconcile can drop an `accounts` entry. Both would
    // show up here as a byte change, and a temp/backup artefact would show up
    // in the directory listing.
    writeAuthStore({
      "openai-codex:default": { type: "oauth", provider: "openai-codex", access: "x" },
    });
    const before = snapshotAuthStore();
    const filesBefore = fs.readdirSync(agentDir).sort();

    checkOnboardStatus(stateDir);
    checkOnboardStatus(stateDir);

    const after = snapshotAuthStore();
    expect(after.bytes).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(fs.readdirSync(agentDir).sort()).toEqual(filesBefore);
  });

  it("does not create an auth store when there is none to read", () => {
    // A loader that materialises an empty store on read would turn a
    // never-onboarded install into one that looks initialised.
    fs.rmSync(authPath, { force: true });
    checkOnboardStatus(stateDir);
    expect(fs.existsSync(authPath)).toBe(false);
  });

  it("reads through the gateway loader in canonical-no-external-sync mode (ruling 1)", () => {
    // The byte-identity cases above cannot tell the two load modes apart: a
    // temp fixture has no external CLI credentials, so the DEFAULT mode is a
    // no-op there too. What distinguishes them only appears on a machine with
    // a codex/claude CLI login -- rows the status read never asked for, and a
    // sync that persists them.
    //
    // So the mode is asserted at the source, the same way the retired
    // easy-models trust hook's discovery candidates are. Together with the
    // byte pins this covers both halves: the mode is what is asked for, and
    // not writing is what happens.
    const source = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "..",
        "..",
        "easyclaw",
        "src",
        "agents",
        "auth-profiles",
        "onboard-status.ts",
      ),
      "utf-8",
    );
    expect(source).toContain("loadAuthProfileStoreForAgent(agentDir, {");
    expect(source).toContain('mode: "canonical-no-external-sync"');
    // And the raw reader it replaced is still exported, because the WRITERS in
    // onboard-auth.ts (units 2-6) still use it. Ruling 1 governs the read.
    expect(source).toContain("export function loadAuthStore");
  });

  it("CONTROL: the same fixture IS writable, so the assertions above mean something", () => {
    writeAuthStore({ "anthropic:default": { type: "oauth", provider: "anthropic" } });
    const before = snapshotAuthStore();
    fs.writeFileSync(authPath, `${before.bytes}\n`, "utf-8");
    const after = snapshotAuthStore();
    expect(after.bytes).not.toBe(before.bytes);
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
  });
});

describe("the onboard.status RPC contract", () => {
  it("authorizes exactly as it does today: WRITE, denied to a read-only client", () => {
    // The ANSWER is the contract, and it is what must survive the cut. Recorded
    // rather than assumed: the WRITE default lives in the AUTHORIZER, not in
    // the resolver -- `resolveRequiredOperatorScopeForMethod` answers undefined
    // for an unclassified method, and it is `authorizeOperatorScopesForMethod`
    // that falls back to `operator.write`. My first draft asserted the resolver
    // and was wrong.
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.write"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(METHOD, [])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    // admin outranks write, and must keep doing so.
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.admin"])).toEqual({
      allowed: true,
    });
  });

  it("is UNclassified today, which is exactly what the cut has to change", () => {
    // A plugin-registered method is not in METHOD_SCOPE_GROUPS, so the resolver
    // has no answer for it and the authorizer supplies the default. When U1
    // makes it a core handler both flip: the resolver must answer
    // `operator.write` and `isGatewayMethodClassified` must be true, because
    // `method-scopes.test.ts` fails on an unclassified `coreGatewayHandlers`
    // key. The pair above and this one together are the ratchet.
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBeUndefined();
    expect(isGatewayMethodClassified(METHOD)).toBe(false);
  });

  it("is NOT yet in the hello advertisement, which the cut must add", () => {
    // `listGatewayMethods()` is BASE_METHODS + named handler-map keys + channel
    // methods -- NOT `coreGatewayHandlers`. A method moving out of the plugin
    // drops out of `features.methods` unless it is named there. Chunk 09 lost
    // 31 names exactly this way, so this asserts the starting point rather than
    // assuming it.
    expect(listGatewayMethods()).not.toContain(METHOD);
  });
});
