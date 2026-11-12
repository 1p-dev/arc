/**
 * The judge uses a decision provider on its connection and on nothing else
 * (plan one-provider-connection, phase 1): its production wiring asks the
 * provider access seam, so a key in the environment no longer makes a
 * provider usable, and an account in the credential store does. Real auth
 * store in a temporary agent dir; the catalogue's real judgement chain.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { judgementCandidates } from "./service.js";

const ENV_KEYS = ["PLAYER_ONE_AUTH_SINGLE_STORE", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture
const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

describe("the judge on the provider's connection", () => {
  let root: string;
  let agentDir: string;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  function writeAuthStore(profiles: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  const providers = () => judgementCandidates({ agentDir }).map((target) => target.provider);

  beforeEach(() => {
    for (const name of ENV_KEYS) {
      saved[name] = process.env[name];
    }
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-connection-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    for (const name of ENV_KEYS) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not take a decision provider whose key is only in the environment", () => {
    process.env.OPENAI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.GEMINI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    writeAuthStore({});
    expect(providers()).not.toContain("openai");
    expect(providers()).not.toContain("google");
  });

  it("takes a decision provider connected with an API-key account", () => {
    writeAuthStore({ "google:default": { type: "api_key", provider: "google", key: CONNECTION_KEY } });
    expect(providers()).toContain("google");
  });

  it("does not take a decision provider connected only by a sign-in", () => {
    writeAuthStore({ "google:signin": { type: "token", provider: "google", token: CONNECTION_KEY } }); // secret-scan-ok: inert fixture
    expect(providers()).not.toContain("google");
  });
});
