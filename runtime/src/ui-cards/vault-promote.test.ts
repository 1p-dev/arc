/**
 * The vault field on the runtime side (lane vault-field), through the real
 * pieces: the cards install over a real `:memory:` 1p.db brought up by the
 * real migrator and the `ui_instances` migration, the canon validator and the
 * `ui.cards.get`, the press acceptor, and the hardened
 * `saveUserPromptVaultCredential` writing into a real vault store and service
 * on a temp directory. The agent eligibility answers come from a real config
 * file, as they do in production.
 *
 * What is pinned: tickets reach the card's owner and nobody else, and never a
 * tool result or the stored row; staging puts nothing in the vault; only an
 * accepted final press promotes, and its text carries the native reference
 * and never the value (bytes pinned); a refused press, a dismiss, a reopen and
 * an update discard what was staged; a ticket is refused on the wrong card,
 * field or session, once used, and once expired; the vault's own rules (name
 * ownership, the kind kept) refuse through the same path and give the lock
 * back. Values are obvious placeholders; nothing here is a credential shape.
 */
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../agents/sandbox/sandboxed-agents.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { GATEWAY_CLIENT_NAMES } from "../gateway/protocol/client-info.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import type { VaultAuthorizationContext } from "../vault/types.js";
import { saveUserPromptVaultCredential, userPromptVaultSourceId } from "../vault/user-prompt-vault.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { parseUiResponseMarkers } from "./compose.js";
import {
  acceptUiResponseAtDoor,
  installUiCards,
  recordInboxCardResponse,
  type UiCardsRuntime,
  uiCardsHandlers,
} from "./index.js";
import { recipeShowArgs } from "./recipes/recipes.test-helpers.js";
import { chatRefusingSecrets } from "./secret-chats.js";
import type { CardRecord } from "./types.js";
import { type CardVaultTicketGrant, CardVaultTickets } from "./vault-tickets.js";

const SESSION = "agent:main:main";
const OTHER_SESSION = "agent:main:elsewhere";
const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 8, 9, 0, 0);
const SECRET = "not-a-real-secret-0000"; // secret-scan-ok: placeholder, never a credential
const OTHER_SECRET = "not-a-real-secret-1111"; // secret-scan-ok: placeholder, never a credential

const OWNER = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};
const READER = {
  connect: { role: "operator", scopes: ["operator.read"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};
const CLI = { connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.CLI } } };

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "store user-supplied secret material",
  operator: true,
};

const config = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
      // A jailed agent: the one strangers reach.
      { id: "front-desk", name: "Desk", sandbox: { mode: "all" } },
      { id: "helper", name: "Helper" },
    ],
  },
};

let root: string;
let vaultStore: VaultStore;
let service: VaultService;
let tickets: CardVaultTickets;
let runtime: UiCardsRuntime;
let clock: number;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "ui-cards-vault-field-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
  invalidateSandboxCache();
  vaultStore = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store: vaultStore });
  await service.initialize();

  clock = T0;
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  tickets = new CardVaultTickets({ now: () => clock });
  runtime = installUiCards({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    db,
    now: () => clock,
    vault: {
      tickets,
      ticketTtlMs: () => HOUR,
      save: saveUserPromptVaultCredential,
      service: async () => service,
      closedChat: chatRefusingSecrets,
    },
  });
});

afterEach(async () => {
  runtime.dispose();
  vaultStore.close();
  invalidateSandboxCache();
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(root, { recursive: true, force: true });
});

type Persist = { name: string; kind?: string; tags?: string[]; aliases?: string[]; title?: string; default?: boolean };

/**
 * `ui_show` with a form adapted from the fields recipe: one text field and one
 * secret field, as an agent would ask. Not skippable: skip has no secret to carry.
 */
async function showStripeCard(
  options: {
    persist?: Persist | null;
    agentId?: string;
    sessionKey?: string;
    secrets?: string[];
    requiredSecrets?: string[];
    variant?: "shortText" | "longText";
  } = {},
) {
  const persist =
    options.persist === null
      ? undefined
      : (options.persist ?? {
          name: "stripe-live",
          kind: "api-key",
          tags: ["stripe"],
          aliases: ["stripe secret key"],
          default: true,
        });
  const secrets = options.secrets ?? ["stripe_key"]; // secret-scan-ok: field ids
  const requiredSet = new Set(options.requiredSecrets ?? []);
  const uiShow = runtime.tools.uiShow({
    sessionKey: options.sessionKey ?? SESSION,
    agentId: options.agentId ?? "main",
    messageChannel: "webchat",
  });
  const secretFields = secrets.map((id, index) => {
    const label = index === 0 ? "Secret key" : `Secret ${index}`;
    return {
      id: `secret-${index}`,
      component: "VaultField",
      label,
      ...(requiredSet.has(id) ? { required: true } : {}),
      disablePasswordManager: true,
      ...(options.variant ? { variant: options.variant } : {}),
      ...(index === 0 && persist ? { persist: { ...persist, title: persist.title ?? label } } : {}),
      value: { path: `/__vault/${id}` },
    };
  });
  const out = await uiShow.execute("call-1", {
    title: "Connect Stripe",
    finalActions: ["submit"],
    data: { answers: { account: "" } },
    components: [
      {
        id: "root",
        component: "FormFlow",
        action: { event: { name: "submit" } },
        children: ["account", ...secretFields.map((field) => field.id)],
        title: "Connect Stripe",
        allowSkip: false,
      },
      { id: "account", component: "TextField", label: "Account id", value: { path: "/answers/account" } },
      ...secretFields,
    ],
  });
  const text = out.content[0]?.text ?? "{}";
  const shown = JSON.parse(text) as { uiId: string; status: string; error?: string };
  expect(shown.error, text).toBeUndefined();
  return { uiId: shown.uiId, toolText: text };
}

