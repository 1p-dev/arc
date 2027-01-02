import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../tools/common.js";

/**
 * Who reads a command's output as it was written. Everyone this can't place, and every door that checks no results,
 * keeps what looks like a key hidden.
 */

const jail = vi.hoisted(() => ({ status: "not_jailed" as "jailed" | "not_jailed" | "unknown" }));
const vault = vi.hoisted(() => ({ answered: true }));
const chat = vi.hoisted(() => ({ ownAlone: true }));
vi.mock("../tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/inside-session.js")>()),
  insideSessionPassesOn: () => chat.ownAlone,
}));
vi.mock("./secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secrets.js")>()),
  vaultAnswered: () => vault.answered,
}));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  readAgentJailStatus: () => jail.status,
}));

vi.mock("../pi-tools.before-tool-call.js", () => ({
  consumeAdjustedParamsForToolCall: () => undefined,
  isToolWrappedWithBeforeToolCallHook: () => false,
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));

import type { TurnOrigin } from "../../sessions/message-origin.js";
import { resolveExecStartingOrigin } from "../bash-tools.exec.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { hidingForOutsideReaders, keepsOutputAsWritten, withResultCheck } from "./as-written.js";

const CHAT = "agent:ops:main";

beforeEach(() => {
  jail.status = "not_jailed";
  vault.answered = true;
  chat.ownAlone = true;
});

describe("keepsOutputAsWritten", () => {
  it("is yes for an agent's own chat in a call whose result is checked", async () => {
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "operator"))).toBe(true);
    // The command starts later in the same call.
    const later = withResultCheck(true, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return keepsOutputAsWritten(CHAT, "operator");
    });
    expect(await later).toBe(true);
  });

  it("is no in a chat others read, such as a group or a contact's, for the operator's own turn too", () => {
    chat.ownAlone = false;
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "operator"))).toBe(false);
  });

  it("is no until the Vault has answered", () => {
    vault.answered = false;
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "operator"))).toBe(false);
  });

  it("is no where the result isn't checked", () => {
    expect(keepsOutputAsWritten(CHAT, "operator")).toBe(false);
    expect(withResultCheck(false, () => keepsOutputAsWritten(CHAT, "operator"))).toBe(false);
    // A call without a check inside one that has it.
    expect(withResultCheck(true, () => withResultCheck(false, () => keepsOutputAsWritten(CHAT, "operator")))).toBe(
      false,
    );
  });

  it.each(["jailed", "unknown"] as const)("is no for an agent that is %s", (status) => {
    jail.status = status;
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "operator"))).toBe(false);
  });

  it("is no for a turn an outside person started, a turn of unknown origin, and a chat nobody can place", () => {
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "contact"))).toBe(false);
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, "direct"))).toBe(false);
    expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, undefined))).toBe(false);
    expect(withResultCheck(true, () => keepsOutputAsWritten(undefined, "operator"))).toBe(false);
    expect(withResultCheck(true, () => keepsOutputAsWritten("chat:bash", "operator"))).toBe(false);
  });
});

describe("hidingForOutsideReaders", () => {
  const label = ["SAMPLE", "PASSWORD"].join("_");
  const text = `${label}=Zq7Wx9Pk2Lm4 and more`;
  const tool = {
    name: "process",
    label: "process",
    description: "",
    parameters: {},
    execute: async (): Promise<AgentToolResult<unknown>> => ({
      content: [{ type: "text", text }],
      details: { status: "running", aggregated: text },
    }),
  } as unknown as AnyAgentTool;

  it("hides labelled values in the text and the details of a result nobody checks", async () => {
    const result = await hidingForOutsideReaders(tool, CHAT, () => "operator").execute("call-1", {});
    expect(JSON.stringify(result)).not.toContain("Zq7Wx9Pk2Lm4");
    expect(JSON.stringify(result)).toContain("and more");
    expect(result.details).toMatchObject({ status: "running" });
  });

  it.each(["contact", "direct", undefined] as const)(
    "hides them in a checked result a turn from %s reads",
    async (origin) => {
      const reader = hidingForOutsideReaders(tool, CHAT, () => origin);
      const result = await withResultCheck(true, () => reader.execute("call-1", {}));
      expect(JSON.stringify(result)).not.toContain("Zq7Wx9Pk2Lm4");
    },
  );

  it("hides them for a sandboxed reader", async () => {
    jail.status = "jailed";
    const reader = hidingForOutsideReaders(tool, CHAT, () => "operator");
    const result = await withResultCheck(true, () => reader.execute("call-1", {}));
    expect(JSON.stringify(result)).not.toContain("Zq7Wx9Pk2Lm4");
  });

  it("leaves a checked result as it is for an inside turn", async () => {
    const reader = hidingForOutsideReaders(tool, CHAT, () => "operator");
    const result = await withResultCheck(true, () => reader.execute("call-1", {}));
    expect(result).toEqual({
      content: [{ type: "text", text }],
      details: { status: "running", aggregated: text },
    });
  });
});

/**
 * The rule reads a bare origin, so it holds only because that origin comes from `resolveExecStartingOrigin`, which says
 * "operator" for a proven turn alone. Every command and every reader gets it there, from the turn or from its run.
 */
describe("a turn with the operator's origin", () => {
  const roads = (origin: TurnOrigin) => {
    const release = holdRunTurnOrigin("run-1", origin, CHAT);
    try {
      return [
        resolveExecStartingOrigin({ operatorDeviceTurn: { origin } }),
        resolveExecStartingOrigin({ operatorDeviceTurn: { runId: "run-1" } }),
        resolveExecStartingOrigin({ runId: "run-1" }),
      ];
    } finally {
      release();
      resetRunTurnOriginsForTest();
    }
  };
  const label = ["SAMPLE", "PASSWORD"].join("_");
  const reading = {
    name: "process",
    label: "process",
    description: "",
    parameters: {},
    execute: async () => ({ content: [{ type: "text", text: `${label}=Zq7Wx9Pk2Lm4` }], details: {} }),
  } as unknown as AnyAgentTool;

  it.each<[string, Partial<TurnOrigin>, boolean]>([
    ["keeps the output as written when it is proven", {}, true],
    ["keeps the guess when only its chat's door gave it", { doorDefault: true }, false],
    ["keeps the guess when its records would not read", { unreadable: true }, false],
    ["keeps the guess when it could not be verified", { unverifiedReason: "no-turn-start" }, false],
  ])("%s", async (_what, marks, kept) => {
    for (const origin of roads({ origin: "operator", passedOn: false, ...marks })) {
      expect(withResultCheck(true, () => keepsOutputAsWritten(CHAT, origin))).toBe(kept);
      const reader = hidingForOutsideReaders(reading, CHAT, () => origin);
      const shown = JSON.stringify(await withResultCheck(true, () => reader.execute("call-1", {})));
      expect(shown.includes("Zq7Wx9Pk2Lm4")).toBe(kept);
    }
  });
});

describe("a tool call of a run", () => {
  it.each([
    ["with a check of its result", { sessionKey: CHAT }, true],
    ["without one", undefined, false],
  ])("%s says so to the command it starts", async (_what, maskScope, expected) => {
    let asWritten: boolean | undefined;
    const exec = {
      name: "exec",
      label: "exec",
      description: "",
      parameters: undefined,
      execute: async () => {
        asWritten = keepsOutputAsWritten(CHAT, "operator");
        return { content: [], details: {} };
      },
    } as unknown as AnyAgentTool;
    const [definition] = toToolDefinitions([exec], { maskScope });
    await definition.execute("call-1", {}, undefined, undefined, {} as never);
    expect(asWritten).toBe(expected);
  });
});
