/**
 * What a machines request may say, checked once where it comes in (the
 * `machines` tool). Refusals are values with a sentence; the store trusts what
 * passes.
 *
 * Every agent that reads a record trusts it for where to connect, and `get`
 * builds an ssh command from it, so this is the boundary that matters: a host,
 * user, port and key reference that pass here are safe in that command with no
 * further quoting (`connect.ts` pins it with a hostile-input test that runs the
 * command through a shell). The rules are strict on purpose: a refused value
 * costs one retry, an accepted one is trusted by every later reader.
 *
 * - A host is a name (letters, digits, hyphens and dots; an internationalised
 *   name is stored as its punycode form), a dotted IPv4 address or an IPv6
 *   address, stored without brackets. A host that does not begin with a letter
 *   or digit cannot be read as an ssh option, and nothing that could be a shell
 *   word, a second destination (`user@host`, `host:22`) or a path passes.
 * - A user is an account name that begins with a letter, digit or underscore
 *   and is not all digits (which would read as a uid), as Linux logins may.
 * - A key reference is a `vault:<item-id>`, never the key.
 * - A paired computer's node id is letters, digits and `._:-`; the computer an
 *   add names is found by the tool among the paired ones (`machines-tool.ts`),
 *   so what an agent sends for it is only ever compared, never stored.
 * - Names, notes and setup entries are bounded text.
 * - Every object an agent sends is read field by field: an unknown key is
 *   refused, so `__proto__` or any other key rides nowhere.
 */

import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { readA2aPeerText } from "../a2a/peer-text.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { isReservedName, LOCAL_MACHINE_NAME, SETUP_KINDS, type SetupKind, type SshAddress } from "./types.js";

export const MACHINE_LIMITS = {
  nameChars: 32,
  /** A DNS name is at most 253 characters. */
  hostChars: 253,
  userChars: 64,
  keyRefIdChars: 128,
  defaultPort: 22,
  notesChars: 1_000,
  setupEntries: 40,
  setupNameChars: 40,
  versionChars: 64,
  filterChars: 64,
  /** A computer's shown name is at most 64 characters (`DEVICE_LABEL_MAX_CHARS`) and a node id 128. */
  nodeQueryChars: 128,
  taskFilterChars: 200,
  /** 100 TB of memory, 1 PB of disk, 100,000 cores: past any real figure, short of a number that overflows. */
  maxMemoryMb: 100_000_000,
  maxDiskFreeMb: 1_000_000_000,
  maxCores: 100_000,
  /** Maximum optional per-machine seat ceiling (aligned with `LOCK_LIMITS.maxSeats`). */
  maxSeatLimit: 1_000,
} as const;

export type MachineRefusal = { error: string };

export function isMachineRefusal(value: unknown): value is MachineRefusal {
  return typeof value === "object" && value !== null && "error" in value;
}

function refuse(error: string): MachineRefusal {
  return { error };
}

/** An argument the model left out or sent as null. */
function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

