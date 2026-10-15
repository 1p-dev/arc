/**
 * A recipe used as it is (DECISIONS 68), end to end through the boot's own
 * install: the real store on a real 1p.db, the canon validator, the
 * vendored schemas, the bundled recipes, the read RPC and the agent door.
 *
 *   ui_show { recipe, data } for the three asks of the fluency harness:
 *     route-rows with three fares, picture-tiles with four hotels (the
 *     sample has two), product-tiles with three headphones
 *   -> stored as the recipe's components sent with that data would be,
 *      named filled in the store, and read back by ui.cards.get as the
 *      components card it is
 *   -> the transcript's call and result rebuild it as shown after its row
 *      goes stale, and a press through the agent door answers it.
 *
 * The one thing stubbed is the model run (`agentCommandFromIngress`), which
 * appends the press's user turn through the real session manager, as the run
 * does, so the rebuild reads production rows.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import type { CardRecord } from "../types.js";

const session = vi.hoisted(() => ({ storePath: "", transcriptPath: "", sessionId: "session-e2e-fill" }));
const run = vi.hoisted(() => ({ dispatched: [] as Array<Record<string, unknown>> }));

vi.mock("../../gateway/session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: session.storePath,
      entry: { sessionId: session.sessionId, sessionFile: session.transcriptPath },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../commands/agent.js", async () => {
  const { installSessionTranscriptSeqTracker } = await import("../../sessions/transcript-seq.js");
  const { guardSessionManager } = await import("../../agents/session-tool-result-guard-wrapper.js");
  const persistTurn = async (opts: Record<string, unknown>) => {
    run.dispatched.push(opts);
    const manager = SessionManager.open(session.transcriptPath);
    installSessionTranscriptSeqTracker(manager);
    const guarded = guardSessionManager(manager, {
      agentId: "main",
      sessionKey: opts.sessionKey as string,
      clientMessageId: opts.clientMessageId as string | undefined,
      uiResponse: opts.uiResponse as never,
      inputProvenance: opts.inputProvenance as never,
    });
    guarded.appendMessage({
      role: "user",
      content: [{ type: "text", text: opts.message as string }],
      timestamp: Date.now(),
    } as never);
    return { runId: "run-e2e" };
  };
  return { agentCommand: persistTurn, agentCommandFromIngress: persistTurn };
});

const { agentHandlers } = await import("../../gateway/server-methods/agent.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { installUiCardsAtBoot } = await import("../boot.js");
const { uiCardsHandlers } = await import("../index.js");
type UiCardsRuntime = import("../index.js").UiCardsRuntime;
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { GATEWAY_CLIENT_NAMES } = await import("../../gateway/protocol/client-info.js");
const { getRecipe } = await import("./index.js");
const { withNeutralLabels } = await import("./fill.js");

const SESSION = "agent:main:main";
const OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};

/** The fluency harness's three fill asks, as an agent sends them: data shaped like each recipe's sample. */
const ASKS = {
  "route-rows": {
    title: "Edinburgh to Amsterdam · Thu 6 Nov",
    summary: "1 adult · economy · three fares found",
    data: {
      flights: [
        {
          value: "k",
          title: "06:20 EDI → AMS · £96",
          from: { label: "06:20" },
          to: { label: "09:05" },
          duration: "1h 45m",
          stops: "Direct",
          fare: "EDI → AMS · KLM · Light · cabin bag only",
          price: "£96",
          priceNote: "return £181",
          rules: [{ label: "Changes", value: "Not permitted" }],
          href: "https://www.example.com/fares/kl1276",
        },
        {
          value: "e",
          title: "10:55 EDI → AMS · £74",
          from: { label: "10:55" },
          to: { label: "13:45" },
          duration: "1h 50m",
          stops: "Direct",
          fare: "EDI → AMS · playerOneJet · Standard · one small bag",
          price: "£74",
          priceNote: "return £139",
          rules: [{ label: "Changes", value: "For a fee" }],
          href: "https://www.example.com/fares/ezy6861",
        },
        {
          value: "l",
          title: "07:00 EDI → AMS · £152",
          from: { label: "07:00" },
          to: { label: "12:10" },
          duration: "4h 10m",
          stops: "1 stop",
          fare: "EDI → AMS · Lufthansa via Frankfurt · Classic · 23 kg bag",
          price: "£152",
          priceNote: "return £288",
          href: "https://www.example.com/fares/lh965",
        },
      ],
    },
  },
  "picture-tiles": {
    title: "Two nights in Porto",
    summary: "Fri 21 to Sun 23 Nov · 2 adults",
    data: {
      stays: ["Torel Avantgarde", "Pestana Vintage", "The Yeatman", "Gallery Hostel"].map((title, index) => ({
        value: `s${index}`,
        title,
        image: `https://images.example.com/porto/${index}.jpg`,
        alt: title,
        area: "Porto",
        price: `£${400 + index * 10}`,
        priceNote: "total · 2 nights",
        ...(index < 3 ? { rating: 4.6 + index / 10 } : {}),
        ...(index === 1 ? { badge: { label: "Free cancellation", tone: "success" } } : {}),
        href: `https://www.example.com/porto/${index}`,
        // The hostel's link has no words of its own: the fill gives it "See the page" (steering round 24).
        ...(index < 3 ? { link: `Rooms at ${title}` } : {}),
      })),
    },
  },
  "product-tiles": {
    title: "Three noise-cancelling headphones",
    summary: "UK prices from the makers' own shops, including VAT",
    data: {
      products: ["Aurel Quiet 7", "Brennan NC2", "Calder Studio Pro"].map((name, index) => ({
        name,
        image: `https://images.example.com/headphones/${index}.jpg`,
        alt: name,
        price: `£${199 + index * 100}`,
        note: "inc. VAT",
        ...(index < 2 ? { rating: 4.5 + index / 10, reviews: 600 + index * 100 } : {}),
        ...(index === 0 ? { badge: "Best overall", tone: "success" } : {}),
        facts: [
          { label: "Battery", value: `${30 + index * 5} hours` },
          { label: "Weight", value: `${250 + index * 20} g` },
        ],
        line: "Over-ear, with adaptive noise cancelling.",
        href: `https://www.example.com/headphones/${index}`,
        link: "See it at the maker",
      })),
    },
  },
} as const;

