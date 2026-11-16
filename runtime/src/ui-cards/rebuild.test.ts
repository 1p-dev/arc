/**
 * Rebuilding a session's cards from a transcript fixture reproduces the rows
 * byte for byte, and the rebuild honours the same doors the live path does:
 * only the operator's own entries answer, a rewound branch is not replayed,
 * and a marker from any other door flips nothing.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  choiceRevealed,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { type CardBuildDeps, createCardBuilder } from "./build.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { buildUiResponseMarker } from "./compose.js";
import RETIRED_FAN from "./fixtures/retired-fanned-cards.json" with { type: "json" };
import { activeBranch, rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { FILL_DETAILS_KEY, fillRecipe } from "./recipes/fill.js";
import { getRecipe, resetRecipes } from "./recipes/index.js";
import type { CardRecord, CardSpec, ValidateCardStructure } from "./types.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";

const confirmSpec: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["body", "yes", "no"] },
    { id: "body", component: "Text", text: { path: "/body" } },
    { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
    { id: "no", component: "Button", label: "Cancel", action: { event: { name: "cancel" } } },
  ],
};

/** A card with a field: what an answer writes back into the data model. */
const pickSpec: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["plan", "go"] },
    { id: "plan", component: "ChoicePicker", value: { path: "/plan" }, options: ["free", "pro"] },
    { id: "go", component: "Button", label: "Choose", action: { event: { name: "choose" } } },
  ],
};

const passThrough: ValidateCardStructure = (input) => ({
  ok: true,
  card: { ...(input as CardSpec), version: "v0.9.1" },
});

const deps: CardBuildDeps = {
  validate: passThrough,
  limits: {
    maxComponents: 120,
    maxDepth: 12,
    maxRenderedNodes: 400,
    maxListItems: 100,
    maxVaultFields: 4,
    maxActionNames: 20,
    maxDataBytes: 32768,
    maxTextChars: 4000,
    maxLabelChars: 80,
    maxFieldLabelChars: 80,
  },
  catalogue: "player-one-chat@1",
};

let seq = 0;
function entry(partial: Partial<TranscriptEntry> & { id: string; parentId: string | null }): TranscriptEntry {
  seq += 1;
  return { type: "message", timestamp: `2026-10-07T12:00:${String(seq).padStart(2, "0")}.000Z`, ...partial };
}

function userEntry(id: string, parentId: string, text: string, extra: Record<string, unknown> = {}): TranscriptEntry {
  return entry({ id, parentId, message: { role: "user", content: [{ type: "text", text }], ...extra } });
}

const showArgs = {
  title: "Send the report?",
  components: confirmSpec.components,
  data: { body: "Send it?" },
  finalActions: ["confirm", "cancel"],
};

function showEntries(parentId: string | null): TranscriptEntry[] {
  return [
    entry({
      id: "a1",
      parentId,
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "ui_show", arguments: showArgs }] },
    }),
    entry({
      id: "r1",
      parentId: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "ui_show",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              uiId: UI_ID,
              status: "waiting",
              actions: [],
              final: ["confirm", "cancel"],
              message: "Card shown.",
            }),
          },
        ],
      },
    }),
  ];
}

const marker = buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: {} });

function expectedShown(at: string): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: UI_ID,
    sessionKey: SESSION,
    projectId: null,
    title: "Send the report?",
    // In the order the build writes it: a card sent as components has no root key of its own.
    spec: { components: confirmSpec.components, root: "root", version: "v0.9.1" },
    data: { body: "Send it?" },
    finalActions: ["confirm", "cancel"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: at,
    updatedAt: at,
    answeredEntryId: null,
  };
}