/** The keys of an object an agent sent, or a refusal when it is not a plain object or has a key outside `allowed`. */
function readKeys(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> | MachineRefusal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return refuse(`${field} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      return refuse(`${field} has no field ${JSON.stringify(key.slice(0, 40))}; it takes ${allowed.join(", ")}`);
    }
  }
  return value as Record<string, unknown>;
}

/** An own property of a record read by `readKeys`, never one the prototype chain supplies. */
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

// -- names ---------------------------------------------------------------

const ASCII_SLUG_CHARS = /^[A-Za-z0-9-]+$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/**
 * A machine's name: a short slug, folded to lower case so `Box` and `box` are
 * one machine (its seat resource, `machine:box`, is one lock whichever way it
 * is spelled). The characters are checked before the fold, because lower-casing
 * turns some non-ASCII letters (the Kelvin sign) into ASCII ones.
 */
export function readMachineName(value: unknown): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim()) {
    return refuse("name is required");
  }
  const trimmed = value.trim();
  if (!ASCII_SLUG_CHARS.test(trimmed)) {
    return refuse("name must be a short slug: letters, digits and hyphens only");
  }
  const name = trimmed.toLowerCase();
  if (!SLUG.test(name)) {
    return refuse(
      `name must be at most ${MACHINE_LIMITS.nameChars} characters and begin and end with a letter or digit`,
    );
  }
  return name;
}

// -- the address ---------------------------------------------------------

const HEX_COLON_DOT = /^[0-9a-fA-F:.]+$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Anything that is not printable text: whitespace, controls, and the invisible and direction-changing format characters. */
const NOT_PLAIN_TEXT = /[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** A last label some resolvers read as a number (`127.1`, `0x7f.1`, `2130706433`) rather than a name. */
const NUMBER_LIKE_LABEL = /^(?:\d+|0x[0-9a-f]*)$/i;

/** A label of a name in any script: letters, marks, digits and hyphens, and nothing a URL or a shell reads. */
const NAME_LABEL_CHARS = /^[\p{L}\p{M}\p{N}-]+$/u;
/** The dots a name may be written with: the ASCII one and the three Unicode ones UTS 46 maps to it. */
const LABEL_SEPARATOR = /[.。．｡]/u;

function readIpv6(value: string): string | undefined {
  return isIP(value) === 6 && HEX_COLON_DOT.test(value) ? value.toLowerCase() : undefined;
}

function readHostName(value: string): string | MachineRefusal {
  if (NOT_PLAIN_TEXT.test(value)) {
    return refuse("host must be one word with no spaces, line breaks or invisible characters");
  }
  // Each label is checked for plain characters first and converted on its own: the converter reads its input as the
  // host of a URL and stops at a `/`, `?` or `#`, so a label that held one would come back as a shorter, valid-looking
  // name. UTS 46 then makes an internationalised label its punycode form and folds an ASCII one to lower case.
  const labels: string[] = [];
  for (const label of value.split(LABEL_SEPARATOR)) {
    const ascii = NAME_LABEL_CHARS.test(label) ? domainToASCII(label) : "";
    if (!HOST_LABEL.test(ascii)) {
      return refuse(
        "host must be a host name (letters, digits and hyphens, in labels separated by dots, none beginning or ending with a hyphen) or an IP address, with no user, port or path",
      );
    }
    labels.push(ascii);
  }
  const name = labels.join(".");
  if (name.length > MACHINE_LIMITS.hostChars) {
    return refuse(`host must be at most ${MACHINE_LIMITS.hostChars} characters`);
  }
  if (NUMBER_LIKE_LABEL.test(labels[labels.length - 1] ?? "")) {
    return refuse("host looks like a number but is not a dotted IPv4 address; write the address in full");
  }
  return name;
}

/**
 * A server's host, as it is stored and handed to ssh: a lower-case ASCII name,
 * a dotted IPv4 address, or an IPv6 address without its brackets. A zone id
 * (`fe80::1%eth0`) is not accepted: `%` has no business in a stored address.
 */
export function readHost(value: unknown): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim()) {
    return refuse("host is required for an ssh machine");
  }
  // Before the trim, which would drop a leading byte-order mark and so repair what should be refused.
  if (/\p{Cf}/u.test(value)) {
    return refuse("host must be one word with no spaces, line breaks or invisible characters");
  }
  const host = value.trim();
  if (host.length > MACHINE_LIMITS.hostChars + 2) {
    return refuse(`host must be at most ${MACHINE_LIMITS.hostChars} characters`);
  }
  if (host.startsWith("[") || host.endsWith("]")) {
    const inner = host.startsWith("[") && host.endsWith("]") ? readIpv6(host.slice(1, -1)) : undefined;
    return inner ?? refuse("a host in brackets must be an IPv6 address, as [2001:db8::1]");
  }
  if (host.includes(":")) {
    return readIpv6(host) ?? refuse("host with a colon must be an IPv6 address; give the port in port");
  }
  if (isIP(host) === 4) {
    return host;
  }
  return readHostName(host);
}

/**
 * Letters, digits, `_`, `.` and `-`, at most 64, beginning with a letter, digit or underscore (never `-`, which ssh
 * reads as an option, nor `.`). The table's CHECK holds the same rule (`player-one-db/machines-schema.ts`).
 */
const USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
/** An all-digit name reads as a uid, so `useradd` warns of it and Arc refuses it. */
const ALL_DIGITS = /^[0-9]+$/;

/** The account to log in as: no `@`, no option dash, no shell character. */
export function readUser(value: unknown): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim()) {
    return refuse("user is required for an ssh machine");
  }
  const user = value.trim();
  if (!USER.test(user) || ALL_DIGITS.test(user)) {
    return refuse(
      `user must be an account name of at most ${MACHINE_LIMITS.userChars} characters: letters, digits, underscore, dot and hyphen, beginning with a letter, digit or underscore, and not only digits`,
    );
  }
  return user;
}

export function readPort(value: unknown): number | MachineRefusal {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    return refuse("port must be a whole number from 1 to 65535");
  }
  return value;
}

/** Optional per-machine seat ceiling: whole number 1..1000, or null to clear back to unset (None). */
export function readSeatLimit(value: unknown): number | null | MachineRefusal {
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MACHINE_LIMITS.maxSeatLimit) {
    return refuse(`limit must be a whole number from 1 to ${MACHINE_LIMITS.maxSeatLimit}, or null to clear`);
  }
  return value;
}

const KEY_REF = /^vault:(?:\{([A-Za-z0-9][A-Za-z0-9_-]{0,127})\}|([A-Za-z0-9][A-Za-z0-9_-]{0,127}))$/;

/**
 * The reference to the private key in the vault, stored as `vault:<item-id>`.
 * The braced form the vault skills write (`vault:{item-id}`) is read as the
 * same reference. Anything else is refused, so a key pasted by mistake is
 * never stored: it would not look like a reference.
 */
export function readKeyRef(value: unknown): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim()) {
    return refuse("key_ref is required for an ssh machine: the vault:<item-id> of its private key");
  }
  const match = KEY_REF.exec(value.trim());
  const id = match?.[1] ?? match?.[2];
  return id ? `vault:${id}` : refuse("key_ref must be a vault reference, vault:<item-id>, never the key itself");
}

// -- a paired computer ---------------------------------------------------

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The node id a paired computer's record holds: the id its pairing gave it,
 * which `exec`'s `node` takes as it is. Never trimmed or folded, since an id
 * is matched exactly; a stored one that does not come out of here unchanged
 * makes the row damaged (`row.ts`).
 */
export function readNodeId(value: unknown): string | MachineRefusal {
  return typeof value === "string" && NODE_ID.test(value)
    ? value
    : refuse("a paired computer's node id is letters, digits, dot, colon, underscore and hyphen, at most 128");
}

/** What an add names the computer by: its node id or the name its Sidekick line shows, one line of text. */
export function readNodeQuery(value: unknown): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim()) {
    return refuse(
      "node is required for a paired computer: the name on its Sidekick line, or its node id (oc_nodes devices lists them)",
    );
  }
  return (
    readA2aPeerText(value.trim(), MACHINE_LIMITS.nodeQueryChars) ??
    refuse(`node must be one line of at most ${MACHINE_LIMITS.nodeQueryChars} characters`)
  );
}

// -- text, setup and room ------------------------------------------------

/** One paragraph of notes, bounded. An empty string clears them. */
export function readNotes(value: unknown): string | MachineRefusal {
  if (typeof value !== "string") {
    return refuse("notes must be text");
  }
  if (!value.trim()) {
    return "";
  }
  return (
    readA2aPeerText(value, MACHINE_LIMITS.notesChars, { foldLineBreaks: true }) ??
    refuse(`notes must be at most ${MACHINE_LIMITS.notesChars} characters, with no control or invisible characters`)
  );
}

const SETUP_NAME = /^[a-z0-9](?:[a-z0-9._+-]{0,38}[a-z0-9])?$/;

