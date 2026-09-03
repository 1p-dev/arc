import { describe, expect, it, vi } from "vitest";
import { summariseSource, truncateOversizedUnit, type SummariseCall } from "./compaction-summariser.js";

const signal = new AbortController().signal;

/** Marks a refusal the summariser is allowed to divide its way out of. */
class Refused extends Error {}
const isOverflow = (error: unknown) => error instanceof Refused;

function base(call: SummariseCall, source: string[]) {
  return { source, instructions: "summarise this", targetTokens: 1_000, signal, call };
}

describe("summariseSource", () => {
  it("attempts everything in one request and stops there", async () => {
    const call = vi.fn<SummariseCall>(async () => "one summary");
    const result = await summariseSource(base(call, ["a", "b", "c"]));

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0].text).toBe("a\n\nb\n\nc");
    expect(result.summary).toBe("one summary");
    expect(result.chunks).toBe(1);
  });

  // The whole point of the design: a compactor request carries no base prompt,
  // no tools and no skills, so the source normally fits whole. Dividing is the
  // exception, never the routine, and nothing here estimates its way there.
  it("does not divide anything the provider accepts, however large", async () => {
    const call = vi.fn<SummariseCall>(async () => "summary");
    const huge = Array.from({ length: 500 }, (_, i) => `unit ${i} ${"x".repeat(5_000)}`);
    await summariseSource(base(call, huge));

    expect(call).toHaveBeenCalledTimes(1);
  });

  it("halves and retries when the first attempt is refused", async () => {
    let refused = false;
    const call = vi.fn<SummariseCall>(async ({ text }) => {
      if (!refused && text.includes("a") && text.includes("d")) {
        refused = true;
        throw new Refused("too big");
      }
      return `summary of ${text}`;
    });

    const result = await summariseSource({
      ...base(call, ["a", "b", "c", "d"]),
      isOverflow,
    });

    // One refused attempt and two halves. There is no fourth call: the pieces
    // are concatenated, never re-summarised.
    expect(call).toHaveBeenCalledTimes(3);
    expect(result.chunks).toBe(2);
    expect(result.summary).toContain("summary of");
  });

  it("never splits a single unit apart", async () => {
    const seen: string[] = [];
    let refusals = 0;
    const call = vi.fn<SummariseCall>(async ({ text }) => {
      seen.push(text);
      if (refusals < 1) {
        refusals += 1;
        throw new Refused("too big");
      }
      return "summary";
    });

    await summariseSource({ ...base(call, ["alpha", "beta"]), isOverflow });

    for (const text of seen) {
      for (const piece of text.split("\n\n")) {
        expect(["alpha", "beta", "summary"]).toContain(piece);
      }
    }
  });

  it("gives up when a single unit is still refused", async () => {
    const call = vi.fn<SummariseCall>(async () => {
      throw new Refused("will never fit");
    });

    await expect(summariseSource({ ...base(call, ["only"]), isOverflow })).rejects.toBeInstanceOf(Refused);
    // Nothing left to divide, so it must not retry the identical request.
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("rethrows a refusal it was not told it may divide", async () => {
    const call = vi.fn<SummariseCall>(async () => {
      throw new Refused("too big");
    });

    await expect(summariseSource(base(call, ["a", "b"]))).rejects.toBeInstanceOf(Refused);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("rethrows an error that is not a refusal, without dividing", async () => {
    const call = vi.fn<SummariseCall>(async () => {
      throw new Error("provider is down");
    });

    await expect(summariseSource({ ...base(call, ["a", "b"]), isOverflow })).rejects.toThrow("provider is down");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("concatenates the pieces instead of re-summarising them", async () => {
    let refused = false;
    const call = vi.fn<SummariseCall>(async ({ text }) => {
      if (!refused) {
        refused = true;
        throw new Refused("too big");
      }
      return `summary of ${text}`;
    });

    const result = await summariseSource({ ...base(call, ["a", "b"]), isOverflow });

    // One refusal, two halves, and nothing after: the pieces survive verbatim.
    expect(call).toHaveBeenCalledTimes(3);
    expect(result.summary).toBe("summary of a\n\n---\n\nsummary of b");
  });

  it("divides the target across the pieces so the whole stays near it", async () => {
    let refused = false;
    const asks: number[] = [];
    const call = vi.fn<SummariseCall>(async ({ maxOutputTokens }) => {
      if (!refused) {
        refused = true;
        throw new Refused("too big");
      }
      asks.push(maxOutputTokens);
      return "piece";
    });

    await summariseSource({ ...base(call, ["a", "b"]), targetTokens: 1_000, isOverflow });

    // Two pieces at half each, so concatenating lands near the target rather
    // than at twice it. Compaction has to reduce.
    expect(asks).toEqual([500, 500]);
  });

  it("reports each refusal so a division is never silent", async () => {
    const onOverflow = vi.fn();
    let refused = false;
    const call = vi.fn<SummariseCall>(async () => {
      if (!refused) {
        refused = true;
        throw new Refused("too big");
      }
      return "summary";
    });

    await summariseSource({ ...base(call, ["a", "b"]), isOverflow, onOverflow });

    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onOverflow.mock.calls[0]?.[0]).toMatchObject({ units: 2, reason: "too big" });
  });

  it("makes no request at all for an empty source", async () => {
    const call = vi.fn<SummariseCall>(async () => "unused");
    const result = await summariseSource(base(call, ["", "   "]));

    expect(call).not.toHaveBeenCalled();
    expect(result).toMatchObject({ summary: "", passes: 0, chunks: 0 });
  });

  it("passes the target through as the output allowance without gating on it", async () => {
    const call = vi.fn<SummariseCall>(async () => "a very long summary indeed");
    const result = await summariseSource({ ...base(call, ["a"]), targetTokens: 5 });

    expect(call.mock.calls[0]?.[0].maxOutputTokens).toBe(5);
    // Over target is returned, never rejected.
    expect(result.summary).toBe("a very long summary indeed");
    expect(result.summaryChars).toBe("a very long summary indeed".length);
  });
});

describe("unclassified failure on an oversized source", () => {
  /** A failure the summariser was NOT told it may divide on. */
  class Unknown extends Error {}

  it("divides the first attempt when the caller already knows it cannot fit", async () => {
    // Codex phrases overflow as "your input exceeds the context window", which
    // the hint patterns missed -- a 503k-token source on a 372k model failed
    // outright instead of halving. When the caller's own arithmetic says the
    // source is over the line, an unrecognised first-attempt failure is treated
    // as the overflow it almost certainly is.
    let attempt = 0;
    const call = vi.fn<SummariseCall>(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Unknown("Your input exceeds the context window of this model");
      }
      return "piece";
    });

    const result = await summariseSource({
      ...base(call, ["a", "b"]),
      isOverflow,
      sourceExceedsOneRequest: true,
    });

    expect(result.chunks).toBe(2);
    // whole source, then two halves
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("does not divide an unclassified failure when the source fits", async () => {
    const call = vi.fn<SummariseCall>(async () => {
      throw new Unknown("403 terminated");
    });

    await expect(
      summariseSource({ ...base(call, ["a", "b"]), isOverflow, sourceExceedsOneRequest: false }),
    ).rejects.toBeInstanceOf(Unknown);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("bounds the fallback to the first attempt so a dead credential cannot fan out", async () => {
    // The halves are no longer the whole source, so dividing again needs a
    // CLASSIFIED refusal. A genuine auth failure costs two wasted halves and
    // stops; it does not recurse.
    const call = vi.fn<SummariseCall>(async () => {
      throw new Unknown("403 terminated");
    });

    await expect(
      summariseSource({
        ...base(call, ["a", "b", "c", "d"]),
        isOverflow,
        sourceExceedsOneRequest: true,
      }),
    ).rejects.toBeInstanceOf(Unknown);
    // Whole source, then the FIRST half; its rethrow propagates before the
    // second half is ever attempted. Two calls total, no fan-out.
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("routes an oversized single-unit source into the truncate-once path", async () => {
    // One unit, unclassified failure, caller says oversized: the existing
    // truncation bound applies -- one shrunk retry, then the failure stands.
    const huge = "x".repeat(200_000);
    let attempt = 0;
    const call = vi.fn<SummariseCall>(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Unknown("Your input exceeds the context window of this model");
      }
      return "summary of the truncated turn";
    });

    const result = await summariseSource({
      ...base(call, [huge]),
      isOverflow,
      sourceExceedsOneRequest: true,
    });

    expect(result.summary).toBe("summary of the truncated turn");
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]?.[0].text).toContain("characters omitted");
  });
});

describe("oversized single unit", () => {
  const huge = "x".repeat(200_000);

  it("truncates a lone unit the provider refuses and keeps the compaction", async () => {
    // Units are whole turns and are never split, so before this a single
    // oversized turn threw away the entire compaction -- every other turn
    // included.
    let attempt = 0;
    const call = vi.fn<SummariseCall>(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Refused("prompt is too long");
      }
      return "summary of the truncated turn";
    });

    const result = await summariseSource({ ...base(call, [huge]), isOverflow });

    expect(result.summary).toBe("summary of the truncated turn");
    expect(call).toHaveBeenCalledTimes(2);
    const retried = call.mock.calls[1]?.[0].text ?? "";
    expect(retried.length).toBeLessThan(huge.length);
    expect(retried).toContain("characters omitted");
  });

  it("retries a truncated unit exactly once, then lets the refusal stand", async () => {
    const call = vi.fn<SummariseCall>(async () => {
      throw new Refused("still will not fit");
    });

    await expect(summariseSource({ ...base(call, [huge]), isOverflow })).rejects.toBeInstanceOf(Refused);
    // Original attempt plus one truncated retry. No unbounded shrink loop.
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("reports the truncation through onOverflow", async () => {
    let attempt = 0;
    const call = vi.fn<SummariseCall>(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Refused("prompt is too long");
      }
      return "ok";
    });
    const onOverflow = vi.fn();

    await summariseSource({ ...base(call, [huge]), isOverflow, onOverflow });

    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onOverflow.mock.calls[0]?.[0]).toMatchObject({ units: 1, unitChars: huge.length });
    expect(String(onOverflow.mock.calls[0]?.[0]?.reason)).toContain("truncated");
  });
});

describe("truncateOversizedUnit", () => {
  it("keeps the head and tail and marks what went", () => {
    const unit = `${"A".repeat(50_000)}${"B".repeat(50_000)}`;
    const out = truncateOversizedUnit(unit);
    expect(out).toBeDefined();
    expect(out?.length).toBeLessThan(unit.length);
    expect(out?.startsWith("A")).toBe(true);
    expect(out?.endsWith("B")).toBe(true);
    expect(out).toContain("characters omitted");
  });

  it("returns undefined when there is nothing worth cutting", () => {
    expect(truncateOversizedUnit("short")).toBeUndefined();
  });
});
