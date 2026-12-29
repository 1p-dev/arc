/** @vitest-environment jsdom */

/** A chat's own picture and its number of agents: what a row draws, its menu's "Change picture", and the dialog that saves it. */
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
// The crop is a canvas, which jsdom has not; it has tests of its own (avatar-crop-dialog.test.tsx).
const crop = vi.hoisted(() => ({ type: "image/webp", content: "abc" as BlobPart }));
vi.mock("@/components/AvatarCropDialog", () => ({
  AvatarCropDialog: ({ file, title, onConfirmBlob }: { file: File | null; title: string; onConfirmBlob: (image: Blob) => void }) => (
    file ? <button type="button" onClick={() => onConfirmBlob(new Blob([crop.content], { type: crop.type }))}>{title}</button> : null
  ),
}));

import ChatPictureDialog, { type ChatPictureDialogProps } from "@/components/sidebar/recent-chats/ChatPictureDialog";
import { ChatRowBody, type ChatRowBodyProps } from "@/components/sidebar/recent-chats/ChatRowBody";
import { chatPicture, chatRowContent } from "@/components/sidebar/recent-chats/chat-picture";
import { CHAT_IMAGE_MAX_BYTES } from "@/components/sidebar/recent-chats/chat-picture-save";
import { GatewayContext } from "@/gateway/store";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

const KEY = "agent:nova:aa:tides";

