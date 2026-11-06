/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  afterNextPaint,
  beginChatSurfaceNavigation,
  beginSidebarChatNavigation,
  beginSidebarPageNavigation,
  finishSidebarNavigation,
  preserveSidebarComposerFocusFrame,
  pushSidebarChatHistoryEntry,
  type AnimationFrameHost,
} from "@/lib/sidebar-navigation";

afterEach(() => {
  finishSidebarNavigation();
  document.body.replaceChildren();
});

describe("sidebar navigation feedback", () => {
  it("gives a chat-to-chat move from the strip or the map the same feedback, with no row to mark", () => {
    expect(beginChatSurfaceNavigation(document)).toBe(false);
    expect(document.documentElement.dataset.sidebarChatNavigationPending).toBeUndefined();

    document.body.innerHTML = `<div data-chat-transcript-region>Old transcript</div>`;
    expect(beginChatSurfaceNavigation(document)).toBe(true);
    expect(document.documentElement.dataset.sidebarChatNavigationPending).toBe("true");
    finishSidebarNavigation();
    expect(document.documentElement.dataset.sidebarChatNavigationPending).toBeUndefined();
  });

  it("pushes opened chats into browser history", () => {
    const navigate = vi.fn();

    pushSidebarChatHistoryEntry(navigate, "agent:main:session-id");

    expect(navigate.mock.calls).toEqual([["/chat/agent/main/session-id"]]);
  });

  it("selects the destination row and blanks only the mounted transcript", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <div data-sidebar-navigation-row data-sidebar-navigation-current="true">
          <button id="current">Current chat</button>
        </div>
        <div data-sidebar-navigation-row>
          <button id="destination">Destination chat</button>
        </div>
      </div>
      <div data-chat-transcript-region>Old transcript</div>
      <div data-chat-composer>Composer stays mounted</div>
      <form data-composer-active-frame="true">
        <input id="composer" />
      </form>
      <div data-composer-model-controls data-visible="true">
        <span data-composer-model-label>Claude Opus 4.8</span>
        <span data-composer-effort-label>High</span>
        <button data-composer-context-indicator data-context-percentage="62.5">
          Context
        </button>
      </div>
    `;

    const current = document.querySelector<HTMLElement>("#current")!;
    const destination = document.querySelector<HTMLElement>("#destination")!;
    document.querySelector<HTMLElement>("#composer")!.focus();
    preserveSidebarComposerFocusFrame();
    destination.focus();

    expect(beginSidebarChatNavigation(destination)).toBe(true);
    expect(current.closest("[data-sidebar-navigation-row]")).toHaveAttribute(
      "data-navigation-active",
      "false",
    );
    expect(destination.closest("[data-sidebar-navigation-row]")).toHaveAttribute(
      "data-navigation-active",
      "true",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-chat-navigation-pending",
      "true",
    );
    expect(document.documentElement).not.toHaveAttribute(
      "data-sidebar-page-navigation-pending",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-chat-controls-preserved",
      "true",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-chat-model-label",
      "Claude Opus 4.8",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-chat-effort-label",
      "High",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-chat-context-percentage",
      "62.5",
    );
    expect(document.querySelector("[data-composer-active-frame]")).toHaveAttribute(
      "data-preserve-navigation-focus",
      "true",
    );

    finishSidebarNavigation();
    expect(document.documentElement).not.toHaveAttribute(
      "data-sidebar-chat-navigation-pending",
    );
    expect(document.querySelector("[data-navigation-active]")).toBeNull();
    expect(document.documentElement).not.toHaveAttribute(
      "data-sidebar-chat-controls-preserved",
    );
    expect(document.querySelector("[data-composer-active-frame]")).not.toHaveAttribute(
      "data-preserve-navigation-focus",
    );
  });

  it("uses the whole page surface when no persistent chat composer is mounted", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <a data-sidebar-navigation-row id="destination" href="/chat/main/session">Chat</a>
      </div>
    `;

    expect(beginSidebarChatNavigation(document.querySelector("#destination")!)).toBe(true);
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-page-navigation-pending",
      "true",
    );
    expect(document.documentElement).not.toHaveAttribute(
      "data-sidebar-chat-navigation-pending",
    );
  });

  it("shares immediate selection feedback with routed sidebar menu rows", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <button data-sidebar-navigation-parent-key="manage">Manage</button>
        <button data-sidebar-navigation-parent-key="system">System</button>
        <a data-sidebar-navigation-row data-sidebar-navigation-current="true" id="current" href="/jobs">Jobs</a>
        <a data-sidebar-navigation-row data-sidebar-navigation-parent-keys="manage system" id="destination" href="/admin/usage">Usage</a>
      </div>
    `;

    expect(beginSidebarPageNavigation(document.querySelector("#destination")!)).toBe(true);
    expect(document.querySelector("#current")).toHaveAttribute(
      "data-navigation-active",
      "false",
    );
    expect(document.querySelector("#destination")).toHaveAttribute(
      "data-navigation-active",
      "true",
    );
    expect(document.documentElement).toHaveAttribute(
      "data-sidebar-page-navigation-pending",
      "true",
    );
    expect(document.querySelector('[data-sidebar-navigation-parent-key="manage"]')).toHaveAttribute(
      "data-navigation-parent-active",
      "true",
    );
    expect(document.querySelector('[data-sidebar-navigation-parent-key="system"]')).toHaveAttribute(
      "data-navigation-parent-active",
      "true",
    );
  });

  it("clears the previous parent chain when the destination has no parent", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <button data-sidebar-navigation-parent-key="manage" class="active">Manage</button>
        <button data-sidebar-navigation-parent-key="system" class="active">System</button>
        <a data-sidebar-navigation-row id="destination" href="/jobs">Jobs</a>
      </div>
    `;

    beginSidebarPageNavigation(document.querySelector("#destination")!);

    expect(document.querySelector('[data-sidebar-navigation-parent-key="manage"]')).toHaveAttribute(
      "data-navigation-parent-active",
      "false",
    );
    expect(document.querySelector('[data-sidebar-navigation-parent-key="system"]')).toHaveAttribute(
      "data-navigation-parent-active",
      "false",
    );
  });

  // Dashboard is a link and a section (private-repo/1p/plans/ui-shell/ B65). Its own page is
  // where it is the selected row, so a click on it must not paint it in the
  // section tone, which outranks the selected tone in the stylesheet.
  it("paints a group row that is its own destination as selected, not as the section", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <a data-sidebar-navigation-row data-sidebar-navigation-parent-key="dashboard" id="dashboard" href="/dashboard">Dashboard</a>
        <a data-sidebar-navigation-row data-sidebar-navigation-current="true" data-sidebar-navigation-parent-keys="dashboard" id="jobs" href="/jobs">Jobs</a>
        <button data-sidebar-navigation-parent-key="manage">Manage</button>
      </div>
    `;

    beginSidebarPageNavigation(document.querySelector("#dashboard")!);

    expect(document.querySelector("#dashboard")).toHaveAttribute("data-navigation-active", "true");
    expect(document.querySelector("#dashboard")).not.toHaveAttribute("data-navigation-parent-active");
    expect(document.querySelector("#jobs")).toHaveAttribute("data-navigation-active", "false");
    expect(document.querySelector('[data-sidebar-navigation-parent-key="manage"]')).toHaveAttribute(
      "data-navigation-parent-active",
      "false",
    );

    // A child's click still tones its parent row as the section.
    finishSidebarNavigation();
    beginSidebarPageNavigation(document.querySelector("#jobs")!);
    expect(document.querySelector("#dashboard")).toHaveAttribute("data-navigation-parent-active", "true");
  });

  it("waits for one browser paint before starting routed work", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextHandle = 1;
    const host: AnimationFrameHost = {
      requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
        const handle = nextHandle++;
        callbacks.set(handle, callback);
        return handle;
      }),
      cancelAnimationFrame: vi.fn((handle: number) => {
        callbacks.delete(handle);
      }),
    };
    const routedWork = vi.fn();

    afterNextPaint(routedWork, host);
    const firstFrame = callbacks.get(1)!;
    callbacks.delete(1);
    firstFrame(0);
    expect(routedWork).not.toHaveBeenCalled();

    const secondFrame = callbacks.get(2)!;
    callbacks.delete(2);
    secondFrame(16);
    expect(routedWork).toHaveBeenCalledOnce();
  });

  it("keeps only the latest destination active across rapid clicks", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <div data-sidebar-navigation-row data-sidebar-navigation-current="true">
          <button id="current">Current chat</button>
        </div>
        <div data-sidebar-navigation-row>
          <button id="first">First destination</button>
        </div>
        <div data-sidebar-navigation-row>
          <button id="second">Second destination</button>
        </div>
      </div>
    `;

    const first = document.querySelector<HTMLElement>("#first")!;
    const second = document.querySelector<HTMLElement>("#second")!;
    beginSidebarChatNavigation(first);
    beginSidebarChatNavigation(second);

    expect(first.closest("[data-sidebar-navigation-row]")).toHaveAttribute(
      "data-navigation-active",
      "false",
    );
    expect(second.closest("[data-sidebar-navigation-row]")).toHaveAttribute(
      "data-navigation-active",
      "true",
    );
    expect(document.querySelectorAll('[data-navigation-active="true"]')).toHaveLength(1);
  });
});
