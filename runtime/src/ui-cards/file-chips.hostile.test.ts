/**
 * A list of files against hostile paths and presses ("Attack what you build", AGENTS.md): a path a list of files
 * offers is held at `ui_show` and `ui_update` by the rule a workspace picture's path is held to, through the real
 * builder and update plan; and the door takes a kept list only of the offered paths, so a press can never add one.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiResponseAcceptor, type UiResponseAcceptor } from "./accept.js";
import { createCardBuilder, planCardUpdate } from "./build.js";
import { checkFilePath } from "./file-chips-check.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";
const FILES = [
  { value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" },
  { value: "outbox/notes.txt", label: "notes.txt", description: "2 KB" },
];
const PATHS = FILES.map((file) => file.value);

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: "player-one-chat@1",
});

/** `ui_show`'s arguments for a list of files bound to the data, with a send. */
function showArgs(files: unknown[], kept: unknown[] = files.map((file) => (file as { value: unknown }).value)) {
  return {
    title: "Email to Sam",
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
    data: { attachments: { offered: files, kept } },
  };
}

function show(files: unknown[]) {
  return builder.build(showArgs(files), { sessionKey: SESSION }, { uiId: UI_ID, at: "t0" });
}

/** A file whose path is `path`, named as the canon asks: the last part of its path. */
function file(path: string) {
  return { value: path, label: path.split("/").at(-1) || "x" };
}

/** Each hostile path and the words of its refusal. */
const HOSTILE: Array<[string, string, RegExp]> = [
  ["an absolute path", "/etc/passwd", /relative to the workspace/],
  ["a home path", "~/notes.txt", /relative to the workspace/],
  ["a step out", "../secrets.txt", /step out/],
  ["a step out midway", "outbox/../../secrets.txt", /step out/],
  ["a step that stays", "./outbox/q3.pdf", /as the workspace tools write it/],
  ["a percent-encoded step out", "%2e%2e/secrets.txt", /%-encoded/],
  ["a double-encoded step out", "%252e%252e/secrets.txt", /%-encoded/],
  ["an encoded slash", "outbox%2fq3.pdf", /%-encoded/],
  ["a backslash", "outbox\\..\\secrets.txt", /backslash/],
  ["an empty segment", "outbox//q3.pdf", /empty segment/],
  ["an address", "https://example.com/q3.pdf", /not an address/],
  ["a file address", "file:///etc/passwd", /not an address/],
  ["an environment file", ".env", /hidden file/],
  ["an environment file in a folder", "app/.env.production", /hidden file/],
  ["a Git folder", ".git/config", /hidden file/],
  ["SSH keys", "home/.ssh/id_ed25519", /hidden file/],
  ["an npm token file", ".npmrc", /hidden file/],
  ["the auth profile store", "agents/main/agent/auth-profiles.json", /credential or key store/],
  ["the paired device store", "devices/paired.json", /credential or key store/],
  ["the device identity", "identity/device.json", /credential or key store/],
  ["the node pairings", "nodes/paired.json", /credential or key store/],
  ["a private key", "keys/server.pem", /credential or key store/],
  ["a bare SSH key", "backup/id_rsa", /credential or key store/],
  ["a credentials folder", "credentials/whatsapp/creds.json", /credential or key store/],
  ["a zero-width character", "outbox/q3​.pdf", /hidden character/],
  ["a direction override", "outbox/q3‮fdp.exe", /hidden character/],
  ["a direction isolate", "outbox/q3⁧fdp.exe", /hidden character/],
  ["a control character", "outbox/q3\u0000.pdf", /hidden character/],
  ["a name in decomposed form", "outbox/café.pdf", /composed form/],
  ["a surrounding space", " outbox/q3.pdf", /as the workspace tools write it/],
  ["an empty path", "", /needs a path/],
  ["an over-long path", `${"a/".repeat(300)}q3.pdf`, /limit is 512/],
];

describe("a list of files offers only safe workspace paths", () => {
  it("passes the plain paths a workspace tool writes, with a non-ASCII name in composed form", () => {
    for (const path of ["q3.pdf", "outbox/q3.pdf", "outbox/Café menu.pdf", "reports/2026/Q3 report (final).docx"]) {
      expect(checkFilePath(path), path).toEqual({ ok: true, path });
    }
    expect(show(FILES.map((item) => file(item.value))).ok).toBe(true);
  });

  it.each(HOSTILE)("refuses %s at ui_show, at its pointer", (_what, path, message) => {
    expect(checkFilePath(path)).toMatchObject({ ok: false, message: expect.stringMatching(message) });
    const result = show([file("outbox/q3.pdf"), file(path)]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => error.path.startsWith("/data/attachments/offered/1"))).toBe(true);
    }
  });

  it("refuses a hostile path written in the card, not only one bound to the data", () => {
    const args = showArgs([]);
    const picker = args.components[1] as Record<string, unknown>;
    picker.options = [file("outbox/q3.pdf"), file("../secrets.txt")];
    const result = builder.build(
      { ...args, data: { attachments: { kept: ["outbox/q3.pdf", "../secrets.txt"] } } },
      { sessionKey: SESSION },
      { uiId: UI_ID, at: "t0" },
    );
    expect(result).toMatchObject({ ok: false, errors: [{ path: "/components/1/options/1/value" }] });
  });

  it("refuses a hostile path offered by ui_update, locating it in the update's own patches", () => {
    const shown = show(FILES);
    expect(shown.ok).toBe(true);
    if (!shown.ok) {
      return;
    }
    const plan = planCardUpdate(
      shown.record,
      {
        patches: [
          { op: "set", path: "/attachments/offered/2", value: file("../../state/devices/paired.json") },
          { op: "set", path: "/attachments/kept/2", value: "../../state/devices/paired.json" },
        ],
      },
      { limits: LIMITS },
    );
    expect(plan).toMatchObject({ ok: false });
    // Another file the person asked for is offered the same way, and passes.
    const added = planCardUpdate(
      shown.record,
      {
        patches: [
          { op: "set", path: "/attachments/offered/2", value: file("outbox/budget.xlsx") },
          { op: "set", path: "/attachments/kept/2", value: "outbox/budget.xlsx" },
        ],
      },
      { limits: LIMITS },
    );
    expect(added).toMatchObject({ ok: true });
  });
});