/** The name of a harness or tool: `claude`, `codex`, `git`, `node`. */
export function readSetupName(value: unknown, field = "name"): string | MachineRefusal {
  if (typeof value !== "string" || !value.trim() || !/^[A-Za-z0-9._+-]+$/.test(value.trim())) {
    return refuse(`${field} must be a short name: letters, digits, dot, plus, underscore and hyphen`);
  }
  const name = value.trim().toLowerCase();
  return SETUP_NAME.test(name) ? name : refuse(`${field} must be at most ${MACHINE_LIMITS.setupNameChars} characters`);
}

/** What an agent reports of one harness or tool; the tool stamps when and by whom. */
export type SetupReport = {
  name: string;
  kind: SetupKind;
  installed: boolean;
  signedIn?: boolean;
  version?: string;
};

function readSetupReport(value: unknown): SetupReport | MachineRefusal {
  const entry = readKeys(value, "a setup entry", ["name", "kind", "installed", "signedIn", "version"]);
  if (isMachineRefusal(entry)) {
    return entry;
  }
  const name = readSetupName(own(entry, "name"), "a setup entry's name");
  if (isMachineRefusal(name)) {
    return name;
  }
  const kind = own(entry, "kind");
  if (!(SETUP_KINDS as readonly unknown[]).includes(kind)) {
    return refuse(`${name}: kind must be ${SETUP_KINDS.join(" or ")}`);
  }
  const installed = own(entry, "installed");
  if (typeof installed !== "boolean") {
    return refuse(`${name}: installed must be true or false`);
  }
  const signedIn = own(entry, "signedIn");
  if (!absent(signedIn) && typeof signedIn !== "boolean") {
    return refuse(`${name}: signedIn must be true or false`);
  }
  if (signedIn === true && !installed) {
    return refuse(`${name}: it cannot be signed in when it is not installed`);
  }
  const rawVersion = own(entry, "version");
  const version = absent(rawVersion) ? undefined : readA2aPeerText(rawVersion, MACHINE_LIMITS.versionChars);
  if (!absent(rawVersion) && version === null) {
    return refuse(`${name}: version must be one line of at most ${MACHINE_LIMITS.versionChars} characters`);
  }
  return {
    name,
    kind: kind as SetupKind,
    installed,
    ...(typeof signedIn === "boolean" ? { signedIn } : {}),
    ...(version ? { version } : {}),
  };
}

/** A list of reports, one for each harness or tool, merged into the record by name. */
export function readSetupReports(value: unknown): SetupReport[] | MachineRefusal {
  if (!Array.isArray(value)) {
    return refuse("setup must be a list of entries");
  }
  if (value.length > MACHINE_LIMITS.setupEntries) {
    return refuse(`setup holds at most ${MACHINE_LIMITS.setupEntries} entries`);
  }
  const seen = new Set<string>();
  const reports: SetupReport[] = [];
  for (const item of value) {
    const report = readSetupReport(item);
    if (isMachineRefusal(report)) {
      return report;
    }
    if (seen.has(report.name)) {
      return refuse(`setup names ${report.name} twice`);
    }
    seen.add(report.name);
    reports.push(report);
  }
  return reports;
}

/** What an agent measured; the tool stamps when and by whom. */
export type RoomReport = { memoryMb?: number; diskFreeMb?: number; cores?: number };

