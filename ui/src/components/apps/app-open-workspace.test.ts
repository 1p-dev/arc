/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { appQuestionChoices, appQuestionText } from "@/apps-ui/question-readers";
import { APP_PORT_KINDS, type AppPortMessage } from "./app-frame-protocol";
import { pageOpenCheck, readAppOpen } from "./app-open";
import { APP_WINDOW_OPEN_MESSAGE, readAppWindowOpen } from "./app-open-actions";
import { relayAppPort, type PortLike } from "./app-relay";
import { clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

type QuestionApi = {
  context: (
    text: unknown,
    openLink?: ((href: string) => void) | null,
    checkWorkspace?: ((href: string) => Promise<boolean> | boolean) | null,
  ) => HTMLElement | null;
  openHref: (opener: { open: (kind: string, ref: string) => void }, href: string) => boolean;
};

afterEach(() => {
  clearArcLiveGlobals();
  document.body.innerHTML = "";
});

function res(ok: boolean, payload?: unknown) {
  return { type: "res" as const, id: "1", ok, payload };
}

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

  it("enforces both workspace.get and the app project fence (project workspace, linked, default or global)", async () => {
    let activeProject = "proj-a";
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.get") {
        const id = params?.id;
        if (id === "ws-proj-a-default") return res(true, { workspace: { id: "ws-proj-a-default", isDefault: false } });
        if (id === "ws-proj-a-linked") return res(true, { workspace: { id: "ws-proj-a-linked", isDefault: false } });
        if (id === "ws-instance-default") return res(true, { workspace: { id: "ws-instance-default", isDefault: true } });
        if (id === "ws-global") return res(true, { workspace: { id: "ws-global", isDefault: false } });
        if (id === "ws-proj-b-only") return res(true, { workspace: { id: "ws-proj-b-only", isDefault: false } });
        if (id === "ws-mismatch") return res(true, { workspace: { id: "ws-other", isDefault: true } });
        return res(false, undefined);
      }
      if (method === "project.get") {
        if (params?.projectId === "proj-a") return res(true, { project: { id: "proj-a", defaultWorkspaceId: "ws-proj-a-default" } });
        if (params?.projectId === "proj-b") return res(true, { project: { id: "proj-b", defaultWorkspaceId: "ws-proj-b-only" } });
        return res(false, undefined);
      }
      if (method === "project.links.list" && params?.entityType === "workspace") {
        if (params?.projectId === "proj-a") {
          return res(true, { links: [{ projectId: "proj-a", entityType: "workspace", entityId: "ws-proj-a-linked" }] });
        }
        return res(true, { links: [] });
      }
      if (method === "workspace.list") {
        return res(true, [
          { id: "ws-proj-a-default", isDefault: false, globalAccess: null },
          { id: "ws-proj-a-linked", isDefault: false, globalAccess: null },
          { id: "ws-instance-default", isDefault: true, globalAccess: null },
          { id: "ws-global", isDefault: false, globalAccess: "use" },
          { id: "ws-proj-b-only", isDefault: false, globalAccess: null },
        ]);
      }
      return res(false, undefined);
    });
    const check = pageOpenCheck(request, () => activeProject);

    // Allowed in proj-a: project workspace, linked workspace, instance default, global workspace.
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-a-default/SKILL.md" })).toBe(true);
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-a-linked/notes.md" })).toBe(true);
    expect(await check({ kind: "workspace", ref: "workspace://ws-instance-default/readme.md" })).toBe(true);
    expect(await check({ kind: "workspace", ref: "workspace://ws-global/shared.md" })).toBe(true);

    // Refused in proj-a: workspace belonging only to proj-b (even though workspace.get succeeds for the operator),
    // mismatched workspace.get id, and nonexistent workspace.
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-b-only/secret.md" })).toBe(false);
    expect(await check({ kind: "workspace", ref: "workspace://ws-mismatch/SKILL.md" })).toBe(false);
    expect(await check({ kind: "workspace", ref: "workspace://ws-missing/SKILL.md" })).toBe(false);

    // Switching the app's project flips the fence: proj-b can reach ws-proj-b-only and no longer reaches proj-a's.
    activeProject = "proj-b";
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-b-only/secret.md" })).toBe(true);
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-a-default/SKILL.md" })).toBe(false);
    expect(await check({ kind: "workspace", ref: "workspace://ws-proj-a-linked/notes.md" })).toBe(false);
  });

  it("relays canOpen preflight only for workspace asks and answers allowed/denied without probing other kinds", async () => {
    const posted: AppPortMessage[] = [];
    const port: PortLike = {
      postMessage: (message) => posted.push(message),
      onmessage: null,
      close: vi.fn(),
    };
    const onCanOpen = vi.fn(async (ask: { kind: string; ref: string }) => ask.ref.startsWith("workspace://ws-ok/"));
    relayAppPort(port, { request: vi.fn() }, { onCanOpen });

    port.onmessage?.({ data: { t: APP_PORT_KINDS.canOpen, id: "1", kind: "workspace", ref: "workspace://ws-ok/a.md" } } as MessageEvent);
    port.onmessage?.({ data: { t: APP_PORT_KINDS.canOpen, id: "2", kind: "workspace", ref: "workspace://ws-no/b.md" } } as MessageEvent);
    port.onmessage?.({ data: { t: APP_PORT_KINDS.canOpen, id: "3", kind: "chat", ref: "agent:main:main" } } as MessageEvent);
    await Promise.resolve();
    await Promise.resolve();

    expect(onCanOpen).toHaveBeenCalledTimes(2);
    expect(posted).toEqual([
      { t: APP_PORT_KINDS.canOpenRes, id: "3", allowed: false },
      { t: APP_PORT_KINDS.canOpenRes, id: "1", allowed: true },
      { t: APP_PORT_KINDS.canOpenRes, id: "2", allowed: false },
    ]);
  });

  it("renders workspace:// links in Live arc as plain text until access resolves, and upgrades only allowed links", async () => {
    (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = {
      questionText: appQuestionText,
      questionChoices: appQuestionChoices,
    };
    runArcLiveScripts(["dom.js", "question.js"]);
    const question = (window as unknown as { ArcLiveQuestion: QuestionApi }).ArcLiveQuestion;

    let resolveAllowed!: (ok: boolean) => void;
    let resolveDenied!: (ok: boolean) => void;
    const checkWorkspace = vi.fn((ref: string) => {
      if (ref.includes("ws-ok")) {
        return new Promise<boolean>((resolve) => {
          resolveAllowed = resolve;
        });
      }
      return new Promise<boolean>((resolve) => {
        resolveDenied = resolve;
      });
    });

    const open = vi.fn();
    const box = question.context(
      "Review [skill](workspace://ws-ok/skills/SKILL.md), [secret](workspace://ws-other/secret.md), [PR #1](https://github.com/1p-dev/arc/pull/1), and [the chat](/chat/agent/main/main).",
      (href) => {
        question.openHref({ open }, href);
      },
      checkWorkspace,
    );
    expect(box).not.toBeNull();
    document.body.appendChild(box!);

    // Before access resolves: workspace links are plain text (NO <a href="#workspace">), while https & chat links draw.
    expect([...box!.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/1p-dev/arc/pull/1",
      "/chat/agent/main/main",
    ]);
    expect(box!.querySelector('a[href="#workspace"]')).toBeNull();
    expect(box!.textContent).toContain("skill");
    expect(box!.textContent).toContain("secret");

    resolveAllowed(true);
    resolveDenied(false);
    await Promise.resolve();
    await Promise.resolve();

    // After resolution: only ws-ok upgraded to a.ws-link; ws-other remains plain text with no anchor.
    const links = [...box!.querySelectorAll("a")];
    expect(links).toHaveLength(3);
    expect(links[0].className).toBe("ws-link");
    expect(links[0].getAttribute("href")).toBe("#workspace");
    expect(links[0].textContent).toBe("skill");
    expect(links[0].querySelector("svg")).not.toBeNull();
    expect(links.some((a) => a.textContent === "secret")).toBe(false);

    links.forEach((a) => a.click());
    expect(open.mock.calls).toEqual([
      ["workspace", "workspace://ws-ok/skills/SKILL.md"],
      ["link", "https://github.com/1p-dev/arc/pull/1"],
      ["chat", "agent:main:main"],
    ]);
  });
});
