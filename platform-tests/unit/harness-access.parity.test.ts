import { describe, expect, it } from "vitest";
import {
  HARNESS_CHANGE_SCOPES,
  HARNESS_SCOPE_COLUMNS,
  scopeOf,
} from "../../runtime/src/agents/agent-harness/scope.js";
import { accessColumns, HARNESS_ACCESS_OPTIONS } from "../../ui/src/lib/harness-access.js";
import { HARNESS_ACCESS } from "../../ui/src/lib/harness-agents.js";

/**
 * What a harness agent may change is the runtime's setting (`agents/agent-harness/scope.ts`), and the agent page keeps
 * copies it cannot import: the three values and the columns each is stored as (`ui/src/lib/harness-access.ts`, which
 * weighs a change before it is sent). This fails when a copy drifts from the one mapping the runtime exports.
 */

describe("the page's copy of what a harness agent may change", () => {
  it("names the runtime's three values, narrowest first", () => {
    expect([...HARNESS_ACCESS]).toEqual([...HARNESS_CHANGE_SCOPES]);
    expect(HARNESS_ACCESS_OPTIONS.map((option) => option.value)).toEqual([...HARNESS_CHANGE_SCOPES]);
  });

  it.each(HARNESS_CHANGE_SCOPES)("stores %s as the runtime does", (scope) => {
    expect(accessColumns(scope)).toEqual(HARNESS_SCOPE_COLUMNS[scope]);
  });

  it.each(HARNESS_CHANGE_SCOPES)("reads the columns it writes for %s back as that value", (scope) => {
    expect(scopeOf(accessColumns(scope))).toBe(scope);
  });
});
