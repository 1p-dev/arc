import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A command for a paired computer that uses the Vault the way this
 * installation's own machine does is refused before any computer is asked,
 * with a sentence that says what to write instead (2026-11-18: an agent
 * wrapped a harness in `player-one-vault env` on a paired computer, and the
 * refusal opened with "Connected tool use is local-only", which named nothing
 * it had written).
 */

const listNodes = vi.fn(async () => [] as unknown[]);

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listNodes: (...args: unknown[]) => listNodes(...(args as [])),
}));

const { createExecTool } = await import("./bash-tools.exec.js");
const { holdRunTurnOrigin } = await import("./turn-origin.js");
const { nodeVaultWrapperRefusal } = await import("./bash-tools.exec-node-shell-vault.js");

beforeEach(() => {
  listNodes.mockClear();
});

/**
 * The real caller: a turn of the operator's own dashboard chat. Production builds exec with the run's session and run
 * id (`pi-tools.ts:442-448`, from `attempt.ts:1979-1981`) and holds the run's origin (`run.ts:505`).
 */
function tool() {
  holdRunTurnOrigin("run-vault-operator", { origin: "operator", passedOn: false }, "agent:main:main");
  return createExecTool({
    security: "full",
    ask: "off",
    agentId: "main",
    operatorDeviceTurn: { sessionKey: "agent:main:main", runId: "run-vault-operator" },
  });
}

describe("a Vault shape for this machine, sent to a paired computer", () => {
  it("refuses the player-one-vault wrapper and says to write vault:{id} in the command or env instead", async () => {
    const run = tool().execute("wrapper", {
      host: "node",
      command: "player-one-vault env OPENAI_API_KEY=vault:{item-1} -- pi -p hello",
    });
    await expect(run).rejects.toThrow(nodeVaultWrapperRefusal(true));
    const message = await run.catch((error: Error) => error.message);
    expect(message).toMatch(/^Not run: a paired computer has no player-one-vault launcher/);
    expect(message).toContain('env: { OPENAI_API_KEY: "vault:{id}" }');
    expect(message).not.toContain("Connected tool use");
    // Refused before any computer was asked.
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("refuses a vault binding, which runs only here, and names the shape that works there", async () => {
    const run = tool().execute("binding", { host: "node", command: "pi -p hello", vaultBinding: "binding-1" });
    await expect(run).rejects.toThrow(nodeVaultWrapperRefusal(false));
    const message = await run.catch((error: Error) => error.message);
    expect(message).toContain(
      "vaultBinding, connectionRef and vaultImport work only on this installation's own machine",
    );
    expect(message).toContain("write the reference straight into the command");
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("documents platform support for node Vault references in the exec tool description", () => {
    const description = tool().description;
    expect(description).toContain("macOS and Linux");
    expect(description).toContain("not on Windows");
    expect(description).toContain("player-one-vault");
  });
});
