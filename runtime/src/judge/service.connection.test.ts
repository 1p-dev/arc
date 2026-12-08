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
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import { judge, judgementAccountFor, judgementCandidates } from "./service.js";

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

  describe("in an outsider's turn (T-1207)", () => {
    const work = { type: "api_key", provider: "google", key: CONNECTION_KEY, metadata: { displayName: "Studio key" } }; // secret-scan-ok: inert fixture
    const spare = { type: "api_key", provider: "google", key: "fixture-spare-key" }; // secret-scan-ok: inert fixture
    function writeStore(profiles: Record<string, unknown>): void {
      fs.writeFileSync(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles,
          othersUse: { "google:work": { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" } },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
    }
    const OUTSIDE = { unattended: false, outside: true };
    const INSIDE = { unattended: false, outside: false };

    it("decides on the next account that is on, never the one off for others", () => {
      writeStore({ "google:work": work, "google:spare": spare });
      expect(runInTurnUseScope(OUTSIDE, () => judgementAccountFor("google", { agentDir }))).toEqual({
        usable: true,
        profileId: "google:spare",
      });
    });

    it("passes the provider over, giving the outsider the reason only, when no account that is on can serve", () => {
      writeStore({ "google:work": work });
      expect(runInTurnUseScope(OUTSIDE, providers)).not.toContain("google");
      const account = runInTurnUseScope(OUTSIDE, () => judgementAccountFor("google", { agentDir }));
      expect(account).toMatchObject({ usable: false, reason: "accounts-refused-for-turn" });
      // Worded for the outsider who reads it: the reason, never the account or where to turn it on (T-1207).
      expect(account.usable ? "" : "message" in account ? account.message : "").toBe(
        "This isn't used for other people's chats.",
      );
    });

    it("decides the operator's own turn on that account", () => {
      writeStore({ "google:work": work });
      expect(runInTurnUseScope(INSIDE, providers)).toContain("google");
    });

    // Done Gate row 8: an outsider's `decide` that names a model whose account is off for others is told why, in words
    // that name no account and no key (the account stays in the log), with the models usable now after it.
    it("tells an outsider's pin why its model can't be used, naming no account", async () => {
      fs.writeFileSync(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:work": { ...work, provider: "openai", metadata: { displayName: "Studio key" } },
            "google:spare": spare,
          },
          othersUse: { "openai:work": { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" } },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
      const pin = "openai/gpt-6.2-sol";
      const error = await runInTurnUseScope(OUTSIDE, () =>
        judge({
          state: { text: "hi" },
          questions: { ok: { type: "noul", instructions: "Fine?" } },
          model: pin,
          agentDir,
        }),
      ).catch((e: unknown) => e);
      expect(error).toMatchObject({ kind: "invalid_request" });
      const message = (error as Error).message;
      expect(message).toContain(`the judge cannot use "${pin}" here. This isn't used for other people's chats.`);
      expect(message).not.toMatch(/turn it on|Turn it on|Accounts page|Admin/);
      expect(message).toMatch(/ Usable now: .*google\//);
      expect(message).not.toMatch(/Studio key|openai:work|fixture-/);
      // The operator's own turn reaches the pin on that account.
      expect(runInTurnUseScope(INSIDE, () => judgementCandidates({ agentDir, model: pin }))).toEqual([
        { provider: "openai", model: "gpt-6.2-sol" },
      ]);
    });
  });
});
