/**
 * A refusal the platform THROWS is a refusal, and the boundary is told so.
 *
 * `c1f3f4de6` took the verdict once, at the tool boundary, and had every
 * downstream reader read the mark rather than re-derive it. It gave the RETURN
 * path a complete vocabulary. The THROW path kept the one it always had:
 * `isGatewayInvalidRequestRefusal`, which reads `gatewayCode` off a refused
 * RPC. A tool that decides for itself and throws had nothing to carry, so it
 * reached the boundary as a bare `Error` -- indistinguishable from a bug.
 *
 * The 0.3.212 shakedown of ai.host.example.com is that gap live (abnormality 2, and its
 * re-read 2): `exec denied: reading another process's environment or memory
 * needs the process inspection grant for this agent; a request has been sent to
 * the operator` rendered the full save_memory banner. The platform had answered
 * correctly and told the agent exactly what happens next, and the agent was
 * told to distil the answer into a durable memory note.
 *
 * Every input here is built by the shipped producer that writes it -- the
 * process-inspection gate is RUN, not imitated -- and the red controls pin the
 * two ways this could pass for the wrong reason: a genuine fault from the same
 * module must still be a fault, and the same sentence thrown as a plain `Error`
 * must NOT be a refusal, because the mark is what decides it and not the words.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  describeVaultShapeRefusal,
  enforceProcessInspectionGrant,
  PROCESS_INSPECTION_REFUSAL,
} from "../bash-tools.exec-host-gateway.js";
import { buildUnattendedApprovalRefusal, describeAskGates } from "../bash-tools.exec-host-shared.js";
import { detectToolFailure } from "../memory/turn-failures.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { isToolResultError } from "../pi-tool-result-error.js";
import { isThrownPlatformRefusal, PlatformRefusalError } from "./tool-refusal.js";

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];
type ToolResult = Awaited<ReturnType<ReturnType<typeof toToolDefinitions>[number]["execute"]>>;

/** The shipped boundary, running a tool that throws exactly what it is given. */
async function throughBoundary(name: string, thrown: unknown): Promise<ToolResult> {
  const [definition] = toToolDefinitions([
    {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => {
        throw thrown;
      },
    } as unknown as AnyTool,
  ]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", {}, undefined, undefined, {} as never);
}

/** `sessions/assistant-images-hooks.ts:271` -- the banner. */
function bannerInput(toolName: string, result: ToolResult) {
  return {
    toolName,
    isError: isToolResultError(result),
    result: (result as { content?: unknown }).content,
    details: (result as { details?: unknown }).details,
  };
}

/** `sessions/llm-capture-hooks.ts:87` -- the failure store, a different shape. */
function failureStoreInput(toolName: string, result: ToolResult) {
  const details = (result as { details?: { error?: unknown } }).details;
  return {
    toolName,
    error: typeof details?.error === "string" ? details.error : undefined,
    result,
    details,
  };
}

function detailsOf(result: ToolResult): Record<string, unknown> {
  return (result as { details?: Record<string, unknown> }).details ?? {};
}

/**
 * The refusal the gate itself produces, by RUNNING it. No agent id, so the
 * Vault is never asked and the gate takes its ungranted branch -- which is the
 * branch the shakedown drove with `cat /proc/1/environ`.
 */
async function refusalThrownByTheProcessInspectionGate(): Promise<unknown> {
  try {
    await enforceProcessInspectionGrant({ command: "cat /proc/1/environ | head -c 8", workdir: "/tmp" });
  } catch (error) {
    return error;
  }
  throw new Error("the process-inspection gate did not refuse");
}

describe("the exec gates throw refusals the boundary recognises", () => {
  it("marks the process-inspection refusal the real gate throws", async () => {
    const thrown = await refusalThrownByTheProcessInspectionGate();

    expect((thrown as Error).message).toBe(PROCESS_INSPECTION_REFUSAL);
    expect(isThrownPlatformRefusal(thrown)).toBe(true);

    const result = await throughBoundary("exec", thrown);

    expect(detailsOf(result).error).toBe(PROCESS_INSPECTION_REFUSAL);
    expect(detailsOf(result).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("exec", result))?.exploratory).toBe(true);
    expect(detectToolFailure(failureStoreInput("exec", result))?.exploratory).toBe(true);
  });

  /**
   * The rest of the family, each sentence built by its own shipped producer
   * rather than typed out here, and thrown the way its call site throws it.
   */
  const family: Array<{ what: string; message: string }> = [
    {
      what: "the unattended-approval refusal (gateway)",
      message: buildUnattendedApprovalRefusal({
        host: "gateway",
        gates: describeAskGates({ ask: "on-miss", security: "allowlist", analysisOk: true, allowlistSatisfied: false }),
      }),
    },
    {
      what: "the unattended-approval refusal (node)",
      message: buildUnattendedApprovalRefusal({
        host: "node",
        gates: describeAskGates({ ask: "always", security: "allowlist", analysisOk: true, allowlistSatisfied: true }),
      }),
    },
    {
      what: "the Vault shape refusal",
      message: describeVaultShapeRefusal({
        command: "echo vault:{7a1f} > /tmp/leak",
        analysis: null,
        segments: [],
      }).message,
    },
  ];

  for (const { what, message } of family) {
    it(`marks ${what}`, async () => {
      expect(message.startsWith("exec denied:")).toBe(true);

      const result = await throughBoundary("exec", new PlatformRefusalError(message));

      expect(detailsOf(result).refusal).toBe(true);
      expect(detectToolFailure(bannerInput("exec", result))?.exploratory).toBe(true);
      expect(detectToolFailure(failureStoreInput("exec", result))?.exploratory).toBe(true);
    });
  }
});

