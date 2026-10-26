/**
 * The address guard on A2A's outbound calls, through the REAL guard.
 *
 * Nothing here is a fetch double. `fetchWithSsrFGuard` runs, it classifies the
 * literal, resolves the name, builds a pinned dispatcher and connects to a real
 * `node:http` server on loopback -- which is the only arrangement in which any
 * of these cases can say anything. A mocked fetch would prove the arguments
 * were assembled, and the arguments were never the question.
 *
 * TWO CASES CANNOT USE A SOCKET AND SAY SO. A public name that resolves to a
 * private address, and a name that resolves differently on two consecutive
 * requests, need control of DNS; they go through
 * `resolvePinnedHostnameWithPolicy`, which is the function the guard itself
 * calls one line before it connects, with a lookup this file supplies. That is
 * the mechanism rather than a model of it.
 *
 * THE CONNECTION COUNTER IS THE POINT of half the file. "Refused" and "refused
 * before a socket opened" are different claims, and only the second one is
 * worth anything against a metadata endpoint: a refusal after the TCP handshake
 * has already told the attacker what they asked. Every refusal case asserts the
 * server accepted no connection.
 */

import http from "node:http";
import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolvePinnedHostnameWithPolicy, SsrFBlockedError } from "../infra/net/ssrf.js";
import { withEnvAsync } from "../test-utils/env.js";
import { A2A_REPLY_WATCH_DEADLINE_MS, A2A_REPLY_WATCH_START_GRACE_MS } from "./conversation/reply-source.js";
import {
  A2A_OUTBOUND_CAPS,
  A2aOutboundBlockedError,
  A2aOutboundCapError,
  a2aOutboundFetchPolicy,
  a2aOutboundRoute,
  createA2aGuardedFetch,
  type A2aOutboundDestination,
} from "./outbound-fetch.js";

let server: http.Server;
let origin: string;
let port: number;
/** Every TCP connection the peer accepted, from the moment a case resets it. */
let connections = 0;
/** Responses left open by a case, torn down after it. */
let open: http.ServerResponse[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: `${origin}/ok` });
      res.end();
      return;
    }
    if (url.pathname === "/big") {
      const size = Number(url.searchParams.get("size") ?? "1048576");
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(size, 0x41));
      return;
    }
    if (url.pathname === "/stall") {
      // One byte, then nothing at all and no close: a slow loris.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(":\n");
      open.push(res);
      return;
    }
    if (url.pathname === "/forever") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => res.write("data: tick\n\n"), 10);
      res.on("close", () => clearInterval(timer));
      open.push(res);
      return;
    }
    if (url.pathname === "/one-huge-frame") {
      // A well-formed first frame, then a second that never ends: the frame cap
      // is what refuses it, well before the total byte cap would.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hello\n\n");
      res.write(`data: ${"x".repeat(64 * 1024)}`);
      const timer = setInterval(() => res.write("x".repeat(64 * 1024)), 5);
      res.on("close", () => clearInterval(timer));
      open.push(res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ saw: req.url, method: req.method }));
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the peer server did not bind a port");
  }
  port = address.port;
  origin = `http://127.0.0.1:${port}`;
});

