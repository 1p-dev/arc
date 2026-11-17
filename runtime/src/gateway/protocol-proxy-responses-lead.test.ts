import { describe, expect, it } from "vitest";
import { LEAD_CAP_BYTES, readResponsesLead } from "./protocol-proxy-responses-lead.js";

// The opening of a forwarded Responses stream, held until it decides: a failure before the first output is handed
// back, anything else lets the held bytes go. Chunks are cut anywhere, as a network cuts them.

async function* chunks(text: string, size: number): AsyncGenerator<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (let at = 0; at < bytes.length; at += size) {
    yield bytes.subarray(at, at + size);
  }
}

const event = (type: string, data: Record<string, unknown> = {}, eol = "\n") =>
  `event: ${type}${eol}data: ${JSON.stringify({ type, ...data })}${eol}${eol}`;

const text = (held: Uint8Array[]) => Buffer.concat(held).toString("utf8");

describe("the opening of a forwarded Responses stream", () => {
  it("hands back a failure that comes before the first output, with the error it carries", async () => {
    const stream = event("response.created") + event("response.failed", { response: { error: { code: "x", n: 1 } } });

    const lead = await readResponsesLead(chunks(stream, 7));

    expect(lead.failure).toEqual({ code: "x", n: 1 });
    expect(text(lead.held)).toBe(stream);
  });

  it("reads an error event's own fields, and CRLF framing", async () => {
    const stream = event("response.in_progress", {}, "\r\n") + event("error", { code: "y", message: "m" }, "\r\n");

    const lead = await readResponsesLead(chunks(stream, 5));

    expect(lead.failure).toEqual({ code: "y", message: "m" });
  });

  it("lets the held bytes go at the first output, and leaves the rest of the stream to be read", async () => {
    const head = event("response.created") + event("response.output_item.added", { item: { type: "reasoning" } });
    const tail = event("response.failed", { response: { error: { code: "late" } } });

    const lead = await readResponsesLead(chunks(head + tail, head.length));

    expect(lead.failure).toBeUndefined();
    expect(text(lead.held)).toBe(head);
    const rest = await lead.rest.next();
    expect(rest.done).toBe(false);
  });

  it("lets go past the cap, and at a stream that ends inside its lead", async () => {
    const big = `: ${"x".repeat(LEAD_CAP_BYTES)}\n\n`;
    expect((await readResponsesLead(chunks(big, 4096))).failure).toBeUndefined();

    const ended = await readResponsesLead(chunks(event("response.created"), 3));
    expect(ended).toMatchObject({ ended: true });
    expect(ended.failure).toBeUndefined();
  });

  it("lets go once it has held long enough, and the read under way is the stream's next", async () => {
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(event("response.created"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield new TextEncoder().encode(event("response.output_text.delta", { delta: "late" }));
    }

    const lead = await readResponsesLead(slow(), () => {}, 20);

    expect(lead.failure).toBeUndefined();
    expect(text(lead.held)).toBe(event("response.created"));
    const next = await lead.rest.next();
    expect(Buffer.from(next.value ?? []).toString("utf8")).toContain('"late"');
  });

  it("relays what came of a stream that breaks inside its lead, and breaks after it", async () => {
    async function* broken(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(event("response.created"));
      throw new Error("socket hang up");
    }

    const lead = await readResponsesLead(broken());

    expect(text(lead.held)).toBe(event("response.created"));
    await expect(lead.rest.next()).rejects.toThrow("socket hang up");
  });
});