function readFigure(value: unknown, field: string, min: number, max: number): number | undefined | MachineRefusal {
  if (absent(value)) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return refuse(`${field} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function readRoomReport(value: unknown): RoomReport | MachineRefusal {
  const room = readKeys(value, "room", ["memoryMb", "diskFreeMb", "cores"]);
  if (isMachineRefusal(room)) {
    return room;
  }
  const memoryMb = readFigure(own(room, "memoryMb"), "memoryMb", 1, MACHINE_LIMITS.maxMemoryMb);
  const diskFreeMb = readFigure(own(room, "diskFreeMb"), "diskFreeMb", 0, MACHINE_LIMITS.maxDiskFreeMb);
  const cores = readFigure(own(room, "cores"), "cores", 1, MACHINE_LIMITS.maxCores);
  for (const figure of [memoryMb, diskFreeMb, cores]) {
    if (isMachineRefusal(figure)) {
      return figure;
    }
  }
  const report: RoomReport = {
    ...(typeof memoryMb === "number" ? { memoryMb } : {}),
    ...(typeof diskFreeMb === "number" ? { diskFreeMb } : {}),
    ...(typeof cores === "number" ? { cores } : {}),
  };
  return Object.keys(report).length > 0 ? report : refuse("room needs at least one of memoryMb, diskFreeMb and cores");
}

// -- requests ------------------------------------------------------------

/** What an add or an update may carry besides the address. */
export type MachineFindings = { notes?: string; setup?: SetupReport[]; room?: RoomReport };

/** A server to add, or a paired computer to add by its node id once the tool has found it among the paired ones. */
export type MachineAddInput = MachineFindings & { name: string } & (
    | { kind: "ssh"; address: SshAddress }
    | { kind: "sidekick"; nodeId: string }
  );

/** An add as an agent asked for it: a paired computer is named by `node`, which the tool resolves. */
export type MachineAddRequest =
  | Extract<MachineAddInput, { kind: "ssh" }>
  | (MachineFindings & { name: string; kind: "sidekick"; node: string });

export type MachineUpdateInput = {
  name: string;
  address: Partial<SshAddress>;
  nodeId?: string;
  notes?: string;
  setup?: SetupReport[];
  room?: RoomReport;
};

/** An update as an agent asked for it: a paired computer's new `node` is resolved by the tool. */
export type MachineUpdateRequest = Omit<MachineUpdateInput, "nodeId"> & { node?: string };

/** The findings an add or an update may carry, read the same way for both. */
function readFindings(params: Record<string, unknown>): MachineFindings | MachineRefusal {
  const notes = absent(params.notes) ? undefined : readNotes(params.notes);
  if (isMachineRefusal(notes)) {
    return notes;
  }
  const setup = absent(params.setup) ? undefined : readSetupReports(params.setup);
  if (isMachineRefusal(setup)) {
    return setup;
  }
  const room = absent(params.room) ? undefined : readRoomReport(params.room);
  if (isMachineRefusal(room)) {
    return room;
  }
  return {
    ...(notes === undefined ? {} : { notes }),
    ...(setup === undefined ? {} : { setup }),
    ...(room === undefined ? {} : { room }),
  };
}

const SSH_FIELDS = ["host", "port", "user", "key_ref"] as const;

/** A paired computer to add: its name here, the computer it is, and what was found there. */
function readPairedAdd(name: string, params: Record<string, unknown>): MachineAddRequest | MachineRefusal {
  const sshField = SSH_FIELDS.find((field) => !absent(params[field]));
  if (sshField) {
    return refuse(
      `a paired computer is reached through Sidekick and has no ${sshField}; name it by node, the name on its Sidekick line`,
    );
  }
  const node = readNodeQuery(params.node);
  if (isMachineRefusal(node)) {
    return node;
  }
  const findings = readFindings(params);
  if (isMachineRefusal(findings)) {
    return findings;
  }
  return { name, kind: "sidekick", node, ...findings };
}

export function readMachineAdd(params: Record<string, unknown>): MachineAddRequest | MachineRefusal {
  const name = readMachineName(params.name);
  if (isMachineRefusal(name)) {
    return name;
  }
  if (name === LOCAL_MACHINE_NAME) {
    return refuse(
      `${LOCAL_MACHINE_NAME} is this installation's own machine and is always in the list; use update to record what you find on it`,
    );
  }
  if (isReservedName(name)) {
    return refuse(
      "names that begin damaged- and a digit are what Arc calls a record it cannot read; give the machine another name",
    );
  }
  const kind = params.kind ?? "ssh";
  if (kind === "sidekick") {
    return readPairedAdd(name, params);
  }
  if (kind !== "ssh") {
    return refuse(
      kind === "local"
        ? "the installation's own machine is always in the list; add takes kind ssh or sidekick"
        : "kind must be ssh (a server) or sidekick (a paired computer)",
    );
  }
  if (!absent(params.node)) {
    return refuse("node names a paired computer: add it with kind sidekick");
  }
  const host = readHost(params.host);
  if (isMachineRefusal(host)) {
    return host;
  }
  const user = readUser(params.user);
  if (isMachineRefusal(user)) {
    return user;
  }
  const port = absent(params.port) ? MACHINE_LIMITS.defaultPort : readPort(params.port);
  if (isMachineRefusal(port)) {
    return port;
  }
  const keyRef = readKeyRef(params.key_ref);
  if (isMachineRefusal(keyRef)) {
    return keyRef;
  }
  const findings = readFindings(params);
  if (isMachineRefusal(findings)) {
    return findings;
  }
  return { name, kind: "ssh", address: { host, port, user, keyRef }, ...findings };
}

