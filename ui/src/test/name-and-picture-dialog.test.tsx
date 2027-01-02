/** @vitest-environment jsdom */

import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => state.isMobile,
}));
vi.mock("@/components/AvatarCropDialog", async () => {
  const { Dialog, DialogContent, DialogDescription, DialogTitle } = await vi.importActual<
    typeof import("@/components/ui/dialog")
  >("@/components/ui/dialog");
  return {
    AvatarCropDialog: ({
      file,
      onCancel,
      onConfirmBlob,
      onCloseAutoFocus,
    }: {
      file: File | null;
      onCancel: () => void;
      onConfirmBlob?: (blob: Blob) => void;
      onCloseAutoFocus?: (event: Event) => void;
    }) => (
      <Dialog open={!!file} onOpenChange={(next) => { if (!next) onCancel(); }}>
        <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
          <DialogTitle>Crop mock</DialogTitle>
          <DialogDescription>Mock crop dialog</DialogDescription>
          <button type="button" onClick={() => onConfirmBlob?.(new Blob(["img"], { type: "image/webp" }))}>
            Confirm crop
          </button>
        </DialogContent>
      </Dialog>
    ),
  };
});

import { ProjectNameAndPictureDialog } from "@/components/projects/PicturePicker";
import { INITIALS_PALETTE } from "@/lib/initials-avatar";
import { DEFAULT_PROJECT_ID, type ProjectAvatar } from "@/monitors/projects";

beforeEach(() => {
  state.isMobile = false;
  vi.clearAllMocks();
});
afterEach(cleanup);

function stubObjectUrls(url: string) {
  const prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const createUrl = vi.fn(() => url);
  const revokeUrl = vi.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createUrl });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeUrl });
  return {
    createUrl,
    revokeUrl,
    restore() {
      if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
      else Reflect.deleteProperty(URL, "createObjectURL");
      if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
      else Reflect.deleteProperty(URL, "revokeObjectURL");
    },
  };
}

function renderWindow(overrides: {
  id?: string;
  name?: string;
  avatar?: ProjectAvatar;
  onSaveName?: (name: string) => Promise<void>;
  onSaveAvatar?: (avatar: Exclude<ProjectAvatar, { kind: "image" }>) => Promise<void>;
  onUpload?: (image: Blob) => Promise<void>;
  onSaved?: () => void;
  onSearch?: (query: string) => Promise<Array<{ name: string; label: string }>>;
  onClose?: () => void;
} = {}) {
  const onSaveName = overrides.onSaveName ?? vi.fn().mockResolvedValue(undefined);
  const onSaveAvatar = overrides.onSaveAvatar ?? vi.fn().mockResolvedValue(undefined);
  const onUpload = overrides.onUpload ?? vi.fn().mockResolvedValue(undefined);
  const onSaved = overrides.onSaved ?? vi.fn();
  const onSearch = overrides.onSearch ?? vi.fn().mockResolvedValue([]);
  const onClose = overrides.onClose ?? vi.fn();

  function Harness() {
    const [open, setOpen] = useState(true);
    const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
    return (
      <>
        <button ref={setTrigger} type="button">Entry trigger</button>
        <ProjectNameAndPictureDialog
          project={{
            id: overrides.id ?? "p-atlas",
            name: overrides.name ?? "Atlas Studio",
            avatar: overrides.avatar ?? { kind: "default" },
          }}
          open={open}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
          onSaveName={onSaveName}
          onSaveAvatar={onSaveAvatar}
          onUpload={onUpload}
          onSaved={onSaved}
          onSearch={onSearch}
          returnFocusTo={trigger}
        />
      </>
    );
  }

  render(<Harness />);
  return { onSaveName, onSaveAvatar, onUpload, onSaved, onSearch, onClose };
}

