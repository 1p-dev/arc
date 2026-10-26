// The text rule has two implementations with no import path between them: the
// tab's `readTextBytes` in ui/src/lib/file-mime.ts, which decides whether a
// file opens in the text editor, and the runtime's `classifyShareText`, which
// decides whether a send carries a patch. If they disagreed, the person would
// edit a file as text and its send would say "binary", or the reverse. This
// pin runs both over one corpus. The UI module is loaded by a computed path so
// the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { classifyShareText } from "./send-details.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "file-mime.ts");

type UiModule = { readTextBytes: (bytes: Uint8Array) => { text: string } | null };

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

const encoder = new TextEncoder();

const CORPUS: Array<[string, Uint8Array]> = [
  ["empty", new Uint8Array()],
  ["ascii", encoder.encode("hello\nworld\n")],
  ["utf-8 with accents", encoder.encode("café — naïve\n")],
  ["utf-8 mark", new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62])],
  ["utf-16le with mark", new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])],
  ["utf-16be with mark", new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x62])],
  ["utf-16le without mark", new Uint8Array([0x61, 0x00, 0x62, 0x00])],
  ["nul near the start", new Uint8Array([0x61, 0x00, 0x62])],
  [
    "nul past the sniff window",
    (() => {
      const bytes = new Uint8Array(9000).fill(0x61);
      bytes[8500] = 0;
      return bytes;
    })(),
  ],
  ["invalid utf-8", new Uint8Array([0xc3, 0x28, 0x61])],
  ["lone continuation byte", new Uint8Array([0x80])],
  ["utf-16 mark then nul text", new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00])],
  ["png header", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])],
  ["crlf text", encoder.encode("a\r\nb\r\n")],
];

describe("send details text rule matches the tab's", () => {
  it.each(CORPUS)("%s reads the same on both sides", (_name, bytes) => {
    const runtime = classifyShareText(bytes);
    const tab = ui.readTextBytes(bytes);
    expect(runtime === null).toBe(tab === null);
    if (runtime !== null && tab !== null) {
      expect(runtime).toBe(tab.text);
    }
  });
});
