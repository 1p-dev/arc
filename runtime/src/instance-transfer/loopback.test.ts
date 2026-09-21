import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createInstanceTransfer } from "./index.js";
import { accept, offer, pair, PURPOSE } from "./transfer.test-helpers.js";
import { parseOffer, publicOrigin } from "./validation.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});
it("uses actual loopback HTTP on both sides only with the explicit test option", async () => {
  const p = await pair({ allowLoopbackHttp: true });
  cleanups.push(() => p.close());
  const { a, b } = p;
  const value = await offer(a, b, { file: "real socket bytes" });
  expect(value.manifestUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  const defaultSender = createInstanceTransfer(a.ports, { db: a.db, tempRoot: a.tempRoot });
  expect(
    await defaultSender.offer({
      toPeerId: b.id,
      purpose: PURPOSE,
      files: [{ sourceRef: "file", relativePath: "file" }],
    }),
  ).toEqual({ ok: false, reason: "no_public_address" });
  const defaultReceiver = createInstanceTransfer(b.ports, { db: b.db, tempRoot: b.tempRoot });
  expect(
    await defaultReceiver.accept({ fromPeerId: a.id, offer: value, purpose: PURPOSE, destination: b.destination }),
  ).toEqual({ ok: false, reason: "invalid_offer" });
  expect(defaultReceiver.status(value.setId)).toBeNull();
  expect((await accept(b, a, value)).state).toBe("arrived");
  expect(await fsp.readFile(path.join(b.destination, "file"), "utf8")).toBe("real socket bytes");
  expect(a.component.status(value.setId)?.state).toBe("arrived");
});
it.each(["http://127.0.0.1:1234", "http://127.4.3.2:1234", "http://[::1]:1234", "http://[::ffff:127.0.0.1]:1234"])(
  "accepts loopback literal only when opted in: %s",
  (origin) => {
    expect(publicOrigin(origin)).toBeNull();
    expect(publicOrigin(origin, true)).toBe(new URL(origin).origin);
  },
);
it.each([
  "http://localhost:1234",
  "http://127.0.0.1.example:1234",
  "http://192.168.1.1:1234",
  "http://example.com",
  "http://[::2]:1234",
  "http://127.0.0.1:1234/path",
  "http://user@127.0.0.1:1234",
  "http://127.0.0.1:1234?x",
  "http://127.0.0.1:1234#x",
])("refuses non-loopback HTTP and malformed origins even when opted in: %s", (origin) => {
  for (const enabled of [false, true]) {
    expect(publicOrigin(origin, enabled)).toBeNull();
  }
});
it.each([false, true])("offer and accept both refuse non-loopback HTTP, enabled=%s", async (allowLoopbackHttp) => {
  const p = await pair({ allowLoopbackHttp });
  cleanups.push(() => p.close());
  const value = await offer(p.a, p.b, { file: "bytes" });
  p.a.ports.publicBaseUrl = () => "http://192.168.1.1:1234";
  expect(
    await p.a.component.offer({
      toPeerId: p.b.id,
      purpose: PURPOSE,
      files: [{ sourceRef: "file", relativePath: "file" }],
    }),
  ).toEqual({ ok: false, reason: "no_public_address" });
  const bad = { ...value, manifestUrl: `http://192.168.1.1:1234${new URL(value.manifestUrl).pathname}` };
  expect(parseOffer(bad, allowLoopbackHttp)).toBeNull();
  expect(
    await p.b.component.accept({ fromPeerId: p.a.id, offer: bad, purpose: PURPOSE, destination: p.b.destination }),
  ).toEqual({ ok: false, reason: "invalid_offer" });
});
