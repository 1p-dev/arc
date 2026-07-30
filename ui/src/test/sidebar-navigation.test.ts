/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  afterNextPaint,
  beginSidebarChatNavigation,
  beginSidebarPageNavigation,
  finishSidebarChatChromeHandoff,
  finishSidebarNavigation,
  type AnimationFrameHost,
} from "@/lib/sidebar-navigation";

afterEach(() => {
  finishSidebarNavigation();
  document.body.replaceChildren();
});

describe("sidebar navigation feedback", () => {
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
      <button data-chat-right-panel-toggle="true">Open panel</button>
      <div data-chat-header-controls="true">Info and actions</div>
      <form data-composer-active-frame="true">Focused composer</form>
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
    expect(document.querySelector("[data-sidebar-preserved-right-panel-toggle]")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(document.querySelector("[data-sidebar-preserved-chat-header-controls]")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(document.querySelector("[data-chat-right-panel-toggle]")).toHaveStyle({
      visibility: "hidden",
    });
    expect(document.querySelector("[data-chat-header-controls]")).toHaveStyle({
      visibility: "hidden",
    });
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
    expect(document.querySelector("[data-sidebar-preserved-right-panel-toggle]")).toBeNull();
    expect(document.querySelector("[data-sidebar-preserved-chat-header-controls]")).toBeNull();
    expect(document.querySelector("[data-chat-right-panel-toggle]")).not.toHaveStyle({
      visibility: "hidden",
    });
    expect(document.querySelector("[data-chat-header-controls]")).not.toHaveStyle({
      visibility: "hidden",
    });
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

  it("holds chat chrome until the replacement workspace mounts", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <a data-sidebar-navigation-row id="destination" href="/chat/main/session">Chat</a>
      </div>
      <div data-chat-transcript-region>Old transcript</div>
      <button data-chat-right-panel-toggle="true">Open panel</button>
      <div data-chat-header-controls="true">Info and actions</div>
    `;

    expect(beginSidebarChatNavigation(document.querySelector("#destination")!)).toBe(true);
    document.querySelector("[data-chat-right-panel-toggle]")?.remove();
    document.querySelector("[data-chat-header-controls]")?.remove();

    finishSidebarNavigation();
    expect(document.querySelector("[data-sidebar-preserved-right-panel-toggle]")).not.toBeNull();
    expect(document.querySelector("[data-sidebar-preserved-chat-header-controls]")).not.toBeNull();

    finishSidebarChatChromeHandoff();
    expect(document.querySelector("[data-sidebar-preserved-right-panel-toggle]")).toBeNull();
    expect(document.querySelector("[data-sidebar-preserved-chat-header-controls]")).toBeNull();
  });

  it("shares immediate selection feedback with routed sidebar menu rows", () => {
    document.body.innerHTML = `
      <div data-sidebar-navigation-scope>
        <button data-sidebar-navigation-parent-key="manage">Manage</button>
        <button data-sidebar-navigation-parent-key="system">System</button>
        <a data-sidebar-navigation-row data-sidebar-navigation-current="true" id="current" href="/jobs">Jobs</a>
        <a data-sidebar-navigation-row data-sidebar-navigation-parent-keys="manage system" id="destination" href="/usage">Usage</a>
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