export function readMachineUpdate(params: Record<string, unknown>): MachineUpdateRequest | MachineRefusal {
  const name = readMachineName(params.name);
  if (isMachineRefusal(name)) {
    return name;
  }
  let node: string | undefined;
  if (!absent(params.node)) {
    const parsed = readNodeQuery(params.node);
    if (isMachineRefusal(parsed)) {
      return parsed;
    }
    node = parsed;
  }
  const address: Partial<SshAddress> = {};
  if (!absent(params.host)) {
    const host = readHost(params.host);
    if (isMachineRefusal(host)) {
      return host;
    }
    address.host = host;
  }
  if (!absent(params.user)) {
    const user = readUser(params.user);
    if (isMachineRefusal(user)) {
      return user;
    }
    address.user = user;
  }
  if (!absent(params.port)) {
    const port = readPort(params.port);
    if (isMachineRefusal(port)) {
      return port;
    }
    address.port = port;
  }
  if (!absent(params.key_ref)) {
    const keyRef = readKeyRef(params.key_ref);
    if (isMachineRefusal(keyRef)) {
      return keyRef;
    }
    address.keyRef = keyRef;
  }
  if (node !== undefined && Object.keys(address).length > 0) {
    return refuse("node names a paired computer; host, port, user and key_ref are for ssh servers");
  }
  const findings = readFindings(params);
  if (isMachineRefusal(findings)) {
    return findings;
  }
  if (node === undefined && Object.keys(address).length === 0 && Object.keys(findings).length === 0) {
    return refuse("update needs something to change: node, setup, room, notes, or host, port, user or key_ref");
  }
  return { name, address, ...(node === undefined ? {} : { node }), ...findings };
}

export type MachineFilters = { division?: string; agent?: string; task?: string; harness?: string };

function filterText(value: unknown, field: string, max: number): string | undefined | MachineRefusal {
  if (absent(value) || (typeof value === "string" && !value.trim())) {
    return undefined;
  }
  const text = readA2aPeerText(value, max);
  return text === null ? refuse(`${field} must be one line of at most ${max} characters`) : text.toLowerCase();
}

/** The list's filters, trimmed and lower-cased: they are compared, never stored. */
export function readMachineFilters(params: Record<string, unknown>): MachineFilters | MachineRefusal {
  // `team` is the name of `division` before an arc's parts were divisions.
  const divisionField = params.division == null ? "team" : "division";
  const division = filterText(params[divisionField], divisionField, MACHINE_LIMITS.filterChars);
  if (isMachineRefusal(division)) {
    return division;
  }
  const task = filterText(params.task, "task", MACHINE_LIMITS.taskFilterChars);
  if (isMachineRefusal(task)) {
    return task;
  }
  let agent: string | undefined;
  if (!absent(params.agent) && !(typeof params.agent === "string" && !params.agent.trim())) {
    if (typeof params.agent !== "string" || !isValidAgentId(params.agent)) {
      return refuse("agent must be an agent id");
    }
    agent = normalizeAgentId(params.agent);
  }
  let harness: string | undefined;
  if (!absent(params.harness) && !(typeof params.harness === "string" && !params.harness.trim())) {
    const name = readSetupName(params.harness, "harness");
    if (isMachineRefusal(name)) {
      return name;
    }
    harness = name;
  }
  return {
    ...(division ? { division } : {}),
    ...(agent ? { agent } : {}),
    ...(task ? { task } : {}),
    ...(harness ? { harness } : {}),
  };
}
