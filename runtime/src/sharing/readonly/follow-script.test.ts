/**
 * A Live page follows its chat in place (Frank, 2026-11-16: "the browser
 * should scroll down when it receives new text"): the page's own script, run
 * on pages the renderer drew, against a stand-in layout and fetch.
 *
 * - A reader at the bottom is taken to each new message; one who scrolled up
 *   stays put and is offered "New messages ↓", which takes them down.
 * - An unchanged copy (304) changes nothing; an ended one (404) stops the page
 *   and says so; a hidden tab asks nothing until it is shown.
 * - The page's files open in a panel beside the chat, from their previews,
 *   one tab each; Escape closes it and gives focus back (Frank, 2026-11-16).
 *   A PDF opens in the browser's own viewer there, or as a line and its links
 *   where the browser shows none in a page, and a Live update that did not
 *   change it keeps the viewer.
 * - A Copy carries the same script for its panel and never asks for updates.
 */

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { READONLY_FOLLOW_NEAR_PX } from "./follow-script.js";
import { renderReadonlyPage, renderReadonlyPreview } from "./render.js";
import { READONLY_LIVE_POLL_MS, READONLY_VIEWER_SPLIT, type ReadonlySnapshot } from "./types.js";

type PageWindow = Window & typeof globalThis;
// jsdom ships no types here; the two members this test uses, declared.
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (
    html: string,
    options: { url: string; runScripts: "dangerously"; beforeParse: (window: PageWindow) => void },
  ) => { window: PageWindow };
};

const TOKEN = "A".repeat(43); // secret-scan-ok: a token-shaped placeholder
const URL_PATH = `/__a2a__/read/${TOKEN}`;
const VIEWPORT = 800;

function snapshot(replies: number): ReadonlySnapshot {
  const items: ReadonlySnapshot["items"] = [{ kind: "operator", at: 1, text: "Plan the shoot", files: [] }];
  for (let n = 1; n <= replies; n += 1) {
    items.push({ kind: "agent", at: n + 1, parts: [{ type: "text", text: `Reply ${n}.` }] });
  }
  return {
    v: 1,
    title: "Spring shoot",
    takenAt: 1_763_300_000_000,
    operatorName: "Frank",
    agentName: "Mai",
    agentMessages: "show",
    items,
    files: [],
    live: true,
  };
}

function withFiles(replies: number, offered: boolean): ReadonlySnapshot {
  const taken = snapshot(replies);
  if (offered) {
    taken.files = [
      { id: "plan", name: "plan.md", mimeType: "text/plain", bytes: 12 },
      { id: "notes", name: "notes.txt", mimeType: "text/plain", bytes: 9 },
    ];
    taken.shared = [0, 1];
  }
  return taken;
}

function livePage(replies: number, version: string, offered = false): string {
  return renderReadonlyPage(withFiles(replies, offered), TOKEN, { live: true, access: "anyone", version });
}

function copyPage(): string {
  return renderReadonlyPage(withFiles(2, true), TOKEN, { live: false, access: "anyone" });
}

