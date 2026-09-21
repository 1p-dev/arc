import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS } from "./contract.js";
import { accept, offer, pair, PURPOSE, signed } from "./transfer.test-helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});
async function setup() {
  const p = await pair();
  cleanups.push(() => p.close());
  return p;
}
describe("instance transfer over real sockets", () => {
  it.each([false, true])(
    "moves hundreds of files and a large file, reverse=%s",
    async (reverse) => {
      const p = await setup();
      const [sender, receiver] = reverse ? [p.b, p.a] : [p.a, p.b];
      const files: Record<string, Buffer | string> = {
        "large.bin": randomBytes(LIMITS.chunkBytes * 3 + 17),
        empty: "",
      };
      for (let i = 0; i < 240; i++) {
        files[`knowledge/${i}.txt`] = `document ${i}`;
      }
      const value = await offer(sender, receiver, files);
      const status = await accept(receiver, sender, value);
      expect(status.state).toBe("arrived");
      expect(status.receipt).toBe("confirmed");
      expect(sender.component.status(value.setId)?.state).toBe("arrived");
      for (const [name, bytes] of Object.entries(files)) {
        expect((await fsp.readFile(path.join(receiver.destination, name))).equals(Buffer.from(bytes))).toBe(true);
      }
      expect(receiver.events.filter((event) => event.type === "fetching")).toHaveLength(1);
      expect(receiver.events.filter((event) => event.type === "offered")).toHaveLength(1);
      expect(receiver.events.filter((event) => event.type === "arrived")).toHaveLength(1);
      expect(receiver.events.every((event) => event.files.length === 0)).toBe(true);
      expect(receiver.admissions).toBe(1);
      expect(receiver.released).toBe(1);
      expect(await fsp.readdir(receiver.tempRoot)).toEqual([]);
    },
    60_000,
  );
  it("skips only verified identical destinations, including in receipts and events", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { same: "same bytes", changed: "new" });
    await fsp.writeFile(path.join(b.destination, "same"), "same bytes");
    await fsp.writeFile(path.join(b.destination, "changed"), "old");
    const status = await accept(b, a, value);
    expect(status.files[0].outcome).toBe("skipped_identical");
    expect(a.requests.some((r) => r.path.endsWith("/f/0"))).toBe(false);
    expect(a.component.status(value.setId)?.files[0].outcome).toBe("skipped_identical");
    expect(b.events.at(-1)?.files[0].outcome).toBe("skipped_identical");
    expect(await fsp.readFile(path.join(b.destination, "changed"), "utf8")).toBe("new");
  });
  it("downloads normally when the optional lookup is absent", async () => {
    const { a, b } = await setup();
    delete b.ports.findExisting;
    const value = await offer(a, b, { same: "bytes" });
    await fsp.writeFile(path.join(b.destination, "same"), "bytes");
    expect((await accept(b, a, value)).files[0].outcome).toBe("received");
  });
  it("refuses the whole set on a full disk before fetching any file", async () => {
    const { a, b } = await setup();
    b.full = true;
    const value = await offer(a, b, { one: "one", two: "two" });
    const status = await accept(b, a, value);
    expect(status.state).toBe("failed");
    expect(status.files.every((f) => f.reason === "storage_refused")).toBe(true);
    expect(a.requests.some((r) => r.path.includes("/f/"))).toBe(false);
    expect(a.component.status(value.setId)?.state).toBe("failed");
    expect(await fsp.readdir(b.tempRoot)).toEqual([]);
  });
  it("fails only the changed entry and publishes the others", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { changed: "original", good: "good" });
    await fsp.writeFile(path.join(a.sources, "changed"), "mutated!");
    const status = await accept(b, a, value);
    expect(status.state).toBe("failed");
    expect(status.files[0].reason).toBe("content_changed");
    expect(status.files[1].state).toBe("arrived");
    expect(await fsp.readFile(path.join(b.destination, "good"), "utf8")).toBe("good");
    expect(a.component.status(value.setId)?.filesDone).toBe(1);
  });
  it("restarts both components, resumes the partial, and never refetches completed entries", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { done: "done", large: randomBytes(LIMITS.chunkBytes * 2) });
    let interrupted = false;
    b.intercept = async (response, url) => {
      if (interrupted || !url.endsWith("/f/1") || !response.body) {
        return response;
      }
      interrupted = true;
      const reader = response.body.getReader();
      let chunks = 0;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (chunks++ === 1) {
              await reader.cancel();
              controller.error(new Error("connection_lost"));
              return;
            }
            const read = await reader.read();
            if (read.done) {
              controller.close();
            } else {
              controller.enqueue(read.value);
            }
          },
        }),
        { status: response.status, headers: response.headers },
      );
    };
    const first = await accept(b, a, value);
    expect(first.state).toBe("offered");
    expect(first.files[0].state).toBe("arrived");
    expect(first.files[1].bytesDone).toBeGreaterThan(0);
    b.intercept = undefined;
    a.restart();
    b.restart();
    b.advance();
    await b.component.touch();
    expect(b.component.status(value.setId)?.state).toBe("arrived");
    expect(a.requests.filter((r) => r.path.endsWith("/f/0"))).toHaveLength(1);
    const ranges = a.requests.filter((r) => r.path.endsWith("/f/1")).map((r) => r.range);
    expect(ranges[1]).toBe(`bytes=${first.files[1].bytesDone}-${value.totalBytes - 5}`);
    expect(
      (await fsp.readFile(path.join(b.destination, "large"))).equals(await fsp.readFile(path.join(a.sources, "large"))),
    ).toBe(true);
  });
  it("retries lost receipt acknowledgements without changing successful outcomes", async () => {
    const { a, b } = await setup();
    let lost = false;
    const value = await offer(a, b, { file: "bytes" });
    b.intercept = async (response, url) => {
      if (!lost && url.endsWith("/receipt")) {
        lost = true;
        throw new Error("ack_lost");
      }
      return response;
    };
    expect((await accept(b, a, value)).receipt).toBe("pending");
    expect(a.component.status(value.setId)?.state).toBe("arrived");
    const arrived = a.events.filter((e) => e.type === "arrived").length;
    b.restart();
    b.advance();
    await b.component.touch();
    expect(b.component.status(value.setId)?.receipt).toBe("confirmed");
    expect(a.events.filter((e) => e.type === "arrived")).toHaveLength(arrived);
  });
  it("refuses self transfers and missing public addresses", async () => {
    const { a, b } = await setup();
    expect(await a.component.offer({ toPeerId: a.id, purpose: PURPOSE, files: [] })).toEqual({
      ok: false,
      reason: "self_transfer",
    });
    expect(
      await a.component.accept({
        fromPeerId: a.id,
        purpose: PURPOSE,
        offer: {},
        destination: a.destination,
      }),
    ).toEqual({ ok: false, reason: "self_transfer" });
    a.ports.publicBaseUrl = () => null;
    expect(await a.component.offer({ toPeerId: b.id, purpose: PURPOSE, files: [] })).toEqual({
      ok: false,
      reason: "no_public_address",
    });
  });
  it("reports capacity lost during transfer and releases its reservation", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: randomBytes(LIMITS.chunkBytes) });
    b.failRevalidate = true;
    const result = await accept(b, a, value);
    expect(result.files[0].reason).toBe("storage_refused");
    expect(b.released).toBe(1);
    expect(await fsp.readdir(b.tempRoot)).toEqual([]);
  });
  it("never claims arrival just because bytes were served", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "bytes" });
    const response = await signed(b, a, value.manifestUrl.replace("manifest", "f/0"));
    expect(await response.text()).toBe("bytes");
    expect(a.component.status(value.setId)?.state).toBe("fetching");
    expect(a.component.status(value.setId)?.receipt).toBe("none");
  });
});