describe("rebuildSessionCards", () => {
  it("keeps who may answer a card on a channel, as its ui_show result recorded it", () => {
    seq = 0;
    const opening = userEntry("u0", "", "show me");
    opening.parentId = null;
    const [call, shownResult] = showEntries("u0");
    const withChannel = {
      ...shownResult,
      message: {
        ...(shownResult.message as Record<string, unknown>),
        details: { channel: { name: "telegram", allowedSenders: ["operator", "telegram:5550001"] } },
      },
    } as TranscriptEntry;
    const [card] = rebuildSessionCards({
      entries: [opening, call, withChannel],
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(card?.allowedSenders).toEqual(["operator", "telegram:5550001"]);
    // Control: the same card without the record is the web chat's alone, and a malformed record names nobody.
    const [plain] = rebuildSessionCards({
      entries: [opening, call, shownResult],
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(plain?.allowedSenders).toBeNull();
    const malformed = {
      ...shownResult,
      message: {
        ...(shownResult.message as Record<string, unknown>),
        details: { channel: { allowedSenders: ["operator", 42] } },
      },
    } as TranscriptEntry;
    const [bad] = rebuildSessionCards({
      entries: [opening, call, malformed],
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(bad?.allowedSenders).toBeNull();
  });

  it("replays no user_prompt call, even one whose result carries a card id: the tool is retired, its calls are history", () => {
    seq = 0;
    const opening = userEntry("u0", "", "set it up");
    opening.parentId = null;
    const args = { title: "Project setup", fields: [{ type: "text", id: "name", label: "Name" }] };
    const call = entry({
      id: "a1",
      parentId: "u0",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "user_prompt", arguments: args }] },
    });
    const result = entry({
      id: "r1",
      parentId: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "user_prompt",
        content: [{ type: "text", text: JSON.stringify({ promptId: UI_ID, status: "waiting", uiId: UI_ID }) }],
      },
    });
    expect(
      rebuildSessionCards({ entries: [opening, call, result], sessionKey: SESSION, agentId: "main", deps }),
    ).toEqual([]);
    // Control: a ui_show call in the same place is rebuilt.
    expect(
      rebuildSessionCards({ entries: [opening, ...showEntries("u0")], sessionKey: SESSION, agentId: "main", deps }),
    ).toHaveLength(1);
  });

  it("rebuilds a shown card from its tool call and result, timestamps from the transcript", () => {
    seq = 0;
    const opening = userEntry("u0", "", "show me");
    opening.parentId = null;
    const entries = [opening, ...showEntries("u0")];

    const cards = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });

    expect(JSON.stringify(cards)).toBe(JSON.stringify([expectedShown("2026-10-07T12:00:03.000Z")]));
  });

  it("answers the card from the operator's own user entry, and records which entry", () => {
    seq = 0;
    const entries = [
      ...showEntries(null),
      userEntry("u1", "r1", `Send the report?: confirm\n\n${marker}`, {
        provenance: { kind: "external_user", sourceChannel: "webchat" },
        clientMessageId: "press-1",
      }),
    ];

    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });

    expect(card).toEqual({
      ...expectedShown("2026-10-07T12:00:02.000Z"),
      state: "answered",
      answeredEntryId: "u1",
      updatedAt: "2026-10-07T12:00:03.000Z",
    });
  });

  it("answers from a drained mid-turn steer by its display text", () => {
    seq = 0;
    const entries: TranscriptEntry[] = [
      ...showEntries(null),
      entry({
        id: "s1",
        parentId: "r1",
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        content: "[Mid-turn message]\n\nSend the report?: confirm",
        details: { displayText: `Send the report?: confirm\n\n${marker}`, clientMessageId: "press-1" },
      }),
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });
    expect(card).toMatchObject({ state: "answered", answeredEntryId: "s1" });
  });

  it("lets no other door answer: a peer, a channel, the platform, or a stale press", () => {
    seq = 0;
    const entries = [
      ...showEntries(null),
      userEntry("p1", "r1", marker, { provenance: { kind: "remote_peer", sourceChannel: "a2a" } }),
      userEntry("p2", "p1", marker, { provenance: { kind: "external_user", sourceChannel: "telegram" } }),
      userEntry("p3", "p2", marker, { provenance: { kind: "internal_system", sourceChannel: "cron" } }),
      userEntry("p4", "p3", buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 2, values: {} })),
      userEntry("p5", "p4", buildUiResponseMarker(UI_ID, { action: "launch", round: 1, revision: 1, values: {} })),
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });
    expect(card?.state).toBe("open");
    expect(card?.answeredEntryId).toBeNull();
    // The control on the same fixture: the operator's own marker does answer it.
    const answered = rebuildSessionCards({
      entries: [...entries, userEntry("ok", "p5", marker)],
      sessionKey: SESSION,
      deps,
    });
    expect(answered[0]?.state).toBe("answered");
  });

  it("replays ui_update: patches, then a reset that opens a new round, then a dismiss", () => {
    seq = 0;
    const entries: TranscriptEntry[] = [
      ...showEntries(null),
      userEntry("u1", "r1", marker),
      entry({
        id: "a2",
        parentId: "u1",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc2",
              name: "ui_update",
              arguments: { uiId: UI_ID, patches: [{ op: "set", path: "/body", value: "Again?" }], reset: true },
            },
          ],
        },
      }),
      entry({
        id: "r2",
        parentId: "a2",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "ui_update",
          content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, state: "open", round: 2, revision: 2 }) }],
        },
      }),
      userEntry("u2", "r2", buildUiResponseMarker(UI_ID, { action: "dismiss", round: 2, revision: 2, values: {} })),
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, deps });
    expect(card).toMatchObject({
      state: "closed",
      round: 2,
      revision: 2,
      data: { body: "Again?" },
      answeredEntryId: null,
    });
  });

  it("replays a close on a card that asks for nothing as nothing: open, at its first revision (layout-3, fault 2)", () => {
    seq = 0;
    const display = {
      title: "Five stays",
      components: [{ id: "root", component: "Text", text: { path: "/body" } }],
      data: { body: "Five stays" },
    };
    const entries: TranscriptEntry[] = [
      entry({
        id: "a1",
        parentId: null,
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "ui_show", arguments: display }] },
      }),
      entry({
        id: "r1",
        parentId: "a1",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, status: "shown" }) }],
        },
      }),
      entry({
        id: "a2",
        parentId: "r1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc2", name: "ui_update", arguments: { uiId: UI_ID, close: true } }],
        },
      }),
      entry({
        id: "r2",
        parentId: "a2",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "ui_update",
          content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, state: "open", round: 1, revision: 1 }) }],
        },
      }),
    ];
    expect(rebuildSessionCards({ entries, sessionKey: SESSION, deps })[0]).toMatchObject({
      state: "open",
      round: 1,
      revision: 1,
      finalActions: [],
      wait: false,
    });
  });

  it("ignores a ui_update whose result was an error", () => {
    seq = 0;
    const entries: TranscriptEntry[] = [
      ...showEntries(null),
      entry({
        id: "a2",
        parentId: "r1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc2", name: "ui_update", arguments: { uiId: UI_ID, close: true } }],
        },
      }),
      entry({
        id: "r2",
        parentId: "a2",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "ui_update",
          content: [{ type: "text", text: JSON.stringify({ error: "ui_not_owner" }) }],
        },
      }),
    ];
    expect(rebuildSessionCards({ entries, sessionKey: SESSION, deps })[0]?.state).toBe("open");
  });

  it("walks only the active branch, so a rewound answer is gone and a card shown after the rewind is there", () => {
    seq = 0;
    const entries: TranscriptEntry[] = [
      ...showEntries(null),
      userEntry("old", "r1", marker),
      // Rewind to r1 and show a second card on the new branch.
      entry({
        id: "a2",
        parentId: "r1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc2", name: "ui_show", arguments: showArgs }],
        },
      }),
      entry({
        id: "r2",
        parentId: "a2",
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb" }) }],
        },
      }),
    ];
    expect(activeBranch(entries).map((e) => e.id)).toEqual(["a1", "r1", "a2", "r2"]);
    const cards = rebuildSessionCards({ entries, sessionKey: SESSION, deps });
    expect(cards.map((c) => [c.uiId, c.state])).toEqual([
      [UI_ID, "open"],
      ["ui_bbbbbbbbbbbbbbbbbbbb", "open"],
    ]);
  });

  describe("a call from the template phase (DECISIONS 76: never released, nothing carried)", () => {
    /** An old call that named a template and sent no components, its answer and an agent's update after it. */
    const OLD_ID = "ui_cccccccccccccccccccc";
    const oldMarker = buildUiResponseMarker(OLD_ID, { action: "confirm", round: 1, revision: 1, values: {} });
    const oldCall = (parentId: string | null) => [
      entry({
        id: "o1",
        parentId,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "to1",
              name: "ui_show",
              arguments: { template: "confirm", title: "Send the report?", data: { body: "Send it?" } },
            },
          ],
        },
      }),
      entry({
        id: "o2",
        parentId: "o1",
        message: {
          role: "toolResult",
          toolCallId: "to1",
          toolName: "ui_show",
          details: { template: { name: "confirm", version: 1 } },
          content: [{ type: "text", text: JSON.stringify({ uiId: OLD_ID, status: "waiting" }) }],
        },
      }),
      userEntry("o3", "o2", `Send the report?: confirm\n\n${oldMarker}`),
      entry({
        id: "o4",
        parentId: "o3",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "to2",
              name: "ui_update",
              arguments: { uiId: OLD_ID, patches: [{ op: "set", path: "/body", value: "Sent." }] },
            },
          ],
        },
      }),
      entry({
        id: "o5",
        parentId: "o4",
        message: {
          role: "toolResult",
          toolCallId: "to2",
          toolName: "ui_update",
          content: [{ type: "text", text: JSON.stringify({ uiId: OLD_ID, state: "answered", round: 1, revision: 2 }) }],
        },
      }),
    ];

    it("leaves the card out, its answer and update with it, and rebuilds the cards around it", () => {
      seq = 0;
      // The old card, then a card sent as components and answered: only the second is drawn again.
      const entries = [
        ...oldCall(null),
        ...showEntries("o5"),
        userEntry("u1", "r1", `Send the report?: confirm\n\n${marker}`),
      ];
      const rebuilt = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });
      expect(rebuilt.map((card) => [card.uiId, card.state, card.answeredEntryId])).toEqual([[UI_ID, "answered", "u1"]]);
      expect(rebuilt[0]).not.toHaveProperty("recipe");
    });

    it("leaves it out through the real catalogue as well, and a transcript of nothing else rebuilds to no cards", () => {
      seq = 0;
      const real: CardBuildDeps = {
        validate: validateCardStructure,
        validateDataModel,
        limits: LIMITS,
        catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      };
      expect(rebuildSessionCards({ entries: oldCall(null), sessionKey: SESSION, agentId: "main", deps: real })).toEqual(
        [],
      );
      expect(rebuildSessionCards({ entries: oldCall(null), sessionKey: SESSION, agentId: "main", deps })).toEqual([]);
    });
  });

  it("skips a ui_show whose result was an error or whose arguments no longer build", () => {
    seq = 0;
    const entries: TranscriptEntry[] = [
      entry({
        id: "a1",
        parentId: null,
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc1", name: "ui_show", arguments: { title: "x", recipe: "nope", data: {} } },
          ],
        },
      }),
      entry({
        id: "r1",
        parentId: "a1",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ error: "ui_invalid", errors: [] }) }],
        },
      }),
    ];
    expect(rebuildSessionCards({ entries, sessionKey: SESSION, deps })).toEqual([]);
  });
});

