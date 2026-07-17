// Template: poller (provider artifact)
// Pattern: a Flowdown provider that polls a URL/feed/API on a fixed
//          interval, deduplicates by a stable key, and emits a normalised
//          event for each new item.
//
// Use this for: RSS feeds, public REST list endpoints, status APIs,
// "is this URL responding" checks, anything pull-based without push.
//
// Provider-side rules:
//   - Provider artifacts use FLOWDOWN_PROVIDER_GRANT, NOT a flow run
//     token. They cannot call flow.runtime.callAgent / log / status /
//     progress / result. They use flow.events.emit and
//     flow.providerState.{get,set,delete}.
//   - Honour FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1 by stubbing the
//     real fetch in smoke. Smoke must not actually hit the source.
//   - Always supply a dedupeKey so the dispatcher won't fire flows
//     twice for the same source item across restarts.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const defaultConfig = {
  // The URL to poll. The compiler should fill this in from operator-
  // captured config during provider setup.
  url: "https://news.google.com/rss/search?q=example",

  // Poll interval, milliseconds. The runtime calls main() once per
  // interval; the artifact does NOT setInterval itself.
  intervalMs: 600_000, // 10 min

  // Event type emitted per new item. Must be in PROVIDER.md eventTypes.
  eventType: "news.alert",

  // Maximum items emitted per tick (cap accidental floods).
  maxPerTick: 25,

  // Field to use as the stable id for dedup. Adapt to the source shape.
  itemIdPath: "guid",

  // Approved structured HTTP binding name from PROVIDER.md
  // credentialBindings. Leave null for a public source.
  credentialBinding: null,
};

const FLOWDOWN_CLI = process.env.FLOWDOWN_CLI_PATH || "flowdown";
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
const PROVIDER_ID = process.env.FLOWDOWN_PROVIDER_ID;
const PROVIDER_RUN_ID = process.env.FLOWDOWN_PROVIDER_RUN_ID;

function cliCommand(args) {
  if (/\.(mjs|cjs|js)$/i.test(FLOWDOWN_CLI) || FLOWDOWN_CLI.includes("/")) {
    return { command: process.execPath, args: [FLOWDOWN_CLI, ...args] };
  }
  return { command: FLOWDOWN_CLI, args };
}

function flowdown(args) {
  const { command, args: finalArgs } = cliCommand(args);
  try {
    return execFileSync(command, finalArgs, {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    throw new Error(stderr || err?.message || `flowdown ${args[0]} failed`);
  }
}

function loadConfig() {
  const merged = { ...defaultConfig };
  if (process.env.FLOWDOWN_FLOW_CONFIG_JSON) Object.assign(merged, JSON.parse(process.env.FLOWDOWN_FLOW_CONFIG_JSON));
  if (process.env.FLOWDOWN_FLOW_CONFIG_PATH) Object.assign(merged, JSON.parse(readFileSync(process.env.FLOWDOWN_FLOW_CONFIG_PATH, "utf8")));
  return merged;
}

// Provider-scoped state. Use this for cursors, last-seen-id sets, etc.
function stateGet(key) {
  const out = flowdown(["rpc", "flow.providerState.get", "--json", JSON.stringify({ providerId: PROVIDER_ID, key })]);
  if (!out.trim()) return null;
  try { return JSON.parse(out)?.value ?? null; } catch { return null; }
}

function stateSet(key, value) {
  flowdown(["rpc", "flow.providerState.set", "--json", JSON.stringify({ providerId: PROVIDER_ID, key, value })]);
}

function emitEvent(eventType, payload, dedupeKey) {
  flowdown(["rpc", "flow.events.emit", "--json", JSON.stringify({
    providerId: PROVIDER_ID,
    type: eventType,
    payload,
    dedupeKey,
    occurredAt: new Date().toISOString(),
  })]);
}

function credentialCall(method, binding, request) {
  if (!PROVIDER_ID || !PROVIDER_RUN_ID || !binding) {
    throw new Error("provider credential binding is unavailable");
  }
  const output = flowdown([
    "rpc",
    method,
    "--json",
    JSON.stringify({
      providerId: PROVIDER_ID,
      providerRunId: PROVIDER_RUN_ID,
      binding,
      ...(request ? { request } : {}),
    }),
  ]);
  return output.trim() ? JSON.parse(output) : {};
}

// ----- adapt these for your source -------------------------------------

// Replace this with the actual fetch + parse for your source. In smoke,
// return one synthetic item so the dispatcher round-trip is exercised
// without hitting the network.
async function fetchItems(config) {
  if (SMOKE) {
    return [{ guid: "smoke-1", title: "[smoke] sample item", link: "https://example.com/1" }];
  }
  let text;
  if (config.credentialBinding) {
    const response = credentialCall("flow.provider.credentials.use", config.credentialBinding, {
      method: "GET",
      url: config.url,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`upstream ${response.statusCode}`);
    }
    text = response.text;
  } else {
    const res = await fetch(config.url);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    text = await res.text();
  }
  // For an RSS source you'd parse the XML here. Replace with whatever
  // your source emits.
  return parseFeed(text);
}

function parseFeed(_text) {
  // Wire up an actual parser here. Left as a stub.
  return [];
}

// Pull a stable id from the item using the configured dot-path.
function itemId(item, idPath) {
  const parts = idPath.split(".");
  let cur = item;
  for (const p of parts) cur = cur?.[p];
  return typeof cur === "string" ? cur : cur != null ? String(cur) : null;
}

async function main() {
  const config = loadConfig();
  try {
    const seen = new Set(stateGet("seenIds") ?? []);
    const items = await fetchItems(config);
    const newItems = [];

    for (const item of items) {
      if (newItems.length >= config.maxPerTick) break;
      const id = itemId(item, config.itemIdPath);
      if (!id || seen.has(id)) continue;
      newItems.push({ id, item });
      seen.add(id);
    }

    for (const { id, item } of newItems) {
      emitEvent(config.eventType, { item }, `${config.eventType}:${id}`);
    }

    // Persist the seen set. Cap its size so it doesn't grow forever.
    const seenList = Array.from(seen).slice(-2000);
    stateSet("seenIds", seenList);
  } finally {
    if (!SMOKE && config.credentialBinding) {
      credentialCall("flow.provider.credentials.release", config.credentialBinding);
    }
  }

  // Provider artifacts don't call flowdown result -- the runtime tracks
  // emission counts via flow.events.list. Just exit cleanly.
}

main().catch((err) => {
  const message = err?.message ?? String(err);
  console.error(`poller provider failed: ${message}`);
  process.exitCode = 1;
});
