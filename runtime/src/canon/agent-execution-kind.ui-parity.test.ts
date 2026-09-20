// The execution-kind vocabulary has two implementations with no import path
// between them: the canon owner here, read by the schema, the roster projection
// and both access boundaries, and the UI copy in
// ui/src/lib/agentExecutionKind.ts, read by the roster that renders the badge.
// If the two disagree the UI either drops a row's kind or shows the wrong one,
// and the wrong one here means telling an operator that a remote agent is
// local. The UI module is loaded by a computed path so the runtime's type-check
// never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_EXECUTION_KINDS, isAgentExecutionKind, isRemoteAgentExecutionKind } from "./agent-execution-kind.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "agentExecutionKind.ts");

type UiModule = {
  AGENT_EXECUTION_KINDS: readonly string[];
  isAgentExecutionKind: (value: unknown) => boolean;
  isRemoteAgentExecutionKind: (kind: string) => boolean;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the runtime vocabulary and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.isAgentExecutionKind).toBe("function");
    expect(ui.isAgentExecutionKind("a2a")).toBe(true);
  });

  it("names the same kinds in the same order", () => {
    expect([...ui.AGENT_EXECUTION_KINDS]).toEqual([...AGENT_EXECUTION_KINDS]);
  });

  it("recognises the same values", () => {
    for (const value of [...AGENT_EXECUTION_KINDS, "", "remote", "A2A", "webhook"]) {
      expect(ui.isAgentExecutionKind(value)).toBe(isAgentExecutionKind(value));
    }
  });

  it("calls the same kinds remote", () => {
    for (const kind of AGENT_EXECUTION_KINDS) {
      expect(ui.isRemoteAgentExecutionKind(kind)).toBe(isRemoteAgentExecutionKind(kind));
    }
  });
});