/** A components card: a form whose answer is `save`, and a repeatable `probe` beside it. */
async function showProbeCard() {
  const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
  const out = await uiShow.execute("call-2", {
    title: "Webhook secret",
    wait: true,
    finalActions: ["save"],
    components: [
      { id: "root", component: "Column", children: ["form", "probe"] },
      { id: "form", component: "FormFlow", action: { event: { name: "save" } }, children: ["key"] },
      { id: "key", component: "VaultField", label: "Signing secret", value: { path: "/__vault/hook_secret" } },
      { id: "probe", component: "Button", label: "Test", action: { event: { name: "probe" } } },
    ],
  });
  const text = out.content[0]?.text ?? "{}";
  const shown = JSON.parse(text) as { uiId: string; error?: string };
  expect(shown.error, text).toBeUndefined();
  return shown.uiId;
}

/** `sessionKey: null` reads the card without naming a session. */
async function getCard(uiId: string, client: unknown = OWNER, sessionKey: string | null = SESSION) {
  let payload: { card: (CardRecord & { vaultTickets?: CardVaultTicketGrant[] }) | null } | undefined;
  await uiCardsHandlers["ui.cards.get"]({
    params: { uiId, ...(sessionKey ? { sessionKey } : {}) },
    respond: ((ok: boolean, body: unknown) => {
      expect(ok).toBe(true);
      payload = body as typeof payload;
    }) as never,
    req: { type: "req", id: "get", method: "ui.cards.get" },
    client: client as never,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  return payload?.card ?? null;
}

async function ticketFor(uiId: string, name = "stripe_key"): Promise<CardVaultTicketGrant> {
  const card = await getCard(uiId);
  const grant = card?.vaultTickets?.find((entry) => entry.name === name);
  expect(grant, `a ticket for ${name}`).toBeTruthy();
  return grant!;
}

function press(uiId: string, values: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return runtime.acceptPress({
    uiResponse: {
      uiId,
      round: 1,
      revision: 1,
      action: "submit",
      values,
      idempotencyKey: `press-${Math.random()}`,
      ...overrides,
    },
    sessionKey: SESSION,
    operatorConnection: true,
    transcriptPath: null,
  });
}

async function storedStripeItem() {
  return await service.findImportedItem(operator, userPromptVaultSourceId("stripe-live"));
}

describe("the capture ticket", () => {
  it("reaches the card's owner on ui.cards.get, and never the tool result, the stored row, a list, or any other reader", async () => {
    const { uiId, toolText } = await showStripeCard();
    const card = await getCard(uiId);
    expect(card?.vaultTickets).toEqual([
      {
        name: "stripe_key",
        path: "/__vault/stripe_key",
        ticketId: expect.stringMatching(/^vt_[a-z2-7]{20}$/),
        ticket: expect.any(String),
        expiresAt: T0 + HOUR,
      },
    ]);
    const grant = card!.vaultTickets![0];
    // The same ticket for a second tab and a reload.
    expect((await getCard(uiId))?.vaultTickets).toEqual([grant]);
    // Nowhere else.
    expect(toolText).not.toContain(grant.ticketId);
    expect(JSON.stringify(runtime.store.get(uiId))).not.toContain(grant.ticketId);
    expect(runtime.store.get(uiId)).not.toHaveProperty("vaultTickets");
    let listed: unknown;
    await uiCardsHandlers["ui.cards.list"]({
      params: { sessionKey: SESSION },
      respond: ((_ok: boolean, body: unknown) => (listed = body)) as never,
      req: { type: "req", id: "list", method: "ui.cards.list" },
      client: OWNER as never,
      isWebchatConnect: () => false,
      context: {} as never,
    });
    expect(JSON.stringify(listed)).not.toContain(grant.ticketId);
    expect((await getCard(uiId, OWNER, OTHER_SESSION))?.vaultTickets).toBeUndefined();
    expect((await getCard(uiId, OWNER, null))?.vaultTickets).toBeUndefined();
    expect((await getCard(uiId, READER))?.vaultTickets).toBeUndefined();
    expect((await getCard(uiId, CLI))?.vaultTickets).toBeUndefined();
  });

  it("is not issued for a card without vault fields, or once the card is no longer open", async () => {
    const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
    const plain = JSON.parse(
      (await uiShow.execute("call-3", recipeShowArgs("yes-or-no", { title: "Send?" }))).content[0]?.text ?? "{}",
    ) as { uiId: string };
    expect((await getCard(plain.uiId))?.vaultTickets).toBeUndefined();
    const { uiId } = await showStripeCard();
    expect(await press(uiId, {}, { action: "dismiss" })).toMatchObject({ ok: true, dismissed: true });
    expect((await getCard(uiId))?.vaultTickets).toBeUndefined();
  });
});

describe("staging and promotion", () => {
  it("stages without touching the vault, and promotes only inside the accepted answer, composing the reference and never the value", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    expect(tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true })).toMatchObject({
      ok: true,
      ticketId: grant.ticketId,
    });
    expect(await storedStripeItem()).toBeUndefined();
    expect(await service.search(operator, { query: "stripe" })).toEqual([]);

    const result = await press(uiId, { "answers/account": "acct-placeholder", "__vault/stripe_key": grant.ticketId });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) {
      return;
    }
    const item = await storedStripeItem();
    expect(item).toBeTruthy();
    const ref = { source: "vault", provider: "player-one", id: item!.id };
    // The bytes the agent reads, pinned.
    expect(result.message).toBe(
      [
        "Connect Stripe: submit",
        "answers/account: acct-placeholder",
        `__vault/stripe_key: {"source":"vault","provider":"player-one","id":"${item!.id}"}`,
        "",
        `<!-- ui_response:${uiId} {"action":"submit","round":1,"revision":1,"values":{"answers/account":"acct-placeholder","__vault/stripe_key":${JSON.stringify(ref)}}} -->`,
      ].join("\n"),
    );
    expect(result.marker).toBe(result.message.split("\n").at(-1));
    for (const leak of [SECRET, grant.ticket, grant.ticketId]) {
      expect(result.message).not.toContain(leak);
    }
    expect(result).toMatchObject({ final: true, card: { state: "pending" } });

    // Saved through the hardened path with the card's own persist block, as the main agent's item.
    expect(item).toMatchObject({
      creator: { principalType: "agent", principalId: "main" },
      metadata: { kind: "api-key", title: "Secret key" },
    });
    expect(item!.metadata.tags).toEqual(expect.arrayContaining(["user-prompt", "user-supplied", "stripe"]));
    expect(item!.metadata.aliases).toEqual(expect.arrayContaining(["stripe-live", "stripe_key", "stripe secret key"]));
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("stripe-live"),
      sourceType: "user-prompt",
    });
    expect(material?.toString("utf8")).toBe(SECRET);
    // Captures stay write-only for the agent, whatever the card said.
    await expect(
      service.getItem(
        { principalType: "agent", principalId: "main", agentId: "main", consumer: "test", purpose: "read back" },
        { itemId: item!.id, mode: "read" },
      ),
    ).rejects.toThrow();
    expect(tickets.size.staged).toBe(0);
  });

  // The long vault field (VaultField variant longText) takes a key of several lines; from its ticket to the vault the
  // runtime trims and rewrites nothing, so the line breaks, a CRLF ending and the trailing break all arrive.
  it("promotes a secret of several lines from a long vault field byte for byte", async () => {
    const { uiId } = await showStripeCard({
      variant: "longText",
      persist: { name: "deploy-key", kind: "private-key" },
    });
    // A throwaway key made for this run, never stored anywhere but this test's own vault.
    const pem = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    const sent = Buffer.from(`${pem}${pem.replace(/\n/g, "\r\n")}  \t\n`, "utf8");
    const grant = await ticketFor(uiId);
    expect(tickets.stage(grant.ticket, Buffer.from(sent), { persist: true })).toMatchObject({ ok: true });
    const result = await press(uiId, { "answers/account": "acct-placeholder", "__vault/stripe_key": grant.ticketId });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(pem.split("\n")[1]);
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("deploy-key"),
      sourceType: "user-prompt",
    });
    expect(material && Buffer.compare(material, sent)).toBe(0);
    expect((await service.findImportedItem(operator, userPromptVaultSourceId("deploy-key")))?.metadata.kind).toBe(
      "private-key",
    );
  });

  it("trims a trailing line break when promoting a single-line api-key card field", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    expect(tickets.stage(grant.ticket, Buffer.from(`${SECRET}\r\n`, "utf8"), { persist: true })).toMatchObject({
      ok: true,
    });
    const result = await press(uiId, { "answers/account": "acct-placeholder", "__vault/stripe_key": grant.ticketId });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("stripe-live"),
      sourceType: "user-prompt",
    });
    expect(material?.toString("utf8")).toBe(SECRET);
  });

  it("refuses a card api-key field containing an embedded line break without leaking material", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    const bad = "synthetic-card-line-1\nsynthetic-card-line-2";
    expect(tickets.stage(grant.ticket, Buffer.from(bad, "utf8"), { persist: true })).toMatchObject({ ok: true });
    const result = await press(uiId, { "answers/account": "acct-placeholder", "__vault/stripe_key": grant.ticketId });
    expect(result).toMatchObject({
      ok: false,
      reason: "vault_refused",
      details: { path: "/values/__vault/stripe_key", vault: "invalid_material" },
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-card-line-1");
    expect(await storedStripeItem()).toBeUndefined();
  });

  it("saves an unticked capture under its own capture name, titled by the field, never as the persist name", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: false });
    const result = await press(uiId, { "__vault/stripe_key": grant.ticketId });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await storedStripeItem()).toBeUndefined();
    const found = await service.search(operator, { query: "Secret key" });
    expect(found).toHaveLength(1);
    expect(found[0]?.provenance?.sourceName).toMatch(/^capture-[0-9a-f-]{36}$/);
    expect(found[0]?.kind).toBe("secret-text");
  });

  it("refuses a press that carries the value itself, or names a field the card does not have, and stores nothing", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const raw = await press(uiId, { "__vault/stripe_key": SECRET });
    expect(raw).toMatchObject({ ok: false, reason: "invalid_values", details: { path: "/values/__vault/stripe_key" } });
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    const elsewhere = await press(uiId, { "__vault/other_key": grant.ticketId });
    expect(elsewhere).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/values/__vault/other_key" },
    });
    expect(await storedStripeItem()).toBeUndefined();
    expect(runtime.store.get(uiId)?.state).toBe("open");
  });

  it("never promotes on a repeatable action or a dismiss: they never take the lock", async () => {
    const uiId = await showProbeCard();
    const grant = await ticketFor(uiId, "hook_secret");
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: false });
    expect(await press(uiId, { "__vault/hook_secret": grant.ticketId }, { action: "probe" })).toMatchObject({
      ok: false,
      reason: "invalid_values",
    });
    expect(tickets.size.staged).toBe(0);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: false });
    expect(await press(uiId, { "__vault/hook_secret": grant.ticketId }, { action: "dismiss" })).toMatchObject({
      ok: false,
      reason: "invalid_values",
    });
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(await service.search(operator, { query: "Signing secret" })).toEqual([]);
    // Control: the answer itself promotes.
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: false });
    expect((await press(uiId, { "__vault/hook_secret": grant.ticketId }, { action: "save" })).ok).toBe(true);
    expect(await service.search(operator, { query: "Signing secret" })).toHaveLength(1);
  });
});

