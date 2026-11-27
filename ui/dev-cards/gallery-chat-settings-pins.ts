/**
 * The chat settings gallery's stand-in for the runtime's pins (`pins.list`, `pins.add`, `pins.remove`) and the
 * workspace's name search (`workspace.files.search`), over the shell gallery's fake gateway, for the Pinned items
 * tab. It keeps the chat's items and answers in the runtime's shapes (runtime/src/agents/pins/pins-rpc.ts and
 * pins-operator-view.ts): files and texts in the order they were added, then skills and tools; sizes in bytes; the
 * limits; refusals as `{ ok: false, code, message }`. Nothing here ships; it sits outside the app's entry graph.
 *
 * `pins` (the gallery's `pins=` query parameter):
 * - `default`: a file the manager added at creation, a text the operator added, a file and a skill the agent added,
 *   and a tool the agent loaded.
 * - `empty`: nothing pinned yet.
 * - `sandbox`: files cannot be added (the chat runs in a sandbox); texts still can.
 * - `harness`: neither files nor texts can reach the chat (a coding harness).
 * - `heavy`: past the 64 KB warning, with a file whose path is longer than a phone's row.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

export type PinsScenario = "default" | "empty" | "sandbox" | "harness" | "heavy";

type By = "you" | "loaded" | { sessionKey: string; label?: string };
type Trigger = "pre-compaction";
type Item = {
  id: string;
  kind: "file" | "text" | "skill" | "tool";
  value: string;
  triggers?: Trigger[];
  bytes?: number;
  by: By;
  at: number | null;
};

const LIMITS = { pins: 20, bytes: 150 * 1024, warningBytes: 64 * 1024, textBytes: 64 * 1024 };
const WORKSPACE_ID = "ws-gallery";
const HOUR = 3_600_000;

/** The chat's workspace, by path, with each file's size in bytes. */
const FILES: Record<string, number> = {
  "README.md": 1_480,
  "arc/DIRECTIVE.md": 2_150,
  "arc/journal.md": 9_870,
  "notes/brief.md": 4_404,
  "notes/style-guide.md": 6_120,
  "notes/timetable-2026.md": 3_276,
  "notes/archive/timetable-2025.md": 3_010,
  "docs/glossary.md": 2_744,
  "docs/kilns/firing-logs/2026/autumn-firing-log-with-every-temperature-reading-from-the-big-kiln-and-the-small-one.csv": 61_000,
};

function initial(sessionKey: string, scenario: PinsScenario): Item[] {
  if (scenario === "empty" || scenario === "harness") return [];
  const now = Date.now();
  const items: Item[] = [
    {
      id: "file:3fa1c2d0",
      kind: "file",
      value: "arc/DIRECTIVE.md",
      triggers: ["pre-compaction"],
      by: { sessionKey: "agent:main:arc", label: "Arc coordinator" },
      at: now - 50 * HOUR,
    },
    {
      id: "text:9b2e7a11",
      kind: "text",
      value: "Answer in British English. Keep replies short, and say when something was not checked.",
      by: "you",
      at: now - 3 * HOUR,
    },
    { id: "file:c40d5e8f", kind: "file", value: "notes/brief.md", by: { sessionKey }, at: now - HOUR },
    { id: "skill:writing-style", kind: "skill", value: "writing-style", bytes: 3_180, by: { sessionKey }, at: now - HOUR },
    { id: "tool:web_fetch", kind: "tool", value: "web_fetch", by: "loaded", at: null },
  ];
  if (scenario === "heavy") {
    items.splice(3, 0, { id: "file:77aa0b19", kind: "file", value: "docs/kilns/firing-logs/2026/autumn-firing-log-with-every-temperature-reading-from-the-big-kiln-and-the-small-one.csv", by: "you", at: now - 2 * HOUR });
  }
  return items;
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const sizeOf = (item: Item) => (item.kind === "file" ? (FILES[item.value] ?? 0) : item.kind === "text" ? utf8(item.value) : (item.bytes ?? 0));
const counted = (items: Item[]) => items.filter((item) => item.kind !== "tool");

function rowOf(item: Item) {
  const value = item.kind === "text" && item.value.length > 200 ? `${item.value.slice(0, 200)}...` : item.value;
  return {
    id: item.id,
    kind: item.kind,
    value,
    ...(item.triggers && item.triggers.length > 0 ? { triggers: item.triggers } : {}),
    ...(item.kind === "tool" ? {} : { bytes: sizeOf(item) }),
    pinnedBy: item.by,
    pinnedAt: item.at === null ? null : new Date(item.at).toISOString(),
  };
}

/** The runtime's order: files and texts as added, then skills, then tools. */
function ordered(items: Item[]) {
  const rank = (item: Item) => (item.kind === "skill" ? 1 : item.kind === "tool" ? 2 : 0);
  return items.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => item);
}

function stateOf(items: Item[]) {
  return { pins: ordered(items).map(rowOf), totalBytes: counted(items).reduce((sum, item) => sum + sizeOf(item), 0) };
}