describe("the project a card was shown in", () => {
  /** The show entries, with the result's details as `ui_show` kept them. */
  function shownWith(details: Record<string, unknown> | undefined): TranscriptEntry[] {
    const [call, result] = showEntries(null);
    const message = { ...(result.message as Record<string, unknown>), ...(details ? { details } : {}) };
    return [call, { ...result, message }];
  }
  const rebuild = (entries: TranscriptEntry[]) =>
    rebuildSessionCards({ entries, sessionKey: SESSION, deps: { ...deps, resolveProjectId: () => "p-now" } })[0];

  it("is the one its ui_show result recorded, not the chat's project at the rebuild", () => {
    expect(rebuild(shownWith({ projectId: "p-shown" }))?.projectId).toBe("p-shown");
    expect(rebuild(shownWith({ projectId: null }))?.projectId).toBeNull();
  });

  it("is the chat's project for a card from before the result recorded one", () => {
    expect(rebuild(shownWith(undefined))?.projectId).toBe("p-now");
  });
});

describe("answers in the data model, and the change of mind", () => {
  const PICK = "ui_pickpickpickpickpick";
  const OPERATOR = { provenance: { kind: "external_user", sourceChannel: "webchat" } };

  function pickEntries(): TranscriptEntry[] {
    return [
      entry({
        id: "pa",
        parentId: null,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tp",
              name: "ui_show",
              arguments: { title: "Pick a plan", components: pickSpec.components, data: {}, finalActions: ["choose"] },
            },
          ],
        },
      }),
      entry({
        id: "pr",
        parentId: "pa",
        message: {
          role: "toolResult",
          toolCallId: "tp",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ uiId: PICK, status: "waiting" }) }],
        },
      }),
    ];
  }

  /** A press's row as the door writes it: the composed text with its marker, the stamp beside it. */
  function pressRow(
    id: string,
    parentId: string,
    action: string,
    round: number,
    revision: number,
    values: Record<string, unknown>,
    extra: Record<string, unknown> = OPERATOR,
  ) {
    const pressMarker = buildUiResponseMarker(PICK, { action, round, revision, values });
    return userEntry(id, parentId, `Pick a plan: ${action}\n\n${pressMarker}`, {
      ...extra,
      uiResponse: { uiId: PICK, round, revision, action },
    });
  }

  it("writes an answer's values into the data model, from the stamped row and from a marker alone", () => {
    seq = 0;
    const [stamped] = rebuildSessionCards({
      entries: [...pickEntries(), pressRow("u1", "pr", "choose", 1, 1, { plan: "pro" })],
      sessionKey: SESSION,
      deps,
    });
    expect(stamped).toMatchObject({ state: "answered", answeredEntryId: "u1", data: { plan: "pro" } });

    seq = 0;
    const bare = userEntry(
      "u1",
      "pr",
      buildUiResponseMarker(PICK, { action: "choose", round: 1, revision: 1, values: { plan: "free" } }),
    );
    const [unstamped] = rebuildSessionCards({ entries: [...pickEntries(), bare], sessionKey: SESSION, deps });
    expect(unstamped).toMatchObject({ state: "answered", data: { plan: "free" } });
  });

  it("reopens the answered card at the next round with the answer kept, and the revision answers it again", () => {
    seq = 0;
    const answeredOnce = [...pickEntries(), pressRow("u1", "pr", "choose", 1, 1, { plan: "pro" })];
    const reopened = [...answeredOnce, pressRow("u2", "u1", "reopen", 1, 1, {})];
    const [open] = rebuildSessionCards({ entries: reopened, sessionKey: SESSION, deps });
    expect(open).toMatchObject({ state: "open", round: 2, revision: 2, answeredEntryId: null, data: { plan: "pro" } });

    const revised = [...reopened, pressRow("u3", "u2", "choose", 2, 2, { plan: "free" })];
    const [card] = rebuildSessionCards({ entries: revised, sessionKey: SESSION, deps });
    expect(card).toMatchObject({
      state: "answered",
      round: 2,
      revision: 2,
      answeredEntryId: "u3",
      data: { plan: "free" },
    });

    // The first answer's numbers no longer answer anything.
    const replayed = [...revised, pressRow("u4", "u3", "choose", 1, 1, { plan: "pro" })];
    expect(rebuildSessionCards({ entries: replayed, sessionKey: SESSION, deps })[0]).toMatchObject({
      answeredEntryId: "u3",
      data: { plan: "free" },
    });
  });

  it("opens nothing for a reopen from another door, bound to a stale answer, or on an open card", () => {
    seq = 0;
    const answeredOnce = [...pickEntries(), pressRow("u1", "pr", "choose", 1, 1, { plan: "pro" })];
    const entries = [
      ...answeredOnce,
      { ...pressRow("p1", "u1", "reopen", 1, 1, {}, { provenance: { kind: "remote_peer", sourceChannel: "a2a" } }) },
      pressRow("p2", "p1", "reopen", 1, 2, {}),
    ];
    expect(rebuildSessionCards({ entries, sessionKey: SESSION, deps })[0]).toMatchObject({
      state: "answered",
      round: 1,
      revision: 1,
    });
    // Control on the same fixture: the operator's own reopen does open it, once.
    const opened = [...entries, pressRow("ok", "p2", "reopen", 1, 1, {}), pressRow("again", "ok", "reopen", 2, 2, {})];
    expect(rebuildSessionCards({ entries: opened, sessionKey: SESSION, deps })[0]).toMatchObject({
      state: "open",
      round: 2,
      revision: 2,
    });
  });
});

