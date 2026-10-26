/**
 * A chat invite's link is core's share link carrying its host agent
 * (lanes/fold.md F3, A34): built here, read by core's one parser, with no
 * parser of its own. The agent id is routing on the joining side only, so the
 * shape check is the one thing this module decides.
 */

import { describe, expect, it } from "vitest";
import { parseShareLink, SHARE_LINK_AGENT_PARAM } from "../../sharing/link.js";
import { SHARE_JOIN_PATH_PREFIX } from "../../sharing/types.js";
import { a2aChatShareUrl, isA2aChatHostAgentId } from "./link.js";

const ORIGIN = "https://host.example";
const TOKEN = "A".repeat(43); // secret-scan-ok: a fixed test value, not a secret

describe("a chat invite's link", () => {
  it("a chat link built here parses through core's parser to its origin, token and host agent id", () => {
    const url = a2aChatShareUrl({ origin: ORIGIN, token: TOKEN, hostAgentId: "advisor" });
    expect(url).toBe(`${ORIGIN}${SHARE_JOIN_PATH_PREFIX}${TOKEN}?${SHARE_LINK_AGENT_PARAM}=advisor`);
    expect(parseShareLink(url)).toEqual({ ok: true, link: { origin: ORIGIN, token: TOKEN, hostAgentId: "advisor" } });
  });

  it("carries an agent id that needs escaping and reads it back whole", () => {
    const url = a2aChatShareUrl({ origin: ORIGIN, token: TOKEN, hostAgentId: "ad visor&x=1" });
    const parsed = parseShareLink(url);
    expect(parsed.ok && parsed.link.hostAgentId).toBe("ad visor&x=1");
  });

  it("a files share's link has no agent, so the join is not routed to a chat", () => {
    const parsed = parseShareLink(`${ORIGIN}${SHARE_JOIN_PATH_PREFIX}${TOKEN}`);
    expect(parsed.ok && parsed.link.hostAgentId).toBeUndefined();
  });

  it("routes only by an agent id of one plain line", () => {
    for (const good of ["advisor", "agent-7", "Advisor_2", "ad.visor"]) {
      expect(isA2aChatHostAgentId(good), good).toBe(true);
    }
    for (const bad of ["", "a/b", "a?b", "a#b", "a\\b", "a b", "a\nb", "a\u0000b", "x".repeat(129), 42, undefined]) {
      expect(isA2aChatHostAgentId(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});
