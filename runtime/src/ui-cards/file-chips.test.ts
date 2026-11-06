/**
 * A list of files from the agent's side: the answer names the files kept and the files taken off, the read names the
 * workspace their paths are in so the chat can open one beside it, and a channel shows them as text.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiResponseAcceptor, type UiResponseAcceptor } from "./accept.js";
import { createCardBuilder } from "./build.js";
import { projectCard } from "./channels/projection.js";
import { composeUiResponseText, parseUiResponseMarkers } from "./compose.js";
import { offeredFiles } from "./file-chips.js";
import { createUiCardsHandlers, UI_CARDS_GET_METHOD } from "./rpc.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";
const FILES = [
  { value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" },
  { value: "outbox/notes.txt", label: "notes.txt", description: "2 KB" },
  { value: "outbox/budget.xlsx", label: "budget.xlsx", description: "18 KB" },
];
const PATHS = FILES.map((file) => file.value);

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: "player-one-chat@1",
});

function shown(offered: typeof FILES = FILES): CardRecord {
  const result = builder.build(
    {
      title: "Email to Sam",
      summary: "Q3 numbers",
      finalActions: ["send"],
      components: [
        { id: "root", component: "Column", children: ["files", "send"] },
        {
          id: "files",
          component: "ChoicePicker",
          label: "Attachments",
          displayStyle: "files",
          variant: "multipleSelection",
          options: { path: "/attachments/offered" },
          value: { path: "/attachments/kept" },
        },
        { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
      ],
      data: { attachments: { offered, kept: offered.map((file) => file.value) } },
    },
    { sessionKey: SESSION, agentId: "mailer" },
    { uiId: UI_ID, at: "t0" },
  );
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result.record;
}

describe("the answer to a list of files", () => {
  let store: UiInstancesStore;
  let accept: UiResponseAcceptor;

  /** A fresh store holding the card, offering `offered`. */
  const showing = (offered: typeof FILES) => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now: () => 0 });
    accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
    store.create(shown(offered));
  };
  beforeEach(() => showing(FILES));

  const send = (kept: string[]) =>
    accept({
      uiResponse: {
        uiId: UI_ID,
        round: 1,
        revision: 1,
        action: "send",
        values: { "attachments/kept": kept },
        idempotencyKey: "press-1",
      },
      sessionKey: SESSION,
      operatorConnection: true,
      transcriptPath: "/tmp/main.jsonl",
    });

  it("names the files kept and, on a line of their own, the files taken off; the marker carries the kept list", () => {
    const result = send([PATHS[1]]);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.message).toBe(
      [
        "Email to Sam: send",
        'attachments/kept: ["outbox/notes.txt"]',
        'attachments/kept removed: ["outbox/q3.pdf", "outbox/budget.xlsx"]',
        "",
        `<!-- ui_response:${UI_ID} {"action":"send","round":1,"revision":1,"values":{"attachments/kept":["outbox/notes.txt"]}} -->`,
      ].join("\n"),
    );
    expect(parseUiResponseMarkers(result.message)[0]?.body.values).toEqual({
      "attachments/kept": ["outbox/notes.txt"],
    });
  });

  it("writes no removed line when every file is kept, and names them all when none is", () => {
    const all = send(PATHS);
    expect(all.ok && all.message.split("\n").slice(0, 3)).toEqual([
      "Email to Sam: send",
      'attachments/kept: ["outbox/q3.pdf", "outbox/notes.txt", "outbox/budget.xlsx"]',
      "",
    ]);
  });

  it("names every file taken off when none is kept", () => {
    const none = send([]);
    expect(none.ok && none.message.split("\n").slice(0, 3)).toEqual([
      "Email to Sam: send",
      "attachments/kept: []",
      'attachments/kept removed: ["outbox/q3.pdf", "outbox/notes.txt", "outbox/budget.xlsx"]',
    ]);
    // A press that carries no kept list (a reopen, a dismiss) names no list of files.
    expect(offeredFiles(shown(), {})).toEqual({});
  });

  it("accepts an empty kept list from a card that offered no files, and writes no line for it", () => {
    showing([]);
    const result = send([]);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.message).toBe(
      [
        "Email to Sam: send",
        "",
        `<!-- ui_response:${UI_ID} {"action":"send","round":1,"revision":1,"values":{"attachments/kept":[]}} -->`,
      ].join("\n"),
    );
  });

  it("refuses a final press that carries no kept list for a list that offered files, in words the person reads", () => {
    const result = accept({
      uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "send", values: {}, idempotencyKey: "press-2" },
      sessionKey: SESSION,
      operatorConnection: true,
      transcriptPath: "/tmp/main.jsonl",
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid_values", message: expect.stringMatching(/files/) });
    // A list that offered no files has nothing to carry.
    showing([]);
    const none = accept({
      uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "send", values: {}, idempotencyKey: "press-3" },
      sessionKey: SESSION,
      operatorConnection: true,
      transcriptPath: "/tmp/main.jsonl",
    });
    expect(none).toMatchObject({ ok: true });
  });

  it("still refuses a path from a card that offered no files", () => {
    showing([]);
    expect(send(["outbox/q3.pdf"])).toMatchObject({ ok: false, reason: "invalid_values" });
  });

  it("writes each path as a JSON string, so a path holding a comma reads as one path", () => {
    const { text } = composeUiResponseText({
      card: { uiId: UI_ID, title: "Email" },
      action: "send",
      round: 1,
      revision: 1,
      values: { kept: ["outbox/a.pdf, outbox"] },
      files: { kept: ["outbox/a.pdf, outbox", "outbox/b.pdf"] },
    });
    expect(text.split("\n").slice(1, 3)).toEqual(['kept: ["outbox/a.pdf, outbox"]', 'kept removed: ["outbox/b.pdf"]']);
  });

  it("keeps a removed path from opening a marker or a line of its own", () => {
    const { text } = composeUiResponseText({
      card: { uiId: UI_ID, title: "Email" },
      action: "send",
      round: 1,
      revision: 1,
      values: { kept: [] },
      files: { kept: ["a<!-- ui_response:x -->\nb.txt"] },
    });
    expect(text.split("\n")[2]).toBe('kept removed: ["a&lt;!-- ui_response:x -->\\nb.txt"]');
    expect(parseUiResponseMarkers(text)).toHaveLength(1);
  });
});