describe("discarding what was staged", () => {
  it("on a refused press, keeping the ticket so the person can enter it again", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    expect(await press(uiId, { "__vault/stripe_key": grant.ticketId }, { revision: 2 })).toMatchObject({
      ok: false,
      reason: "stale_revision",
    });
    expect(tickets.size).toEqual({ tickets: 1, staged: 0 });
    expect(await storedStripeItem()).toBeUndefined();
    // Enter it again: the same ticket stages and the answer promotes.
    tickets.stage(grant.ticket, Buffer.from(OTHER_SECRET), { persist: true });
    expect((await press(uiId, { "__vault/stripe_key": grant.ticketId })).ok).toBe(true);
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("stripe-live"),
      sourceType: "user-prompt",
    });
    expect(material?.toString("utf8")).toBe(OTHER_SECRET);
  });

  it("not on a refused press that carried no secret: another tab's stale press leaves this tab's staging alone", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    expect(await press(uiId, { "answers/account": "acct-placeholder" }, { revision: 2 })).toMatchObject({
      ok: false,
      reason: "stale_revision",
    });
    expect(tickets.size.staged).toBe(1);
    expect((await press(uiId, { "__vault/stripe_key": grant.ticketId })).ok).toBe(true);
  });

  it("on a press from another chat it discards nothing: the refusal is not about this card's answer", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const foreign = await runtime.acceptPress({
      uiResponse: {
        uiId,
        round: 1,
        revision: 1,
        action: "submit",
        values: { "__vault/stripe_key": grant.ticketId },
        idempotencyKey: "press-foreign",
      },
      sessionKey: OTHER_SESSION,
      operatorConnection: true,
      transcriptPath: null,
    });
    expect(foreign).toMatchObject({ ok: false, reason: "wrong_session" });
    expect(tickets.size.staged).toBe(1);
    expect(await storedStripeItem()).toBeUndefined();
  });

  it("on dismiss", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    expect(await press(uiId, {}, { action: "dismiss" })).toMatchObject({ ok: true, dismissed: true });
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });
    expect(tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
  });

  it("on an update and on a reopen, and the reopened card gets a new ticket", async () => {
    const { uiId } = await showStripeCard();
    const uiUpdate = runtime.tools.uiUpdate({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
    const first = await ticketFor(uiId);
    tickets.stage(first.ticket, Buffer.from(SECRET), { persist: true });
    await uiUpdate.execute("call-u1", {
      uiId,
      patches: [{ op: "set", path: "/title", value: "Connect Stripe (live)" }],
    });
    expect(runtime.store.get(uiId)?.revision).toBe(2);
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });

    const second = await ticketFor(uiId);
    expect(second.ticketId).not.toBe(first.ticketId);
    tickets.stage(second.ticket, Buffer.from(SECRET), { persist: true });
    expect((await press(uiId, { "__vault/stripe_key": second.ticketId }, { revision: 2 })).ok).toBe(true);
    expect(runtime.store.transition(uiId, "pending", "answered", {})?.state).toBe("answered");
    expect((await getCard(uiId))?.vaultTickets).toBeUndefined();

    await uiUpdate.execute("call-u2", { uiId, reset: true });
    expect(runtime.store.get(uiId)).toMatchObject({ state: "open", round: 2 });
    const third = await ticketFor(uiId);
    expect([first.ticketId, second.ticketId]).not.toContain(third.ticketId);
    // The old ticket is gone for good.
    expect(tickets.stage(second.ticket, Buffer.from(SECRET), { persist: true })).toMatchObject({ ok: false });
  });

  it("on the operator's reopen, and on its release when that turn is dropped", async () => {
    const { uiId } = await showStripeCard();
    const first = await ticketFor(uiId);
    tickets.stage(first.ticket, Buffer.from(SECRET), { persist: true });
    expect((await press(uiId, { "__vault/stripe_key": first.ticketId })).ok).toBe(true);
    expect(runtime.store.transition(uiId, "pending", "answered", {})?.state).toBe("answered");

    // The x: the card opens at round 2 and its owner gets a new ticket for it.
    const reopened = await press(uiId, {}, { action: "reopen", values: undefined });
    expect(reopened).toMatchObject({ ok: true, reopened: true });
    expect(runtime.store.get(uiId)).toMatchObject({ state: "open", round: 2, revision: 2 });
    const second = await ticketFor(uiId);
    expect(second.ticketId).not.toBe(first.ticketId);
    tickets.stage(second.ticket, Buffer.from(SECRET), { persist: true });
    expect(tickets.size).toEqual({ tickets: 1, staged: 1 });

    // The reopen's turn never reached the chat: the answer stands again, and
    // what was staged on the reopened round goes with it.
    if (reopened.ok) {
      reopened.release();
    }
    expect(runtime.store.get(uiId)).toMatchObject({ state: "answered", round: 1, revision: 1 });
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });
    expect(tickets.stage(second.ticket, Buffer.from(SECRET), { persist: true })).toMatchObject({ ok: false });
  });

  it("when its session is deleted", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    runtime.store.deleteBySession(SESSION);
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });
  });

  it("when a rebuild of its session no longer has the card, and not while the rebuild still has it as it was", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const card = runtime.store.get(uiId)!;
    runtime.store.replaceSession(SESSION, [card]);
    expect(tickets.size).toEqual({ tickets: 1, staged: 1 });
    expect((await ticketFor(uiId)).ticketId).toBe(grant.ticketId);
    runtime.store.replaceSession(SESSION, [{ ...card, revision: 2 }]);
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });
    runtime.store.replaceSession(SESSION, []);
    expect(runtime.store.get(uiId)).toBeNull();
  });
});

