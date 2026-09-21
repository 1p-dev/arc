import { afterEach, expect, it } from "vitest";
import { offer, pair, signed } from "./transfer.test-helpers.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});
it("deduplicates receipts, supersedes failure once, and never reverses success", async () => {
  const p = await pair();
  cleanups.push(() => p.close());
  const { a, b } = p;
  const value = await offer(a, b, { one: "1", two: "2" });
  const send = async (files: unknown[]) => {
    const response = await signed(
      b,
      a,
      value.manifestUrl.replace("manifest", "receipt"),
      "POST",
      Buffer.from(JSON.stringify({ v: 1, setId: value.setId, manifestSha256: value.manifestSha256, files })),
    );
    await response.body?.cancel();
    return response.status;
  };
  const failed = [
    { index: 0, ok: false, reason: "storage_refused" },
    { index: 1, ok: true, outcome: "received" },
  ];
  expect(await send(failed)).toBe(204);
  expect(a.component.status(value.setId)?.state).toBe("failed");
  const eventCount = a.events.length;
  expect(await send(failed)).toBe(204);
  expect(a.events).toHaveLength(eventCount);
  const succeeded = [
    { index: 0, ok: true, outcome: "received" },
    { index: 1, ok: true, outcome: "received" },
  ];
  expect(await send(succeeded)).toBe(204);
  expect(a.component.status(value.setId)?.state).toBe("arrived");
  expect(a.events.at(-1)?.type).toBe("recovered");
  expect(await send(failed)).toBe(204);
  expect(await send(succeeded)).toBe(204);
  expect(a.events).toHaveLength(eventCount + 1);
  expect(a.component.status(value.setId)?.state).toBe("arrived");
  expect(
    await send([
      { index: 0, ok: true, outcome: "received" },
      { index: 0, ok: true, outcome: "received" },
    ]),
  ).toBe(400);
  expect(
    await send([
      { index: 0, ok: false, reason: "peer-controlled-text" },
      { index: 1, ok: true, outcome: "received" },
    ]),
  ).toBe(400);
});
