import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

/**
 * `run_notice:{id}` references in `exec`:
 * - Always refused in `command` on every host (where the resolved URL would reach argv / ps).
 * - Refused in `env` on non-Sidekick hosts (`gateway`), pointing the model to `path`.
 */

const listNodes = vi.fn(async () => [] as unknown[]);

vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listNodes: (...args: unknown[]) => listNodes(...(args as [])),
}));

const { createExecTool } = await import("./bash-tools.exec.js");
const { holdRunTurnOrigin } = await import("./turn-origin.js");

beforeEach(() => {
  listNodes.mockClear();
});

function tool() {
  holdRunTurnOrigin("run-notice-exec-ref", { origin: "operator", passedOn: false }, "agent:main:main");
  return createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    agentId: "main",
    sessionKey: "agent:main:main",
    operatorDeviceTurn: { sessionKey: "agent:main:main", runId: "run-notice-exec-ref" },
  });
}

describe("run_notice:{id} guards in createExecTool", () => {
  it("refuses a run_notice reference in command on both gateway and node hosts before touching any node", async () => {
    for (const host of ["gateway", "node"] as const) {
      const err = await tool()
        .execute("cmd-ref", { host, command: "curl -X POST run_notice:{whk_abc123}" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlatformRefusalError);
      expect((err as Error).message).toContain("never put a run_notice reference");
    }
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("refuses a run_notice reference in env on host=gateway and points to the local file path", async () => {
    const err = await tool()
      .execute("env-gw", {
        host: "gateway",
        command: "echo hi",
        env: { RUN_NOTICE_URL: "run_notice:{whk_abc123}" },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformRefusalError);
    expect((err as Error).message).toContain("RUN_NOTICE_URL");
    expect((err as Error).message).toContain("RUN_ON_NOTIFY_URL_FILE");
  });
});