describe("a card filled from a recipe (DECISIONS 68)", () => {
  const FILLED = "ui_filledfilledfilledfi";
  const flights = getRecipe("route-rows")!;
  const args = { recipe: "route-rows", title: "London to Munich", data: flights.data };
  const filled = fillRecipe(flights, args);
  if (!filled.ok) {
    throw new Error(JSON.stringify(filled.errors));
  }
  afterEach(() => resetRecipes());

  function fillEntries(details?: Record<string, unknown>, called = args): TranscriptEntry[] {
    return [
      entry({
        id: "fa",
        parentId: null,
        message: { role: "assistant", content: [{ type: "toolCall", id: "tf", name: "ui_show", arguments: called }] },
      }),
      entry({
        id: "fr",
        parentId: "fa",
        message: {
          role: "toolResult",
          toolCallId: "tf",
          toolName: "ui_show",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                uiId: FILLED,
                status: "waiting",
                actions: [],
                final: ["choose"],
                message: "Card shown.",
              }),
            },
          ],
          ...(details ? { details } : {}),
        },
      }),
    ];
  }

  /** What the live call stored: its filled arguments through the same build, the recipe named and marked filled. */
  function live(at: string) {
    if (!filled.ok) {
      throw new Error("not filled");
    }
    const built = createCardBuilder(deps).build(
      filled.show,
      { sessionKey: SESSION, agentId: "main" },
      { uiId: FILLED, at },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    return { ...built.record, recipe: { name: "route-rows", filled: true } };
  }

  it("is rebuilt from the card its result kept and the call's own data, as the live call stored it", () => {
    seq = 0;
    const [card] = rebuildSessionCards({
      entries: fillEntries({ [FILL_DETAILS_KEY]: filled.ok && filled.details }),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(card).toEqual(live("2026-10-07T12:00:02.000Z"));
  });

  it("keeps the card as it was shown when the recipe has changed since: the kept components, never the recipe's new ones", () => {
    seq = 0;
    const older = [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "row", path: "/flights" } },
      { id: "row", component: "Text", text: { path: "fare" } },
    ];
    const kept = { ...(filled.ok ? filled.details : {}), components: older, finalActions: [] };
    const [card] = rebuildSessionCards({
      entries: fillEntries({ [FILL_DETAILS_KEY]: kept }),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(card?.spec.components).toEqual(older);
    expect(card?.data).toEqual(flights.data);
    expect(card?.recipe).toEqual({ name: "route-rows", filled: true });
  });

  it("is filled again from the recipe as it ships when the result kept nothing, and left out when that recipe is gone", () => {
    seq = 0;
    const [card] = rebuildSessionCards({ entries: fillEntries(), sessionKey: SESSION, agentId: "main", deps });
    expect(card).toEqual(live("2026-10-07T12:00:02.000Z"));
    seq = 0;
    resetRecipes("/nonexistent/recipes");
    expect(rebuildSessionCards({ entries: fillEntries(), sessionKey: SESSION, agentId: "main", deps })).toEqual([]);
  });

  it("reads See the page on a page link the call gave no words for, as the live call stored it (steering round 24)", () => {
    // The fill adds the neutral words to the data it stores; the call's own data, which the rebuild reads, has none.
    const tiles = getRecipe("picture-tiles")!;
    const stays = ((tiles.data?.stays ?? []) as Array<Record<string, unknown>>).map(({ link: _link, ...rest }) => rest);
    const called = { recipe: "picture-tiles", title: "Dinner nearby", data: { stays }, finalActions: [] };
    const outcome = fillRecipe(tiles, called);
    if (!outcome.ok) {
      throw new Error(JSON.stringify(outcome.errors));
    }
    seq = 0;
    const [card] = rebuildSessionCards({
      entries: fillEntries({ [FILL_DETAILS_KEY]: outcome.details }, called as typeof args),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect((card?.data as { stays?: Array<{ link?: unknown }> } | undefined)?.stays?.map((stay) => stay.link)).toEqual([
      "See the page",
      "See the page",
    ]);
    expect(card?.data).toEqual(outcome.show.data);
    expect(stays[0]).not.toHaveProperty("link");
  });

  it("rebuilds a fill whose pick had nothing to choose from as the display it was shown, with or without the details kept (lane cards-row-details-3)", () => {
    const one = getRecipe("one-thing")!;
    const { rows: _rows, ...noOffers } = one.data ?? {};
    const called = { recipe: "one-thing", title: "Arden Hybrid", data: noOffers };
    const outcome = fillRecipe(one, called);
    if (!outcome.ok) {
      throw new Error(JSON.stringify(outcome.errors));
    }
    for (const details of [{ [FILL_DETAILS_KEY]: outcome.details }, undefined]) {
      seq = 0;
      const [card] = rebuildSessionCards({
        entries: fillEntries(details, called as typeof args),
        sessionKey: SESSION,
        agentId: "main",
        deps,
      });
      expect(card && [card.finalActions, card.wait], details ? "kept" : "filled again").toEqual([[], false]);
      expect(
        card?.spec.components.find((component) => component.id === "offers"),
        details ? "kept" : "filled again",
      ).not.toHaveProperty("action");
    }
  });

  it("reads Details on a row's disclosure the call gave something to open and no words for, as the live call stored it (DECISIONS 79)", () => {
    // The fill gives the words to the rows with rules and none to the row without; the call's own data has none at all.
    const route = getRecipe("route-rows")!;
    const fares = ((route.data?.flights ?? []) as Array<Record<string, unknown>>).map(
      ({ detailsLabel: _label, ...rest }, index) => {
        if (index !== 2) {
          return rest;
        }
        const { rules: _rules, ...bare } = rest;
        return bare;
      },
    );
    const called = { recipe: "route-rows", title: "London to Munich", data: { flights: fares } };
    const outcome = fillRecipe(route, called);
    if (!outcome.ok) {
      throw new Error(JSON.stringify(outcome.errors));
    }
    seq = 0;
    const [card] = rebuildSessionCards({
      entries: fillEntries({ [FILL_DETAILS_KEY]: outcome.details }, called as typeof args),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(
      (card?.data as { flights?: Array<{ detailsLabel?: unknown }> } | undefined)?.flights?.map(
        (fare) => fare.detailsLabel,
      ),
    ).toEqual(["Details", "Details", undefined]);
    expect(card?.data).toEqual(outcome.show.data);
    expect(fares[0]).not.toHaveProperty("detailsLabel");
  });

  it("is rebuilt under the recipe's name as it is now when the call named it by its old one (DECISIONS 75)", () => {
    // A chat from before the recipes were named by their shape: the call said "flights" and its result kept that name.
    const old = { ...args, recipe: "flights" };
    seq = 0;
    const [kept] = rebuildSessionCards({
      entries: fillEntries({ [FILL_DETAILS_KEY]: { ...(filled.ok ? filled.details : {}), recipe: "flights" } }, old),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(kept).toEqual(live("2026-10-07T12:00:02.000Z"));
    seq = 0;
    const [again] = rebuildSessionCards({
      entries: fillEntries(undefined, old),
      sessionKey: SESSION,
      agentId: "main",
      deps,
    });
    expect(again).toEqual(live("2026-10-07T12:00:02.000Z"));
  });

  it("takes updates and answers like any card", () => {
    seq = 0;
    const entries = [
      ...fillEntries({ [FILL_DETAILS_KEY]: filled.ok && filled.details }),
      entry({
        id: "ua",
        parentId: "fr",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tu",
              name: "ui_update",
              arguments: { uiId: FILLED, patches: [{ op: "set", path: "/flights/0/price", value: "£139" }] },
            },
          ],
        },
      }),
      entry({
        id: "ur",
        parentId: "ua",
        message: {
          role: "toolResult",
          toolCallId: "tu",
          toolName: "ui_update",
          content: [{ type: "text", text: JSON.stringify({ uiId: FILLED, state: "open", round: 1, revision: 2 }) }],
        },
      }),
      userEntry(
        "u1",
        "ur",
        `London to Munich: choose\n\n${buildUiResponseMarker(FILLED, { action: "choose", round: 1, revision: 2, values: { selection: "f2" } })}`,
        {
          provenance: { kind: "external_user", sourceChannel: "webchat" },
        },
      ),
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });
    expect(card).toMatchObject({
      state: "answered",
      revision: 2,
      answeredEntryId: "u1",
      recipe: { name: "route-rows", filled: true },
    });
    const data = card.data;
    expect((data.flights as Array<{ price: string }>)[0]?.price).toBe("£139");
    expect(data.selection).toBe("f2");
  });
});

describe("a quiz question filled from its recipe (DECISIONS 88)", () => {
  const QUIZ = "ui_quizquizquizquizquiz";
  const question = getRecipe("pick-and-reveal")!;
  const called = {
    recipe: "pick-and-reveal",
    title: "Question 1 of 5",
    summary: "Maltese landmarks",
    data: question.data,
  };
  const filled = fillRecipe(question, called);
  if (!filled.ok) {
    throw new Error(JSON.stringify(filled.errors));
  }

  it("is rebuilt from the call, the result and the tap as the live path left it: the pick beside the reveal, answered", () => {
    seq = 0;
    const entries = [
      entry({
        id: "qa",
        parentId: null,
        message: { role: "assistant", content: [{ type: "toolCall", id: "tq", name: "ui_show", arguments: called }] },
      }),
      entry({
        id: "qr",
        parentId: "qa",
        message: {
          role: "toolResult",
          toolCallId: "tq",
          toolName: "ui_show",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                uiId: QUIZ,
                status: "waiting",
                actions: [],
                final: ["answer"],
                message: "Card shown.",
              }),
            },
          ],
          details: { [FILL_DETAILS_KEY]: filled.ok && filled.details },
        },
      }),
      userEntry(
        "u1",
        "qr",
        `Question 1 of 5: answer\npick: kotor\n\n${buildUiResponseMarker(QUIZ, { action: "answer", round: 1, revision: 1, values: { pick: "kotor" } })}`,
        {
          provenance: { kind: "external_user", sourceChannel: "webchat" },
        },
      ),
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });
    const live = createCardBuilder(deps).build(
      filled.ok ? filled.show : {},
      { sessionKey: SESSION, agentId: "main" },
      { uiId: QUIZ, at: "2026-10-07T12:00:02.000Z" },
    );
    if (!live.ok) {
      throw new Error(JSON.stringify(live.errors));
    }
    expect(card).toMatchObject({
      state: "answered",
      answeredEntryId: "u1",
      round: 1,
      revision: 1,
      spec: live.record.spec,
      recipe: { name: "pick-and-reveal", filled: true },
    });
    expect(card?.data).toEqual({ ...live.record.data, pick: "kotor" });
    expect(card?.data.reveal).toEqual(question.data?.reveal);
    expect(choiceRevealed(card?.spec, card?.data)).toBe(true);
  });
});

