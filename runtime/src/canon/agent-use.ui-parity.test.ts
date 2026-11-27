// The switch's label and the operator's mark have two copies with no import path between them: the canon owner here
// and the UI's in ui/src/lib/agentUse.ts, which the Accounts row reads. If they drifted, the row would call the switch
// one thing and the refusal another, or fail to say that the operator set it. The UI module is loaded by a computed
// path so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_USE_BY_OPERATOR, AGENT_USE_SWITCH_LABEL } from "./agent-use.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "agentUse.ts");

describe("the agent-use switch's words match the UI's copy", () => {
  it("names the switch and the operator alike", async () => {
    const ui = (await import(uiModule)) as { AGENT_USE_SWITCH_LABEL: string; AGENT_USE_BY_OPERATOR: string };
    expect(ui.AGENT_USE_SWITCH_LABEL).toBe(AGENT_USE_SWITCH_LABEL);
    expect(ui.AGENT_USE_BY_OPERATOR).toBe(AGENT_USE_BY_OPERATOR);
    expect(AGENT_USE_SWITCH_LABEL).toBe("Let my agents use it");
  });
});