describe("Name and picture window", () => {
  it("opens on the tab of what is chosen now (Letters when automatic, Icons for an icon, Image for an image)", () => {
    renderWindow({ avatar: { kind: "default" } });
    expect(screen.getByRole("tab", { name: "Letters" })).toHaveAttribute("data-state", "active");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    cleanup();

    renderWindow({ avatar: { kind: "icon", value: "lucide:brain" } });
    expect(screen.getByRole("tab", { name: "Icons" })).toHaveAttribute("data-state", "active");
    cleanup();

    renderWindow({ avatar: { kind: "image", value: "rev-1" } });
    expect(screen.getByRole("tab", { name: "Image" })).toHaveAttribute("data-state", "active");
  });

  it("exposes all twelve colour pairs by name, navigates with arrows, and warns on low-contrast custom colours", () => {
    renderWindow();
    const radios = screen.getAllByRole("radio");
    expect(radios.map((node) => node.getAttribute("aria-label"))).toEqual(INITIALS_PALETTE.map((pair) => pair.label));

    fireEvent.click(screen.getByRole("radio", { name: "Emerald" }));
    expect(screen.getByRole("radio", { name: "Emerald" })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(screen.getByRole("radio", { name: "Emerald" }), { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Amber" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Your own colours" }));
    fireEvent.change(screen.getByLabelText("Background colour"), { target: { value: "#ffffff" } });
    fireEvent.change(screen.getByLabelText("Letters colour"), { target: { value: "#eeeeee" } });
    expect(screen.getByText("These letters will be hard to read.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled();
  });

  it("Save sends only what changed (name alone, picture alone, or both)", async () => {
    const nameOnly = renderWindow();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Atlas North" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(nameOnly.onSaveName).toHaveBeenCalledWith("Atlas North"));
    expect(nameOnly.onSaveAvatar).not.toHaveBeenCalled();
    expect(nameOnly.onClose).toHaveBeenCalledOnce();
    cleanup();

    const pictureOnly = renderWindow();
    fireEvent.change(screen.getByRole("textbox", { name: "Letters" }), { target: { value: "कि" } });
    fireEvent.click(screen.getByRole("radio", { name: "Emerald" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(pictureOnly.onSaveAvatar).toHaveBeenCalledWith({
        kind: "initials",
        value: '{"text":"कि","color":"emerald"}',
      }),
    );
    expect(pictureOnly.onSaveName).not.toHaveBeenCalled();
  });

  it("stays open and says which failed when one of the two saves fails, and keeps what was typed", async () => {
    const onSaveName = vi.fn().mockResolvedValue(undefined);
    const onSaveAvatar = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(undefined);
    const { onClose } = renderWindow({ onSaveName, onSaveAvatar });

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Atlas Two" } });
    fireEvent.click(screen.getByRole("radio", { name: "Teal" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/picture could not be saved: disk full/i);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name")).toHaveValue("Atlas Two");

    // Retrying Save only retries the failed picture save, not the already-saved name.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSaveName).toHaveBeenCalledTimes(1);
    expect(onSaveAvatar).toHaveBeenCalledTimes(2);
  });

  it("shows Default Project's name greyed with a note and sends only the picture on Save", async () => {
    const { onSaveName, onSaveAvatar } = renderWindow({ id: DEFAULT_PROJECT_ID, name: "Default Project" });
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.getByText("This project's name can't be changed.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Stone" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onSaveAvatar).toHaveBeenCalledWith({ kind: "initials", value: '{"color":"stone"}' }),
    );
    expect(onSaveName).not.toHaveBeenCalled();
  });

  it("hands focus back to the entry trigger on Cancel and renders a phone sheet with a real title when mobile", async () => {
    renderWindow();
    const trigger = screen.getByRole("button", { name: "Entry trigger", hidden: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    cleanup();

    state.isMobile = true;
    renderWindow();
    expect(screen.getByRole("dialog")).toHaveAttribute("data-sheet-height", "content");
    expect(screen.getByRole("heading", { name: "Name and picture" })).toBeInTheDocument();
  });

  it("replaces machine error codes with plain words while keeping real sentences intact", async () => {
    const onSaveName = vi.fn().mockRejectedValueOnce(new Error("A project with this name already exists."));
    const onSaveAvatar = vi.fn().mockRejectedValueOnce(new Error("invalid_project_avatar_initials"));
    renderWindow({ onSaveName, onSaveAvatar });

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Existing" } });
    fireEvent.click(screen.getByRole("radio", { name: "Teal" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A project with this name already exists.");
    expect(alert).toHaveTextContent("Please try again.");
    expect(alert).not.toHaveTextContent("invalid_project_avatar_initials");
  });

  it("keeps the local image preview and does not re-upload when the image saved but the name failed", async () => {
    const { revokeUrl, restore } = stubObjectUrls("blob:preview-1");
    try {
      const onSaveName = vi
        .fn()
        .mockRejectedValueOnce(new Error("Name already taken."))
        .mockResolvedValueOnce(undefined);
      const onUpload = vi.fn().mockResolvedValue(undefined);
      const { onSaved, onClose } = renderWindow({ onSaveName, onUpload });

      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Taken Name" } });
      fireEvent.change(screen.getByLabelText("Upload image"), {
        target: { files: [new File(["x"], "logo.png", { type: "image/png" })] },
      });
      fireEvent.click(await screen.findByRole("button", { name: "Confirm crop" }));

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/Name already taken\./);
      expect(onUpload).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
      expect(document.querySelector("img[data-entry-picture='image']")?.getAttribute("src")).toBe("blob:preview-1");
      expect(revokeUrl).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Fresh Name" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(onUpload).toHaveBeenCalledTimes(1);
      expect(onSaveName).toHaveBeenCalledTimes(2);
      expect(onSaved).toHaveBeenCalledOnce();
      await waitFor(() => expect(revokeUrl).toHaveBeenCalledWith("blob:preview-1"));
    } finally {
      restore();
    }
  });

  it.each([
    ["desktop dialog", false],
    ["phone sheet", true],
  ])("keeps the %s open when Escape closes the crop dialog and restores focus inside it", async (_label, mobile) => {
    state.isMobile = mobile;
    const { onClose } = renderWindow({ avatar: { kind: "image", value: "rev-1" } });
    const chooseBtn = screen.getByRole("button", { name: "Choose image" });

    fireEvent.change(screen.getByLabelText("Upload image"), {
      target: { files: [new File(["x"], "pic.png", { type: "image/png" })] },
    });
    expect(await screen.findByRole("button", { name: "Confirm crop" })).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm crop" })).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Name and picture" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(chooseBtn));
  });

  it("focuses the Name input on desktop open, closes on Escape, and returns focus to the trigger", async () => {
    const { onClose } = renderWindow();
    const trigger = screen.getByRole("button", { name: "Entry trigger", hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Name")));

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps roving tabIndex on Indigo when no named pair is active, handles arrow keys from own colours, and resets with Use automatic picture", async () => {
    const { onSaveAvatar } = renderWindow({
      avatar: { kind: "initials", value: '{"text":"AS","color":"emerald"}' },
    });
    expect(screen.getByRole("radio", { name: "Emerald" })).toHaveAttribute("tabindex", "0");

    // Picking an icon clears active colour selection so Indigo regains tabIndex 0.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Icons" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Letters" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("radio", { name: "Indigo" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("radio", { name: "Emerald" })).toHaveAttribute("tabindex", "-1");

    // Own colours active -> ArrowRight from Indigo selects Violet.
    fireEvent.click(screen.getByRole("button", { name: "Your own colours" }));
    fireEvent.change(screen.getByLabelText("Background colour"), { target: { value: "#123456" } });
    expect(screen.getByRole("radio", { name: "Indigo" })).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(screen.getByRole("radio", { name: "Indigo" }), { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Violet" })).toHaveAttribute("aria-checked", "true");

    // Use automatic picture resets back to { kind: "default" }.
    fireEvent.click(screen.getByRole("button", { name: "Use automatic picture" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaveAvatar).toHaveBeenCalledWith({ kind: "default" }));
  });

  it("ignores double-click Save, blocks closing while saving, and finishes the original project's save across project switch without touching the new one", async () => {
    const { revokeUrl, restore } = stubObjectUrls("blob:switch-1");
    try {
      let resolveSave!: () => void;
      const onSaveName = vi.fn().mockImplementation(
        () => new Promise<void>((resolve) => { resolveSave = resolve; }),
      );
      const onUpload = vi.fn().mockResolvedValue(undefined);
      const onClose = vi.fn();

      function SwitchHarness() {
        const [projectId, setProjectId] = useState("p-one");
        return (
          <>
            <button type="button" onClick={() => setProjectId("p-two")}>Switch project</button>
            <ProjectNameAndPictureDialog
              project={{ id: projectId, name: projectId === "p-one" ? "One" : "Two", avatar: { kind: "default" } }}
              open
              onClose={onClose}
              onSaveName={onSaveName}
              onSaveAvatar={vi.fn().mockResolvedValue(undefined)}
              onUpload={onUpload}
              onSearch={vi.fn().mockResolvedValue([])}
            />
          </>
        );
      }

      render(<SwitchHarness />);
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "One Renamed" } });
      fireEvent.change(screen.getByLabelText("Upload image"), {
        target: { files: [new File(["x"], "pic.png", { type: "image/png" })] },
      });
      fireEvent.click(await screen.findByRole("button", { name: "Confirm crop" }));

      const saveBtn = screen.getByRole("button", { name: "Save" });
      fireEvent.click(saveBtn);
      fireEvent.click(saveBtn);
      expect(onSaveName).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();

      // Switch projects while save is still in flight: old blob URL is revoked, upload still completes for p-one, and p-two stays open untouched.
      fireEvent.click(screen.getByRole("button", { name: "Switch project", hidden: true }));
      await waitFor(() => expect(revokeUrl).toHaveBeenCalledWith("blob:switch-1"));
      resolveSave();
      await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Name")).toHaveValue("Two");
    } finally {
      restore();
    }
  });

  it("gives the computer window max-w-none on bg-background, and saves on Enter in text fields only when valid and not composing", async () => {
    const first = renderWindow();
    const dialog = screen.getByRole("dialog", { name: "Name and picture" });
    expect(dialog).toHaveClass("max-w-none", "bg-background");

    // Nothing changed -> Enter in Name does nothing.
    const nameInput = screen.getByLabelText("Name");
    fireEvent.keyDown(nameInput, { key: "Enter" });
    expect(first.onSaveName).not.toHaveBeenCalled();

    // Bad letters -> Enter does nothing.
    const lettersInput = screen.getByRole("textbox", { name: "Letters" });
    fireEvent.change(lettersInput, { target: { value: "ABC" } });
    fireEvent.keyDown(lettersInput, { key: "Enter" });
    expect(first.onSaveAvatar).not.toHaveBeenCalled();

    // Clear bad letters, edit Name, IME composing Enter does nothing.
    fireEvent.change(lettersInput, { target: { value: "" } });
    fireEvent.change(nameInput, { target: { value: "Atlas South" } });
    fireEvent.keyDown(nameInput, { key: "Enter", isComposing: true });
    expect(first.onSaveName).not.toHaveBeenCalled();

    // Enter in icon search does not save even when draft has changes.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Icons" }), { button: 0, ctrlKey: false });
    fireEvent.keyDown(screen.getByPlaceholderText("Search icons..."), { key: "Enter" });
    expect(first.onSaveName).not.toHaveBeenCalled();

    // Enter in Name saves once.
    fireEvent.keyDown(nameInput, { key: "Enter" });
    await waitFor(() => expect(first.onSaveName).toHaveBeenCalledTimes(1));
    expect(first.onSaveName).toHaveBeenCalledWith("Atlas South");
    expect(first.onClose).toHaveBeenCalledOnce();
    cleanup();

    // Enter in Letters and custom colour code also save when valid.
    const second = renderWindow();
    const secondLetters = screen.getByRole("textbox", { name: "Letters" });
    fireEvent.change(secondLetters, { target: { value: "AS" } });
    fireEvent.keyDown(secondLetters, { key: "Enter" });
    await waitFor(() => expect(second.onSaveAvatar).toHaveBeenCalledWith({ kind: "initials", value: '{"text":"AS"}' }));
    cleanup();

    const third = renderWindow();
    fireEvent.click(screen.getByRole("button", { name: "Your own colours" }));
    const bgInput = screen.getByLabelText("Background colour");
    fireEvent.change(bgInput, { target: { value: "#123456" } });
    fireEvent.keyDown(bgInput, { key: "Enter" });
    await waitFor(() =>
      expect(third.onSaveAvatar).toHaveBeenCalledWith({
        kind: "initials",
        value: '{"bg":"#123456","fg":"#f0f9ff"}',
      }),
    );
  });
});
