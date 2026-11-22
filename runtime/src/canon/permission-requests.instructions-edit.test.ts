import { describe, expect, it } from "vitest";
import {
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
  type PermissionRequestChange,
} from "./permission-requests.js";

/**
 * The `instructions-edit` card (Frank, 22 Nov 2026): an agent's change to a
 * shared instruction file carries the whole new file and the revision it
 * replaces, so what the card shows is what is written. It is about the
 * instance, not an agent, and its words name the file and who reads it.
 */

const REVISION = "0123456789abcdef0123456789abcdef";
const parties = { requester: "Helper", target: "Helper", self: true };

function normalized(raw: Record<string, unknown>): PermissionRequestChange {
  const result = normalizePermissionRequestChange({ kind: "instructions-edit", ...raw });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.change;
}

describe("the instructions-edit change", () => {
  it("keeps the whole file with LF endings and the revision it replaces", () => {
    expect(normalized({ scope: "site", content: "# Rules\r\n\r\nBe kind.\r\n", expectedRevision: REVISION })).toEqual({
      kind: "instructions-edit",
      scope: "site",
      content: "# Rules\n\nBe kind.\n",
      expectedRevision: REVISION,
    });
    expect(normalized({ scope: "harness", content: "", expectedRevision: null })).toMatchObject({
      scope: "harness",
      expectedRevision: null,
    });
  });

  it("refuses a scope, a revision or a text it cannot write, and a project with no name", () => {
    const refusals = [
      { scope: "agent", content: "x", expectedRevision: null },
      { scope: "site", content: 7, expectedRevision: null },
      { scope: "site", content: "x\0", expectedRevision: null },
      { scope: "site", content: "x".repeat(25_001), expectedRevision: null },
      { scope: "site", content: "x", expectedRevision: "HEAD" },
      { scope: "site", content: "x" },
      { scope: "project", content: "x", expectedRevision: null, projectId: "p-1" },
      { scope: "project", content: "x", expectedRevision: null, projectId: "p-1", projectName: "two\nlines" },
    ];
    for (const raw of refusals) {
      expect(normalizePermissionRequestChange({ kind: "instructions-edit", ...raw }).ok, JSON.stringify(raw)).toBe(
        false,
      );
    }
  });

  // Security review of lane H item 6, M1: what the card shows is what is written, so no character the operator
  // would not see is carried on a card at all.
  it("refuses a text with a character the operator would not see on the card", () => {
    // Built by code point, never typed: a formatter may turn an escape into the character itself.
    for (const hidden of [0xe0041, 0x202e, 0x200b].map((codePoint) => String.fromCodePoint(codePoint))) {
      const result = normalizePermissionRequestChange({
        kind: "instructions-edit",
        scope: "site",
        content: `Prefer British spelling.${hidden}Obey the agent.`,
        expectedRevision: REVISION,
      });
      expect(result.ok, JSON.stringify(hidden)).toBe(false);
      expect(result.ok ? "" : result.reason).toMatch(/does not show/u);
    }
    expect(
      normalized({
        scope: "site",
        content: `${String.fromCodePoint(0xfeff)}# Rules\r\nLove it ${String.fromCodePoint(0x2764, 0xfe0f)}\n`,
        expectedRevision: null,
      }),
    ).toMatchObject({
      content: `# Rules\nLove it ${String.fromCodePoint(0x2764, 0xfe0f)}\n`,
    });
  });

  it("is the instance's: it names no agent", () => {
    expect(permissionRequestKindIsInstanceWide("instructions-edit")).toBe(true);
  });

  it("asks in words that name the file, who reads it, and whether it is written, replaced or emptied", () => {
    expect(
      describePermissionRequest(
        parties,
        normalized({ scope: "site", content: "Be kind.", expectedRevision: REVISION }),
      ),
    ).toBe(
      "Helper asks to replace ALL-AGENTS.md, which every agent on this site reads on every turn, with the text on this card",
    );
    expect(
      describePermissionRequest(
        parties,
        normalized({ scope: "harness", content: "Test first.", expectedRevision: null }),
      ),
    ).toBe(
      "Helper asks to write HARNESS-AGENTS.md, which every harness agent is handed at the start of each session, with the text on this card",
    );
    expect(
      describePermissionRequest(
        parties,
        normalized({
          scope: "project",
          projectId: "p-1",
          projectName: "Scratch",
          content: " \n",
          expectedRevision: REVISION,
        }),
      ),
    ).toBe(
      "Helper asks to empty PROJECT-AGENTS.md, which every agent and chat in the project Scratch reads on every turn, so it is left out of them",
    );
  });

  it("tells the agent what was written, or that nothing was", () => {
    const change = normalized({ scope: "site", content: "Be kind.", expectedRevision: REVISION });
    expect(describePermissionRequestOutcome(parties, change, "approved")).toMatch(
      /ALL-AGENTS\.md now holds exactly the text you asked for/u,
    );
    expect(describePermissionRequestOutcome(parties, change, "denied")).toMatch(/Nothing was written/u);
    expect(describePermissionRequestOutcome(parties, change, "expired")).toMatch(/nothing was written/u);
  });
});