describe("once shown, a list of files' kept list is the person's", () => {
  /** The card as shown, or as answered with `kept`, offering FILES at /attachments. */
  function card(kept?: string[]): CardRecord {
    const shown = show(FILES);
    if (!shown.ok) {
      throw new Error(JSON.stringify(shown.errors));
    }
    return kept
      ? {
          ...shown.record,
          state: "answered",
          data: { ...shown.record.data, attachments: { offered: FILES, kept } },
        }
      : shown.record;
  }
  const update = (record: CardRecord, patches: unknown[]) => planCardUpdate(record, { patches }, { limits: LIMITS });

  it("lets an update elsewhere on the card leave the kept list as it is", () => {
    expect(update(card(), [{ op: "set", path: "/note", value: "Sent from the shared inbox" }])).toMatchObject({
      ok: true,
    });
  });

  it("refuses to keep again a file the person took off", () => {
    const answered = card([PATHS[0]]);
    expect(update(answered, [{ op: "set", path: "/attachments/kept", value: PATHS }])).toMatchObject({
      ok: false,
      errors: [{ message: expect.stringContaining("answered") }],
    });
  });

  it("refuses to take off a file the person kept", () => {
    expect(update(card(), [{ op: "set", path: "/attachments/kept", value: [PATHS[0]] }])).toMatchObject({ ok: false });
  });

  it("refuses a newly offered file left out of the kept list, which the person would never have seen", () => {
    expect(
      update(card(), [{ op: "set", path: "/attachments/offered/2", value: file("outbox/contract.pdf") }]),
    ).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("newly offered") }] });
  });

  it("takes a newly offered file kept on an open card", () => {
    expect(
      update(card(), [
        { op: "set", path: "/attachments/offered/2", value: file("outbox/budget.xlsx") },
        { op: "set", path: "/attachments/kept/2", value: "outbox/budget.xlsx" },
      ]),
    ).toMatchObject({ ok: true });
  });

  it("refuses to take a file back within a round, so a file the person took off can never come back kept", () => {
    // The reviewer's two steps: take the file back, then offer it again, kept. The first is refused.
    const takeBack = [
      { op: "set", path: "/attachments/offered", value: [FILES[0]] },
      { op: "set", path: "/attachments/kept", value: [PATHS[0]] },
    ];
    expect(update(card(), takeBack)).toMatchObject({
      ok: false,
      errors: [{ message: expect.stringContaining("stays offered") }],
    });
  });

  it("refuses any change to a list of files on an answered card, even a file offered kept", () => {
    const answered = card([PATHS[0]]);
    expect(
      update(answered, [
        { op: "set", path: "/attachments/offered/2", value: file("outbox/budget.xlsx") },
        { op: "set", path: "/attachments/kept/1", value: "outbox/budget.xlsx" },
      ]),
    ).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("answered") }] });
    // An update elsewhere on the answered card is its own business.
    expect(update(answered, [{ op: "set", path: "/note", value: "Sent" }])).toMatchObject({ ok: true });
  });
});

describe("a press on a list of files", () => {
  let store: UiInstancesStore;
  let accept: UiResponseAcceptor;
  let record: CardRecord;

  beforeEach(() => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now: () => 0 });
    accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
    const shown = show(FILES);
    if (!shown.ok) {
      throw new Error(JSON.stringify(shown.errors));
    }
    record = shown.record;
    store.create(record);
  });

  const press = (kept: unknown) => ({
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

  it.each([
    ["a path never offered", [PATHS[0], "outbox/other.pdf"]],
    ["a hostile path", [PATHS[0], "../../state/devices/paired.json"]],
    ["an offered path spelt another way", ["./outbox/q3.pdf"]],
  ])("refuses a kept list naming %s, so a press can never add a file", (_what, kept) => {
    const result = accept(press(kept));
    expect(result).toMatchObject({ ok: false, reason: "invalid_values" });
    expect(store.get(UI_ID)?.state).toBe("open");
  });

  it.each([
    ["a path kept twice", [PATHS[0], PATHS[0]]],
    ["a number that names no path", [PATHS[0], 7]],
    ["a list of lists", [[PATHS[0]]]],
  ])("refuses a kept list holding %s: the kept list is offered paths, each once", (_what, kept) => {
    expect(accept(press(kept))).toMatchObject({ ok: false, reason: "invalid_values" });
  });

  it("takes a kept list of the offered paths, every one or none", () => {
    expect(accept(press([PATHS[1]]))).toMatchObject({ ok: true });
  });
});