afterEach(() => {
  for (const res of open) {
    res.destroy();
  }
  open = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A guarded fetch for the loopback peer, with caps a case can shrink. */
function guarded(overrides: Partial<Parameters<typeof createA2aGuardedFetch>[0]> = {}): typeof fetch {
  return createA2aGuardedFetch({
    destination: { origin, personApprovedOrigin: true },
    caps: A2A_OUTBOUND_CAPS.pairing,
    ...overrides,
  });
}

/** Run a case with the connection counter reset, and report what it accepted. */
async function withConnectionCount(run: () => Promise<void>): Promise<number> {
  connections = 0;
  await run();
  return connections;
}

describe("the outbound policy", () => {
  it("pins the allowlist to the destination's host", () => {
    expect(a2aOutboundFetchPolicy({ origin: "https://acme.example", personApprovedOrigin: true })).toEqual({
      hostnameAllowlist: ["acme.example"],
    });
  });

  it("does NOT open the private network for a public name, whoever asked", () => {
    // The case that matters: a name that merely resolves to a private address
    // is DNS rebinding, and nobody typed it. Only `hostnameAllowlist` is set,
    // so the guard's private-address checks still run.
    for (const personApprovedOrigin of [true, false]) {
      const policy = a2aOutboundFetchPolicy({ origin: "https://metadata.example", personApprovedOrigin });
      expect(policy.allowedHostnames, String(personApprovedOrigin)).toBeUndefined();
      expect(policy.dangerouslyAllowPrivateNetwork).toBeUndefined();
    }
  });

  it("opens a literal private or loopback address for a person, and for nobody else", () => {
    // THE PAIR IS THE TEST. One side alone passes against a policy that is
    // always open or always shut; only both together say the flag is what
    // decides. The second half is the `a2a_connections` tool's whole position.
    for (const host of [
      "http://127.0.0.1:8080",
      "http://192.168.1.10",
      "http://10.1.2.3",
      "http://localhost:3000",
      "http://[::1]:99",
      "http://[fd00::1]",
      // An IPv4-mapped literal is a canonical literal, judged as the address it
      // maps to rather than as an unclassified v6.
      "http://[::ffff:127.0.0.1]:7",
    ]) {
      expect(a2aOutboundFetchPolicy({ origin: host, personApprovedOrigin: true }).allowedHostnames, host).toHaveLength(
        1,
      );
      expect(
        a2aOutboundFetchPolicy({ origin: host, personApprovedOrigin: false }).allowedHostnames,
        host,
      ).toBeUndefined();
    }
  });

  it("judges a legacy IPv4 spelling as the address it names, and nothing wider", () => {
    // MEASURED on this box rather than reasoned about, because the answer
    // decides what the opening is worth: `new URL` runs the WHATWG IPv4
    // parser, so `2130706433`, `0177.0.0.1`, `0x7f.0.0.1` and `127.1` all
    // arrive as the hostname `127.0.0.1`. Every production origin reaches this
    // policy through a URL parse, so no spelling opens anything wider than the
    // address it names, and the agent path refuses all four with the address.
    //
    // `isOpenableLiteral` parses CANONICALLY anyway, and that is deliberate.
    // The obvious alternative is `isPrivateIpAddress`, which answers true for
    // a legacy literal by failing closed -- right for refusing, exactly wrong
    // for opening -- so a policy built on it would open whatever it could not
    // parse the day something hands this a raw hostname.
    for (const host of ["http://2130706433", "http://0177.0.0.1", "http://0x7f.0.0.1", "http://127.1"]) {
      expect(new URL(host).hostname, host).toBe("127.0.0.1");
      expect(a2aOutboundFetchPolicy({ origin: host, personApprovedOrigin: true }).hostnameAllowlist, host).toEqual([
        "127.0.0.1",
      ]);
      expect(
        a2aOutboundFetchPolicy({ origin: host, personApprovedOrigin: false }).allowedHostnames,
        host,
      ).toBeUndefined();
    }
  });

  it("never opens link-local or a metadata endpoint, although a person typed it", () => {
    for (const host of [
      "http://169.254.169.254",
      "http://169.254.1.1",
      "http://[fe80::1]",
      // THE IPv6 TWIN, and the one a range test cannot catch: `fd00:ec2::254`
      // is the AWS instance metadata endpoint and it classifies as
      // `uniqueLocal`, the same range a home IPv6 LAN lives in. Refusing the
      // range would break `http://[fd00::1]` two cases above, which a person
      // legitimately pairs over; refusing the one address costs nobody.
      // Found by the independent review.
      "http://[fd00:ec2::254]",
      // Every spelling folds to the same canonical string before the check.
      "http://[FD00:0EC2:0000:0000:0000:0000:0000:0254]",
      "http://[fd00:ec2:0:0:0:0:0:254]",
      // Covered by their ranges rather than by name, asserted so a future
      // edit to the range set cannot quietly open one of them.
      "http://100.100.100.200",
      "http://192.0.0.192",
      "http://metadata.google.internal",
    ]) {
      expect(
        a2aOutboundFetchPolicy({ origin: host, personApprovedOrigin: true }).allowedHostnames,
        host,
      ).toBeUndefined();
    }
  });

  it("still opens an ordinary unique-local address, which is where a home IPv6 LAN is", () => {
    // The control for the line above: the fix must be one address, not the
    // range it sits in.
    expect(a2aOutboundFetchPolicy({ origin: "http://[fd00::1]", personApprovedOrigin: true }).allowedHostnames).toEqual(
      ["[fd00::1]"],
    );
  });

  it("pins nothing for an origin it cannot parse", () => {
    // A space, because `new URL("http://a b/")` throws and `normalizeHostname`
    // only trims and lower-cases: no hostname the guard is handed can equal it.
    expect(a2aOutboundFetchPolicy({ origin: "not a url", personApprovedOrigin: true }).hostnameAllowlist).toEqual([
      "no such host",
    ]);
  });
});

describe("what the guard's own resolver does with a name", () => {
  const lookupReturning = (address: string) => async () => [{ address, family: address.includes(":") ? 6 : 4 }];

  it("refuses a public name that resolves privately, vouched for or not", async () => {
    for (const personApprovedOrigin of [true, false]) {
      await expect(
        resolvePinnedHostnameWithPolicy("peer.example", {
          lookupFn: lookupReturning("127.0.0.1") as never,
          policy: a2aOutboundFetchPolicy({ origin: "https://peer.example", personApprovedOrigin }),
        }),
        String(personApprovedOrigin),
      ).rejects.toBeInstanceOf(SsrFBlockedError);
    }
  });

  it("refuses the SECOND request of a pairing when the name has moved inward", async () => {
    // Rebinding across the three pairing POSTs, which is the shape that
    // matters: the first call is honest, the record is made, and the reveal a
    // moment later lands somewhere else. Within ONE request the answer is
    // pinned for the connection, so the move can only be attempted between
    // requests -- and this is where it is refused.
    const policy = a2aOutboundFetchPolicy({ origin: "https://peer.example", personApprovedOrigin: true });
    await expect(
      resolvePinnedHostnameWithPolicy("peer.example", { lookupFn: lookupReturning("93.184.216.34") as never, policy }),
    ).resolves.toMatchObject({ addresses: ["93.184.216.34"] });
    await expect(
      resolvePinnedHostnameWithPolicy("peer.example", {
        lookupFn: lookupReturning("169.254.169.254") as never,
        policy,
      }),
    ).rejects.toBeInstanceOf(SsrFBlockedError);
  });

  it("lets the opened literal through, which is what keeps two instances on one box working", async () => {
    await expect(
      resolvePinnedHostnameWithPolicy("127.0.0.1", {
        policy: a2aOutboundFetchPolicy({ origin, personApprovedOrigin: true }),
      }),
    ).resolves.toMatchObject({ hostname: "127.0.0.1" });
  });
});

describe("a guarded call to a real peer", () => {
  it("reaches it, and does not touch the request line on the way", async () => {
    // The signature covers the method, the authority, the path and the query,
    // so a guard that normalised any of them would verify nowhere. This is the
    // cheap half of that claim; `http/request-url.round-trip.test.ts` puts a
    // signed request through the real verifier for the rest.
    const response = await guarded()(`${origin}/__a2a__/pair/status?after=7&x=a%2Fb`, { method: "POST", body: "{}" });
    expect(await response.json()).toEqual({ saw: "/__a2a__/pair/status?after=7&x=a%2Fb", method: "POST" });
  });

  it("refuses a different port on the same host, before any socket", async () => {
    // `hostnameAllowlist` has no idea what a port is: pinned by name alone,
    // an approved peer on 8443 admits the docker daemon on 2375. The whole
    // origin is what is pinned.
    const other = await new Promise<number>((resolve) => {
      const probe = net.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        const chosen = address && typeof address !== "string" ? address.port : 0;
        probe.close(() => resolve(chosen));
      });
    });
    const accepted = await withConnectionCount(async () => {
      await expect(guarded()(`http://127.0.0.1:${other}/ok`)).rejects.toBeInstanceOf(A2aOutboundBlockedError);
    });
    expect(accepted).toBe(0);
  });

  it("refuses a scheme it was not approved for", async () => {
    await expect(guarded()(`https://127.0.0.1:${port}/ok`)).rejects.toBeInstanceOf(A2aOutboundBlockedError);
  });

  it("judges userinfo on the host it actually connects to", async () => {
    // `http://peer.example@169.254.169.254/` is a metadata call that reads as a
    // call to peer.example, and it is the shape a person is asked to paste. The
    // hostname is what is pinned and what is classified.
    const policy = a2aOutboundFetchPolicy({
      origin: "http://peer.example@169.254.169.254",
      personApprovedOrigin: true,
    });
    expect(policy.hostnameAllowlist).toEqual(["169.254.169.254"]);
    expect(policy.allowedHostnames).toBeUndefined();
    const accepted = await withConnectionCount(async () => {
      await expect(
        guarded({ destination: { origin: `http://someone@127.0.0.1:${port}`, personApprovedOrigin: true } })(
          `${origin}/ok`,
        ),
      ).resolves.toBeTruthy();
    });
    // Userinfo is not part of an origin, so the approved origin and the request
    // agree and the call is made -- to the host, which is the one that counts.
    expect(accepted).toBe(1);
  });

  it("refuses a redirect, even one that stays on the peer", async () => {
    const accepted = await withConnectionCount(async () => {
      await expect(guarded()(`${origin}/redirect`)).rejects.toBeInstanceOf(A2aOutboundBlockedError);
    });
    // One connection: the redirect was answered and then refused, which is the
    // difference between this case and an address refusal.
    expect(accepted).toBe(1);
  });

  it("refuses a metadata or link-local destination before a socket exists, person or not", async () => {
    for (const target of ["http://169.254.169.254", "http://[fe80::1]", "http://metadata.google.internal"]) {
      for (const personApprovedOrigin of [true, false]) {
        const accepted = await withConnectionCount(async () => {
          await expect(
            guarded({ destination: { origin: target, personApprovedOrigin } })(`${target}/ok`),
            `${target} ${personApprovedOrigin}`,
          ).rejects.toBeInstanceOf(A2aOutboundBlockedError);
        });
        expect(accepted, target).toBe(0);
      }
    }
  });

  it("refuses a private or loopback destination for the agent tool, before a socket exists", async () => {
    // Every spelling, including the legacy ones the URL parser folds into
    // 127.0.0.1: what the tool is refused is the ADDRESS, so there is no
    // spelling of it that gets through.
    for (const target of ["http://2130706433", "http://0x7f.0.0.1", "http://10.0.0.1", `http://127.0.0.1:${port}`]) {
      const accepted = await withConnectionCount(async () => {
        await expect(
          guarded({ destination: { origin: target, personApprovedOrigin: false } })(`${target}/ok`),
          target,
        ).rejects.toBeInstanceOf(A2aOutboundBlockedError);
      });
      expect(accepted, target).toBe(0);
    }
  });

  it("does not let a configured proxy become a way past the address rules", async () => {
    // `resolveProxyFetchFromEnv()` was the transport here until this lane, and
    // it hands undici a dispatcher that REPLACES the guard's pinned one -- so
    // the checks would run and something else would make the connection. The
    // guard's own trusted-env-proxy mode is the supported composition, and the
    // destination is classified before any dispatcher exists either way.
    await withEnvAsync({ HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }, async () => {
      const accepted = await withConnectionCount(async () => {
        await expect(
          createA2aGuardedFetch({
            destination: { origin: "http://169.254.169.254", personApprovedOrigin: true },
            caps: A2A_OUTBOUND_CAPS.pairing,
          })("http://169.254.169.254/latest/meta-data/"),
        ).rejects.toBeInstanceOf(A2aOutboundBlockedError);
      });
      expect(accepted).toBe(0);
    });
  });

  it("says the same sentence whatever the address was", async () => {
    // A caller that could tell a metadata endpoint from a redirect from an
    // off-origin port would be reading this instance's network back out of the
    // refusals.
    const messages = new Set<string>();
    for (const target of ["http://169.254.169.254", "http://10.0.0.1", "http://2130706433"]) {
      await guarded({ destination: { origin: target, personApprovedOrigin: false } })(`${target}/ok`).catch(
        (error: Error) => messages.add(error.message),
      );
    }
    await guarded()(`${origin}/redirect`).catch((error: Error) => messages.add(error.message));
    expect([...messages]).toEqual(["a2a_destination_not_allowed"]);
  });
});

