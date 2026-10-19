import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithSsrFGuard } from "./fetch-guard.js";

type LookupFn = NonNullable<Parameters<typeof fetchWithSsrFGuard>[0]["lookupFn"]>;

const publicLookup = (): LookupFn =>
  vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as LookupFn;

/** A fetch whose headers arrive at once and whose body streams until the request's signal aborts. */
function streamingFetch() {
  const seen: { signal?: AbortSignal } = {};
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    seen.signal = signal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { status: 200 });
  });
  return { fetchImpl, seen };
}

/**
 * The guard's deadline is infra/timeout.ts's deadlineSignal: it outlives the
 * call that returns the response, so it bounds reading the body until the
 * caller releases it, and it aborts with a TimeoutError rather than a bare
 * AbortError, so a tool reports a timed-out fetch instead of reading it as the
 * run being aborted.
 */
describe("fetchWithSsrFGuard deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts the body read at the deadline with a TimeoutError naming the host", async () => {
    const { fetchImpl, seen } = streamingFetch();
    const { response, release } = await fetchWithSsrFGuard({
      url: "https://example.com/slow?token=secret",
      fetchImpl,
      lookupFn: publicLookup(),
      timeoutMs: 100,
    });

    const reading = response.text().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);

    const error = await reading;
    expect(error).toMatchObject({ name: "TimeoutError", message: "fetch example.com timed out after 100ms" });
    expect(seen.signal?.reason).toBe(error);
    await release();
  });

  it("clears the deadline on release", async () => {
    const { fetchImpl, seen } = streamingFetch();
    const { release } = await fetchWithSsrFGuard({
      url: "https://example.com/done",
      fetchImpl,
      lookupFn: publicLookup(),
      timeoutMs: 100,
    });

    await release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen.signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a caller's abort through with the caller's reason", async () => {
    const { fetchImpl, seen } = streamingFetch();
    const caller = new AbortController();
    const { response, release } = await fetchWithSsrFGuard({
      url: "https://example.com/stream",
      fetchImpl,
      lookupFn: publicLookup(),
      timeoutMs: 1000,
      signal: caller.signal,
    });

    const reading = response.text().catch((error: unknown) => error);
    caller.abort("superseded");
    expect(await reading).toBe("superseded");
    expect(seen.signal?.reason).toBe("superseded");
    await release();
  });

  it("arms no deadline for a timeoutMs of 0, and hands the caller's signal straight through", async () => {
    const { fetchImpl, seen } = streamingFetch();
    const caller = new AbortController();
    const { release } = await fetchWithSsrFGuard({
      url: "https://example.com/open",
      fetchImpl,
      lookupFn: publicLookup(),
      timeoutMs: 0,
      signal: caller.signal,
    });

    expect(seen.signal).toBe(caller.signal);
    expect(vi.getTimerCount()).toBe(0);
    await release();
  });
});
