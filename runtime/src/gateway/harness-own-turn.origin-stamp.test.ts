/**
 * A peer's message to a coding harness is written with the origin the runtime records, never a default
 * (T-inside-rule, trust point 3: every inside runtime source of inter_session stamps). It carries the harness
 * session's explicitly recorded row origin, narrowed by the sending Arc chat's recorded origin when the message names
 * one. A row that records none, a sender that records none and a sender whose row will not read all leave the message
 * unstamped, which is outside. Rows are read by the real row reader (`originOfSessionRow`) over a fake store.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome } from "../../test/helpers/temp-home.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { originOfSessionRow } from "../sessions/session-origin.js";
import { recordHarnessOwnTurn } from "./harness-own-turn.js";

const HARNESS = "agent:claude:acp:peer-origin";
const SENDER = "agent:claude:acp:sender";

/** The user row the record writes, after a peer's message started the turn. */
async function peerRowProvenance(params: {
  harnessRow: Record<string, unknown>;
  senderRows?: Record<string, Record<string, unknown> | "unreadable">;
  fromSessionKey?: string;
}): Promise<Record<string, unknown> | undefined> {
  return await withTempHome(
    async (home) => {
      const storePath = path.join(home, "sessions.json");
      const entry = {
        sessionId: "peer-origin-session",
        updatedAt: 1,
        acp: {
          backend: "arc",
          agent: "claude",
          runtimeSessionName: HARNESS,
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
        ...params.harnessRow,
      };
      const readOrigin = (sessionKey: string): MessageOrigin | undefined => {
        const row = params.senderRows?.[sessionKey];
        if (row === "unreadable") {
          throw new Error("store unreadable");
        }
        return originOfSessionRow(sessionKey, row);
      };
      const sink = recordHarnessOwnTurn(
        { sessionKey: HARNESS, harness: "claude" },
        {
          readEntry: () => ({ cfg: {}, storePath, sessionKey: HARNESS, entry }) as never,
          trashed: () => false,
          newRunId: () => "harness-own-turn:peer",
          readOrigin,
        },
      );
      sink?.event({ type: "text_delta", text: "Done.", stream: "output" });
      sink?.event({ type: "done", stopReason: "end_turn" });
      sink?.end({
        reason: "result",
        cause: {
          kind: "peer",
          from: "claude-peer",
          body: "please run it",
          ...(params.fromSessionKey ? { fromSessionKey: params.fromSessionKey } : {}),
        },
      });
      let provenance: Record<string, unknown> | undefined;
      await vi.waitFor(() => {
        const transcript = fs
          .readdirSync(home, { recursive: true, encoding: "utf8" })
          .find((file) => file.endsWith("peer-origin-session.jsonl"));
        expect(transcript).toBeDefined();
        const rows = fs
          .readFileSync(path.join(home, transcript ?? ""), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { message?: { role?: string; provenance?: Record<string, unknown> } });
        const user = rows.find((row) => row.message?.role === "user");
        expect(user).toBeDefined();
        provenance = user?.message?.provenance;
      });
      return provenance;
    },
    { prefix: "player-one-own-turn-origin-" },
  );
}

describe("a peer's message to a harness carries the recorded origin and no default", () => {
  it("an inside harness, no Arc sender named: the harness row's operator origin", async () => {
    const provenance = await peerRowProvenance({ harnessRow: { messageOrigin: "operator" } });
    expect(provenance).toMatchObject({ kind: "inter_session", sourceTool: "harness-peer", origin: "operator" });
  });

  it("an inside harness and an inside Arc sender: operator", async () => {
    const provenance = await peerRowProvenance({
      harnessRow: { messageOrigin: "operator" },
      senderRows: { [SENDER]: { messageOrigin: "operator" } },
      fromSessionKey: SENDER,
    });
    expect(provenance?.origin).toBe("operator");
  });

  it("a harness row that records no origin: unstamped, outside", async () => {
    const provenance = await peerRowProvenance({ harnessRow: {} });
    expect(provenance).toMatchObject({ kind: "inter_session" });
    expect(provenance).not.toHaveProperty("origin");
  });

  it.each(["contact", "remote", "hook", "api"] as const)("a harness a %s turn started stays %s", async (origin) => {
    const provenance = await peerRowProvenance({ harnessRow: { messageOrigin: origin } });
    expect(provenance?.origin).toBe(origin);
  });

  it("an inside harness, an outside Arc sender: the sender's outside origin", async () => {
    const provenance = await peerRowProvenance({
      harnessRow: { messageOrigin: "operator" },
      senderRows: { [SENDER]: { messageOrigin: "contact" } },
      fromSessionKey: SENDER,
    });
    expect(provenance?.origin).toBe("contact");
  });

  it("an Arc sender that records no origin, or whose row will not read: unstamped", async () => {
    for (const senderRow of [{}, "unreadable"] as const) {
      const provenance = await peerRowProvenance({
        harnessRow: { messageOrigin: "operator" },
        senderRows: { [SENDER]: senderRow },
        fromSessionKey: SENDER,
      });
      expect(provenance).not.toHaveProperty("origin");
    }
  });
});