describe("red controls: the mark is what decides it", () => {
  it("still records a genuine exec fault as a failure", async () => {
    // The same module's own fault sentence, thrown the way it is thrown there.
    const result = await throughBoundary("exec", new Error("Exec approval request failed."));

    expect(detailsOf(result).refusal).toBeUndefined();
    expect(detectToolFailure(bannerInput("exec", result))?.exploratory).toBe(false);
    expect(detectToolFailure(failureStoreInput("exec", result))?.exploratory).toBe(false);
  });

  it("does not read the refusal out of the sentence", async () => {
    // The exact sentence the shakedown saw, thrown as a plain Error. If this
    // passed as a refusal the fix would be a text match, which is how this
    // defect came back three times before.
    const result = await throughBoundary("exec", new Error(PROCESS_INSPECTION_REFUSAL));

    expect(detailsOf(result).refusal).toBeUndefined();
    expect(detectToolFailure(bannerInput("exec", result))?.exploratory).toBe(false);
  });
});

/**
 * The guard, derived from the source: no `exec denied:` sentence in the exec
 * host modules may be thrown as a bare `Error` again.
 *
 * A behavioural test covers the sentences that exist today. This is what stops
 * the NEXT gate -- a new Vault shape, a new allowlist verdict -- from quietly
 * becoming a turn failure, which is exactly how the sibling defect on the
 * return path came back three times.
 */
const EXEC_HOST_MODULES = [
  "../bash-tools.exec.ts",
  "../bash-tools.exec-host-gateway.ts",
  "../bash-tools.exec-host-node.ts",
  "../bash-tools.exec-host-shared.ts",
  "../bash-tools.exec-node-shell-vault.ts",
];

/** The producers whose whole output is an `exec denied:` sentence. */
const REFUSAL_PRODUCERS = [
  "PROCESS_INSPECTION_REFUSAL",
  "describeVaultShapeRefusal",
  "buildUnattendedApprovalRefusal",
  "envVaultRefusal",
];

/** Every argument expression passed to `new <ctor>(` in this source. */
function argumentsOf(source: string, ctor: string): string[] {
  const opener = `new ${ctor}(`;
  const found: string[] = [];
  let from = source.indexOf(opener);
  while (from !== -1) {
    let depth = 0;
    let index = from + opener.length - 1;
    for (; index < source.length; index += 1) {
      const char = source[index];
      if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    found.push(source.slice(from + opener.length, index));
    from = source.indexOf(opener, index);
  }
  return found;
}

function readModule(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

describe("guard: an exec refusal is never thrown as a bare Error", () => {
  it("throws every exec denial as a PlatformRefusalError", () => {
    let refusals = 0;
    for (const relativePath of EXEC_HOST_MODULES) {
      const source = readModule(relativePath);
      refusals += argumentsOf(source, "PlatformRefusalError").length;
      for (const argument of argumentsOf(source, "Error")) {
        const names = REFUSAL_PRODUCERS.filter((producer) => argument.includes(producer));
        expect(argument.includes("exec denied:"), `${relativePath}: bare Error(${argument.slice(0, 80)})`).toBe(false);
        expect(names, `${relativePath}: bare Error built from ${names.join(", ")}`).toEqual([]);
      }
    }
    // Not vacuous: the modules really do throw refusals, so a rename that
    // emptied this scan would fail here rather than pass silently.
    expect(refusals).toBeGreaterThanOrEqual(10);
  });
});
