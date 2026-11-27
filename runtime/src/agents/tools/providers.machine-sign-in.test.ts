/**
 * The providers tool lists a Google Antigravity account (plan A-1126-42) plainly: the user's own sign-in in their own
 * Antigravity CLI on one computer, with the computer, the plan, the status, "used for Antigravity only" and the email,
 * marked when it was only told. The loopback gateway is replaced.
 */
import { describe, expect, it, vi } from "vitest";
import { machineSignInLine } from "./providers-machine-sign-in.js";

const MACHINE_ROW = {
  id: "google-antigravity:node-7f3a",
  provider: "google-antigravity",
  source: "profile",
  type: "machine",
  routable: false,
  billing: "in_your_plan",
  accountKind: "subscription",
  machineSignIn: {
    nodeId: "node-7f3a",
    computerName: "studio",
    status: "signed-in",
    statusAt: 1,
    plan: "Pro or Ultra (inferred)",
    email: "sam@example.com",
    emailUnchecked: true,
    onlyHarness: "antigravity",
  },
};

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string) => {
        if (method === "onboard.status") {
          return {
            providers: [
              MACHINE_ROW,
              { id: "openai:default", provider: "openai", type: "api_key", source: "profile", billing: "pay_per_use" },
            ],
            accountOrder: {},
          };
        }
        if (method === "providers.usedFor") {
          return { ok: true, stepOpen: false, rows: [], onlyHarness: "antigravity" };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

describe("providers tool: a Google Antigravity account", () => {
  it("says the computer, plan, status, that it is used for Antigravity only, and the email as told", () => {
    expect(machineSignInLine(MACHINE_ROW)).toBe(
      "Google Antigravity, signed in on studio. Plan: Pro or Ultra (inferred). Status: signed in. Used for Antigravity only. Email: sam@example.com (as told, not checked).",
    );
  });

  it("says what each status means for the person, an email checked as it is, and the rest's end", () => {
    const row = (facts: Record<string, unknown>) => ({
      ...MACHINE_ROW,
      machineSignIn: { ...MACHINE_ROW.machineSignIn, ...facts },
    });
    expect(machineSignInLine(row({ status: "needs-verifying" }))).toContain(
      "Status: needs verifying (Google asks the person to verify the account before Antigravity runs on it).",
    );
    expect(machineSignInLine(row({ status: "expired" }))).toContain(
      "Status: signed out (the person signs in again on that computer, with the antigravity-setup skill).",
    );
    expect(machineSignInLine(row({ emailUnchecked: undefined }))).toContain("Email: sam@example.com.");
    expect(machineSignInLine(row({ email: undefined, plan: undefined }))).not.toContain("Email");
    expect(machineSignInLine(row({ plan: undefined }))).toContain("Plan: not known yet.");
    expect(machineSignInLine(row({ restingUntil: Date.parse("2026-11-27T03:00:00Z") }))).toContain(
      "At its Google limit until 2026-11-27T03:00:00.000Z.",
    );
  });

  it("is none for any other account", () => {
    expect(machineSignInLine({ id: "openai:default", provider: "openai" })).toBeUndefined();
  });

  it("puts the line on the account's row in action=list, with no other use, and leaves other rows as they were", async () => {
    const result = (await createProvidersTool().execute("call", { action: "list" })) as Record<string, unknown>;
    const accounts = result.accounts as Array<Record<string, unknown>>;
    expect(accounts[0]).toMatchObject({ id: "google-antigravity:node-7f3a", usedFor: [] });
    expect(accounts[0]?.signIn).toContain("Used for Antigravity only.");
    expect(accounts[1]).not.toHaveProperty("signIn");
    expect(String(result.note)).toContain("is the user's own sign-in in their own Antigravity CLI on one computer");
  });
});