let env: ReturnType<typeof createA2aTestEnvironment>;
let runtime: UiCardsRuntime;
let fixtureDir = "";

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function getCard(uiId: string): Promise<CardRecord | null> {
  const respond = vi.fn();
  await uiCardsHandlers["ui.cards.get"]({
    params: { uiId, sessionKey: SESSION },
    respond: respond as never,
    req: { type: "req", id: "get", method: "ui.cards.get" },
    client: OPERATOR as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return (respond.mock.calls[0]?.[1] as { card: CardRecord | null } | undefined)?.card ?? null;
}

async function press(idempotencyKey: string, uiResponse: Record<string, unknown>) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey, sessionKey: SESSION, message: "typed text the server replaces", uiResponse } as never,
    respond: respond as never,
    req: { type: "req", id: idempotencyKey, method: "agent" },
    client: OPERATOR as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  await vi.waitFor(() => {
    expect(respond).toHaveBeenCalled();
  });
  return respond;
}

/** `ui_show` as the run calls it, the call and its result (details and all) persisted as the run persists them. */
async function show(callId: string, args: Record<string, unknown>) {
  const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
  const result = await uiShow.execute(callId, args);
  const manager = SessionManager.open(session.transcriptPath);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name: "ui_show", arguments: args }],
    timestamp: Date.now(),
  } as never);
  manager.appendMessage({
    role: "toolResult",
    toolCallId: callId,
    toolName: "ui_show",
    content: result.content,
    ...(result.details ? { details: result.details } : {}),
    isError: false,
    timestamp: Date.now(),
  } as never);
  return {
    ...(JSON.parse(result.content[0]?.text ?? "{}") as { uiId: string; status: string; error?: string }),
    details: result.details,
  };
}

/** A card as the chat reads it, its id and clock set aside to set beside another. */
const bare = (card: CardRecord | null) => {
  const { uiId: _uiId, createdAt: _createdAt, updatedAt: _updatedAt, recipe: _recipe, ...rest } = card as CardRecord;
  return rest;
};

