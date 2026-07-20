/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  addAttachment: vi.fn(),
  mobile: true,
}));

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({
    composer: () => ({ addAttachment: state.addAttachment }),
  }),
  useAuiState: (selector: (value: { composer: { isEditing: boolean } }) => unknown) =>
    selector({ composer: { isEditing: true } }),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => state.mobile,
}));

vi.mock("@/components/chat/ComposerActionTooltip", () => ({
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
}));

import { ComposerAddAttachmentButton } from "@/components/assistant-ui/thread/composer";

beforeEach(() => {
  state.mobile = true;
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("mobile composer attachments", () => {
  it("keeps the file picker and adds a single-photo camera input", () => {
    const { container } = render(<ComposerAddAttachmentButton />);
    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]'));

    expect(inputs).toHaveLength(2);
    expect(inputs.find((input) => input.multiple)).toBeDefined();

    const cameraInput = inputs.find((input) => input.getAttribute("capture") === "environment");
    expect(cameraInput).toBeDefined();
    expect(cameraInput?.accept).toBe("image/*");
    expect(cameraInput?.multiple).toBe(false);
  });

  it("opens the camera input from the Take photo action", () => {
    render(<ComposerAddAttachmentButton />);
    const clickedInput = { current: null as HTMLInputElement | null };
    const inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function () {
      clickedInput.current = this;
    });

    fireEvent.click(screen.getByRole("menuitem", { name: "Take photo" }));

    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(clickedInput.current?.getAttribute("capture")).toBe("environment");
  });
});
