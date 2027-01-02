import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * Who reads a command's kept output with `process`, through the tools a run really gets. The command is the operator's
 * own turn's; a turn an outside person started in the same chat reads it with labelled values hidden.
 */

vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// No Vault is open in this test: it counts as one that has answered and holds nothing.
vi.mock("./tool-result-mask/secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tool-result-mask/secrets.js")>()),
  vaultAnswered: () => true,
}));

// The gate refuses `process` in an outside turn before it runs. It is open here, so what stands behind it is tested.
vi.mock("./tools/policy/outside-turn-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/outside-turn-gate.js")>()),
  checkOutsideTurnToolCall: () => ({ allowed: true }),
}));

import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { withResultCheck } from "./tool-result-mask/as-written.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const CHAT = "agent:main:main";
const value = ["Zq7Wx9Pk", "2Lm4Nb6V", "c8Xa1Sd3"].join("");
const link = `https://accounts.example.test/auth?client_id=app-1&token=${value}`;

let dir = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "process-output-reader-"));
  resetProcessRegistryForTests();
  resetRunTurnOriginsForTest();
});

afterEach(async () => {
  resetProcessRegistryForTests();
  resetRunTurnOriginsForTest();
  await fs.rm(dir, { recursive: true, force: true });
});

function toolOfRun(name: "exec" | "process", runId: string) {
  const tool = createPlayerOneCodingTools({
    config: {},
    agentId: "main",
    sessionKey: CHAT,
    runId,
    agentDir: dir,
    workspaceDir: dir,
    senderIsOwner: true,
    exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: false },
  }).find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`the run has no ${name} tool`);
  }
  return tool;
}

it("reads the log whole in an inside turn, and with the token hidden in an outside one", async () => {
  holdRunTurnOrigin("run-inside", { origin: "operator", passedOn: false }, CHAT);
  holdRunTurnOrigin("run-outside", { origin: "contact", passedOn: false }, CHAT);
  const started = await withResultCheck(true, () =>
    toolOfRun("exec", "run-inside").execute("call-1", { command: `printf 'Open %s\\n' '${link}'`, background: true }),
  );
  const { sessionId } = started.details as { sessionId: string };
  const log = async (runId: string) =>
    JSON.stringify(
      await withResultCheck(true, () => toolOfRun("process", runId).execute("call-2", { action: "log", sessionId })),
    );

  await expect.poll(() => log("run-inside"), { timeout: 5_000, interval: 50 }).toContain(link);
  const outside = await log("run-outside");
  expect(outside).toContain("client_id=app-1");
  expect(outside).not.toContain(value);
});
