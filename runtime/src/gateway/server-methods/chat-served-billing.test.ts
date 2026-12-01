import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { resolveAuthStorePathForDisplay } from "../../agents/auth-profiles/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { chatAccountBilling } from "./chat-served-billing.js";

// The store's path only: the reading and the billing rule are the real ones.
vi.mock("../../agents/auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

// T-cbf778d4a8f4: a provider with a plan sign-in and a pay-per-use key reads as in-plan, so the chip's note asks the
// chat's own account. chat.activity carries how that account bills, per provider, and never its id.

let storeDir: string | null = null;

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

const PLAN = () => fixtureModel("oauth-priced").provider;
const OTHER = () => fixtureModel("api-flagship").provider;

function writeStore(): void {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-served-billing-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  const profiles = {
    [`${PLAN()}:max`]: { type: "oauth", provider: PLAN(), access: "x", refresh: "y" },
    [`${PLAN()}:key`]: { type: "api_key", provider: PLAN(), key: "sk-test" }, // secret-scan-ok -- fake test key
    [`${OTHER()}:default`]: { type: "api_key", provider: OTHER(), key: "sk-test" }, // secret-scan-ok -- fake test key
  };
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles }));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
}

type Row = Parameters<typeof chatAccountBilling>[0];

function row(fields: {
  next?: string;
  last?: { provider: string; model: string; account?: string };
  sessionId?: string;
}): Row {
  return {
    sessionId: "s1",
    ...(fields.next ? { authProfileOverride: fields.next } : {}),
    ...(fields.last
      ? {
          lastTurn: {
            sessionId: fields.sessionId ?? "s1",
            turn: {},
            request: {
              startedAt: 1,
              provider: fields.last.provider,
              model: fields.last.model,
              promptTokens: 10,
              ...(fields.last.account ? { authProfileId: fields.last.account } : {}),
            },
          },
        }
      : {}),
  } as Pick<SessionEntry, "sessionId" | "authProfileOverride" | "lastTurn">;
}

describe("chatAccountBilling", () => {
  useFixtureCatalogue();

  it("a turn moved onto the key bills per use; one on the sign-in does not", () => {
    writeStore();
    expect(chatAccountBilling(row({ next: `${PLAN()}:key` }))).toEqual([
      { provider: PLAN().toLowerCase(), billing: "pay_per_use" },
    ]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:max` }))).toEqual([
      { provider: PLAN().toLowerCase(), billing: "in_your_plan" },
    ]);
  });

  it("the account the next turn runs on comes first, and one row per provider", () => {
    writeStore();
    const last = { provider: PLAN(), model: "m", account: `${PLAN()}:max` };
    expect(chatAccountBilling(row({ next: `${PLAN()}:key`, last }))).toEqual([
      { provider: PLAN().toLowerCase(), billing: "pay_per_use" },
    ]);
    // With no account named for the next turn, the last turn's account answers.
    expect(chatAccountBilling(row({ last: { ...last, account: `${PLAN()}:key` } }))).toEqual([
      { provider: PLAN().toLowerCase(), billing: "pay_per_use" },
    ]);
    // The next turn's account on another provider leaves the last turn's provider its own row.
    expect(chatAccountBilling(row({ next: `${OTHER()}:default`, last }))).toEqual([
      { provider: OTHER().toLowerCase(), billing: "pay_per_use" },
      { provider: PLAN().toLowerCase(), billing: "in_your_plan" },
    ]);
  });

  it("names nothing it cannot tell: no account, an account no longer stored, another transcript's last turn", () => {
    writeStore();
    expect(chatAccountBilling(undefined)).toEqual([]);
    expect(chatAccountBilling(row({}))).toEqual([]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:gone` }))).toEqual([]);
    expect(
      chatAccountBilling(row({ last: { provider: PLAN(), model: "m", account: `${PLAN()}:key` }, sessionId: "old" })),
    ).toEqual([]);
  });

  it("carries no account id, so no email in a named profile reaches the page", () => {
    writeStore();
    const rows = chatAccountBilling(row({ next: `${PLAN()}:key` }));
    expect(JSON.stringify(rows)).not.toContain(":key");
  });
});
