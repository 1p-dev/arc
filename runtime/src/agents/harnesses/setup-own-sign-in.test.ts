import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "../../canon/machine-sign-in.js";
import type { MachineRecord } from "../../machines/types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { applyMachineSignIn, machineSignInAccountOf } from "./machine-sign-in-account.js";
import type { OwnSignInSetupDeps } from "./setup-own-sign-in.js";
import type { HarnessReadinessDeps } from "./setup-readiness-read.js";
import { reportHarnessSetup } from "./setup-report.js";

/**
 * harness_setup for Antigravity CLI (plan A-1126-42): it runs nothing on the computer (no `agy -p`). It checks the
 * agent's computer and the account its chats left there; with none yet it says the sign-in shows when its first chat
 * runs. An email the person told is kept on the account as told, never checked, and a status the setup saw is kept too.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const NODE = "node-7f3a";
const STUDIO = { name: "studio", kind: "sidekick", nodeId: NODE } as unknown as MachineRecord;
const SSH = { name: "box", kind: "ssh" } as unknown as MachineRecord;

function row(harness: HarnessId, machine: string | null): AgentHarnessRow {
  return {
    agentId: `${harness}-code`,
    harness,
    machine,
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    modelSetBy: null,
    routingProfile: null,
  } as AgentHarnessRow;
}

/** The setup's effects over one in-memory store, which a chat may already have written. */
function setup(agent: AgentHarnessRow, chatSaw?: "turn-ok" | "expired") {
  const store: AuthProfileStore = { version: 1, profiles: {} };
  if (chatSaw) {
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      computerName: "studio",
      now: NOW,
      change: chatSaw === "turn-ok" ? { kind: "turn-ok" } : { kind: "failed", status: "expired" },
    });
  }
  const ownSignIn: OwnSignInSetupDeps = {
    machine: (name) => ({ studio: STUDIO, box: SSH })[name],
    account: vi.fn((target: { nodeId: string; home?: string }) =>
      machineSignInAccountOf(store, target, GOOGLE_ANTIGRAVITY_PROVIDER),
    ),
    tell: vi.fn(async ({ nodeId, home, computerName, told }) => {
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId,
        ...(home ? { home } : {}),
        computerName,
        now: NOW + 1,
        change: { kind: "told", ...told },
      });
      return machineSignInAccountOf(store, { nodeId, ...(home ? { home } : {}) }, GOOGLE_ANTIGRAVITY_PROVIDER);
    }),
    // Only an agent with a sign-in home of its own is probed (`setup-own-sign-in.homes.test.ts`).
    probeHome: vi.fn(async () => undefined),
    recordProbed: vi.fn(async () => undefined),
  };
  const readiness = {
    config: () => ({}),
    allowed: () => true,
    agentRow: (id: string) => (id === agent.agentId ? agent : undefined),
    agentRows: () => [agent],
    routingAccount: vi.fn(),
    servedModels: vi.fn(),
    poolView: vi.fn(),
  } as unknown as HarnessReadinessDeps;
  const cli = { find: () => null, ensure: async () => ({ needed: false as const, path: null }) };
  const run = (told?: { email?: unknown; status?: "signed-in" | "needs-verifying" | "expired" }) =>
    reportHarnessSetup({
      harness: HARNESSES[agent.harness],
      agentId: agent.agentId,
      ...(told ? { told } : {}),
      deps: { cli, readiness, ownSignIn },
    });
  return { store, ownSignIn, run };
}

const accountCheck = (report: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) =>
  report.checks.find((check) => check.id === "account");

