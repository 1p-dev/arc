/** @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The new-chat page's notice slot: one notice at a time, the platform upgrade
 * before the decision model, in the layer the thread draws above the greeting
 * when there is one, inline above the greeting when there is not.
 */

vi.mock("@/components/platform/PlatformUpgradeNotice", () => ({ PlatformUpgradeNotice: () => null }));
vi.mock("@/components/chat-home/notices/UpdatesChoiceNotice", () => ({ UpdatesChoiceNotice: () => null }));
vi.mock("@/components/chat-home/notices/DecisionModelNotice", () => ({ DecisionModelNotice: () => null }));
vi.mock("@/components/chat-home/notices/StarRequestNotice", () => ({ StarRequestNotice: () => null }));

import { HomeNoticesSlotContext } from "@/components/assistant-ui/thread/contexts";
import { HomeNotices } from "@/components/chat-home/notices/HomeNotices";

afterEach(cleanup);

const Upgrade = () => <p>Upgrade ready</p>;
const Decision = () => <p>Set up a decision model</p>;
const Silent = () => null;

describe("HomeNotices", () => {
  it("shows one at a time: every notice after the first that has something to say is hidden", () => {
    const { container } = render(
      <HomeNotices
        notices={[
          { id: "upgrade", Notice: Upgrade },
          { id: "decision", Notice: Decision },
        ]}
      />,
    );
    const stack = container.querySelector<HTMLElement>("[data-home-notices]")!;
    // The rule is CSS (jsdom draws none), so the test pins the rule and the order it acts on.
    expect(stack.className).toContain("[&>*:not(:empty)~*]:hidden");
    const wrappers = [...stack.children].map((child) => (child as HTMLElement).dataset.homeNotice);
    expect(wrappers).toEqual(["upgrade", "decision"]);
    expect(stack.children[0].textContent).toBe("Upgrade ready");
  });

  it("leaves an empty wrapper for a notice with nothing to say, so the next one shows", () => {
    const { container } = render(
      <HomeNotices
        notices={[
          { id: "upgrade", Notice: Silent },
          { id: "decision", Notice: Decision },
        ]}
      />,
    );
    const [first, second] = [...container.querySelector("[data-home-notices]")!.children];
    expect(first).toBeEmptyDOMElement();
    expect(first.className).toContain("empty:hidden");
    expect(second.textContent).toBe("Set up a decision model");
  });

  it("goes into the thread's layer above the greeting when there is one, and inline when there is not", () => {
    const layer = document.createElement("div");
    document.body.appendChild(layer);
    const { container } = render(
      <HomeNoticesSlotContext.Provider value={layer}>
        <HomeNotices notices={[{ id: "decision", Notice: Decision }]} />
      </HomeNoticesSlotContext.Provider>,
    );
    expect(container.querySelector("[data-home-notices]")).toBeNull();
    expect(layer.querySelector("[data-home-notices]")?.textContent).toBe("Set up a decision model");
    cleanup();
    layer.remove();

    const inline = render(<HomeNotices notices={[{ id: "decision", Notice: Decision }]} />);
    expect(inline.container.querySelector("[data-home-notices]")?.className).toContain("[&>*:not(:empty)]:mb-6");
  });
});
