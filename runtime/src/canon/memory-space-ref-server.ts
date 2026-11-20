/**
 * The server part of a memory space ref: a host and a port, nothing else (no
 * protocol, no path, no credentials; Frank, 2026-11-20). The canonical form
 * lowercases the host and leaves out the port when it is 443, and a ref that
 * names no port means 443. The host is a plain hostname or an IP literal:
 * anything a resolver could read two ways (a Unicode look-alike, an address
 * in hex or with fewer than four parts, an IPv6 zone, an IPv4 address written
 * as IPv6, punycode a URL parser refuses) is refused rather than normalized,
 * so one server has one spelling.
 */

import { BlockList, isIPv4, isIPv6 } from "node:net";
import { quoteWithoutControlCharacters } from "../shared/text/control-characters.js";
import { refRefused, type MemorySpaceRefError, type MemorySpaceRefResult } from "./memory-space-ref-error.js";

/** The port a ref means when it names none. */
export const MEMORY_SPACE_REF_DEFAULT_PORT = 443;

/** A host as its canonical authority spells it (an IPv6 literal keeps its
 *  brackets, as WHATWG `URL.hostname` does), and a port from 1 to 65535. */
export type MemorySpaceRefServer = { host: string; port: number };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A last label a URL parser reads as a number makes the whole host an IPv4
// address in some notation (`0x7f.1`, `127.1`); only dotted decimal passes.
const NUMERIC_LABEL = /^(?:\d+|0x[0-9a-f]*)$/;
const PORT = /^\d{1,5}$/;
const HOST_MAX = 253;

// An IPv4 address written as IPv6 is a second spelling of an IPv4 server:
// IPv4-mapped (`::ffff:a.b.c.d`) and IPv4-compatible (`::a.b.c.d`, RFC 4291
// 2.5.5). `::` and `::1` sit in the second block but are their own addresses.
const IPV4_MAPPED = new BlockList();
IPV4_MAPPED.addSubnet("::ffff:0:0", 96, "ipv6");
const IPV4_COMPATIBLE = new BlockList();
IPV4_COMPATIBLE.addSubnet("::", 96, "ipv6");
const NOT_IPV4_COMPATIBLE: ReadonlySet<string> = new Set(["::", "::1"]);

function badServer(message: string): { ok: false; error: MemorySpaceRefError } {
  return refRefused("bad_server", message);
}

function isIPv4AsIPv6(canonical: string): boolean {
  return (
    IPV4_MAPPED.check(canonical, "ipv6") ||
    (IPV4_COMPATIBLE.check(canonical, "ipv6") && !NOT_IPV4_COMPATIBLE.has(canonical))
  );
}

function parseIPv6(raw: string): MemorySpaceRefResult<string> {
  const inner = raw.endsWith("]") ? raw.slice(1, -1) : "";
  // A zone (`%eth0`) names an interface on the reader's own machine.
  if (!inner || inner.includes("%") || !isIPv6(inner)) {
    return badServer(`not an IPv6 address: ${quoteWithoutControlCharacters(raw)}`);
  }
  let host: string;
  try {
    // WHATWG's serializer writes one spelling of each address (RFC 5952).
    host = new URL(`http://[${inner}]`).hostname;
  } catch {
    return badServer(`not an IPv6 address: ${quoteWithoutControlCharacters(raw)}`);
  }
  return isIPv4AsIPv6(host.slice(1, -1))
    ? badServer(
        `an IPv4 address written as IPv6, which is the IPv4 address's second spelling: ${quoteWithoutControlCharacters(raw)}`,
      )
    : { ok: true, value: host };
}

/** Whether a URL parser spells the host as written: invalid punycode (`xn--a`) it refuses. */
function urlSpellsAsWritten(host: string): boolean {
  try {
    return new URL(`http://${host}`).hostname === host;
  } catch {
    return false;
  }
}

