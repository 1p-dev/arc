/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { MemberDetail } from "@/components/chat/AgentSlider";

/**
 * "Shared with you", everywhere a person meets an agent.
 *
 * WHY AN INVENTORY AND NOT JUST A RENDER. The defect this guards is not a
 * component that draws the badge wrongly; it is a surface that never asks. Each
 * of these was written before shared agents existed, each takes a row straight
 * off the roster, and each would go on quietly presenting somebody else's agent
 * as one of ours for as long as nobody happened to look at that page with an
 * import in the list. So the list is named, and a surface that drops the badge
 * fails here rather than in a screenshot six weeks later.
 *
 * The two deliberate exclusions are named too, with what would have to change
 * before they join. A silent exclusion is the same defect as a missing badge.
 */

const UI_SRC = path.resolve(__dirname, "..");

function source(relative: string): string {
  return fs.readFileSync(path.join(UI_SRC, relative), "utf8");
}

/** Every surface that renders an agent's name from a roster row. */
const MUST_BADGE: ReadonlyArray<[string, string]> = [
  ["pages/Agents.tsx", "the gallery"],
  ["pages/agents/AgentIdentity.tsx", "the page that is about one agent, on its Info tab"],
  ["pages/ActiveAgents.tsx", "the conversations somebody may stop"],
  ["pages/Index.tsx", "the two pickers on the home page"],
  ["components/AgentPicker.tsx", "the shared picker, reused by the chat filter"],
  ["components/dashboard/RunTable.tsx", "the dashboard's running and finished work"],
  ["components/chat/AgentSlider.tsx", "the strip's detail popup, shared with the team map"],
  ["components/assistant-ui/thread/ChatHeaderControls.tsx", "the chat's own facts panel"],
  ["components/assistant-ui/thread/AssistantMessage.tsx", "who wrote a reply"],
  ["components/chat/TeamChatMessageCard.tsx", "who wrote a teammate message"],
  ["components/a2a/ShareCard.tsx", "the card a shared agent is offered on"],
];

/**
 * Surfaces that read the roster and deliberately do not badge, each with the
 * fact that would have to change first.
 */
const NOT_YET: ReadonlyArray<[string, string]> = [
  [
    "components/chat/SubagentInline.tsx",
    "delegating work to an agent on another installation is not built, so a subagent cannot be remote",
  ],
  [
    "components/sidebar/SidebarNewChatPencil.tsx",
    "it names the scoped agent in its label alone, with no room for a badge and no decision attached to it",
  ],
];

describe("the shared-agent badge, surface by surface", () => {
  it.each(MUST_BADGE)("%s marks an agent that runs elsewhere (%s)", (file) => {
    const text = source(file);
    expect(text, `${file} does not import RemoteAgentBadge`).toContain("RemoteAgentBadge");
    // Imported and USED. An import left behind by a deleted JSX block is the
    // shape this would otherwise pass against.
    expect(text, `${file} imports RemoteAgentBadge without rendering one`).toContain("<RemoteAgentBadge");
  });

  it.each(NOT_YET)("%s is still a deliberate gap (%s)", (file) => {
    // Asserted to still BE a gap, so the list shrinks rather than rotting into
    // a record of things that were fixed years ago.
    expect(source(file)).not.toContain("<RemoteAgentBadge");
  });

  it("reads the execution kind on every surface, never the id", () => {
    // `isRemoteAgent` is the one predicate, and the reason it is not
    // `!agentRunsLocally` is that an undescribed row is neither. A surface
    // recognising an import by its id prefix would badge a local agent the
    // moment somebody named one `a2a-helper`.
    for (const [file] of MUST_BADGE) {
      const text = source(file);
      expect(text, `${file} should decide with isRemoteAgent`).toMatch(
        /isRemoteAgent|senderIsRemoteAgent|RemoteAgentBadge \/>/,
      );
    }
  });
});

afterEach(cleanup);

/** The one member row the strip and the team map both draw. */
function member(agent: { id: string; name: string; executionKind?: string }) {
  return {
    m: { key: `agent:${agent.id}:x`, agentId: agent.id } as never,
    agent: { id: agent.id, name: agent.name, isDefault: false, sessions: { count: 0 }, ...agent } as never,
    name: agent.name,
    isParent: false,
  } as never;
}

describe("the detail popup the strip and the team map share", () => {
  it("marks the teammate that runs elsewhere, and only that one", () => {
    render(
      <>
        <MemberDetail member={member({ id: "a2a:peer_1:planner", name: "Planner", executionKind: "a2a" })} now={0} />
        <MemberDetail member={member({ id: "researcher", name: "Researcher", executionKind: "embedded" })} now={0} />
      </>,
    );

    const planner = screen.getByText("Planner").parentElement;
    const researcher = screen.getByText("Researcher").parentElement;
    expect(planner?.querySelector("[data-remote-agent-badge]")).not.toBeNull();
    expect(researcher?.querySelector("[data-remote-agent-badge]")).toBeNull();
    expect(document.querySelectorAll("[data-remote-agent-badge]")).toHaveLength(1);
  });

  it("leaves a row the roster never described unmarked", () => {
    // `agentOf` synthesises `{ id, isDefault: false }` for an id with no roster
    // entry, which carries no execution kind. Undescribed is not remote, and it
    // is not local either: nothing on this popup depends on it being local, so
    // the honest answer is no badge.
    render(<MemberDetail member={member({ id: "ghost", name: "Ghost" })} now={0} />);
    expect(document.querySelectorAll("[data-remote-agent-badge]")).toHaveLength(0);
  });
});
