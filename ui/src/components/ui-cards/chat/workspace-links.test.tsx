/** @vitest-environment jsdom */
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import type { CardRecord } from "../host/cardRecord";

function makeCard(spec: CardRecord["spec"], data: Record<string, unknown> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_ws_test_1",
    sessionKey: "agent:main:main",
    projectId: "proj-1",
    title: "Workspace Links",
    spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-11-28T14:00:00.000Z",
    updatedAt: "2026-11-28T14:00:00.000Z",
    answeredEntryId: null,
  };
}

describe("chat card workspace:// links (A-1127-20)", () => {
  const SPEC: CardRecord["spec"] = {
    root: "root",
    components: [
      { id: "root", component: "Column", children: ["link", "card", "body"] },
      { id: "link", component: "Link", href: "workspace://ws-1/arc/coding-setup.md", label: "coding-setup.md" },
      { id: "card", component: "Card", href: "workspace://ws-1/docs/plan.md", child: "card-title" },
      { id: "card-title", component: "Text", text: "Plan document", variant: "h4" },
      { id: "body", component: "Text", text: "Read [the skill](workspace://ws-1/skills/SKILL.md) first." },
    ],
  };

  it("opens Link, Card.href and Markdown workspace:// links through the workspace opener when accessible", () => {
    const open = vi.fn();
    const { container } = render(
      <UiSurface
        card={makeCard(SPEC)}
        onAction={vi.fn()}
        readOnly={false}
        live
        workspaceLink={{ canOpen: (id) => id === "ws-1", open }}
      />,
    );

    const anchors = [...container.querySelectorAll("a")];
    expect(anchors).toHaveLength(3);
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
      "/workspaces/ws-1?file=arc%2Fcoding-setup.md",
      "/workspaces/ws-1?file=docs%2Fplan.md",
      "/workspaces/ws-1?file=skills%2FSKILL.md",
    ]);

    anchors.forEach((a) => fireEvent.click(a));
    expect(open.mock.calls).toEqual([
      ["workspace://ws-1/arc/coding-setup.md"],
      ["workspace://ws-1/docs/plan.md"],
      ["workspace://ws-1/skills/SKILL.md"],
    ]);
  });

  it("renders workspace:// links as plain text with no route when viewer lacks access (or on a read-only share)", () => {
    const open = vi.fn();
    const { container } = render(
      <UiSurface
        card={makeCard(SPEC)}
        onAction={vi.fn()}
        readOnly
        live={false}
        workspaceLink={{ canOpen: () => false, open }}
      />,
    );

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("coding-setup.md");
    expect(container.textContent).toContain("Plan document");
    expect(container.textContent).toContain("Read the skill first.");
    expect(container.innerHTML).not.toContain("/workspaces/ws-1");
    expect(open).not.toHaveBeenCalled();
  });

  it("fails closed when workspaceLink host is omitted on UiSurface", () => {
    const { container } = render(<UiSurface card={makeCard(SPEC)} onAction={vi.fn()} readOnly={false} live />);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.innerHTML).not.toContain("/workspaces/ws-1");
    expect(container.textContent).toContain("coding-setup.md");
    expect(container.textContent).toContain("Read the skill first.");
  });
});