beforeEach(() => {
  run.dispatched = [];
  env = createA2aTestEnvironment("ui-cards-fill-e2e-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-ui-cards-fill-e2e-"));
  session.storePath = path.join(fixtureDir, "sessions.json");
  session.transcriptPath = path.join(fixtureDir, `${session.sessionId}.jsonl`);
  fs.writeFileSync(
    session.transcriptPath,
    `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: session.sessionId, timestamp: new Date(0).toISOString(), cwd: fixtureDir })}\n`,
  );
  setPlayerOneDbPathForTests(":memory:");
  runtime = installUiCardsAtBoot();
});

afterEach(() => {
  runtime.dispose();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(fixtureDir, { recursive: true, force: true });
  env.dispose();
});

describe("a recipe used as it is, end to end through the boot install (DECISIONS 68)", () => {
  for (const [name, ask] of Object.entries(ASKS)) {
    it(`${name}: filled with the agent's data, stored as its components sent with that data, read back as that card`, async () => {
      const recipe = getRecipe(name)!;
      const filled = await show("call-fill", { recipe: name, ...ask });
      expect(filled.error, JSON.stringify(filled)).toBeUndefined();
      expect(filled.status).toBe(recipe.finalActions ? "waiting" : "shown");
      // A fill gives a page link with no words of its own "See the page", and a row's disclosure with something to open
      // and no words "Details"; the same card sent as components carries them.
      const data = withNeutralLabels(recipe.components, ask.data);
      const composed = await show("call-composed", {
        title: ask.title,
        summary: ask.summary,
        components: recipe.components,
        data,
        ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
      });
      expect(composed.error, JSON.stringify(composed)).toBeUndefined();
      // The store names the recipe it came from, and the wire carries it; otherwise the card is the one composed.
      expect(runtime.store.get(filled.uiId)?.recipe).toEqual({ name, filled: true });
      const read = await getCard(filled.uiId);
      expect(read?.recipe).toEqual({ name, filled: true });
      expect(bare(read)).toEqual(bare(await getCard(composed.uiId)));
      expect(read?.data).toEqual(data);
      if (name === "route-rows") {
        // Two fares came with rules and no words for them, the third with none: no disclosure to draw (DECISIONS 79).
        expect(
          (read?.data as { flights?: Array<{ detailsLabel?: unknown }> } | undefined)?.flights?.map(
            (fare) => fare.detailsLabel,
          ),
        ).toEqual(["Details", "Details", undefined]);
      }
      if (name === "picture-tiles") {
        expect(
          (read?.data as { stays?: Array<{ link?: unknown }> } | undefined)?.stays?.map((stay) => stay.link),
        ).toEqual(["Rooms at Torel Avantgarde", "Rooms at Pestana Vintage", "Rooms at The Yeatman", "See the page"]);
      }
      expect(read?.spec.components.map((component) => component.id)).toEqual(
        expect.arrayContaining(recipe.components.map((component) => component.id)),
      );
    });
  }

  it("rebuilds a filled card from the transcript as it was shown once its row goes stale, and answers it through the agent door", async () => {
    const filled = await show("call-fill", { recipe: "route-rows", ...ASKS["route-rows"] });
    expect(filled.details).toMatchObject({ fill: { recipe: "route-rows", title: ASKS["route-rows"].title } });
    const before = await getCard(filled.uiId);
    runtime.store.markStaleBySession(SESSION);
    expect(runtime.store.sessionIsStale(SESSION)).toBe(true);
    const rebuilt = await getCard(filled.uiId);
    expect(runtime.store.sessionIsStale(SESSION)).toBe(false);
    // The same card, its clock now the transcript's.
    expect(bare(rebuilt)).toEqual(bare(before));
    expect(runtime.store.get(filled.uiId)?.recipe).toEqual({ name: "route-rows", filled: true });

    const pressed = await press("press-fill", {
      uiId: filled.uiId,
      round: 1,
      revision: 1,
      action: "choose",
      values: { selection: "e" },
    });
    expect(pressed).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ runId: "press-fill" }),
      undefined,
      expect.anything(),
    );
    const answered = await getCard(filled.uiId);
    expect(answered).toMatchObject({ state: "answered", data: { selection: "e" } });
    expect(run.dispatched[0]?.message).toMatch(/^Edinburgh to Amsterdam · Thu 6 Nov: choose/);
  });
});
