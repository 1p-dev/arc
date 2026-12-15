/**
 * The zone an incoming message's timestamp is printed in: the operator's for
 * their own agents, UTC for a sandboxed agent, a chat another instance
 * started, or a caller that names no turn, and never this host's
 * (`operatorTimeZoneForTurn`, the one rule; operator, 2026-09-23).
 *
 * The card's zone (Pacific/Auckland) and the host's (America/Chicago) are
 * both set, and differ from each other and from UTC, so no case can pass by
 * printing the wrong one of the three.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import { registerChannelChatOwnerCheck } from "../agents/tools/policy/inside-session.js";
import { resolveInboundSessionEnvelopeContext } from "../channels/session-envelope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests } from "../infra/operator-time-zone.js";
import { enqueueSystemEvent, resetSystemEventsForTest } from "../infra/system-events.js";
import { createInboundEnvelopeBuilder } from "../plugin-sdk/inbound-envelope.js";
import { formatInboundEnvelope, resolveEnvelopeFormatOptions } from "./envelope.js";
import { drainFormattedSystemEvents } from "./reply/session-system-events.js";

const MAIN = { agentId: "main", sessionKey: "agent:main:telegram:direct:42" };
const JAILED = { agentId: "jailbot", sessionKey: "agent:jailbot:telegram:direct:42" };
const HOSTED = { agentId: "main", sessionKey: "agent:main:a2a:abc123" };
// 2025-01-02T03:04:00Z: Thu 16:04 in Auckland (GMT+13), Wed 21:04 in Chicago.
const TS = Date.UTC(2025, 0, 2, 3, 4);
const AUCKLAND = "Thu 2025-01-02 16:04 GMT+13";
const UTC = "Thu 2025-01-02T03:04Z";
const CHICAGO = /2025-01-01 21:04|CST/;

const previousTz = process.env.TZ;

beforeEach(() => {
  process.env.TZ = "America/Chicago";
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
  registerOperatorCardFacts(() => ({ timezone: "Pacific/Auckland" }));
  registerChannelChatOwnerCheck((chat) => chat.peerId === "42");
});

afterEach(() => {
  registerChannelChatOwnerCheck(() => false);
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
  resetSystemEventsForTest();
  vi.useRealTimers();
  if (previousTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = previousTz;
  }
});

function envelopeFor(cfg: PlayerOneConfig, turn?: { agentId?: string; sessionKey?: string }): string {
  return formatInboundEnvelope({
    channel: "Telegram",
    from: "Alice",
    body: "hi",
    timestamp: TS,
    envelope: resolveEnvelopeFormatOptions(cfg, turn),
  });
}

describe("an incoming message's envelope timestamp", () => {
  it("is in the operator's zone, named, for the operator's own agent, never the host's", () => {
    const body = envelopeFor({}, MAIN);
    expect(body).not.toMatch(CHICAGO);
    expect(body).toBe(`[Telegram Alice ${AUCKLAND}] hi`);
  });

  it("stays UTC for a sandboxed agent, a hosted chat, a contact DM, and a group chat", () => {
    expect(envelopeFor({}, JAILED)).toBe(`[Telegram Alice ${UTC}] hi`);
    expect(envelopeFor({}, HOSTED)).toBe(`[Telegram Alice ${UTC}] hi`);
    expect(envelopeFor({}, { agentId: "main", sessionKey: "agent:main:telegram:direct:999" })).toBe(
      `[Telegram Alice ${UTC}] hi`,
    );
    expect(envelopeFor({}, { agentId: "main", sessionKey: "agent:main:telegram:group:-100" })).toBe(
      `[Telegram Alice ${UTC}] hi`,
    );
  });

  it("is UTC when the caller names no turn, and with no operator zone at all", () => {
    expect(envelopeFor({})).toBe(`[Telegram Alice ${UTC}] hi`);
    resetOperatorCardFactsForTests();
    expect(envelopeFor({}, MAIN)).toBe(`[Telegram Alice ${UTC}] hi`);
  });

  it("is never the host's, whatever the envelope zone is configured to", () => {
    for (const envelopeTimezone of ["local", "host", "user", "Europe/Vienna"]) {
      const cfg: PlayerOneConfig = { agents: { defaults: { envelopeTimezone, userTimezone: "Asia/Tokyo" } } };
      expect(envelopeFor(cfg, MAIN), envelopeTimezone).toBe(`[Telegram Alice ${AUCKLAND}] hi`);
      expect(envelopeFor(cfg, JAILED), envelopeTimezone).toBe(`[Telegram Alice ${UTC}] hi`);
    }
    // "utc" still pins UTC for every turn.
    expect(envelopeFor({ agents: { defaults: { envelopeTimezone: "utc" } } }, MAIN)).toBe(`[Telegram Alice ${UTC}] hi`);
  });

  it("prints UTC for hand-made options that name the host", () => {
    for (const timezone of [undefined, "local", "host", "user"]) {
      const body = formatInboundEnvelope({
        channel: "Telegram",
        from: "Alice",
        body: "hi",
        timestamp: TS,
        envelope: { timezone },
      });
      expect(body, String(timezone)).toBe(`[Telegram Alice ${UTC}] hi`);
    }
  });
});

describe("the shared channel helpers pass the route", () => {
  it("resolveInboundSessionEnvelopeContext follows the rule for the routed agent", () => {
    expect(resolveInboundSessionEnvelopeContext({ cfg: {}, ...MAIN }).envelopeOptions.timezone).toBe(
      "Pacific/Auckland",
    );
    expect(resolveInboundSessionEnvelopeContext({ cfg: {}, ...JAILED }).envelopeOptions.timezone).toBe("utc");
  });

  it("createInboundEnvelopeBuilder resolves the options for its route", () => {
    const resolve = vi.fn((cfg: PlayerOneConfig, turn?: { agentId?: string; sessionKey?: string }) =>
      resolveEnvelopeFormatOptions(cfg, turn),
    );
    const build = (route: { agentId: string; sessionKey: string }) =>
      createInboundEnvelopeBuilder({
        cfg: {} as PlayerOneConfig,
        route,
        resolveStorePath: () => "/nonexistent/sessions.json",
        readSessionUpdatedAt: () => undefined,
        resolveEnvelopeFormatOptions: resolve,
        formatAgentEnvelope: (params) => formatInboundEnvelope({ ...params, chatType: "direct" }),
      })({ channel: "Zalo", from: "Alice", body: "hi", timestamp: TS }).body;
    expect(build(MAIN)).toBe(`[Zalo Alice ${AUCKLAND}] hi`);
    expect(build(JAILED)).toBe(`[Zalo Alice ${UTC}] hi`);
    expect(resolve).toHaveBeenCalledWith({}, { agentId: MAIN.agentId, sessionKey: MAIN.sessionKey });
  });
});

describe("a queued system event's timestamp", () => {
  async function drained(sessionKey: string): Promise<string | undefined> {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 12, 20, 19, 17));
    enqueueSystemEvent("Model switched.", { sessionKey });
    return drainFormattedSystemEvents({ cfg: {}, sessionKey, isMainSession: false, isNewSession: false });
  }

  it("is in the operator's zone, to the second, for the operator's own agent", async () => {
    const result = await drained(MAIN.sessionKey);
    expect(result).not.toMatch(/2026-01-12 14:19|CST/);
    expect(result).toBe("System: [2026-01-13 09:19:17 GMT+13] Model switched.");
  });

  it("stays UTC for a sandboxed agent and in a chat another instance started", async () => {
    expect(await drained(JAILED.sessionKey)).toBe("System: [2026-01-12T20:19:17Z] Model switched.");
    resetSystemEventsForTest();
    expect(await drained(HOSTED.sessionKey)).toBe("System: [2026-01-12T20:19:17Z] Model switched.");
  });
});

describe("every envelope in the runtime names its turn", () => {
  // Without one an envelope prints UTC: safe, but the operator's own agent then
  // reads the wrong zone and nothing fails. This pins every production caller.
  it("passes the route to resolveEnvelopeFormatOptions and options to each envelope", () => {
    const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const offenders = listEnvelopeCallsWithoutTurn(runtimeRoot);
    expect(offenders).toEqual([]);
  });
});

const SKIPPED_FILE = /\.test\.ts$|\.d\.ts$|test-harness|test-helpers|test-support|test-utils/;

function listEnvelopeCallsWithoutTurn(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (full.endsWith(".ts") && !SKIPPED_FILE.test(full)) {
        files.push(full);
      }
    }
  };
  walk(path.join(root, "src"));
  walk(path.join(root, "extensions"));
  const offenders: string[] = [];
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    if (!source.includes("Envelope")) {
      continue;
    }
    for (const name of ["resolveEnvelopeFormatOptions", "formatAgentEnvelope", "formatInboundEnvelope"]) {
      const call = new RegExp(`\\b${name}\\(`, "g");
      for (let match = call.exec(source); match; match = call.exec(source)) {
        if (/function\s+$/.test(source.slice(Math.max(0, match.index - 20), match.index))) {
          continue;
        }
        const args = balancedArguments(source, match.index + name.length);
        const missing = name === "resolveEnvelopeFormatOptions" ? topLevelCommas(args) < 1 : !/\benvelope\b/.test(args);
        if (missing) {
          const line = source.slice(0, match.index).split("\n").length;
          offenders.push(`${path.relative(root, file)}:${line} ${name}`);
        }
      }
    }
  }
  return offenders;
}

/** The text of a call's argument list, from its opening parenthesis to the matching one. */
function balancedArguments(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(" || char === "{" || char === "[") {
      depth += 1;
    } else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open, index + 1);
      }
    }
  }
  return source.slice(open);
}

function topLevelCommas(args: string): number {
  let depth = 0;
  let commas = 0;
  // A trailing comma before the closing parenthesis separates nothing.
  for (const char of args.slice(1, -1).replace(/,\s*$/, "")) {
    if (char === "(" || char === "{" || char === "[") {
      depth += 1;
    } else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      commas += 1;
    }
  }
  return commas;
}