describe("a card filled from the retired fanned-cards recipe (DECISIONS 84)", () => {
  /** The boot's own build: the canon validator, its data model rules and limits, the A2UI schemas. */
  const boot: CardBuildDeps = {
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
  };
  const stored = RETIRED_FAN.record as unknown as CardRecord;

  /** The chat as the last build with the recipe wrote it: the call under `name`, its result, the card kept beside it. */
  function fanEntries(
    name: string,
    details: Record<string, unknown> | undefined = {
      ...RETIRED_FAN.details,
      [FILL_DETAILS_KEY]: { ...RETIRED_FAN.details.fill, recipe: name },
    },
  ): TranscriptEntry[] {
    return [
      {
        type: "message",
        id: "fa",
        parentId: null,
        timestamp: "2026-10-10T11:59:59.000Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tf", name: "ui_show", arguments: { ...RETIRED_FAN.call, recipe: name } }],
        },
      },
      {
        type: "message",
        id: "fr",
        parentId: "fa",
        timestamp: stored.createdAt,
        message: {
          role: "toolResult",
          toolCallId: "tf",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify(RETIRED_FAN.result) }],
          ...(details ? { details } : {}),
        },
      },
    ];
  }

  it("is rebuilt from the card its result kept, exactly as the store holds it, with the recipe gone", () => {
    expect(getRecipe("fanned-cards")).toBeUndefined();
    const cards = rebuildSessionCards({
      entries: fanEntries("fanned-cards"),
      sessionKey: stored.sessionKey,
      agentId: "main",
      deps: boot,
    });
    expect(cards).toEqual([stored]);
  });

  it("is rebuilt the same under deck, the name it had before the shapes, which now labels it as it was shown", () => {
    const cards = rebuildSessionCards({
      entries: fanEntries("deck"),
      sessionKey: stored.sessionKey,
      agentId: "main",
      deps: boot,
    });
    expect(cards).toEqual([{ ...stored, recipe: { name: "deck", filled: true } }]);
  });

  it("takes updates and answers like any card", () => {
    const entries = [
      ...fanEntries("fanned-cards"),
      {
        type: "message",
        id: "ua",
        parentId: "fr",
        timestamp: "2026-10-10T12:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tu",
              name: "ui_update",
              arguments: { uiId: stored.uiId, patches: [{ op: "set", path: "/items/0/title", value: "AutoScout24" }] },
            },
          ],
        },
      },
      {
        type: "message",
        id: "ur",
        parentId: "ua",
        timestamp: "2026-10-10T12:00:02.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tu",
          toolName: "ui_update",
          content: [
            { type: "text", text: JSON.stringify({ uiId: stored.uiId, state: "open", round: 1, revision: 2 }) },
          ],
        },
      },
    ];
    const [card] = rebuildSessionCards({ entries, sessionKey: stored.sessionKey, agentId: "main", deps: boot });
    expect(card).toMatchObject({ revision: 2, recipe: { name: "fanned-cards", filled: true }, spec: stored.spec });
    expect((card.data.items as Array<{ title: string }>)[0]?.title).toBe("AutoScout24");
  });

  it("is left out when its result kept no card, as any fill whose recipe is gone: no fill of the fan ever did, the card kept since the fill shipped", () => {
    expect(
      rebuildSessionCards({
        entries: fanEntries("fanned-cards", {}),
        sessionKey: stored.sessionKey,
        agentId: "main",
        deps: boot,
      }),
    ).toEqual([]);
  });
});

