/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cancel: vi.fn(),
}));

// The library's cancel primitive is what reaches `chat.abort`; it is replaced by
// a button that records the click, so the tests can say whether stop was sent.
vi.mock("@assistant-ui/react", () => {
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Cancel = ({ children, ...props }: { children?: ReactNode; className?: string; "aria-label"?: string }) => (
    <button type="button" onClick={() => state.cancel()} {...props}>
      {children}
    </button>
  );
  return {
    ComposerPrimitive: new Proxy({}, { get: (_target, key) => (key === "Cancel" ? Cancel : Passthrough) }),
    AttachmentPrimitive: new Proxy({}, { get: () => Passthrough }),
  };
});

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({}),
  useAuiState: () => undefined,
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/components/chat/ComposerActionTooltip", () => ({
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
}));

import { resolveStopControl, StopReplyButton } from "@/components/assistant-ui/thread/composer";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

/**
 * Operator ruling, 2026-09-16: stop does not cancel a compaction. While the
 * session is compacting the stop control is disabled, says "Compacting", and
 * sends no `chat.abort`. The decision reads runtime state only
 * (`useChatIsCompacting`), never the text on screen.
 */
describe("the stop control while compacting", () => {
  it("is disabled and named for what is happening", () => {
    expect(resolveStopControl({ isCompacting: true, isProcessingAudio: false })).toEqual({
      disabled: true,
      title: "Compacting",
      description: expect.stringContaining("cannot be stopped"),
    });
    // Compacting wins over audio processing: the compaction is what the person
    // is waiting on, and the audio cancel would not reach it either.
    expect(resolveStopControl({ isCompacting: true, isProcessingAudio: true }).title).toBe("Compacting");
  });

  it("keeps its ordinary states when nothing is compacting", () => {
    expect(resolveStopControl({ isCompacting: false, isProcessingAudio: false })).toEqual({
      disabled: false,
      title: "Stop reply",
      description: "Stop the agent's current reply.",
    });
    expect(resolveStopControl({ isCompacting: false, isProcessingAudio: true })).toEqual({
      disabled: false,
      title: "Cancel audio processing",
      description: "Stop processing the uploaded audio.",
    });
  });

  it("renders a disabled button that sends nothing", () => {
    render(<StopReplyButton isCompacting isProcessingAudio={false} />);

    const button = screen.getByRole("button", { name: "Compacting" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("data-stop-disabled", "compacting");

    fireEvent.click(button);
    expect(state.cancel).not.toHaveBeenCalled();
  });

  it("control: outside a compaction the same click reaches the cancel primitive", () => {
    render(<StopReplyButton isCompacting={false} isProcessingAudio={false} />);

    const button = screen.getByRole("button", { name: "Stop reply" });
    expect(button).not.toBeDisabled();
    expect(button).not.toHaveAttribute("data-stop-disabled");

    fireEvent.click(button);
    expect(state.cancel).toHaveBeenCalledTimes(1);
  });
});