describe("the ticket's binding at the answer", () => {
  it("refuses a ticket on the wrong card, gives the lock back and stores nothing", async () => {
    const a = await showStripeCard();
    const b = await showStripeCard();
    const grantA = await ticketFor(a.uiId);
    tickets.stage(grantA.ticket, Buffer.from(SECRET), { persist: true });
    const refused = await press(b.uiId, { "__vault/stripe_key": grantA.ticketId });
    expect(refused).toMatchObject({
      ok: false,
      reason: "vault_capture",
      details: { vault: "wrong_card", path: "/values/__vault/stripe_key" },
    });
    expect(runtime.store.get(b.uiId)?.state).toBe("open");
    expect(await storedStripeItem()).toBeUndefined();
    // Control: card A's own answer still promotes with it.
    expect((await press(a.uiId, { "__vault/stripe_key": grantA.ticketId })).ok).toBe(true);
  });

  it("refuses a ticket on the wrong field", async () => {
    const { uiId } = await showStripeCard({ secrets: ["stripe_key", "stripe_webhook"] });
    const key = await ticketFor(uiId, "stripe_key");
    tickets.stage(key.ticket, Buffer.from(SECRET), { persist: true });
    const refused = await press(uiId, { "__vault/stripe_webhook": key.ticketId });
    expect(refused).toMatchObject({ ok: false, reason: "vault_capture", details: { vault: "wrong_field" } });
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(await service.search(operator, { query: "Secret" })).toEqual([]);
  });

  it("refuses a used ticket: one ticket, one vault write", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const first = await press(uiId, { "__vault/stripe_key": grant.ticketId });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    // The turn carrying it was dropped: the lock comes back, the ticket does not.
    first.release();
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(tickets.stage(grant.ticket, Buffer.from(OTHER_SECRET), { persist: true })).toMatchObject({
      ok: false,
      reason: "ticket_used",
    });
    expect(await press(uiId, { "__vault/stripe_key": grant.ticketId })).toMatchObject({
      ok: false,
      reason: "vault_capture",
      details: { vault: "ticket_used" },
    });
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("stripe-live"),
      sourceType: "user-prompt",
    });
    expect(material?.toString("utf8")).toBe(SECRET);
    // The owner's next read mints a fresh one.
    expect((await ticketFor(uiId)).ticketId).not.toBe(grant.ticketId);
  });

  it("refuses an expired ticket, and a staged value that outlived its window", async () => {
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    clock += 2 * 60 * 1000;
    expect(await press(uiId, { "__vault/stripe_key": grant.ticketId })).toMatchObject({
      ok: false,
      reason: "vault_capture",
      details: { vault: "not_staged" },
    });
    const fresh = await ticketFor(uiId);
    tickets.stage(fresh.ticket, Buffer.from(SECRET), { persist: true });
    clock += HOUR;
    expect(await press(uiId, { "__vault/stripe_key": fresh.ticketId })).toMatchObject({
      ok: false,
      reason: "vault_capture",
      details: { vault: "ticket_expired" },
    });
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(await storedStripeItem()).toBeUndefined();
  });
});