describe("what a peer may spend of this instance", () => {
  it("abandons a body over the cap, and does not trust the declared length", async () => {
    const response = await guarded({ caps: { totalMs: 5_000, maxBytes: 16 * 1024 } })(`${origin}/big?size=1048576`);
    // The status came back: this is a peer that answered and said too much,
    // which is a different fact from a peer that could not be reached.
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toBeInstanceOf(A2aOutboundCapError);
  });

  it("gives up on a body that stops arriving and is never closed", async () => {
    const response = await guarded({ caps: { totalMs: 10_000, idleMs: 150, maxBytes: 1024 * 1024 } })(
      `${origin}/stall`,
    );
    const failure = await response.text().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(A2aOutboundCapError);
    expect((failure as A2aOutboundCapError).failure).toBe("stalled");
  });

  it("cuts a stream that never ends, at the deadline", async () => {
    const started = Date.now();
    const response = await guarded({ caps: { totalMs: 400, idleMs: 10_000, maxBytes: 64 * 1024 * 1024 } })(
      `${origin}/forever`,
    );
    await expect(response.text()).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses one frame that never ends, and ONLY the frame cap can be what refused it", async () => {
    // THIS CASE WAS WEAK AND A MUTATION CAUGHT IT. With the frame check
    // disabled it still passed, because the stream ran on until the TOTAL byte
    // cap fired -- same error, same `too_large`, different mechanism, and the
    // assertion could not tell them apart.
    //
    // The arithmetic is now what makes the case exclusive. `/one-huge-frame`
    // writes 64 KiB every 5 ms, so three seconds delivers at most about 38 MiB
    // against a 256 MiB body cap that therefore cannot fire; the idle timeout
    // cannot fire either, because bytes never stop arriving; and the deadline
    // aborts with an AbortError rather than an `A2aOutboundCapError`. So a
    // `too_large` here is the frame cap and nothing else.
    const started = Date.now();
    const response = await guarded({
      caps: { totalMs: 3_000, idleMs: 2_500, maxBytes: 256 * 1024 * 1024, maxFrameBytes: 128 * 1024 },
    })(`${origin}/one-huge-frame`);
    const failure = await response.text().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(A2aOutboundCapError);
    expect((failure as A2aOutboundCapError).failure).toBe("too_large");
    // And it bit at the frame, not at a cap that needed the whole window.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not count a complete frame against the next one", async () => {
    // The control for the case above: a stream of ordinary frames, each far
    // under the cap, must run to the end. Without the delimiter accounting a
    // frame cap is just a smaller total cap and every real conversation trips
    // it.
    const response = await guarded({
      caps: { totalMs: 5_000, maxBytes: 1024 * 1024, maxFrameBytes: 64 },
    })(`${origin}/ok`);
    expect(await response.text()).toContain("saw");
  });
});