beforeEach(() => {
  installRowStubs();
  crop.type = "image/webp";
  crop.content = "abc";
  toast.error.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function drawRow(props: Partial<ChatRowBodyProps>) {
  const { container } = render(<button type="button"><ChatRowBody sessionKey={KEY} title="Tide tables" agentName="Nova" {...props} /></button>);
  return {
    row: screen.getByRole("button"),
    picture: () => container.querySelector<HTMLElement>("[data-entry-picture]")!,
    part: (name: string) => container.querySelector<HTMLElement>(`[data-sidebar-chat-${name}]`),
  };
}

describe("a row's picture", () => {
  it("is the chosen image, and the letters when it does not load", () => {
    const { picture } = drawRow(chatRowContent(chatSession(KEY, "Tide tables", { avatarKind: "image", avatarValue: "3f2a" })));
    expect(picture().getAttribute("src")).toContain("/__avatars__/chats/3f2a.webp");
    expect(picture()).toHaveClass("h-10", "w-10", "rounded-full");
    fireEvent.error(picture());
    expect(picture()).toHaveTextContent("TT");
  });

  it("is the chosen icon", () => {
    const { picture } = drawRow({ picture: chatPicture({ avatarKind: "icon", avatarValue: "lucide:brain" }) });
    expect(picture()).toHaveAttribute("data-entry-picture", "icon");
  });

  it.each([[{}], [{ avatarKind: "initials", avatarValue: null }], [{ avatarKind: "image", avatarValue: null }]] as const)("is the letters for %o", (stored) => {
    expect(drawRow({ picture: chatPicture(stored) }).picture()).toHaveTextContent("TT");
  });
});

describe("a row's number of agents", () => {
  it("stands at the right of line two from two up, and is said", () => {
    const { row, part } = drawRow({ agentCount: 2 });
    expect(part("line-two")).toContainElement(part("agent-count"));
    expect(row).toHaveAccessibleName(/2 ?agents$/);
  });

  it.each([[null], [undefined], [0], [1]])("is not there for %s", (agentCount) => {
    expect(drawRow({ agentCount }).part("agent-count")).toBeNull();
  });

  it("gives way to the mark and to the unread count", () => {
    const waiting = drawRow({ agentCount: 3, needsYou: true });
    expect(waiting.part("needs-you")).not.toBeNull();
    expect(waiting.part("agent-count")).toBeNull();
    cleanup();
    const unread = drawRow({ agentCount: 3, unreadCount: 4 });
    expect(unread.part("unread-badge")).toHaveTextContent("4");
    expect(unread.part("agent-count")).toBeNull();
  });
});

describe("Change picture on a row's menu", () => {
  const CHAT = chatSession(KEY, "Tide tables");
  const openMenu = () => {
    const title = screen.getByText("Tide tables");
    fireEvent(title, createEvent.contextMenu(title, { button: 2, clientX: 40, clientY: 12 }));
    return within(screen.getByRole("menu"));
  };

  it("asks for that chat's picture", () => {
    const onMenuAction = vi.fn();
    render(<ChatRowsHarness rows={[CHAT]} onMenuAction={onMenuAction} />);
    fireEvent.click(openMenu().getByRole("menuitem", { name: "Change picture" }));
    expect(onMenuAction).toHaveBeenCalledWith("picture", KEY, false, "Tide tables");
  });

  it("is not on Sidekick's one-line rows, which have no picture", () => {
    render(<ChatRowsHarness rows={[CHAT]} oneLine />);
    const menu = openMenu();
    expect(menu.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(menu.queryByRole("menuitem", { name: "Change picture" })).toBeNull();
  });
});

describe("the dialog that changes a chat's picture", () => {
  const request = vi.fn();
  const saves = () => request.mock.calls.filter(([method]) => method === "sidebar.chats.set_picture").map(([, params]) => params);
  let refusal: string | null;
  beforeEach(() => {
    refusal = null;
    request.mockReset();
    request.mockImplementation(async (method: string) => {
      if (method === "project.avatar.icons.search") return { ok: true, payload: { icons: [] } };
      return refusal === null ? { ok: true, payload: { ok: true } } : { ok: false, error: { code: "INVALID_REQUEST", message: refusal } };
    });
  });

  function openDialog(chat: Partial<ChatPictureDialogProps["chat"]> = {}) {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <ChatPictureDialog chat={{ key: KEY, ...chat }} name="Tide tables" onClose={onClose} onSaved={onSaved} />
      </GatewayContext.Provider>,
    );
    return { onClose, onSaved };
  }
  const showTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });
  function upload() {
    fireEvent.change(screen.getByLabelText("Upload chat image"), { target: { files: [new File(["x"], "boat.png", { type: "image/png" })] } });
    fireEvent.click(screen.getByText("Adjust image"));
  }

  it("saves an icon, has the row read again and closes", async () => {
    const { onClose, onSaved } = openDialog();
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "icon", value: "lucide:brain" } }]);
    expect(onSaved).toHaveBeenCalledWith(KEY);
  });

  it.each(["image/webp", "image/png", "image/jpeg"])("saves a cropped image as the %s the browser made", async (type) => {
    crop.type = type;
    const { onClose } = openDialog();
    upload();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "image", dataUrl: `data:${type};base64,${btoa("abc")}` } }]);
  });

  it("draws an image that is too large again, small enough to be taken", async () => {
    crop.type = "image/png";
    crop.content = new Uint8Array(CHAT_IMAGE_MAX_BYTES + 1);
    const close = vi.fn();
    const sizes: number[][] = [];
    vi.stubGlobal("createImageBitmap", async () => ({ close }));
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(width: number, height: number) { sizes.push([width, height]); }
      getContext() { return { drawImage: vi.fn() }; }
      async convertToBlob({ type }: { type: string }) { return new Blob(["small"], { type }); }
    });
    const { onClose } = openDialog();
    upload();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(sizes).toEqual([[512, 512]]);
    expect(close).toHaveBeenCalledOnce();
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "image", dataUrl: `data:image/png;base64,${btoa("small")}` } }]);
  });

  it("says so where the browser made none of the three kinds, and sends nothing", async () => {
    crop.type = "";
    const { onClose } = openDialog();
    upload();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Pick an icon")));
    expect(saves()).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("takes a chosen picture off again, and has nothing to take off without one", async () => {
    const { onClose } = openDialog({ avatarKind: "icon", avatarValue: "lucide:brain" });
    expect(screen.getByRole("option", { name: "Brain" })).toHaveAttribute("aria-selected", "true");
    showTab("Letters");
    fireEvent.click(screen.getByRole("button", { name: "Use letters" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "initials" } }]);
    cleanup();
    openDialog();
    showTab("Letters");
    expect(screen.getByRole("button", { name: "Use letters" })).toBeDisabled();
  });

  it.each([
    ["the runtime's words when it was refused", "There is no such chat.", "There is no such chat."],
    ["its own words when there are none", "", "The picture could not be changed."],
  ])("says %s, and stays open with the old picture", async (_case, message, said) => {
    refusal = message;
    const { onClose, onSaved } = openDialog();
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(said));
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("option", { name: "Brain" })).toBeEnabled());
  });
});