describe("the vault's own rules, through the hardened path", () => {
  it("keeps a capture write-only even when the card names a readable kind", async () => {
    const { uiId } = await showStripeCard({ persist: { name: "stripe-live", kind: "secure-note", default: true } });
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    expect((await press(uiId, { "__vault/stripe_key": grant.ticketId })).ok).toBe(true);
    const item = await storedStripeItem();
    expect(item?.metadata.kind).toBe("secure-note");
    await expect(
      service.getItem(
        { principalType: "agent", principalId: "main", agentId: "main", consumer: "test", purpose: "read back" },
        { itemId: item!.id, mode: "read" },
      ),
    ).rejects.toThrow(/captured_write_only|denied/i);
  });

  it("refuses a name another agent owns, gives the lock back and leaves that item as it was", async () => {
    await saveUserPromptVaultCredential(
      { name: "stripe-live", value: OTHER_SECRET, agentId: "worker-a", kind: "api-key" },
      { service, context: operator },
    );
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const refused = await press(uiId, { "__vault/stripe_key": grant.ticketId });
    expect(refused).toMatchObject({ ok: false, reason: "vault_refused", details: { vault: "name_owned" } });
    expect(!refused.ok && refused.message).toContain("worker-a");
    expect(runtime.store.get(uiId)?.state).toBe("open");
    const material = await service.readImportedMaterialForRecovery(operator, {
      sourceId: userPromptVaultSourceId("stripe-live"),
      sourceType: "user-prompt",
    });
    expect(material?.toString("utf8")).toBe(OTHER_SECRET);
    expect(tickets.size.staged).toBe(0);
  });

  it("keeps an item's kind: a different kind is refused, the same kind rotates the same item", async () => {
    const existing = await saveUserPromptVaultCredential(
      { name: "stripe-live", value: OTHER_SECRET, agentId: "main", kind: "password" },
      { service, context: operator },
    );
    const { uiId } = await showStripeCard();
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    expect(await press(uiId, { "__vault/stripe_key": grant.ticketId })).toMatchObject({
      ok: false,
      reason: "vault_refused",
      details: { vault: "kind_change" },
    });

    const same = await showStripeCard({ persist: { name: "stripe-live", kind: "password", default: true } });
    const sameGrant = await ticketFor(same.uiId);
    tickets.stage(sameGrant.ticket, Buffer.from(SECRET), { persist: true });
    const rotated = await press(same.uiId, { "__vault/stripe_key": sameGrant.ticketId });
    expect(rotated.ok, JSON.stringify(rotated)).toBe(true);
    expect(rotated.ok && rotated.message).toContain(`"id":"${existing.ref.id}"`);
  });
});

