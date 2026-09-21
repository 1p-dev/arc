import fsp from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS } from "./contract.js";
import { TransferFetchRefusal, type TransferRefusalToken } from "./index.js";
import { TransferStore } from "./store.js";
import { accept, offer, pair } from "./transfer.test-helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

it.each([
  ["manifest", "revoked"],
  ["manifest", "busy"],
  ["f/0", "unauthorized"],
  ["f/0", "interrupted"],
  ["receipt", "revoked"],
  ["receipt", "unavailable"],
] as const)("settles a local %s refusal (%s) once, including after restart", async (operation, reason) => {
  const peers = await pair();
  const { a, b } = peers;
  cleanups.push(() => peers.close());
  const value = await offer(a, b, { first: "first bytes", second: "second bytes" });
  const fetch = b.ports.signedFetch.bind(b.ports);
  const refused = vi.fn(() => {
    throw new TransferFetchRefusal(reason);
  });
  b.ports.signedFetch = async (peer, url, init) => {
    if (url.endsWith(`/${operation}`)) {
      return refused();
    }
    return fetch(peer, url, init);
  };
  const status = await accept(b, a, value);
  expect(refused).toHaveBeenCalledTimes(1);
  expect(a.requests.filter((request) => request.path.endsWith(`/${operation}`))).toHaveLength(0);
  expect(status.retryAt).toBeNull();
  expect(b.events.filter((event) => event.type === "retrying")).toHaveLength(0);
  if (operation === "manifest") {
    expect(status).toMatchObject({ state: "failed", reason, receipt: "stopped", files: [] });
    expect(b.admissions).toBe(0);
    expect(a.requests).toHaveLength(0);
  } else if (operation === "f/0") {
    expect(status).toMatchObject({
      state: "failed",
      filesFailed: 1,
      filesDone: 1,
      receipt: "confirmed",
    });
    expect(status.files[0]).toMatchObject({ state: "failed", reason });
    expect(status.files[1]).toMatchObject({ state: "arrived" });
    expect(a.component.status(value.setId)?.files[0]).toMatchObject({ state: "failed", reason });
    expect(b.released).toBe(1);
  } else {
    expect(status).toMatchObject({ state: "arrived", filesDone: 2, receipt: "stopped" });
    expect(a.component.status(value.setId)?.receipt).toBe("none");
    expect(new TransferStore(b.db).get(value.setId)?.receiptAttempts).toBe(1);
  }
  expect(await fsp.readdir(b.tempRoot)).toEqual([]);
  b.restart();
  for (let attempt = 0; attempt <= LIMITS.attempts; attempt++) {
    b.advance();
    await b.component.touch();
  }
  expect(refused).toHaveBeenCalledTimes(1);
  expect(b.component.status(value.setId)).toEqual(status);
});

it("keeps ordinary transport throws retryable and their text private", async () => {
  const peers = await pair();
  const { a, b } = peers;
  cleanups.push(() => peers.close());
  const value = await offer(a, b, { file: "bytes" });
  const fetch = b.ports.signedFetch.bind(b.ports);
  b.ports.signedFetch = async () => {
    // A lookalike is not the public, explicitly terminal refusal class.
    throw Object.assign(new Error("PRIVATE_LOCAL_FAILURE"), { reason: "revoked" });
  };
  const status = await accept(b, a, value);
  expect(status).toMatchObject({ state: "offered", reason: "interrupted" });
  expect(status.retryAt).toBeGreaterThan(b.ports.now!());
  expect(JSON.stringify([status, b.events])).not.toContain("PRIVATE_LOCAL_FAILURE");
  b.ports.signedFetch = fetch;
  b.advance();
  await b.component.touch();
  expect(b.component.status(value.setId)).toMatchObject({ state: "arrived", receipt: "confirmed" });
});

it("keeps an invalid runtime refusal token out of messages and durable outcomes", () => {
  const refusal = new TransferFetchRefusal("PRIVATE_INVALID_TOKEN" as TransferRefusalToken);
  expect(refusal.reason).toBe("unavailable");
  expect(refusal.message).toBe("unavailable");
});
