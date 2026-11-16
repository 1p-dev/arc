/**
 * What a reader of a read-only copy is told: who shared it, whether it follows
 * the chat or is a snapshot, and what a link preview shows. The page says
 * nothing of how secrets are masked or when an update takes them in: that is
 * the owner's to know, from the Share dialog and the sharing skill.
 */

import { describe, expect, it } from "vitest";
import { renderReadonlyPage, renderReadonlyPreview } from "./render.js";
import type { ReadonlySnapshot } from "./types.js";

const NOV_16 = Date.UTC(2026, 10, 16, 14, 30);
const NOW = Date.UTC(2026, 10, 17);

function snapshot(over: Partial<ReadonlySnapshot> = {}): ReadonlySnapshot {
  return {
    v: 1,
    title: "Spring shoot",
    takenAt: NOV_16,
    operatorName: "Frank",
    agentName: "Mai",
    agentMessages: "show",
    items: [{ kind: "operator", at: null, text: "Hello", files: [] }],
    files: [],
    ...over,
  };
}

describe("the read page's words for its readers", () => {
  it("says who shared a snapshot and when, with no year in the current one", () => {
    const html = renderReadonlyPage(snapshot(), "t", { live: false, access: "anyone", now: NOW });
    expect(html).toContain("A snapshot shared by Frank on <time");
    expect(html).toContain(">16 Nov</time>");
    expect(html).toContain('<span class="kicker">Snapshot</span>');
  });

  it("gives the year of an older snapshot", () => {
    const html = renderReadonlyPage(snapshot(), "t", { live: false, access: "anyone", now: Date.UTC(2027, 0, 5) });
    expect(html).toContain(">16 Nov 2026</time>");
  });

  it("says a Live page follows the chat", () => {
    const html = renderReadonlyPage(snapshot(), "t", { live: true, access: "anyone", now: NOW });
    expect(html).toContain('<p class="meta live">Shared by Frank · Live: updates as the chat continues</p>');
    expect(html).toContain('<span class="kicker">Live</span>');
  });

  it("leaves out the technical background: masking, update rules, who may open it", () => {
    for (const live of [false, true]) {
      for (const access of ["anyone", "signed_in"] as const) {
        const text = renderReadonlyPage(snapshot(), "t", { live, access, now: NOW })
          .replace(/<style>[\s\S]*?<\/style>/, "")
          .replace(/<script>[\s\S]*?<\/script>/, "");
        expect(text).not.toMatch(/secret|update after|recalled|signed in to this instance|Anyone with the link/i);
      }
    }
  });

  it("never draws a progress note an older snapshot kept, and drops a reply of notes alone", () => {
    const html = renderReadonlyPage(
      snapshot({
        items: [
          {
            kind: "agent",
            at: null,
            parts: [{ type: "text", text: "[*] Looking at the docs folder\nThe plan is ready." }],
          },
          { kind: "agent", at: null, parts: [{ type: "text", text: "[*] Only a note" }] },
        ],
      }),
      "t",
      { live: true, access: "anyone", now: NOW },
    );
    expect(html).toContain("The plan is ready.");
    expect(html).not.toContain("Looking at the docs folder");
    expect(html).not.toContain("Only a note");
    expect(html.match(/<section class="agent"/g)).toHaveLength(1);
  });

  it("names an empty chat plainly", () => {
    const html = renderReadonlyPage(snapshot({ items: [] }), "t", { live: false, access: "anyone", now: NOW });
    expect(html).toContain("No messages yet.");
  });

  it("titles the tab and the link preview with the chat and the sharer", () => {
    const html = renderReadonlyPage(snapshot({ title: "Tom & <Jerry>" }), "t", {
      live: false,
      access: "anyone",
      now: NOW,
    });
    expect(html).toContain("<title>Tom &amp; &lt;Jerry&gt; · Player One</title>");
    expect(html).toContain('<meta property="og:title" content="Tom &amp; &lt;Jerry&gt;">');
    expect(html).toContain('<meta property="og:description" content="A snapshot shared by Frank on 16 Nov">');
    expect(html).toContain('<meta name="description" content="A snapshot shared by Frank on 16 Nov">');
  });

  it("names a file that was left out by why, not by how it was handled", () => {
    const html = renderReadonlyPage(
      snapshot({
        items: [{ kind: "operator", at: null, text: "", files: [0, 1] }],
        files: [
          { name: "big.mov", mimeType: "video/quicktime", bytes: 0, left: "too_large" },
          { name: "gone.txt", mimeType: "text/plain", bytes: 0, left: "missing" },
        ],
      }),
      "t",
      { live: false, access: "anyone", now: NOW },
    );
    expect(html).toContain('big.mov <span class="size">(too large to show)</span>');
    expect(html).toContain('gone.txt <span class="size">(no longer available)</span>');
  });

  it("titles a file's preview with the file and says whose chat it is from", () => {
    const html = renderReadonlyPreview(
      snapshot({ files: [{ name: "plan.md", mimeType: "text/plain", bytes: 3 }] }),
      0,
      "t",
      Buffer.from("hi"),
      { live: false, access: "anyone", now: NOW },
    );
    expect(html).toContain("<title>plan.md · Player One</title>");
    expect(html).toContain("Shared by Frank in “Spring shoot”");
  });
});