describe("an answer with a secret in a chat that is busy", () => {
  it("is refused before the lock, stores nothing and drops what was staged, and is taken when sent again", async () => {
    const { uiId } = await showStripeCard();
    const send = (ticketId: string, key: string, queue?: "entering") =>
      runtime.acceptPress({
        uiResponse: {
          uiId,
          round: 1,
          revision: 1,
          action: "submit",
          values: { "answers/account": "acct-placeholder", "__vault/stripe_key": ticketId },
          idempotencyKey: key,
        },
        sessionKey: SESSION,
        operatorConnection: true,
        transcriptPath: null,
        ...(queue ? { queue } : {}),
      });
    const grant = await ticketFor(uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const refused = await send(grant.ticketId, "press-1", "entering");
    expect(refused).toMatchObject({
      ok: false,
      reason: "vault_refused",
      message:
        "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored. " +
        "Enter it again and send it when nothing is running or waiting here.",
      details: { vault: "chat_busy" },
    });
    expect(JSON.stringify(refused)).not.toContain(SECRET);
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(runtime.store.lockInfo(uiId)?.pressKey ?? null).toBeNull();
    expect(await storedStripeItem()).toBeUndefined();
    expect(tickets.size.staged).toBe(0);

    const again = await ticketFor(uiId);
    tickets.stage(again.ticket, Buffer.from(SECRET), { persist: true });
    expect((await send(again.ticketId, "press-2")).ok).toBe(true);
    expect(await storedStripeItem()).toBeTruthy();
  });
});

// Operator ruling, 2026-10-20 (security review of lane card-secret-block, note 1): a card in a jailed agent's chat or a
// hosted A2A chat is worded by a stranger, or by an agent a stranger steers, and may not get the operator to save a
// secret. Both the one-line and the long vault field are VaultFields, so the rule is one for both.
describe("a chat that takes no secret", () => {
  const DESK = "agent:front-desk:main";
  const HOSTED = "agent:main:a2a:0123456789abcdef";
  const pressIn = (sessionKey: string, uiId: string, values: Record<string, unknown>) =>
    runtime.acceptPress({
      uiResponse: { uiId, round: 1, revision: 1, action: "submit", values, idempotencyKey: `press-${Math.random()}` },
      sessionKey,
      operatorConnection: true,
      transcriptPath: null,
    });

  it.each([
    ["a jailed agent's chat", DESK, "front-desk"],
    ["a hosted A2A chat", HOSTED, "main"],
  ])(
    "issues no ticket in %s and tells the view so, for the one-line and the long field alike",
    async (_name, sessionKey, agentId) => {
      for (const variant of [undefined, "longText"] as const) {
        const { uiId } = await showStripeCard({ sessionKey, agentId, ...(variant ? { variant } : {}) });
        const card = await getCard(uiId, OWNER, sessionKey);
        expect(card?.vaultTickets, variant ?? "shortText").toBeUndefined();
        expect(card, variant ?? "shortText").toMatchObject({ secretsRefused: true });
      }
      expect(chatRefusingSecrets({ sessionKey, ownerAgentId: agentId })).not.toBeNull();
    },
  );

  it("issues tickets and says nothing of the kind in the operator's own chat with an agent that is not jailed", async () => {
    const { uiId } = await showStripeCard({ sessionKey: "agent:helper:main", agentId: "helper" });
    const card = await getCard(uiId, OWNER, "agent:helper:main");
    expect(card?.vaultTickets).toHaveLength(1);
    expect(card).not.toHaveProperty("secretsRefused");
  });

  it("refuses a forged press that carries a ticket there, before the lock, and stores nothing", async () => {
    const { uiId } = await showStripeCard({ sessionKey: DESK, agentId: "front-desk" });
    // Another card's real ticket, staged with a value: the only kind a forger could hold.
    const elsewhere = await showStripeCard();
    const grant = await ticketFor(elsewhere.uiId);
    tickets.stage(grant.ticket, Buffer.from(SECRET), { persist: true });
    const refused = await pressIn(DESK, uiId, { "answers/account": "acct", "__vault/stripe_key": grant.ticketId });
    expect(refused).toMatchObject({ ok: false, reason: "vault_refused", details: { vault: "secrets_refused" } });
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(await storedStripeItem()).toBeUndefined();
  });

  it("refuses a ticket issued before the agent was jailed: the chat decides at the answer, not only at the read", async () => {
    const chat = "agent:helper:main";
    const { uiId } = await showStripeCard({ sessionKey: chat, agentId: "helper" });
    const grant = (await getCard(uiId, OWNER, chat))?.vaultTickets?.[0];
    expect(grant).toBeTruthy();
    tickets.stage(grant!.ticket, Buffer.from(SECRET), { persist: true });
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH!,
      JSON.stringify({
        agents: {
          list: config.agents.list.map((agent) =>
            agent.id === "helper" ? { ...agent, sandbox: { mode: "all" } } : agent,
          ),
        },
      }),
    );
    invalidateSandboxCache();
    const refused = await pressIn(chat, uiId, { "answers/account": "acct", "__vault/stripe_key": grant!.ticketId });
    expect(refused).toMatchObject({ ok: false, reason: "vault_refused", details: { vault: "secrets_refused" } });
    expect(await storedStripeItem()).toBeUndefined();
    expect(tickets.size.staged).toBe(0);
  });

  it("still takes the card's answer without the secret when the field is optional", async () => {
    const { uiId } = await showStripeCard({ sessionKey: DESK, agentId: "front-desk" });
    const answered = await pressIn(DESK, uiId, { "answers/account": "acct" });
    expect(answered.ok, JSON.stringify(answered)).toBe(true);
    expect(answered.ok && answered.message).not.toContain("__vault");
  });
});