function parseHost(raw: string): MemorySpaceRefResult<string> {
  if (raw.startsWith("[")) {
    return parseIPv6(raw);
  }
  if (!raw) {
    return badServer("the server names no host");
  }
  if (!/^[\x21-\x7e]+$/.test(raw)) {
    return badServer("the host is not a plain hostname: only ASCII letters, digits, dots and hyphens");
  }
  const host = raw.toLowerCase();
  if (isIPv4(host)) {
    return { ok: true, value: host };
  }
  const labels = host.split(".");
  if (host.length > HOST_MAX || !labels.every((label) => LABEL.test(label))) {
    return badServer(`not a plain hostname: ${quoteWithoutControlCharacters(raw)}`);
  }
  if (NUMERIC_LABEL.test(labels[labels.length - 1])) {
    return badServer(`not an IPv4 address in dotted decimal: ${quoteWithoutControlCharacters(raw)}`);
  }
  // The same parser reads an account's address (`memorySpaceRefServerOfUrl`),
  // so a host is valid here exactly when it is valid there.
  if (!urlSpellsAsWritten(host)) {
    return badServer(
      `not a hostname a URL parser reads as written, such as invalid punycode: ${quoteWithoutControlCharacters(raw)}`,
    );
  }
  return { ok: true, value: host };
}

function parsePort(raw: string | undefined): MemorySpaceRefResult<number> {
  if (raw === undefined) {
    return { ok: true, value: MEMORY_SPACE_REF_DEFAULT_PORT };
  }
  const port = PORT.test(raw) ? Number(raw) : 0;
  if (port < 1 || port > 65535) {
    return badServer(`not a port from 1 to 65535: ${quoteWithoutControlCharacters(raw)}`);
  }
  return { ok: true, value: port };
}

/** The server an authority (`host[:port]`, the part after `//`) names. */
export function parseRefServer(authority: string): MemorySpaceRefResult<MemorySpaceRefServer> {
  if (authority.includes("@")) {
    return badServer("a ref carries no credentials: the server is a host and a port");
  }
  const bracketEnd = authority.startsWith("[") ? authority.indexOf("]") + 1 : 0;
  const colon = authority.indexOf(":", bracketEnd);
  const host = parseHost(colon < 0 ? authority : authority.slice(0, colon));
  if (!host.ok) {
    return host;
  }
  const port = parsePort(colon < 0 ? undefined : authority.slice(colon + 1));
  return port.ok ? { ok: true, value: { host: host.value, port: port.value } } : port;
}

/** The canonical authority of a server, after checking it as a parse would. */
export function formatRefServer(server: MemorySpaceRefServer): MemorySpaceRefResult<string> {
  // Parts from a stored row or a JavaScript caller may be anything, so a
  // missing or mistyped one is an error value, and nothing of it is echoed.
  if (typeof server !== "object" || server === null || typeof server.host !== "string") {
    return badServer("a ref to this scheme names a server: a host and a port");
  }
  if (typeof server.port !== "number" || !Number.isInteger(server.port)) {
    return badServer("a port is a whole number from 1 to 65535");
  }
  const literal = server.host.includes(":") && !server.host.startsWith("[") ? `[${server.host}]` : server.host;
  const parsed = parseRefServer(`${literal}:${server.port}`);
  if (!parsed.ok) {
    return parsed;
  }
  const { host, port } = parsed.value;
  return { ok: true, value: port === MEMORY_SPACE_REF_DEFAULT_PORT ? host : `${host}:${port}` };
}

/**
 * The server an account's address names, for a ref to a space it holds: its
 * host and port, with the protocol, path and any credentials left behind. An
 * `http:` address with no port is on 80, so its ref says `:80`.
 */
export function memorySpaceRefServerOfUrl(url: string): MemorySpaceRefResult<MemorySpaceRefServer> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return badServer("not an address");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return badServer(`not an http or https address: ${quoteWithoutControlCharacters(parsed.protocol)}`);
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : MEMORY_SPACE_REF_DEFAULT_PORT;
  return parseRefServer(`${parsed.hostname}:${port}`);
}
