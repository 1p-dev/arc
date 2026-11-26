/** @vitest-environment jsdom */
import { act, render } from "@testing-library/react";
import { useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_ITEM_MARK_MS, useRevealSettingsItem } from "./reveal-settings-item";

/** A page that draws its settings late, as a lazy page that then reads does. */
function Page({ item, late, children }: { item: string | null; late: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(!late);
  useRevealSettingsItem(ref, item, "compaction/settings");
  return (
    <div ref={ref}>
      <button type="button" data-testid="draw" onClick={() => setShown(true)} />
      {shown ? children : null}
    </div>
  );
}

const rows = (
  <>
    <section data-settings-item="trigger">Trigger</section>
    <section data-settings-item="idle">Idle</section>
  </>
);

beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => vi.useRealTimers());

// A-1126-39: a link names a setting (`?settings=compaction/settings/idle`); the page brings it into view and marks it.
describe("the setting an address names", () => {
  it("is brought into view and marked for a moment, and no other is", () => {
    const { container } = render(<Page item="idle" late={false}>{rows}</Page>);
    const idle = container.querySelector('[data-settings-item="idle"]') as HTMLElement;
    expect(idle.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(idle.hasAttribute("data-settings-item-target")).toBe(true);
    expect(container.querySelector('[data-settings-item="trigger"]')?.hasAttribute("data-settings-item-target")).toBe(false);
    act(() => vi.advanceTimersByTime(SETTINGS_ITEM_MARK_MS));
    expect(idle.hasAttribute("data-settings-item-target")).toBe(false);
  });

  it("is found when the page draws it after it opened", async () => {
    const { container, getByTestId } = render(<Page item="idle" late>{rows}</Page>);
    expect(container.querySelector("[data-settings-item-target]")).toBeNull();
    await act(async () => {
      getByTestId("draw").click();
    });
    expect(container.querySelector('[data-settings-item="idle"]')?.hasAttribute("data-settings-item-target")).toBe(true);
  });

  it("marks nothing when the address names no setting", () => {
    const { container } = render(<Page item={null} late={false}>{rows}</Page>);
    expect(container.querySelector("[data-settings-item-target]")).toBeNull();
  });
});
