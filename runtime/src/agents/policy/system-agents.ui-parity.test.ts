// The built-in system agents have two copies of their ids in packages with no
// import path between them: the owner here, which the gateway refuses to delete
// or make main by, and the UI's copy in ui/src/lib/agent-project-policy.ts, which
// decides whether the agent page draws Make main agent and Delete. A UI list
// longer than this one hides Delete from an agent the gateway would delete (the
// System tag sat on `main` and eight dev agents on mai when the page read the tag
// instead); a shorter one draws buttons the gateway refuses. The UI module is
// loaded by a computed path so the runtime's type-check never follows it out of
// the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  PASSTHROUGH_AGENT_ID,
  REQUIRED_SYSTEM_AGENT_IDS,
  SYSTEM_AGENT_TAG,
  isRequiredSystemAgentId,
} from "./system-agents.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "..", "ui", "src", "lib", "agent-project-policy.ts");

type UiModule = {
  SYSTEM_AGENT_TAG: string;
  PASSTHROUGH_AGENT_ID: string;
  REQUIRED_SYSTEM_AGENT_IDS: readonly string[];
  isRequiredSystemAgentId: (agentId: string | undefined) => boolean;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("the system agent ids, runtime and UI", () => {
  it("name the same agents", () => {
    expect([...ui.REQUIRED_SYSTEM_AGENT_IDS].toSorted()).toEqual([...REQUIRED_SYSTEM_AGENT_IDS].toSorted());
    expect(ui.PASSTHROUGH_AGENT_ID).toBe(PASSTHROUGH_AGENT_ID);
    expect(ui.SYSTEM_AGENT_TAG).toBe(SYSTEM_AGENT_TAG);
  });

  it("are told apart the same way: by the exact id, never by a look-alike", () => {
    const probes = [
      ...REQUIRED_SYSTEM_AGENT_IDS,
      "main",
      "general",
      "dev-fake-1",
      "system-notes",
      "Passthrough",
      " coordinator",
      "",
    ];
    for (const id of probes) {
      expect(ui.isRequiredSystemAgentId(id), id).toBe(isRequiredSystemAgentId(id));
    }
    expect(ui.isRequiredSystemAgentId(undefined)).toBe(false);
  });
});