/** The runtime's lexical refusals, in outline (runtime/src/sessions/pinned-files.ts). */
function pathRefusal(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "is absolute: name it relative to the workspace";
  if (path.includes("\\")) return "contains a backslash: separate folders with /";
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return 'has an empty, "." or ".." segment';
  if (path.split("/").some((segment) => segment.toLowerCase() === ".env" || segment.toLowerCase().startsWith(".env."))) {
    return "names an environment file, which holds secrets";
  }
  return null;
}

function globMatches(glob: string, name: string): boolean {
  const pattern = glob
    .split(/(\*|\?)/)
    .map((part) => (part === "*" ? ".*" : part === "?" ? "." : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${pattern}$`, "i").test(name);
}

/** Makes the gateway answer the pins methods and the workspace's name search from a kept list of the chat's items. */
export function installPinsRuntime(gateway: GatewayClient, sessionKey: string, scenario: PinsScenario): void {
  let items = initial(sessionKey, scenario);
  let next = 0;
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const refuse = (method: string, message: string) => reply(method, { ok: false, code: "refused", message });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "pins.list":
        return reply(method, {
          ok: true,
          ...stateOf(items),
          limits: LIMITS,
          ...(scenario === "harness"
            ? { refused: "Files and texts cannot be pinned to a coding-harness session: its turns never pass through what delivers them." }
            : scenario === "sandbox"
              ? { filesRefused: "Files cannot be pinned to a session that runs in a sandbox." }
              : { filesRoot: { workspaceId: WORKSPACE_ID, path: "" } }),
        });
      case "pins.add": {
        const kind = params.kind as Item["kind"];
        const value = String(params.value ?? "");
        const triggers = Array.isArray(params.triggers)
          ? (params.triggers.filter((trigger) => trigger === "pre-compaction") as Trigger[])
          : undefined;
        if (kind === "file") {
          const refusal = pathRefusal(value);
          if (refusal) return refuse(method, `${JSON.stringify(value)} ${refusal}.`);
          if (FILES[value] === undefined) return refuse(method, `${JSON.stringify(value)} is not in the session's workspace.`);
        }
        if (kind === "text" && !value.trim()) return refuse(method, "A text pin needs the text itself, not empty.");
        const held = items.find((item) => item.kind === kind && item.value === value);
        if (held) {
          if (triggers !== undefined) {
            held.triggers = triggers.length > 0 ? triggers : undefined;
          }
          return reply(method, { ok: true, alreadyPinned: true, pin: rowOf(held), note: "", ...stateOf(items) });
        }
        const item: Item = {
          id: `${kind}:${(0x1000_0000 + (next += 1)).toString(16)}`,
          kind,
          value,
          ...(triggers && triggers.length > 0 ? { triggers } : {}),
          by: "you",
          at: Date.now(),
        };
        const after = [...items, item];
        if (counted(after).length > LIMITS.pins) {
          return refuse(method, "A session holds at most 20 pinned files, texts and skills together. Remove one first.");
        }
        const total = counted(after).reduce((sum, held) => sum + sizeOf(held), 0);
        if (total > LIMITS.bytes) return refuse(method, "This would take the pinned files, texts and skills past the 150 KB a session may hold.");
        items = after;
        const warning =
          total > LIMITS.warningBytes
            ? `The pinned files, texts and skills come to ${Math.round((total / 1024) * 10) / 10} KB, past 64 KB. Every pin is given again in full after each compaction, so this much is taken from every context window. Reorganize them if you can.`
            : undefined;
        return reply(method, { ok: true, pin: rowOf(item), note: "", ...(warning ? { warning } : {}), ...stateOf(items) });
      }
      case "pins.update": {
        const target = items.find((item) => item.id === params.id);
        if (!target) return refuse(method, `No pin on this session has the id ${JSON.stringify(params.id)}.`);
        if (target.kind === "tool") return refuse(method, "Tools cannot carry triggers: only files, texts and skills can have triggers.");
        const triggers = Array.isArray(params.triggers)
          ? (params.triggers.filter((trigger) => trigger === "pre-compaction") as Trigger[])
          : [];
        target.triggers = triggers.length > 0 ? triggers : undefined;
        return reply(method, { ok: true, pin: rowOf(target), note: "", ...stateOf(items) });
      }
      case "pins.remove": {
        const removed = items.find((item) => item.id === params.id);
        if (!removed) return refuse(method, `No pin on this session has the id ${JSON.stringify(params.id)}.`);
        items = items.filter((item) => item !== removed);
        return reply(method, { ok: true, removed: { id: removed.id, kind: removed.kind, value: removed.value }, note: "", ...stateOf(items) });
      }
      case "workspace.files.search": {
        if (params.workspaceId !== WORKSPACE_ID) return original(method, params);
        const folder = String(params.path ?? "").replace(/\/+$/, "");
        const glob = String(params.query ?? "");
        const hits = Object.keys(FILES)
          .filter((path) => (folder ? path.startsWith(`${folder}/`) : true))
          .filter((path) => globMatches(glob, path.slice(path.lastIndexOf("/") + 1)))
          .map((path) => ({ path, match: "name" }));
        return reply(method, { root: "/workspace", path: folder, query: glob, hits });
      }
      default:
        return original(method, params);
    }
  };
}
