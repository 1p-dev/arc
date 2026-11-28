/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { appQuestionChoices, appQuestionText } from "@/apps-ui/question-readers";
import { APP_PORT_KINDS } from "./app-frame-protocol";
import { pageOpenCheck, readAppOpen } from "./app-open";
import { APP_WINDOW_OPEN_MESSAGE, readAppWindowOpen } from "./app-open-actions";
import { clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

type QuestionApi = {
  context: (text: unknown, openLink?: ((href: string) => void) | null) => HTMLElement | null;
  openHref: (opener: { open: (kind: string, ref: string) => void }, href: string) => boolean;
};

afterEach(() => {
  clearArcLiveGlobals();
  document.body.innerHTML = "";
});

describe("app open: workspace:// links (A-1127-20)", () => {
  it("parses valid workspace asks and refuses traversal, malformed, or non-workspace refs", () => {
    expect(
      readAppOpen({ t: APP_PORT_KINDS.open, kind: "workspace", ref: "workspace://ws-1/arc/coding-setup.md" }),
    ).toEqual({
      kind: "workspace",
      ref: "workspace://ws-1/arc/coding-setup.md",
    });
    expect(readAppOpen({ t: APP_PORT_KINDS.open, kind: "workspace", ref: "workspace://ws-1/../secret.md" })).toBeNull();
    expect(readAppOpen({ t: APP_PORT_KINDS.open, kind: "workspace", ref: "https://example.com" })).toBeNull();
    expect(
      readAppOpen({ t: APP_PORT_KINDS.open, kind: "workspace", ref: "workspace://ws-1/doc.md", draft: "nope" }),
    ).toBeNull();

    const evt = {
      origin: "https://arc.example.com",
      source: {},
      data: { type: APP_WINDOW_OPEN_MESSAGE, ask: { kind: "workspace", ref: "workspace://ws-1/doc.md" } },
    } as unknown as MessageEvent;
    expect(readAppWindowOpen(evt, "https://arc.example.com")).toBeNull();
  });

  it("checks workspace.get on the viewer's own connection with exact workspace id match", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.get" && params?.id === "ws-ok") {
        return { type: "res" as const, id: "1", ok: true, payload: { workspace: { id: "ws-ok" } } };
      }
      if (method === "workspace.get" && params?.id === "ws-mismatch") {
        return { type: "res" as const, id: "1", ok: true, payload: { workspace: { id: "ws-other" } } };
      }
      return { type: "res" as const, id: "1", ok: false, error: { code: "not_found", message: "Not found" } };
    });
    const check = pageOpenCheck(request, () => "proj-a");

    expect(await check({ kind: "workspace", ref: "workspace://ws-ok/skills/SKILL.md" })).toBe(true);
    expect(await check({ kind: "workspace", ref: "workspace://ws-mismatch/skills/SKILL.md" })).toBe(false);
    expect(await check({ kind: "workspace", ref: "workspace://ws-missing/skills/SKILL.md" })).toBe(false);
  });

  it("renders workspace://, https:// and Arc page links in Live arc question cards and routes them through gw.open", () => {
    (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = {
      questionText: appQuestionText,
      questionChoices: appQuestionChoices,
    };
    runArcLiveScripts(["dom.js", "question.js"]);
    const question = (window as unknown as { ArcLiveQuestion: QuestionApi }).ArcLiveQuestion;

    const open = vi.fn();
    const box = question.context(
      "Review [skill](workspace://ws-1/skills/SKILL.md), [PR #1](https://github.com/1p-dev/arc/pull/1), and [the chat](/chat/agent/main/main).",
      (href) => {
        question.openHref({ open }, href);
      },
    );
    expect(box).not.toBeNull();
    const links = [...(box?.querySelectorAll("a") ?? [])];
    expect(links).toHaveLength(3);
    expect(links[0].className).toBe("ws-link");
    expect(links[0].getAttribute("href")).toBe("#workspace");
    expect(links[0].textContent).toBe("skill");
    expect(links[0].querySelector("svg")).not.toBeNull();

    links.forEach((a) => a.click());
    expect(open.mock.calls).toEqual([
      ["workspace", "workspace://ws-1/skills/SKILL.md"],
      ["link", "https://github.com/1p-dev/arc/pull/1"],
      ["chat", "agent:main:main"],
    ]);
  });
});