// A PDF's header and the binary comment real ones carry; built from bytes, never typed as text.
const PDF_BYTES = Buffer.concat([Buffer.from("%PDF-1.4\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]);

function withPdf(replies: number): ReadonlySnapshot {
  const taken = snapshot(replies);
  taken.files = [{ id: "brief", name: "brief.pdf", mimeType: "application/pdf", bytes: PDF_BYTES.length }];
  taken.shared = [0];
  return taken;
}

function pdfPage(live: boolean, replies = 2, version = "v1"): string {
  return renderReadonlyPage(withPdf(replies), TOKEN, { live, access: "anyone", version });
}

/** The PDF's preview page, as the route draws it from these bytes. */
function pdfPreview(bytes = PDF_BYTES): string {
  return renderReadonlyPreview(withPdf(2), 0, TOKEN, bytes);
}

/** A file's preview page, as the route draws it. */
function previewPage(index: number, text: string): string {
  return renderReadonlyPreview(withFiles(2, true), index, TOKEN, Buffer.from(text, "utf8"));
}

type Answer = { status: number; body?: string; type?: string };

/** What the reader's browser keeps: a width kept from an earlier visit, or storage that refuses. */
type Storage = { kept?: string; refuses?: boolean };

/** The page in a window with a layout of its own: each message 300 px tall, a viewport of 800. */
function open(html: string, storage: Storage = {}) {
  const timers = new Map<number, { run: () => void; ms: number }>();
  let nextTimer = 1;
  const asks: Array<{ path: string; version: string | null }> = [];
  const answers: Answer[] = [];
  const view = { top: 0, hidden: false };
  const dom = new JSDOM(html, {
    url: `https://p1.example${URL_PATH}`,
    runScripts: "dangerously",
    beforeParse(window) {
      if (storage.kept !== undefined) {
        window.localStorage.setItem(READONLY_VIEWER_SPLIT.key, storage.kept);
      }
      if (storage.refuses) {
        // As a private window or blocked site data does: every read and write throws.
        const refuse = () => {
          throw new Error("storage refused");
        };
        window.Storage.prototype.getItem = refuse;
        window.Storage.prototype.setItem = refuse;
      }
      const isRoot = (el: Element) => el === el.ownerDocument.documentElement;
      const height = () => 400 + 300 * (window.document.querySelector(".thread")?.children.length ?? 0);
      const max = () => Math.max(0, height() - VIEWPORT);
      Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get(this: Element) {
          return isRoot(this) ? height() : 0;
        },
      });
      Object.defineProperty(window.HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get(this: Element) {
          return isRoot(this) ? VIEWPORT : 0;
        },
      });
      Object.defineProperty(window.HTMLElement.prototype, "scrollTop", {
        configurable: true,
        get(this: Element) {
          return isRoot(this) ? view.top : 0;
        },
        set(this: Element, top: number) {
          if (isRoot(this)) {
            view.top = top;
          }
        },
      });
      window.HTMLElement.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
        if (isRoot(this) && typeof options === "object") {
          view.top = Math.min(max(), Math.max(0, options.top ?? 0));
          window.dispatchEvent(new window.Event("scroll"));
        }
      } as typeof window.HTMLElement.prototype.scrollTo;
      Object.defineProperty(window.document, "hidden", { configurable: true, get: () => view.hidden });
      window.matchMedia = ((query: string) => ({ matches: false, media: query })) as typeof window.matchMedia;
      window.requestAnimationFrame = ((run: FrameRequestCallback) => {
        run(0);
        return 0;
      }) as typeof window.requestAnimationFrame;
      window.setTimeout = ((run: () => void, ms: number) => {
        const id = nextTimer++;
        timers.set(id, { run, ms });
        return id;
      }) as unknown as typeof window.setTimeout;
      window.clearTimeout = ((id: number) => {
        timers.delete(id);
      }) as typeof window.clearTimeout;
      window.fetch = (async (input: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        asks.push({ path: String(input), version: headers.get("If-None-Match") });
        const answer = answers.shift() ?? { status: 304 };
        return {
          status: answer.status,
          type: answer.type ?? "basic",
          headers: new Headers(),
          text: async () => answer.body ?? "",
        };
      }) as unknown as typeof window.fetch;
    },
  });
  const { window } = dom;
  const doc = window.document;
  // jsdom may have no PointerEvent; a MouseEvent carries the same type and position, without a pointer id.
  const Pointer = (window as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? window.MouseEvent;
  const max = () => Math.max(0, doc.documentElement.scrollHeight - VIEWPORT);
  return {
    doc,
    asks,
    view,
    max,
    pill: () => doc.querySelector<HTMLButtonElement>(".follow .pill"),
    note: () => doc.querySelector<HTMLParagraphElement>(".follow .note"),
    pending: () => timers.size,
    /** How long the waiting poll waits. */
    waits: () => [...timers.values()][0]?.ms,
    /** The reader scrolls to this offset. */
    scrollTo(top: number) {
      view.top = top;
      window.dispatchEvent(new window.Event("scroll"));
    },
    /** The next ask is answered with this (and the asks after it with `then`); the waiting timer fires, and the page applies the answer. */
    async poll(answer: Answer, ...then: Answer[]) {
      answers.push(answer, ...then);
      const [id, timer] = [...timers.entries()][0] ?? [];
      expect(timer, "a poll was waiting").toBeDefined();
      timers.delete(id);
      timer?.run();
      await settle();
    },
    /** The reader presses a link, its next ask answered with this. */
    async press(link: Element | null, answer: Answer, init: MouseEventInit = {}) {
      answers.push(answer);
      link?.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));
      await settle();
    },
    /** The files panel's width, as the page's script set it. */
    panelWidth: () => doc.documentElement.style.getPropertyValue("--viewer-w"),
    /** What the reader's browser kept of it. */
    kept: () => (storage.refuses ? null : window.localStorage.getItem(READONLY_VIEWER_SPLIT.key)),
    /** A pointer (a mouse or a finger) on the divider: down, along these x positions, then up. */
    drag(xs: number[], lift = true) {
      const split = doc.querySelector(".viewer-split");
      const send = (type: string, clientX: number) =>
        split?.dispatchEvent(
          new Pointer(type, { bubbles: true, cancelable: true, button: 0, clientX, pointerId: 7 } as MouseEventInit),
        );
      send("pointerdown", xs[0] ?? 0);
      for (const x of xs.slice(1)) {
        send("pointermove", x);
      }
      if (lift) {
        send("pointerup", xs.at(-1) ?? 0);
      }
    },
    key(key: string, shiftKey = false) {
      doc
        .querySelector(".viewer-split")
        ?.dispatchEvent(new window.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    },
    innerWidth: window.innerWidth,
    async setHidden(hidden: boolean) {
      view.hidden = hidden;
      doc.dispatchEvent(new window.Event("visibilitychange"));
      await settle();
    },
  };
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("a Live page follows the chat in place", () => {
  it("opens at the newest message, and a reader at the bottom is taken to each new one", async () => {
    const page = open(livePage(2, "v1"));
    expect(page.view.top).toBe(page.max());
    expect(page.pending()).toBe(1);
    await page.poll({ status: 200, body: livePage(3, "v2") });
    expect(page.asks).toEqual([{ path: URL_PATH, version: '"v1"' }]);
    expect(page.doc.body.textContent).toContain("Reply 3.");
    expect(page.view.top).toBe(page.max());
    expect(page.pill()?.classList.contains("on")).toBe(false);
    // The next ask names the version it now holds.
    await page.poll({ status: 304 });
    expect(page.asks.at(-1)?.version).toBe('"v2"');
  });

  it(`counts a reader within ${READONLY_FOLLOW_NEAR_PX} px of the bottom as at the bottom`, async () => {
    const page = open(livePage(3, "v1"));
    page.scrollTo(page.max() - READONLY_FOLLOW_NEAR_PX + 10);
    await page.poll({ status: 200, body: livePage(4, "v2") });
    expect(page.view.top).toBe(page.max());
  });

  it("leaves a reader who scrolled up where they are, offers New messages, and takes them down when pressed", async () => {
    const page = open(livePage(3, "v1"));
    const first = page.doc.querySelector(".thread")?.firstElementChild;
    page.scrollTo(100);
    await page.poll({ status: 200, body: livePage(4, "v2") });
    expect(page.view.top).toBe(100);
    expect(page.doc.body.textContent).toContain("Reply 4.");
    expect(page.pill()?.classList.contains("on")).toBe(true);
    expect(page.pill()?.textContent).toBe("New messages ↓");
    // What did not change is kept as it was, not drawn again.
    expect(page.doc.querySelector(".thread")?.firstElementChild).toBe(first);
    page.pill()?.click();
    expect(page.view.top).toBe(page.max());
    expect(page.pill()?.classList.contains("on")).toBe(false);
  });

  it("puts in a files list that appears, and takes out one that goes, without drawing the messages again", async () => {
    const page = open(livePage(2, "v1"));
    const thread = page.doc.querySelector(".thread");
    const first = thread?.firstElementChild;
    await page.poll({ status: 200, body: livePage(2, "v2", true) });
    expect(page.doc.querySelector(".shared")?.textContent).toContain("plan.md");
    expect(page.doc.querySelector(".thread")).toBe(thread);
    expect(thread?.firstElementChild).toBe(first);
    await page.poll({ status: 200, body: livePage(3, "v3") });
    expect(page.doc.querySelector(".shared")).toBeNull();
    expect(page.doc.querySelector(".thread")).toBe(thread);
    expect(thread?.firstElementChild).toBe(first);
    expect(thread?.textContent).toContain("Reply 3.");
    expect([...(page.doc.querySelector("main")?.children ?? [])].map((el) => el.tagName)).toEqual([
      "HEADER",
      "DIV",
      "FOOTER",
    ]);
  });

  it("hides New messages once the reader scrolls down to it themselves", async () => {
    const page = open(livePage(3, "v1"));
    page.scrollTo(0);
    await page.poll({ status: 200, body: livePage(4, "v2") });
    expect(page.pill()?.classList.contains("on")).toBe(true);
    page.scrollTo(page.max());
    expect(page.pill()?.classList.contains("on")).toBe(false);
  });

  it("changes nothing on an unchanged copy (304) and asks again later", async () => {
    const page = open(livePage(2, "v1"));
    const before = page.doc.querySelector("main")?.innerHTML;
    await page.poll({ status: 304 });
    expect(page.doc.querySelector("main")?.innerHTML).toBe(before);
    expect(page.pending()).toBe(1);
  });

  it("stops and says so when its link stops working (ended, expired or a new link)", async () => {
    const page = open(livePage(2, "v1"));
    await page.poll({ status: 404 });
    expect(page.pending()).toBe(0);
    expect(page.note()?.hidden).toBe(false);
    expect(page.note()?.textContent).toBe("This share has ended. This page will not update again.");
    expect(page.doc.querySelector(".meta.live")?.textContent).toBe(
      "This share has ended. This page will not update again.",
    );
    // What the reader had stays on the page.
    expect(page.doc.body.textContent).toContain("Reply 2.");
  });

  it("stops when a signed-in reader's session ran out, and says to reload", async () => {
    const page = open(livePage(2, "v1"));
    await page.poll({ status: 0, type: "opaqueredirect" });
    expect(page.pending()).toBe(0);
    expect(page.note()?.textContent).toBe("You have been signed out. Reload this page to sign in again.");
  });

  it("stops asking once the copy is made a Copy, showing it as one", async () => {
    const page = open(livePage(2, "v1"));
    const frozen = renderReadonlyPage(snapshot(3), TOKEN, { live: false, access: "anyone" });
    await page.poll({ status: 200, body: frozen });
    expect(page.doc.body.textContent).toContain("Reply 3.");
    expect(page.doc.querySelector(".kicker")?.textContent).toBe("Snapshot");
    expect(page.pending()).toBe(0);
  });

  it(`asks every ${READONLY_LIVE_POLL_MS / 1000} s, backs off after a failure and returns to that pace after a success`, async () => {
    const page = open(livePage(2, "v1"));
    expect(page.waits()).toBe(READONLY_LIVE_POLL_MS);
    await page.poll({ status: 503 });
    expect(page.waits()).toBe(READONLY_LIVE_POLL_MS * 2);
    await page.poll({ status: 429 });
    expect(page.waits()).toBe(READONLY_LIVE_POLL_MS * 4);
    await page.poll({ status: 304 });
    expect(page.waits()).toBe(READONLY_LIVE_POLL_MS);
  });

  it("asks nothing while the tab is hidden, and asks at once when it is shown again", async () => {
    const page = open(livePage(2, "v1"));
    await page.setHidden(true);
    expect(page.pending()).toBe(0);
    expect(page.asks).toHaveLength(0);
    await page.setHidden(false);
    expect(page.asks).toHaveLength(1);
    expect(page.pending()).toBe(1);
  });
});