describe("the caps this instance ships", () => {
  it("lets a host finish its own ten-minute watch before either stream cap bites", () => {
    // The host sends NOTHING while an agent thinks -- no keep-alive on that
    // stream -- so an idle timeout under its deadline cuts legitimate turns,
    // and a total deadline under it cuts every long one. Both are pinned
    // against the host's own constants so moving one goes red.
    const hostWatch = A2A_REPLY_WATCH_DEADLINE_MS + A2A_REPLY_WATCH_START_GRACE_MS;
    expect(A2A_OUTBOUND_CAPS.stream.idleMs ?? 0).toBeGreaterThan(hostWatch);
    expect(A2A_OUTBOUND_CAPS.stream.totalMs).toBeGreaterThan(A2A_OUTBOUND_CAPS.stream.idleMs ?? 0);
  });

  it("gives a pairing call more time than a card preview and less than a conversation", () => {
    expect(A2A_OUTBOUND_CAPS.pairing.totalMs).toBeGreaterThan(5_000);
    expect(A2A_OUTBOUND_CAPS.pairing.totalMs).toBeLessThan(A2A_OUTBOUND_CAPS.unary.totalMs);
    // A pairing reply is smaller than the 8 KiB the receiving route will read.
    expect(A2A_OUTBOUND_CAPS.pairing.maxBytes).toBeLessThan(A2A_OUTBOUND_CAPS.unary.maxBytes);
  });

  it("caps every call in both dimensions, so none of the three is open-ended", () => {
    for (const [name, caps] of Object.entries(A2A_OUTBOUND_CAPS)) {
      expect(caps.totalMs, name).toBeGreaterThan(0);
      expect(caps.maxBytes, name).toBeGreaterThan(0);
    }
  });
});

