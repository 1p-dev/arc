/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  addAttachment: vi.fn(),
  mobile: true,
  editing: true,
}));

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({
    composer: () => ({ addAttachment: state.addAttachment }),
  }),
  useAuiState: (selector: (value: { composer: { isEditing: boolean } }) => unknown) =>
    selector({ composer: { isEditing: state.editing } }),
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

import {
  ComposerAddAttachmentButton,
  useComposerFileInputs,
} from "@/components/assistant-ui/thread/composer";

/**
 * The composer's arrangement in miniature: the inputs are owned by the
 * composer and the paperclip is only a trigger, so the button can come and go
 * without taking a pick in flight with it.
 */
const Harness = ({ withButton = true }: { withButton?: boolean }) => {
  const fileInputs = useComposerFileInputs();
  return (
    <>
      {fileInputs.inputs}
      {withButton && (
        <ComposerAddAttachmentButton
          onTakePhoto={fileInputs.openCamera}
          onChooseFiles={fileInputs.openFiles}
          disabled={fileInputs.disabled}
        />
      )}
    </>
  );
};

beforeEach(() => {
  state.mobile = true;
  state.editing = true;
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("mobile composer attachments", () => {
  it("keeps the file picker and adds a single-photo camera input", () => {
    const { container } = render(<Harness />);
    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]'));

    expect(inputs).toHaveLength(2);
    expect(inputs.find((input) => input.multiple)).toBeDefined();

    const cameraInput = inputs.find((input) => input.getAttribute("capture") === "environment");
    expect(cameraInput).toBeDefined();
    expect(cameraInput?.accept).toBe("image/*");
    expect(cameraInput?.multiple).toBe(false);
  });

  it("opens the camera input from the Take photo action", () => {
    render(<Harness />);
    const clickedInput = { current: null as HTMLInputElement | null };
    const inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function () {
      clickedInput.current = this;
    });

    // The paperclip opens its actions as the one sheet on a phone (mobile shell, section 04).
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Take photo" }));

    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(clickedInput.current?.getAttribute("capture")).toBe("environment");
  });

  it("still attaches the photo when the paperclip has gone", async () => {
    const { container, rerender } = render(<Harness />);
    const cameraInput = container.querySelector<HTMLInputElement>('input[capture="environment"]')!;

    // The button that opened the picker is gone by the time the photo lands --
    // a recorder opening, a rotation, an arriving first message. The input is
    // not the button's, so the file still arrives.
    rerender(<Harness withButton={false} />);
    fireEvent.change(cameraInput, {
      target: { files: [new File(["bytes"], "photo.jpg", { type: "image/jpeg" })] },
    });

    await waitFor(() => expect(state.addAttachment).toHaveBeenCalledTimes(1));
    expect((state.addAttachment.mock.calls[0][0] as File).name).toBe("photo.jpg");
  });

  it("desktop keeps the plain paperclip and both inputs", () => {
    state.mobile = false;
    const { container } = render(<Harness />);

    expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Take photo" })).not.toBeInTheDocument();
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(2);
  });

  it("does not open the picker while the composer is not editing", () => {
    state.editing = false;
    render(<Harness />);
    const inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});

    // The paperclip is off while the composer is not editing, so its sheet of actions cannot open at all.
    const paperclip = screen.getByRole("button", { name: "Attach files" });
    expect(paperclip).toBeDisabled();
    fireEvent.click(paperclip);
    expect(screen.queryByRole("menuitem", { name: "Choose files" })).not.toBeInTheDocument();

    expect(inputClick).not.toHaveBeenCalled();
  });
});