describe("the file panel", () => {
  it("opens a shared file in a tab beside the chat, from its preview, and Escape closes it and gives focus back", async () => {
    const page = open(copyPage());
    const link = page.doc.querySelector<HTMLAnchorElement>('.shared a[data-file="plan"]');
    link?.focus();
    await page.press(link, { status: 200, body: previewPage(0, "# Shoot plan") });
    expect(page.asks).toEqual([{ path: `${URL_PATH}/p/plan`, version: null }]);
    const viewer = page.doc.querySelector<HTMLElement>(".viewer");
    expect(viewer?.hidden).toBe(false);
    expect(page.doc.body.classList.contains("viewing")).toBe(true);
    const tab = page.doc.querySelector('.viewer-tab[data-file="plan"]');
    expect(tab?.getAttribute("aria-selected")).toBe("true");
    expect(tab?.textContent).toContain("plan.md");
    expect(page.doc.querySelector(".viewer-body h1")?.textContent).toBe("Shoot plan");
    // The page itself is not left for the preview.
    expect(page.doc.querySelector("main .thread")).not.toBeNull();
    page.doc.dispatchEvent(new page.doc.defaultView!.KeyboardEvent("keydown", { key: "Escape" }));
    expect(viewer?.hidden).toBe(true);
    expect(page.doc.querySelectorAll(".viewer-tab")).toHaveLength(0);
    expect(page.doc.activeElement).toBe(link);
  });

  it("opens a second file in a second tab, and closing the last tab closes the panel", async () => {
    const page = open(copyPage());
    await page.press(page.doc.querySelector('.shared a[data-file="plan"]'), {
      status: 200,
      body: previewPage(0, "# Shoot plan"),
    });
    await page.press(page.doc.querySelector('.shared a[data-file="notes"]'), {
      status: 200,
      body: previewPage(1, "<b>not bold</b>"),
    });
    const tabs = [...page.doc.querySelectorAll(".viewer-tab")];
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    expect(page.doc.querySelector(".viewer-body pre")?.textContent).toBe("<b>not bold</b>");
    expect(page.doc.querySelector(".viewer-body b")).toBeNull();
    for (const tab of tabs) {
      tab.querySelector(".x")?.dispatchEvent(new page.doc.defaultView!.MouseEvent("click", { bubbles: true }));
      await settle();
    }
    expect(page.doc.querySelector<HTMLElement>(".viewer")?.hidden).toBe(true);
  });

  it("says a file is no longer shared when its preview is the one 404", async () => {
    const page = open(copyPage());
    await page.press(page.doc.querySelector('.shared a[data-file="plan"]'), { status: 404 });
    expect(page.doc.querySelector(".viewer-body")?.textContent).toBe("This file is no longer shared.");
  });

  it("shows a PDF in the browser's own viewer, with Open in a new tab and Download beside it", async () => {
    const page = open(pdfPage(false));
    await page.press(page.doc.querySelector('.shared a[data-file="brief"]'), { status: 200, body: pdfPreview() });
    expect(page.asks).toEqual([{ path: `${URL_PATH}/p/brief`, version: null }]);
    const frame = page.doc.querySelector<HTMLIFrameElement>(".viewer-body .pdf iframe");
    expect(frame?.getAttribute("src")).toBe(`${URL_PATH}/v/brief`);
    expect(frame?.title).toBe("brief.pdf");
    const tab = page.doc.querySelector<HTMLAnchorElement>('.viewer-body a[target="_blank"]');
    expect(tab?.getAttribute("href")).toBe(`${URL_PATH}/v/brief`);
    expect(tab?.textContent).toBe("Open in a new tab");
    const download = page.doc.querySelector<HTMLAnchorElement>(".viewer-body a[download]");
    expect(download?.getAttribute("href")).toBe(`${URL_PATH}/f/brief`);
    expect(download?.getAttribute("download")).toBe("brief.pdf");
  });

  it("gives a browser that shows no PDF in a page a line and the PDF's own tab instead of the frame", async () => {
    const page = open(pdfPage(false));
    Object.defineProperty(page.doc.defaultView!.navigator, "pdfViewerEnabled", {
      configurable: true,
      get: () => false,
    });
    await page.press(page.doc.querySelector('.shared a[data-file="brief"]'), { status: 200, body: pdfPreview() });
    expect(page.doc.querySelector(".viewer-body iframe")).toBeNull();
    expect(page.doc.querySelector(".viewer-body .empty")?.textContent).toBe(
      "This browser cannot show a PDF here. Open it in a new tab or download it.",
    );
    expect(page.doc.querySelector('.viewer-body a[target="_blank"]')?.getAttribute("href")).toBe(`${URL_PATH}/v/brief`);
    expect(page.doc.querySelector(".viewer-body a[download]")).not.toBeNull();
  });

  it("keeps the PDF's viewer, and the reader's place in it, through a Live update that did not change it", async () => {
    const page = open(pdfPage(true));
    await page.press(page.doc.querySelector('.shared a[data-file="brief"]'), { status: 200, body: pdfPreview() });
    const frame = page.doc.querySelector(".viewer-body .pdf iframe");
    expect(frame).not.toBeNull();
    await page.poll({ status: 200, body: pdfPage(true, 3, "v2") }, { status: 200, body: pdfPreview() });
    expect(page.asks.filter((ask) => ask.path.endsWith("/p/brief"))).toHaveLength(2);
    expect(page.doc.querySelector(".viewer-body .pdf iframe")).toBe(frame);
    // Its bytes changed: the viewer is drawn again, on the new bytes.
    const changed = Buffer.concat([PDF_BYTES, Buffer.from("1 0 obj\n<<>>\nendobj\n")]);
    await page.poll({ status: 200, body: pdfPage(true, 4, "v3") }, { status: 200, body: pdfPreview(changed) });
    const redrawn = page.doc.querySelector(".viewer-body .pdf iframe");
    expect(redrawn).not.toBeNull();
    expect(redrawn).not.toBe(frame);
  });

  it("leaves a click with a modifier key to the browser", async () => {
    const page = open(copyPage());
    await page.press(page.doc.querySelector('.shared a[data-file="plan"]'), { status: 200 }, { ctrlKey: true });
    expect(page.asks).toHaveLength(0);
    expect(page.doc.querySelector<HTMLElement>(".viewer")?.hidden).toBe(true);
  });
});

