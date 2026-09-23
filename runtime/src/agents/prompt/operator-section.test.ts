/**
 * What a prompt says about the operator: the notes for the operator's own
 * chats, the name alone elsewhere, and a zone line that is the card's, else a
 * marked hint, and never the host's.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests, setOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import {
  buildOperatorPromptBlock,
  buildOperatorTimeZoneLine,
  operatorTimeZoneForTurn,
  withholdsOperatorFacts,
} from "./operator-section.js";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;
const previousTz = process.env.TZ;

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-section-"));
  setStateDirEnv(stateDir);
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
});

afterEach(() => {
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
  if (previousTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = previousTz;
  }
});

describe("buildOperatorPromptBlock", () => {
  it("renders nothing before the gateway registered the card, or for an empty card", () => {
    expect(buildOperatorPromptBlock("notes")).toBe("");
    expect(buildOperatorPromptBlock("name-only")).toBe("");
    registerOperatorCardFacts(() => ({}));
    expect(buildOperatorPromptBlock("notes")).toBe("");
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });

  it("gives the operator's own chats the notes, and everywhere else the name alone", () => {
    registerOperatorCardFacts(() => ({ name: "Ada Example", agentNotes: "## Style\n\nShort answers.\n" }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      "## About the operator\n\nThe operator is Ada Example. These notes about them are on their contact card and shared by every agent here; keep them current with `operator_notes`.\n\n## Style\n\nShort answers.",
    );
    const nameOnly = buildOperatorPromptBlock("name-only");
    expect(nameOnly).toBe("## Operator\n\nThe operator of this instance is Ada Example.");
    expect(nameOnly).not.toContain("Short answers");
  });

  it("points at the tool while there are no notes, and gives the notes without a name", () => {
    registerOperatorCardFacts(() => ({ name: "Ada Example" }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      "## About the operator\n\nThe operator is Ada Example. Keep what they tell you about themselves with `operator_notes`.",
    );
    registerOperatorCardFacts(() => ({ agentNotes: "- Short answers." }));
    expect(buildOperatorPromptBlock("notes")).toContain("\n\n- Short answers.");
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });
});

describe("buildOperatorTimeZoneLine", () => {
  it("names the card's zone, else the browser's marked as a hint, and never the host's", () => {
    process.env.TZ = "America/Chicago";
    expect(buildOperatorTimeZoneLine()).toBe("");
    registerOperatorCardFacts(() => ({}));
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(buildOperatorTimeZoneLine()).toBe(
      "Please use local times for the operator: Asia/Tokyo (their browser's zone, a hint not yet confirmed on their card)",
    );
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(buildOperatorTimeZoneLine()).toBe("Please use local times for the operator: Europe/Malta");
  });
});

describe("who is told the operator's zone and notes", () => {
  it("withholds them from a sandboxed agent and in a chat another instance started, by agent or by key", () => {
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:main" })).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "jailbot" })).toBe(true);
    expect(withholdsOperatorFacts({ sessionKey: "agent:jailbot:aa:k" })).toBe(true);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:a2a:abc123" })).toBe(true);
  });

  it("prints a turn's time in the operator's zone only where it is not withheld", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: "agent:main:main" })).toBe("Europe/Malta");
    expect(operatorTimeZoneForTurn({ agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" })).toBeUndefined();
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: "agent:main:a2a:abc123" })).toBeUndefined();
    // The browser's hint is withheld the same way.
    registerOperatorCardFacts(() => ({}));
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(operatorTimeZoneForTurn({ agentId: "main" })).toBe("Asia/Tokyo");
    expect(operatorTimeZoneForTurn({ agentId: "jailbot" })).toBeUndefined();
  });
});
