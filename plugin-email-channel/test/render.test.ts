import { describe, expect, it } from "vitest";
import { renderBody } from "../src/outbound/render.js";

describe("renderBody", () => {
  it("returns markdown source as text", async () => {
    const src = "Hi **there**.\n\nSecond paragraph.";
    const { text } = await renderBody(src);
    expect(text).toBe(src);
  });

  it("renders HTML with GFM and wraps in doctype shell", async () => {
    const { html } = await renderBody("# Title\n\nHello *world*\n\n- one\n- two");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<em>world</em>");
    expect(html).toContain("<li>one</li>");
  });

  it("renders fenced code blocks with monospace styling shell", async () => {
    const { html } = await renderBody("```\nconst x = 1;\n```");
    expect(html).toContain("<pre>");
    expect(html).toContain("const x = 1;");
  });

  it("handles empty body", async () => {
    const { text, html } = await renderBody("");
    expect(text).toBe("");
    expect(html).toContain("<!doctype html>");
  });
});