describe('the files panel\'s divider (Frank, 2026-11-16: "make the preview window on share draggable")', () => {
  const { fallback, min, max } = READONLY_VIEWER_SPLIT;
  const atShare = (page: ReturnType<typeof open>, share: number) => Math.round(page.innerWidth * (1 - share / 100));

  it(`opens the panel at the app's own ${fallback}% of the window, with a divider a keyboard and a screen reader can find`, async () => {
    const page = open(copyPage());
    await page.press(page.doc.querySelector('.shared a[data-file="plan"]'), {
      status: 200,
      body: previewPage(0, "# Plan"),
    });
    expect(page.panelWidth()).toBe(`${fallback}vw`);
    const split = page.doc.querySelector<HTMLElement>(".viewer > .viewer-split");
    expect(split?.getAttribute("role")).toBe("separator");
    expect(split?.getAttribute("aria-orientation")).toBe("vertical");
    expect(split?.getAttribute("aria-label")).toBe("Resize files");
    expect(split?.tabIndex).toBe(0);
    expect([
      split?.getAttribute("aria-valuenow"),
      split?.getAttribute("aria-valuemin"),
      split?.getAttribute("aria-valuemax"),
    ]).toEqual([String(fallback), String(min), String(max)]);
    expect(page.kept()).toBeNull();
  });

  it(`follows a pointer or a finger, between ${min}% and ${max}%, and keeps the width once the drag ends`, () => {
    const page = open(copyPage());
    page.drag([atShare(page, fallback), atShare(page, 50)], false);
    expect(page.panelWidth()).toBe("50vw");
    expect(page.doc.body.classList.contains("resizing")).toBe(true);
    // Nothing is kept until the drag ends.
    expect(page.kept()).toBeNull();
    page.drag([atShare(page, 50), 0, page.innerWidth, atShare(page, 60)]);
    expect(page.panelWidth()).toBe("60vw");
    expect(page.kept()).toBe("60");
    expect(page.doc.body.classList.contains("resizing")).toBe(false);
    page.drag([atShare(page, 60), 0], false);
    expect(page.panelWidth()).toBe(`${max}vw`);
    page.drag([0, page.innerWidth]);
    expect(page.panelWidth()).toBe(`${min}vw`);
    expect(page.kept()).toBe(String(min));
  });

  it("moves by the arrow keys when focused, further with Shift, and Home and End go to the bounds, each kept", () => {
    const page = open(copyPage());
    const split = page.doc.querySelector(".viewer-split");
    page.key("ArrowLeft");
    expect(page.panelWidth()).toBe(`${fallback + 2}vw`);
    page.key("ArrowRight", true);
    expect(page.panelWidth()).toBe(`${fallback - 8}vw`);
    expect(split?.getAttribute("aria-valuenow")).toBe(String(fallback - 8));
    expect(page.kept()).toBe(String(fallback - 8));
    page.key("Home");
    expect(page.panelWidth()).toBe(`${min}vw`);
    page.key("End");
    expect(page.panelWidth()).toBe(`${max}vw`);
    page.key("ArrowLeft", true);
    expect(page.panelWidth()).toBe(`${max}vw`);
    page.key("Enter");
    expect(page.kept()).toBe(String(max));
  });

  it("opens at the width the reader kept, and at the app's share when what is kept is no width it allows", () => {
    expect(open(copyPage(), { kept: "60" }).panelWidth()).toBe("60vw");
    for (const kept of ["999", "10", "wide", ""]) {
      expect(open(copyPage(), { kept }).panelWidth(), kept).toBe(`${fallback}vw`);
    }
  });

  it("works where the browser refuses storage: it opens at the app's share and still resizes, unremembered", async () => {
    const page = open(copyPage(), { refuses: true });
    expect(page.panelWidth()).toBe(`${fallback}vw`);
    page.drag([atShare(page, fallback), atShare(page, 40)]);
    expect(page.panelWidth()).toBe("40vw");
    await page.press(page.doc.querySelector('.shared a[data-file="plan"]'), {
      status: 200,
      body: previewPage(0, "# Plan"),
    });
    expect(page.doc.querySelector(".viewer-body h1")?.textContent).toBe("Plan");
  });
});

describe("a Copy", () => {
  it("carries the panel's script and never asks for an update", async () => {
    const page = open(renderReadonlyPage(snapshot(2), TOKEN, { live: false, access: "anyone" }));
    expect(page.doc.querySelectorAll("script")).toHaveLength(1);
    expect(page.doc.querySelector(".follow")).toBeNull();
    expect(page.doc.querySelector(".viewer")).not.toBeNull();
    expect(page.pending()).toBe(0);
    expect(page.view.top).toBe(0);
    await settle();
    expect(page.asks).toHaveLength(0);
  });
});
