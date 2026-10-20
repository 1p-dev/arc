// What a signed file link signs has two implementations with no import path
// between them: this module, which the file routes verify with and the card
// media sign with, and the browser's copy in ui/src/lib/signed-file-link.ts,
// which `gateway.signedUrl` signs every workspace-file link with. If the two
// disagree, every link the browser mints is refused: pictures, video, PDFs and
// the PowerPoint preview stop loading. The UI module is loaded by a computed
// path so the runtime's type-check never follows it out of the package.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { signedFileLinkMessage } from "./signed-file-link.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "signed-file-link.ts");

type UiModule = { signedFileLinkMessage: typeof signedFileLinkMessage };

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

const LINKS: Array<Parameters<typeof signedFileLinkMessage>[0]> = [
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "Photos/My Cat.png" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "decks/board.pptx", preview: "pdf" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "decks/board.pptx", preview: null },
  { expires: 1_792_000_000, workspaceId: "", path: "/data/state/media/inbound/pic.png" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "odd: name\nwith a line.pptx", preview: "pdf" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "x.pptx", preview: "a:b&c=d" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "x.pptx", preview: "" },
  { expires: 1_792_000_000, workspaceId: "ws-1", path: "Ünïcödé/デッキ.pptx", preview: "pdf" },
];

describe("the runtime's signed link message and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.signedFileLinkMessage).toBe("function");
  });

  it.each(LINKS)("signs the same message for %o", (link) => {
    expect(ui.signedFileLinkMessage(link)).toBe(signedFileLinkMessage(link));
  });

  it("keeps a plain link's message as it always was, so links already minted still verify", () => {
    expect(signedFileLinkMessage({ expires: 1_792_000_000, workspaceId: "ws-1", path: "a/b.png" })).toBe(
      "1792000000:ws-1:a/b.png",
    );
  });

  it("gives a preview its own message, which no plain link's message can equal", () => {
    const preview = signedFileLinkMessage({ expires: 1, workspaceId: "ws-1", path: "deck.pptx", preview: "pdf" });
    expect(preview).toBe("preview=pdf:1:ws-1:deck.pptx");
    // A plain message starts with its expiry, a number; a path cannot carry the grant in from the end.
    expect(signedFileLinkMessage({ expires: 1, workspaceId: "ws-1", path: "deck.pptx:preview=pdf" })).not.toBe(preview);
    expect(signedFileLinkMessage({ expires: 1, workspaceId: "ws-1", path: "deck.pptx", preview: "pdf:1" })).toBe(
      "preview=pdf%3A1:1:ws-1:deck.pptx",
    );
  });
});