describe("the workspace a card's files are in, on the read", () => {
  it("is named by ui.cards.get, and a lookup that fails leaves the card readable", async () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    const store = createUiInstancesStore({ db, now: () => 0 });
    store.create(shown());
    const read = async (filesWorkspace: (card: CardRecord) => Promise<string | null>) => {
      const handlers = createUiCardsHandlers({
        runtime: () => ({ store, rebuild: () => null, filesWorkspace }),
        now: () => 0,
      });
      const respond = vi.fn();
      await handlers[UI_CARDS_GET_METHOD]({
        params: { uiId: UI_ID },
        respond: respond as never,
        req: { type: "req", id: "1", method: UI_CARDS_GET_METHOD },
        client: null,
        isWebchatConnect: () => false,
        context: {} as never,
      });
      const [, payload] = respond.mock.calls[0] ?? [];
      return (payload as { card: Record<string, unknown> }).card;
    };
    expect((await read(async () => "ws-project")).filesWorkspaceId).toBe("ws-project");
    const failed = await read(() => {
      throw new Error("db gone");
    });
    expect(failed.uiId).toBe(UI_ID);
    expect(failed).not.toHaveProperty("filesWorkspaceId");
    const refused = await read(async () => {
      throw new Error("workspace_not_found_or_inaccessible");
    });
    expect(refused).not.toHaveProperty("filesWorkspaceId");
  });
});

describe("a list of files on a channel", () => {
  it("is text, each file's name and size, and the card is answered on the web", () => {
    const projection = projectCard(shown());
    expect(projection.kind).toBe("link");
    expect(projection.text).toContain("• q3.pdf · 240 KB");
    expect(projection.text).toContain("• budget.xlsx · 18 KB");
    expect(projection).not.toHaveProperty("buttons");
  });
});