describe("a card call the progressive guard carried in tools_load (agents start without the card tools)", () => {
  /** `tools_load({ tools: [name], call })`, the shape the guard writes when a model calls a tool it has not loaded. */
  function carried(
    id: string,
    parentId: string | null,
    callId: string,
    tools: unknown,
    call: unknown,
  ): TranscriptEntry {
    return entry({
      id,
      parentId,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "tools_load", arguments: { tools, call } }],
      },
    });
  }

  function loadResult(id: string, parentId: string, callId: string, payload: unknown): TranscriptEntry {
    return entry({
      id,
      parentId,
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: "tools_load",
        content: [{ type: "text", text: JSON.stringify(payload) }],
      },
    });
  }

  const shown = { uiId: UI_ID, status: "waiting", actions: [], final: ["confirm", "cancel"], message: "Card shown." };

  it("rebuilds the card a carried ui_show stored, exactly as a direct call's (mai, 2026-11-09: wiped on the next read)", () => {
    seq = 0;
    const entries = [carried("a1", null, "tc1", ["ui_show"], showArgs), loadResult("r1", "a1", "tc1", shown)];

    const cards = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });

    expect(JSON.stringify(cards)).toBe(JSON.stringify([expectedShown("2026-10-07T12:00:02.000Z")]));
  });

  it("replays a carried ui_update on a carried card: the close the agent made stays made", () => {
    seq = 0;
    const entries = [
      carried("a1", null, "tc1", ["ui_show"], showArgs),
      loadResult("r1", "a1", "tc1", shown),
      carried("a2", "r1", "tc2", ["ui_update"], { uiId: UI_ID, close: true }),
      loadResult("r2", "a2", "tc2", { uiId: UI_ID, state: "closed", round: 1, revision: 2 }),
    ];

    const [card] = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps });

    expect(card).toMatchObject({ uiId: UI_ID, state: "closed", revision: 2 });
  });

  it("replays no call that did not run: one beside several names, beside a toolset, or a load with no call", () => {
    seq = 0;
    const besideMany = [
      carried("a1", null, "tc1", ["ui_show", "todo"], showArgs),
      // A result that names a card cannot make a call that never ran build one.
      loadResult("r1", "a1", "tc1", shown),
    ];
    const besideToolset = [
      entry({
        id: "a1",
        parentId: null,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc1",
              name: "tools_load",
              arguments: { tools: ["ui_show"], toolsets: ["cards"], call: showArgs },
            },
          ],
        },
      }),
      loadResult("r1", "a1", "tc1", shown),
    ];
    const plainLoad = [carried("a1", null, "tc1", ["ui_show"], undefined), loadResult("r1", "a1", "tc1", shown)];

    for (const entries of [besideMany, besideToolset, plainLoad]) {
      expect(rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps })).toEqual([]);
    }
  });

  it("leaves out a carried ui_show whose result was an error, as it does a direct one", () => {
    seq = 0;
    const entries = [
      carried("a1", null, "tc1", ["ui_show"], showArgs),
      loadResult("r1", "a1", "tc1", { error: "ui_invalid", errors: [] }),
    ];

    expect(rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps })).toEqual([]);
  });
});