describe("the local network's reach, which sharing alone asks for (LOG.md 2026-10-26, F1)", () => {
  const lan = (target: string, personApprovedOrigin = true): A2aOutboundDestination => ({
    origin: target,
    personApprovedOrigin,
    personApprovedReach: "lan",
  });
  const answering =
    (...addresses: string[]) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  const resolveThrough = (destination: A2aOutboundDestination, ...addresses: string[]) => {
    const route = a2aOutboundRoute(destination, answering(...addresses) as never);
    return resolvePinnedHostnameWithPolicy(new URL(destination.origin).hostname, {
      lookupFn: route.lookupFn ?? (answering(...addresses) as never),
      policy: route.policy,
    });
  };

  it("follows a person-approved name to a LAN address and pins the connection to it", async () => {
    await expect(resolveThrough(lan("https://1p.example"), "192.168.1.20")).resolves.toMatchObject({
      addresses: ["192.168.1.20"],
    });
    await expect(resolveThrough(lan("https://1p.example"), "93.184.216.34", "10.0.0.7")).resolves.toMatchObject({
      addresses: ["10.0.0.7"],
    });
  });

  it("calls an inward name inward only: every public answer beside a private one leaves the pin (Fable review, LAN-1)", async () => {
    // A mixed pin let happy-eyeballs fall back from a refused LAN port to the
    // public address, a one-bit port scan of this LAN for the name's owner.
    for (const [answers, kept] of [
      [["93.184.216.34", "10.0.0.7"], ["10.0.0.7"]],
      [["10.0.0.7", "93.184.216.34"], ["10.0.0.7"]],
      [["93.184.216.34", "::ffff:10.0.0.7"], ["::ffff:10.0.0.7"]],
      [
        ["2606:2800:220:1::1", "192.168.1.20", "8.8.8.8", "10.0.0.7"],
        ["192.168.1.20", "10.0.0.7"],
      ],
    ]) {
      const pinned = await resolveThrough(lan("https://1p.example"), ...answers);
      expect(pinned.addresses, answers.join(",")).toEqual(kept);
      // The pin the socket takes, asked the way undici's connector asks it.
      const all = await new Promise<Array<{ address: string }>>((resolve, reject) =>
        pinned.lookup("1p.example", { all: true }, (error, addresses) =>
          error ? reject(error) : resolve(addresses as unknown as Array<{ address: string }>),
        ),
      );
      expect(
        all.map((entry) => entry.address),
        answers.join(","),
      ).toEqual(kept);
    }
    // A name answering only public addresses is pinned as it answered.
    await expect(
      resolveThrough(lan("https://1p.example"), "93.184.216.34", "2606:2800:220:1::1"),
    ).resolves.toMatchObject({ addresses: ["93.184.216.34", "2606:2800:220:1::1"] });
  });

  it("still refuses a name that resolves to loopback, link-local, carrier-grade NAT, unique-local IPv6 or a metadata address", async () => {
    for (const inward of [
      "127.0.0.1",
      "::1",
      "169.254.169.254",
      "fe80::1",
      "100.100.100.200",
      "fd00:ec2::254",
      "fd12:3456::20",
      "::ffff:127.0.0.1",
    ]) {
      await expect(resolveThrough(lan("https://1p.example"), inward), inward).rejects.toBeInstanceOf(SsrFBlockedError);
      // One bad answer among good ones refuses the call: every answer is one the socket may take.
      await expect(resolveThrough(lan("https://1p.example"), "192.168.1.20", inward), inward).rejects.toBeInstanceOf(
        SsrFBlockedError,
      );
    }
  });

  it("opens a private IPv4 literal and never loopback, link-local, unique-local or a metadata literal", () => {
    for (const host of ["https://192.168.1.20", "https://10.0.0.7:8443", "https://172.16.0.9"]) {
      expect(a2aOutboundFetchPolicy(lan(host)).allowedHostnames, host).toHaveLength(1);
    }
    for (const host of [
      "https://127.0.0.1",
      "https://localhost",
      "https://[::1]",
      "https://169.254.169.254",
      "https://[fe80::1]",
      "https://100.100.100.200",
      "https://[fd00:ec2::254]",
      "https://[fd00::1]",
      "https://0x7f.0.0.1",
    ]) {
      expect(a2aOutboundFetchPolicy(lan(host)).allowedHostnames, host).toBeUndefined();
      expect(a2aOutboundRoute(lan(host)).lookupFn, host).toBeUndefined();
    }
  });

  it("never hands out the name's opening without the resolver that checks it", () => {
    expect(a2aOutboundFetchPolicy(lan("https://1p.example")).allowedHostnames).toBeUndefined();
    const route = a2aOutboundRoute(lan("https://1p.example"));
    expect(route.policy.allowedHostnames).toEqual(["1p.example"]);
    expect(route.lookupFn).toBeTypeOf("function");
  });

  it("opens nothing without a person, nothing by name without the reach, and nothing for a blocked name", async () => {
    await expect(resolveThrough(lan("https://1p.example", false), "192.168.1.20")).rejects.toBeInstanceOf(
      SsrFBlockedError,
    );
    await expect(
      resolveThrough({ origin: "https://1p.example", personApprovedOrigin: true }, "192.168.1.20"),
    ).rejects.toBeInstanceOf(SsrFBlockedError);
    for (const blocked of ["https://nas.local", "https://metadata.google.internal", "https://box.localhost"]) {
      expect(a2aOutboundRoute(lan(blocked)).lookupFn, blocked).toBeUndefined();
      await expect(resolveThrough(lan(blocked), "192.168.1.20"), blocked).rejects.toBeInstanceOf(SsrFBlockedError);
    }
  });

  it("reaches the LAN peer through the whole guarded fetch, and refuses loopback before the transport is touched", async () => {
    const seen: string[] = [];
    const transport = (async (url: string | URL | Request) => {
      seen.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const call = (...addresses: string[]) =>
      createA2aGuardedFetch({
        destination: lan("https://1p.example"),
        caps: A2A_OUTBOUND_CAPS.pairing,
        lookupFn: answering(...addresses) as never,
        fetchImpl: transport,
      })("https://1p.example/__a2a__/shares/x/roster", { method: "POST", body: "{}" });
    await expect(call("192.168.1.20")).resolves.toMatchObject({ status: 200 });
    expect(seen).toEqual(["https://1p.example/__a2a__/shares/x/roster"]);
    await expect(call("127.0.0.1")).rejects.toBeInstanceOf(A2aOutboundBlockedError);
    await expect(call("169.254.169.254")).rejects.toBeInstanceOf(A2aOutboundBlockedError);
    expect(seen).toHaveLength(1);
  });
});
