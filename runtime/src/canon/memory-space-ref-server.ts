/**
 * The server part of a memory space ref: a host and a port, nothing else (no
 * protocol, no path, no credentials; Frank, 2026-11-20). The canonical form
 * lowercases the host and leaves out the port when it is 443, and a ref that
 * names no port means 443. The host is a plain hostname or an IP literal:
 * anything a resolver could read two ways (a Unicode look-alike, an address
 * in hex or with fewer than four parts, an IPv6 zone) is refused rather than
 * normalized, so one server has one spelling.
 */

import { isIPv4, isIPv6 } from "node:net";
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

function badServer(message: string): { ok: false; error: MemorySpaceRefError } {
  return refRefused("bad_server", message);
}

function parseHost(raw: string): MemorySpaceRefResult<string> {
  if (raw.startsWith("[")) {
    const inner = raw.endsWith("]") ? raw.slice(1, -1) : "";
    // A zone (`%eth0`) names an interface on the reader's own machine.
    if (!inner || inner.includes("%") || !isIPv6(inner)) {
      return badServer(`not an IPv6 address: ${raw}`);
    }
    try {
      // WHATWG's serializer writes one spelling of each address (RFC 5952).
      return { ok: true, value: new URL(`http://[${inner}]`).hostname };
    } catch {
      return badServer(`not an IPv6 address: ${raw}`);
    }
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
    return badServer(`not a plain hostname: ${raw}`);
  }
  if (NUMERIC_LABEL.test(labels[labels.length - 1])) {
    return badServer(`not an IPv4 address in dotted decimal: ${raw}`);
  }
  return { ok: true, value: host };
}

function parsePort(raw: string | undefined): MemorySpaceRefResult<number> {
  if (raw === undefined) {
    return { ok: true, value: MEMORY_SPACE_REF_DEFAULT_PORT };
  }
  const port = PORT.test(raw) ? Number(raw) : 0;
  if (port < 1 || port > 65535) {
    return badServer(`not a port from 1 to 65535: ${raw || "(empty)"}`);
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
  const literal = server.host.includes(":") && !server.host.startsWith("[") ? `[${server.host}]` : server.host;
  if (!Number.isInteger(server.port)) {
    return badServer(`not a port from 1 to 65535: ${server.port}`);
  }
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
    return badServer(`not an http or https address: ${parsed.protocol}`);
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : MEMORY_SPACE_REF_DEFAULT_PORT;
  return parseRefServer(`${parsed.hostname}:${port}`);
}