describe("the door", () => {
  it("is what acceptUiResponseAtDoor runs: a refused secret press is answered by name", async () => {
    const { uiId } = await showStripeCard();
    const refused = await acceptUiResponseAtDoor({
      uiResponse: {
        uiId,
        round: 1,
        revision: 1,
        action: "submit",
        values: { "__vault/stripe_key": "vt_aaaaaaaaaaaaaaaaaaaa" },
      },
      sessionKey: SESSION,
      client: OWNER as never,
      idempotencyKey: "press-door",
    });
    expect(refused).toMatchObject({ ok: false, reason: "vault_capture", details: { vault: "ticket_invalid" } });
    expect(runtime.store.get(uiId)?.state).toBe("open");
  });

  it("refuses a submit without a required VaultField, discards partial staged secrets, and accepts once the required secret is provided", async () => {
    const { uiId } = await showStripeCard({
      secrets: ["stripe_key", "webhook_secret"],
      requiredSecrets: ["webhook_secret"],
    });

    // Empty submit with no vault tickets at all does not count as an answer
    const emptyRefused = await press(uiId, { "answers/account": "acct_1" });
    expect(emptyRefused).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { uiId, path: "/values/__vault/webhook_secret" },
    });
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(await storedStripeItem()).toBeUndefined();

    // Staging only the optional secret and omitting the required secret is refused and discards staged material
    const optionalGrant = await ticketFor(uiId, "stripe_key");
    tickets.stage(optionalGrant.ticket, Buffer.from(SECRET), { persist: true });
    const partialRefused = await press(uiId, {
      "answers/account": "acct_1",
      "__vault/stripe_key": optionalGrant.ticketId,
    });
    expect(partialRefused).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { uiId, path: "/values/__vault/webhook_secret" },
    });
    expect(JSON.stringify(partialRefused)).not.toContain(SECRET);
    expect(runtime.store.get(uiId)?.state).toBe("open");
    expect(tickets.size.staged).toBe(0);
    expect(await storedStripeItem()).toBeUndefined();

    // Staging the required secret and submitting succeeds without exposing the secret value
    const requiredGrant = await ticketFor(uiId, "webhook_secret");
    tickets.stage(requiredGrant.ticket, Buffer.from(OTHER_SECRET), { persist: false });
    const accepted = await press(uiId, {
      "answers/account": "acct_1",
      "__vault/webhook_secret": requiredGrant.ticketId,
    });
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    if (accepted.ok) {
      expect(accepted.message).not.toContain(OTHER_SECRET);
      expect(accepted.message).toContain("__vault/webhook_secret");
    }
  });

  it("never lets recordInboxCardResponse mark a FormFlow, VaultField, checklist, or optional-input card answered with empty values", async () => {
    const { uiId } = await showStripeCard({ requiredSecrets: ["stripe_key"] });
    expect(recordInboxCardResponse({ uiId, action: "submit", requestId: "op_test_secret_form" })).toBe(false);
    expect(runtime.store.get(uiId)?.state).toBe("open");

    const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });

    // Multi-select ChoiceCards + Button (checklist recipe shape) must not be marked answered with empty values
    const checklist = JSON.parse(
      (
        await uiShow.execute("call-checklist", {
          title: "Site move",
          finalActions: ["submit"],
          data: {
            steps: [
              { value: "1", title: "Read the old site" },
              { value: "2", title: "Copy photos" },
            ],
            done: [],
          },
          components: [
            { id: "root", component: "Column", children: ["steps", "submit"] },
            {
              id: "steps",
              component: "ChoiceCards",
              options: { path: "/steps" },
              value: { path: "/done" },
              variant: "multipleSelection",
            },
            { id: "submit", component: "Button", label: "Done", action: { event: { name: "submit" } } },
          ],
        })
      ).content[0]?.text ?? "{}",
    ) as { uiId: string };
    expect(recordInboxCardResponse({ uiId: checklist.uiId, action: "submit", requestId: "op_test_checklist" })).toBe(
      false,
    );
    expect(runtime.store.get(checklist.uiId)?.state).toBe("open");

    // Optional TextField + Button (yes-or-no with editable preview) must not be marked answered with empty values
    const optionalInput = JSON.parse(
      (
        await uiShow.execute("call-opt-input", {
          title: "Send newsletter?",
          finalActions: ["confirm", "cancel"],
          data: { message: "Draft" },
          components: [
            { id: "root", component: "Column", children: ["msg", "actions"] },
            { id: "msg", component: "TextField", label: "Preview", value: { path: "/message" } },
            { id: "actions", component: "Row", children: ["cancel", "confirm"] },
            { id: "cancel", component: "Button", label: "Not yet", action: { event: { name: "cancel" } } },
            { id: "confirm", component: "Button", label: "Send", action: { event: { name: "confirm" } } },
          ],
        })
      ).content[0]?.text ?? "{}",
    ) as { uiId: string };
    expect(
      recordInboxCardResponse({ uiId: optionalInput.uiId, action: "confirm", requestId: "op_test_opt_input" }),
    ).toBe(false);
    expect(runtime.store.get(optionalInput.uiId)?.state).toBe("open");

    // Plain button-only choice cards still transition cleanly through recordInboxCardResponse
    const shown = JSON.parse(
      (
        await uiShow.execute("call-plain", {
          title: "Approve deploy?",
          finalActions: ["approve"],
          components: [
            { id: "root", component: "Column", children: ["ok"] },
            { id: "ok", component: "Button", label: "Approve", action: { event: { name: "approve" } } },
          ],
        })
      ).content[0]?.text ?? "{}",
    ) as { uiId: string };
    expect(recordInboxCardResponse({ uiId: shown.uiId, action: "approve", requestId: "op_test_plain_choice" })).toBe(
      true,
    );
    expect(runtime.store.get(shown.uiId)?.state).toBe("answered");
  });

  it("shapes choice values to their seeded form when a FormFlow also promotes a vault field", async () => {
    const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
    const shown = JSON.parse(
      (
        await uiShow.execute("call-choice-vault", {
          title: "Deploy site",
          finalActions: ["submit"],
          data: { style: [] },
          components: [
            { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["style", "secret"] },
            {
              id: "style",
              component: "ChoiceCards",
              variant: "mutuallyExclusive",
              value: { path: "/style" },
              options: [
                { value: "minimal", title: "Minimal" },
                { value: "editorial", title: "Editorial" },
              ],
            },
            { id: "secret", component: "VaultField", label: "Deploy token", value: { path: "/__vault/deploy_token" } },
          ],
        })
      ).content[0]?.text ?? "{}",
    ) as { uiId: string; error?: string };
    expect(shown.error).toBeUndefined();
    const grant = await ticketFor(shown.uiId, "deploy_token");
    expect(tickets.stage(grant.ticket, Buffer.from(SECRET, "utf8"), { persist: false })).toMatchObject({ ok: true });
    const result = await press(shown.uiId, { style: "editorial", "__vault/deploy_token": grant.ticketId });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) {
      return;
    }
    const marker = parseUiResponseMarkers(result.marker)[0]?.body;
    expect(marker?.values.style).toEqual(["editorial"]);
    expect(marker?.values["__vault/deploy_token"]).toMatchObject({ source: "vault", provider: "player-one" });
    expect(result.message).not.toContain(SECRET);
  });
});
