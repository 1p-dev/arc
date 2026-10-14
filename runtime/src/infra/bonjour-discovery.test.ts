import { describe, expect, it, vi } from "vitest";
import type { runCommandWithTimeout } from "../process/exec.js";
import { discoverGatewayBeacons } from "./bonjour-discovery.js";

const WIDE_AREA_DOMAIN = "player-one.internal.";
// The type installed native apps browse, which every build advertises over
// mDNS, and this product's own, which a wide-area zone publishes beside it.
const HELD_SERVICE = "_openclaw-gw._tcp";
const OWN_SERVICE = "_player-one-gw._tcp";

function ok(stdout: string) {
  return { stdout, stderr: "", code: 0, signal: null, killed: false };
}

describe("bonjour-discovery", () => {
  it("discovers beacons on darwin across local + wide-area domains", async () => {
    const calls: Array<{ argv: string[]; timeoutMs: number }> = [];
    const studioInstance = "Peter’s Mac Studio Gateway";

    const run = vi.fn(async (argv: string[], options: { timeoutMs: number }) => {
      calls.push({ argv, timeoutMs: options.timeoutMs });
      const domain = argv[3] ?? "";

      if (argv[0] === "dns-sd" && argv[1] === "-B") {
        const service = argv[2] ?? "";
        // mDNS: the gateways advertise only the held type.
        if (domain === "local." && service === HELD_SERVICE) {
          return ok(
            [
              `Add 2 3 local. ${HELD_SERVICE}. Peter\\226\\128\\153s Mac Studio Gateway`,
              `Add 2 3 local. ${HELD_SERVICE}. Laptop Gateway`,
              "",
            ].join("\n"),
          );
        }
        // The wide-area zone publishes the gateway under both types.
        if (domain === WIDE_AREA_DOMAIN) {
          return ok([`Add 2 3 ${WIDE_AREA_DOMAIN} ${service}. Tailnet Gateway`, ""].join("\n"));
        }
        return ok("");
      }

      if (argv[0] === "dns-sd" && argv[1] === "-L") {
        const instance = argv[2] ?? "";
        const host =
          instance === studioInstance
            ? "studio.local"
            : instance === "Laptop Gateway"
              ? "laptop.local"
              : "tailnet.local";
        const tailnetDns = instance === "Tailnet Gateway" ? "studio.tailnet.ts.net" : "";
        const displayName =
          instance === studioInstance ? "Peter’s\\032Mac\\032Studio" : instance.replace(" Gateway", "");
        const txtParts = [
          "txtvers=1",
          `displayName=${displayName}`,
          `lanHost=${host}`,
          "gatewayPort=18789",
          "sshPort=22",
          tailnetDns ? `tailnetDns=${tailnetDns}` : null,
        ].filter((v): v is string => Boolean(v));

        return ok([`${instance}.${argv[3]}. can be reached at ${host}:18789`, txtParts.join(" "), ""].join("\n"));
      }

      throw new Error(`unexpected argv: ${argv.join(" ")}`);
    });

    const beacons = await discoverGatewayBeacons({
      platform: "darwin",
      timeoutMs: 1234,
      wideAreaDomain: WIDE_AREA_DOMAIN,
      run: run as unknown as typeof runCommandWithTimeout,
    });

    // The tailnet gateway answers under both types and is listed once.
    expect(beacons).toHaveLength(3);
    expect(beacons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instanceName: studioInstance,
          displayName: "Peter’s Mac Studio",
        }),
      ]),
    );
    expect(beacons.map((b) => b.domain)).toEqual(expect.arrayContaining(["local.", WIDE_AREA_DOMAIN]));

    const browseCalls = calls.filter((c) => c.argv[0] === "dns-sd" && c.argv[1] === "-B");
    expect(browseCalls.map((c) => c.argv[3])).toEqual(expect.arrayContaining(["local.", WIDE_AREA_DOMAIN]));
    expect(browseCalls.map((c) => `${c.argv[2]} ${c.argv[3]}`).toSorted()).toEqual(
      [
        `${HELD_SERVICE} local.`,
        `${HELD_SERVICE} ${WIDE_AREA_DOMAIN}`,
        `${OWN_SERVICE} local.`,
        `${OWN_SERVICE} ${WIDE_AREA_DOMAIN}`,
      ].toSorted(),
    );
    expect(browseCalls.every((c) => c.timeoutMs === 1234)).toBe(true);
  });

  it("decodes dns-sd octal escapes in TXT displayName", async () => {
    const run = vi.fn(async (argv: string[], options: { timeoutMs: number }) => {
      if (options.timeoutMs < 0) {
        throw new Error("invalid timeout");
      }

      const domain = argv[3] ?? "";
      if (argv[0] === "dns-sd" && argv[1] === "-B" && domain === "local.") {
        return ok([`Add 2 3 local. ${argv[2]}. Studio Gateway`, ""].join("\n"));
      }

      if (argv[0] === "dns-sd" && argv[1] === "-L") {
        return {
          stdout: [
            `Studio Gateway.${argv[3]}. can be reached at studio.local:18789`,
            "txtvers=1 displayName=Peter\\226\\128\\153s\\032Mac\\032Studio lanHost=studio.local gatewayPort=18789 sshPort=22",
            "",
          ].join("\n"),
          stderr: "",
          code: 0,
          signal: null,
          killed: false,
        };
      }

      return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
      };
    });

    const beacons = await discoverGatewayBeacons({
      platform: "darwin",
      timeoutMs: 800,
      domains: ["local."],
      run: run as unknown as typeof runCommandWithTimeout,
    });

    expect(beacons).toEqual([
      expect.objectContaining({
        domain: "local.",
        instanceName: "Studio Gateway",
        displayName: "Peter’s Mac Studio",
        txt: expect.objectContaining({
          displayName: "Peter’s Mac Studio",
        }),
      }),
    ]);
  });

  it("falls back to tailnet DNS probing for wide-area when split DNS is not configured", async () => {
    const calls: Array<{ argv: string[]; timeoutMs: number }> = [];
    const zone = WIDE_AREA_DOMAIN.replace(/\.$/, "");
    // An older build's zone: the held type only.
    const serviceBase = `${HELD_SERVICE}.${zone}`;
    const studioService = `studio-gateway.${serviceBase}`;

    const run = vi.fn(async (argv: string[], options: { timeoutMs: number }) => {
      calls.push({ argv, timeoutMs: options.timeoutMs });
      const cmd = argv[0];

      if (cmd === "dns-sd" && argv[1] === "-B") {
        return {
          stdout: "",
          stderr: "",
          code: 0,
          signal: null,
          killed: false,
        };
      }

      if (cmd === "tailscale" && argv[1] === "status" && argv[2] === "--json") {
        return {
          stdout: JSON.stringify({
            Self: { TailscaleIPs: ["100.69.232.64"] },
            Peer: {
              "peer-1": { TailscaleIPs: ["100.123.224.76"] },
            },
          }),
          stderr: "",
          code: 0,
          signal: null,
          killed: false,
        };
      }

      if (cmd === "dig") {
        const at = argv.find((a) => a.startsWith("@")) ?? "";
        const server = at.replace(/^@/, "");
        const qname = argv[argv.length - 2] ?? "";
        const qtype = argv[argv.length - 1] ?? "";

        if (server === "100.123.224.76" && qtype === "PTR" && qname === serviceBase) {
          return {
            stdout: `${studioService}.\n`,
            stderr: "",
            code: 0,
            signal: null,
            killed: false,
          };
        }

        if (server === "100.123.224.76" && qtype === "SRV" && qname === studioService) {
          return {
            stdout: `0 0 18789 studio.${zone}.\n`,
            stderr: "",
            code: 0,
            signal: null,
            killed: false,
          };
        }

        if (server === "100.123.224.76" && qtype === "TXT" && qname === studioService) {
          return {
            stdout: [
              `"displayName=Studio"`,
              `"gatewayPort=18789"`,
              `"transport=gateway"`,
              `"sshPort=22"`,
              `"tailnetDns=peters-mac-studio-1.sheep-coho.ts.net"`,
              `"cliPath=/opt/homebrew/bin/player-one"`,
              "",
            ].join(" "),
            stderr: "",
            code: 0,
            signal: null,
            killed: false,
          };
        }
        // Nothing under this product's own type, and no other nameserver.
        return ok("");
      }

      throw new Error(`unexpected argv: ${argv.join(" ")}`);
    });

    const beacons = await discoverGatewayBeacons({
      platform: "darwin",
      timeoutMs: 1200,
      domains: [WIDE_AREA_DOMAIN],
      wideAreaDomain: WIDE_AREA_DOMAIN,
      run: run as unknown as typeof runCommandWithTimeout,
    });

    expect(beacons).toEqual([
      expect.objectContaining({
        domain: WIDE_AREA_DOMAIN,
        instanceName: "studio-gateway",
        displayName: "Studio",
        host: `studio.${zone}`,
        port: 18789,
        tailnetDns: "peters-mac-studio-1.sheep-coho.ts.net",
        gatewayPort: 18789,
        sshPort: 22,
        cliPath: "/opt/homebrew/bin/player-one",
      }),
    ]);

    expect(calls.some((c) => c.argv[0] === "tailscale" && c.argv[1] === "status")).toBe(true);
    expect(calls.some((c) => c.argv[0] === "dig")).toBe(true);
    expect(calls.some((c) => c.argv[0] === "dig" && c.argv.includes(`${OWN_SERVICE}.${zone}`))).toBe(true);
  });

  it("finds an older build under the held type and a newer one under its own, and lists one on both once (linux)", async () => {
    const avahi = (service: string, gateways: Array<{ name: string; host: string }>) =>
      gateways
        .flatMap(({ name, host }) => [
          `=  eth0 IPv4 ${name}    ${service}    local`,
          `   hostname = [${host}]`,
          "   address = [192.168.1.20]",
          "   port = [18789]",
          `   txt = ["displayName=${name.replace(" Gateway", "")}" "gatewayPort=18789" "transport=gateway"]`,
        ])
        .join("\n");
    const browsed: string[] = [];
    const run = vi.fn(async (argv: string[]) => {
      if (argv[0] !== "avahi-browse") {
        throw new Error(`unexpected argv: ${argv.join(" ")}`);
      }
      const service = argv[2] ?? "";
      browsed.push(service);
      if (service === HELD_SERVICE) {
        return ok(
          avahi(HELD_SERVICE, [
            { name: "Old Gateway", host: "old.local" },
            { name: "Both Gateway", host: "both.local" },
          ]),
        );
      }
      if (service === OWN_SERVICE) {
        return ok(
          avahi(OWN_SERVICE, [
            { name: "Both Gateway", host: "both.local" },
            { name: "Future Gateway", host: "future.local" },
          ]),
        );
      }
      return ok("");
    });

    const beacons = await discoverGatewayBeacons({
      platform: "linux",
      timeoutMs: 500,
      domains: ["local."],
      run: run as unknown as typeof runCommandWithTimeout,
    });

    expect(browsed.toSorted()).toEqual([HELD_SERVICE, OWN_SERVICE].toSorted());
    expect(beacons.map((beacon) => [beacon.instanceName, beacon.host])).toEqual([
      ["Both Gateway", "both.local"],
      ["Future Gateway", "future.local"],
      ["Old Gateway", "old.local"],
    ]);
  });

  it("normalizes domains and respects domains override", async () => {
    const calls: string[][] = [];
    const run = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
      };
    });

    await discoverGatewayBeacons({
      platform: "darwin",
      timeoutMs: 1,
      domains: ["local", "player-one.internal"],
      run: run as unknown as typeof runCommandWithTimeout,
    });

    expect(calls.filter((c) => c[1] === "-B").map((c) => c[3])).toEqual(
      expect.arrayContaining(["local.", "player-one.internal."]),
    );

    calls.length = 0;
    await discoverGatewayBeacons({
      platform: "darwin",
      timeoutMs: 1,
      domains: ["local."],
      run: run as unknown as typeof runCommandWithTimeout,
    });

    // One browse per service type, both in the one domain.
    expect(calls.filter((c) => c[1] === "-B")).toHaveLength(2);
    expect(calls.filter((c) => c[1] === "-B").map((c) => c[3])).toEqual(["local.", "local."]);
  });
});
