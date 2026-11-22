import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import { HARNESS_PEER_SOURCE_TOOL, harnessOwnTurnLead, recordHarnessOwnTurn } from "./harness-own-turn.js";

/**
 * What a chat reads first of a turn its harness started on its own (`harness-own-turn.ts`): the message that started
 * it, as the line an incoming agent message is, or the runtime saying the harness started it itself.
 */

describe("the lead of a turn a harness started on its own", () => {
  it("is a peer's message from the Arc chat whose process sent it, as Arc's agent messages are", () => {
    expect(
      harnessOwnTurnLead({
        harnessName: "Claude Code",
        runId: "r1",
        cause: {
          kind: "peer",
          from: "claude-e8",
          name: "claude-e8",
          body: "Hi",
          fromSessionKey: "agent:claude:acp:two",
        },
      }),
    ).toEqual({
      userText: "Hi",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:claude:acp:two", sourceTool: "harness-peer" },
    });
  });

  it("names the sender in the text when no Arc chat of this gateway sent it, and never claims one", () => {
    expect(
      harnessOwnTurnLead({
        harnessName: "Claude Code",
        runId: "r1",
        cause: { kind: "peer", from: "claude-zz", body: "Hi" },
      }),
    ).toEqual({
      userText: "claude-zz: Hi",
      inputProvenance: { kind: "inter_session", sourceTool: "harness-peer" },
    });
  });

  it("is the runtime's line for anything else: a task of its own, a timer of its own, or no cause said", () => {
    const line = (cause?: Parameters<typeof harnessOwnTurnLead>[0]["cause"]) => {
      const lead = harnessOwnTurnLead({ harnessName: "Claude Code", runId: "r1", ...(cause ? { cause } : {}) });
      return "systemEntry" in lead ? lead.systemEntry : undefined;
    };
    expect(line({ kind: "task-notification" })).toMatchObject({
      type: "acp-progress",
      text: "Claude Code started this turn on its own: a background task of its own ended.",
      idempotencyKey: "r1:lead",
    });
    expect(line({ kind: "task-notification", subkind: "scheduled-trigger" })?.text).toBe(
      "Claude Code started this turn on its own: a timer of its own fired.",
    );
    expect(line()?.text).toBe("Claude Code started this turn on its own.");
  });
});

describe("the record of a turn a harness started on its own", () => {
  const deps = (entry: Record<string, unknown> | undefined, trashed = false) => ({
    readEntry: () => (entry ? ({ cfg: {}, storePath: "/x", sessionKey: "k", entry } as never) : null),
    trashed: () => trashed,
    newRunId: () => "harness-own-turn:test",
  });

  it("is none for a chat with no row, and for one in the Trash", () => {
    const params = { sessionKey: "agent:claude:acp:one", harness: "claude" };
    expect(recordHarnessOwnTurn(params, deps(undefined))).toBeUndefined();
    expect(recordHarnessOwnTurn(params, deps({ sessionId: "s1", updatedAt: 1 }, true))).toBeUndefined();
  });
});

describe("the source a peer's message is written with", () => {
  it("is the one the chat reads to head it as an unverified peer, never as the site (ui/src/lib/acp-harness.ts)", () => {
    // Read as text, so the runtime's type-check never follows it out of the package.
    const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "ui", "src");
    const copy = fs.readFileSync(path.join(ui, "lib", "acp-harness.ts"), "utf8");
    expect(copy).toContain(`export const HARNESS_PEER_SOURCE_TOOL = "${HARNESS_PEER_SOURCE_TOOL}";`);
  });
});

// A test instance, 21 Nov 2026: a harness reply's footer read "acp runtime", a placeholder, where its model belongs; a turn
// the harness started on its own is written by the same writer and names its model the same way.
describe("the reply rows of a turn a harness started on its own", () => {
  it("name the model the harness ran it on", async () => {
    await withTempHome(
      async (home) => {
        const storePath = path.join(home, "sessions.json");
        const sessionKey = "agent:claude:acp:own-model";
        const entry = {
          sessionId: "own-model-session",
          updatedAt: 1,
          acp: {
            backend: "arc",
            agent: "claude",
            runtimeSessionName: sessionKey,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
          },
        };
        const model = fixtureModel("api-flagship");
        const turnModel = vi.fn(async () => ({ provider: model.provider, model: model.id }));
        const sink = recordHarnessOwnTurn(
          { sessionKey, harness: "claude" },
          {
            readEntry: () => ({ cfg: {}, storePath, sessionKey, entry }) as never,
            trashed: () => false,
            newRunId: () => "harness-own-turn:model",
            turnModel,
          },
        );
        sink?.event({ type: "text_delta", text: "All green.", stream: "output" });
        sink?.event({ type: "done", stopReason: "end_turn" });
        sink?.end({ reason: "result" });
        await vi.waitFor(() => {
          const transcript = fs
            .readdirSync(home, { recursive: true, encoding: "utf8" })
            .find((file) => file.endsWith("own-model-session.jsonl"));
          expect(transcript).toBeDefined();
          const rows = fs
            .readFileSync(path.join(home, transcript ?? ""), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { message?: { role?: string; provider?: string; model?: string } });
          expect(rows.find((row) => row.message?.role === "assistant")?.message).toMatchObject({
            provider: model.provider,
            model: model.id,
          });
        });
        expect(turnModel).toHaveBeenCalledWith(expect.objectContaining({ sessionKey }));
      },
      { prefix: "player-one-own-turn-model-" },
    );
  });
});