describe("harness_setup for Antigravity CLI", () => {
  it("with no account yet, is ready and says it signs in when its first chat runs", async () => {
    const { store, run } = setup(row("antigravity", "studio"));
    const report = await run();
    expect(report.ready).toBe(true);
    expect(accountCheck(report)?.says).toMatch(/signs in when its first chat runs there/u);
    expect(accountCheck(report)?.says).toContain(`google-antigravity:${NODE}`);
    expect(store.profiles).toEqual({});
  });

  it("reports the account a chat made, signed in", async () => {
    const report = await setup(row("antigravity", "studio"), "turn-ok").run();
    expect(report.ready).toBe(true);
    expect(report.ownSignIn?.account?.status).toBe("signed-in");
  });

  it("keeps a told email on the account, marked as told and never checked", async () => {
    const { store, run } = setup(row("antigravity", "studio"), "turn-ok");
    const report = await run({ email: "sam@example.com" });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      email: "sam@example.com",
      metadata: { emailTold: "1" },
    });
    expect(accountCheck(report)?.says).toContain("sam@example.com (as told, not checked)");
  });

  it("keeps a told status, creating the account: needs-verifying is the operator's step", async () => {
    const { store, run } = setup(row("antigravity", "studio"));
    const report = await run({ status: "needs-verifying", email: "sam@example.com" });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "needs-verifying",
      email: "sam@example.com",
    });
    expect(report.ready).toBe(false);
    expect(report.nextStepBy).toBe("operator");
    expect(report.nextStep).toMatch(/verifies their Google account/u);
  });

  it("an account a chat found signed out says to sign agy in again", async () => {
    const report = await setup(row("antigravity", "studio"), "expired").run();
    expect(report.ready).toBe(false);
    expect(report.nextStep).toMatch(/Sign agy in on studio again/u);
  });

  it("refuses an email that is not an address, and keeps the rest", async () => {
    const { store, run } = setup(row("antigravity", "studio"), "turn-ok");
    const report = await run({ email: "not an email" });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)?.email).toBeUndefined();
    expect(report.ownSignIn?.emailRefused).toBe(true);
  });

  it("says so for a computer not paired through Sidekick", async () => {
    const report = await setup(row("antigravity", "box")).run();
    expect(report.ready).toBe(false);
    expect(accountCheck(report)?.says).toMatch(/not a computer paired through Sidekick/u);
  });

  it("looks at nothing for an agent with no computer, or for any other harness", async () => {
    const none = setup(row("antigravity", null));
    expect((await none.run()).ownSignIn).toBeUndefined();
    expect(none.ownSignIn.account).not.toHaveBeenCalled();
    const claude = setup(row("claude", "studio"));
    expect((await claude.run()).ownSignIn).toBeUndefined();
    expect(claude.ownSignIn.account).not.toHaveBeenCalled();
  });

  it("shows when the stored Antigravity plan label was last read", async () => {
    const { store, run } = setup(row("antigravity", "studio"), "turn-ok");
    const planAt = Date.parse("2026-12-10T22:07:48Z");
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      computerName: "studio",
      now: planAt,
      change: { kind: "plan", name: "Antigravity Starter Quota" },
    });
    const report = await run();
    expect(accountCheck(report)?.says).toContain("plan Antigravity Starter Quota (last read 2026-12-10T22:07:48.000Z)");
  });
});

describe("the antigravity-setup skill's facts on the account", () => {
  const skill = readFileSync(new URL("../../../assets/skills/antigravity-setup/SKILL.md", import.meta.url), "utf8");

  it("names the account's three statuses and what each means for the person", () => {
    expect(skill).toContain("- `signed-in`: its chats run on that computer.");
    expect(skill).toMatch(/- `needs-verifying`: Google asked the person to verify the account/u);
    expect(skill).toMatch(/- `expired`: agy is signed out on that computer, and its chats are refused/u);
  });

  it("says the email is kept as told and never checked, and that the last check reports the account", () => {
    expect(skill).toContain("Arc keeps it as told and never checks it");
    expect(skill).toMatch(/Its last check, the `account` row with the answer's `signIn`, reports the account/u);
  });
});

describe("the antigravity-setup skill's sign-in lines", () => {
  const skill = readFileSync(new URL("../../../assets/skills/antigravity-setup/SKILL.md", import.meta.url), "utf8");

  it("says, in order, the browser opens by itself and the code has a copy-to-clipboard button", () => {
    expect(skill).toContain(
      "   - On a computer with a desktop, agy opens Google's sign-in page in the default browser by itself, which may be signed in to a different Google account. Tell the person which account to choose.\n   - After sign-in, Google's page shows the code with a copy-to-clipboard button. The person copies it and pastes it back into the chat.",
    );
  });
});

describe("the antigravity-setup skill's Windows install", () => {
  const skill = readFileSync(new URL("../../../assets/skills/antigravity-setup/SKILL.md", import.meta.url), "utf8");

  it("renames the download only when both the SHA-512 and Google's signature hold, and stops otherwise", () => {
    expect(skill).toContain(
      "3. Rename it to `agy.exe` only when both of these hold:\n   - `(Get-FileHash -Algorithm SHA512 <file>).Hash` equals `sha512` (PowerShell prints it in upper case);\n   - `Get-AuthenticodeSignature` reports `Valid` with the signer `Google LLC`.\n\n   On any mismatch, delete the `.part` file and stop, so the person runs only the build Arc checked, made by Google.",
    );
  });

  it("says where Arc finds agy.exe on Windows, the path the canon names", () => {
    expect(skill).toContain("Arc finds `%LOCALAPPDATA%\\agy\\bin\\agy.exe` and launches it by its full path.");
    expect(skill).not.toContain("Windows is not yet supported");
  });
});
