/** @vitest-environment jsdom */

/** A chat's own picture and its number of agents: what a row draws, its menu's "Change picture", and the Name and picture dialog that saves it. */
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

import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import ChatPictureDialog, { type ChatPictureDialogProps } from "@/components/sidebar/recent-chats/ChatPictureDialog";
import { ChatRowBody, type ChatRowBodyProps } from "@/components/sidebar/recent-chats/ChatRowBody";
import { chatPicture, chatRowContent, supportsChatInitials } from "@/components/sidebar/recent-chats/chat-picture";
import { CHAT_IMAGE_MAX_BYTES } from "@/components/sidebar/recent-chats/chat-picture-save";
import { GatewayContext } from "@/gateway/store";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

const KEY = "agent:nova:aa:tides";

let prevCreateObjectURL: PropertyDescriptor | undefined;
let prevRevokeObjectURL: PropertyDescriptor | undefined;

beforeEach(() => {
  installRowStubs();
  crop.type = "image/webp";
  crop.content = "abc";
  toast.error.mockClear();
  toast.success.mockClear();
  prevCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  prevRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: vi.fn(() => "blob:chat-preview") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (prevCreateObjectURL) Object.defineProperty(URL, "createObjectURL", prevCreateObjectURL);
  else Reflect.deleteProperty(URL, "createObjectURL");
  if (prevRevokeObjectURL) Object.defineProperty(URL, "revokeObjectURL", prevRevokeObjectURL);
  else Reflect.deleteProperty(URL, "revokeObjectURL");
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

  it("is the chosen letters and colours, and falls back to automatic letters on a bad value", () => {
    const pair = drawRow({
      picture: chatPicture({ avatarKind: "initials", avatarValue: '{"text":"WL","color":"teal"}' }),
    });
    expect(pair.picture()).toHaveTextContent("WL");
    expect(pair.picture().className).toContain("bg-teal-100");
    cleanup();

    const custom = drawRow({
      picture: chatPicture({ avatarKind: "initials", avatarValue: '{"text":"FN","bg":"#1e3a5f","fg":"#f0f9ff"}' }),
    });
    expect(custom.picture()).toHaveTextContent("FN");
    expect(custom.picture().style.backgroundColor).toBe("rgb(30, 58, 95)");
    expect(custom.picture().style.color).toBe("rgb(240, 249, 255)");
    cleanup();

    const bad = drawRow({
      picture: chatPicture({ avatarKind: "initials", avatarValue: '{"text":"🚀"}' }),
    });
    expect(bad.picture()).toHaveTextContent("TT");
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

  it("is not offered when the runtime does not advertise chat.avatar.initials", () => {
    expect(supportsChatInitials({ methods: ["sidebar.chats.set_picture"], capabilities: ["avatar.initials"] })).toBe(false);
    expect(supportsChatInitials({ methods: ["sidebar.chats.set_picture"], capabilities: ["avatar.initials", "chat.avatar.initials"] })).toBe(true);
    render(<ChatRowsHarness rows={[CHAT]} canChangePicture={false} />);
    const menu = openMenu();
    expect(menu.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(menu.queryByRole("menuitem", { name: "Change picture" })).toBeNull();
  });
});

describe("the dialog that changes a chat's name and picture", () => {
  const request = vi.fn();
  const saves = () => request.mock.calls.filter(([method]) => method === "sidebar.chats.set_picture").map(([, params]) => params);
  const renames = () => request.mock.calls.filter(([method]) => method === "sessions.title.set").map(([, params]) => params);
  let refusal: string | null;
  let renameRefused: boolean;
  beforeEach(() => {
    refusal = null;
    renameRefused = false;
    request.mockReset();
    request.mockImplementation(async (method: string) => {
      if (method === "project.avatar.icons.search") return { ok: true, payload: { icons: [] } };
      if (method === "sessions.title.set") {
        return renameRefused ? { ok: false, error: { code: "INVALID_REQUEST", message: "owner_only" } } : { ok: true, payload: { ok: true } };
      }
      return refusal === null ? { ok: true, payload: { ok: true } } : { ok: false, error: { code: "INVALID_REQUEST", message: refusal } };
    });
  });

  function openDialog(
    chat: Partial<ChatPictureDialogProps["chat"]> = {},
    extra: Partial<Pick<ChatPictureDialogProps, "title" | "agentName">> = {},
  ) {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <ChatPictureDialog
          chat={{ key: KEY, ...chat }}
          title={extra.title ?? "Tide tables"}
          agentName={extra.agentName ?? "Nova"}
          onClose={onClose}
          onSaved={onSaved}
        />
      </GatewayContext.Provider>,
    );
    return { onClose, onSaved };
  }
  const showTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });
  function upload() {
    fireEvent.change(screen.getByLabelText("Upload image"), { target: { files: [new File(["x"], "boat.png", { type: "image/png" })] } });
    fireEvent.click(screen.getByText("Adjust image"));
  }

  it("opens with a round preview, changes only the preview until Save, and saves an icon", async () => {
    const { onClose, onSaved } = openDialog();
    const dialog = screen.getByRole("dialog", { name: "Name and picture" });
    expect(dialog.querySelector("[data-entry-picture]")).toHaveClass("rounded-full");
    expect(screen.getByLabelText("Name")).toHaveAttribute("maxlength", "64");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    showTab("Icons");
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    expect(saves()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "icon", value: "lucide:brain" } }]);
    expect(renames()).toEqual([]);
    expect(onSaved).toHaveBeenCalledWith(KEY);
  });

  it("saves chosen letters and colours, and uses agent letters for an unnamed chat", async () => {
    const { onClose } = openDialog({}, { title: NEW_CHAT_TITLE, agentName: "Marlow" });
    const dialog = screen.getByRole("dialog", { name: "Name and picture" });
    expect(dialog.querySelector("[data-entry-picture]")).toHaveTextContent(/^MA$/);

    fireEvent.change(screen.getByRole("textbox", { name: "Letters" }), { target: { value: "WL" } });
    fireEvent.click(screen.getByRole("radio", { name: "Teal" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "initials", value: '{"text":"WL","color":"teal"}' } }]);
    expect(renames()).toEqual([]);
  });

  it("renames via renameSession without touching the picture when only the name changed", async () => {
    const { onClose, onSaved } = openDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Spring tide tables" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(renames()).toEqual([{ sessionKey: KEY, title: "Spring tide tables" }]);
    expect(saves()).toEqual([]);
    expect(onSaved).toHaveBeenCalledWith(KEY);
  });

  it.each(["image/webp", "image/png", "image/jpeg"])("saves a cropped image as the %s the browser made", async (type) => {
    crop.type = type;
    const { onClose } = openDialog();
    upload();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(sizes).toEqual([[512, 512]]);
    expect(close).toHaveBeenCalledOnce();
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "image", dataUrl: `data:image/png;base64,${btoa("small")}` } }]);
  });

  it("says so where the browser made none of the three kinds, and sends nothing", async () => {
    crop.type = "";
    const { onClose } = openDialog();
    upload();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Pick an icon/);
    expect(saves()).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("takes a chosen picture off again with Use automatic picture, and disables it when already automatic", async () => {
    const { onClose } = openDialog({ avatarKind: "icon", avatarValue: "lucide:brain" });
    expect(screen.getByRole("option", { name: "Brain" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Use automatic picture" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saves()).toEqual([{ sessionKey: KEY, picture: { kind: "initials" } }]);
    cleanup();
    openDialog();
    expect(screen.getByRole("button", { name: "Use automatic picture" })).toBeDisabled();
  });

  it.each([
    ["the runtime's words when it was refused", "There is no such chat.", "The picture could not be saved: There is no such chat."],
    ["its own words when there are none", "", "The picture could not be saved: Please try again."],
  ])("says %s, and stays open with the draft", async (_case, message, said) => {
    refusal = message;
    const { onClose, onSaved } = openDialog();
    showTab("Icons");
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(said);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
  });

  it("keeps the dialog open and preserves the typed title when renaming fails", async () => {
    renameRefused = true;
    const { onClose, onSaved } = openDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed tide" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The name could not be saved: Please try again.");
    expect(screen.getByLabelText("Name")).toHaveValue("Renamed tide");
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
