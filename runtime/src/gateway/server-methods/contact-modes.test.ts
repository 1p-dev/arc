import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContact } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import {
  CONTACTS_MODES_CHANGED_EVENT,
  emitContactModesChanged,
  stopContactModeExpiryScheduler,
} from "../../notifications/index.js";
import { clearNotificationChannelsForTests } from "../../notifications/registry.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { eventProjectScopeOf } from "../event-project-scope.js";
import { projectScopeOf } from "../method-project-scope.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForMethod, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, type GatewayClientId } from "../protocol/client-info.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GATEWAY_EVENTS, listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";
import { wireContactModesChangedEvents } from "../server/contact-modes-events.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { contactModesHandlers } from "./contact-modes.js";

type RpcCallResult = {
  ok: boolean;
  payload: Record<string, unknown>;
  error?: { code: string; message: string; details?: unknown };
};

async function invoke(
  method: keyof typeof contactModesHandlers,
  params: Record<string, unknown> = {},
  client: GatewayWsClient | null = null,
): Promise<RpcCallResult> {
  let result: RpcCallResult | undefined;
  const handler = contactModesHandlers[method];
  await handler({
    req: { type: "req", id: "req-1", method, params },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: (payload ?? {}) as Record<string, unknown>,
        error: error as RpcCallResult["error"],
      };
    },
    context: {} as never,
  });
  return result!;
}

function makeWsClient(scopes: string[], clientId: GatewayClientId = GATEWAY_CLIENT_IDS.WEBCHAT_UI) {
  const frames: Array<{ event?: string; payload?: unknown }> = [];
  const client: GatewayWsClient = {
    socket: {
      bufferedAmount: 0,
      send: (raw: string) => {
        frames.push(JSON.parse(raw) as { event?: string; payload?: unknown });
      },
      close: () => {},
    } as unknown as GatewayWsClient["socket"],
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: clientId, version: "1.0.0", platform: "web", mode: "ui" },
      role: "operator",
      scopes,
    },
    connId: `conn-${scopes.join(",")}`,
    presenceKey: undefined,
  };
  return { client, frames };
}

describe("contacts.modes.* gateway RPCs and contacts.modes.changed event (N-06)", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-modes-rpc-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevHome = process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_HOME = tmpDir;
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    clearNotificationChannelsForTests();
    stopContactModeExpiryScheduler();
  });

  afterEach(() => {
    stopContactModeExpiryScheduler();
    clearNotificationChannelsForTests();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevHome === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers all seven RPCs under WRITE_SCOPE, advertises them, and sets instance project scope", () => {
    const methods = [
      "contacts.modes.list",
      "contacts.modes.get",
      "contacts.modes.create",
      "contacts.modes.update",
      "contacts.modes.delete",
      "contacts.modes.switch",
      "contacts.modes.end",
    ] as const;

    const advertised = new Set(listGatewayMethods());
    for (const method of methods) {
      expect(coreGatewayHandlers[method], method).toBeDefined();
      expect(advertised.has(method), `${method} advertised`).toBe(true);
      expect(authorizeOperatorScopesForMethod(method, [READ_SCOPE]).allowed, `${method} rejects read`).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, [WRITE_SCOPE]).allowed, `${method} allows write`).toBe(true);
      expect(projectScopeOf(method), `${method} project scope`).toEqual({ scope: "instance" });
    }

    expect(GATEWAY_EVENTS).toContain(CONTACTS_MODES_CHANGED_EVENT);
    expect(eventProjectScopeOf(CONTACTS_MODES_CHANGED_EVENT)).toBe("instance");
  });

  it("supports full CRUD, switch, override, end, warnings, and refusals through the RPC handlers", async () => {
    const operator = ensureOperatorCard();
    // The owner's own page: the writes on the operator card ask the owner flag.
    const owner = makeWsClient([ADMIN_SCOPE, WRITE_SCOPE]).client;

    const listed = await invoke("contacts.modes.list", {}, owner);
    expect(listed.ok).toBe(true);
    expect(listed.payload.contactId).toBe(operator.id);
    expect((listed.payload.modes as Array<{ id: string }>).map((m) => m.id)).toEqual([
      "current",
      "work",
      "home",
      "travelling",
      "away",
      "sleep",
    ]);

    const gotDefault = await invoke("contacts.modes.get", {}, owner);
    expect(gotDefault.ok).toBe(true);
    expect((gotDefault.payload.mode as { id: string }).id).toBe("current");

    const gotMissing = await invoke("contacts.modes.get", { modeId: "does-not-exist" }, owner);
    expect(gotMissing.ok).toBe(false);
    expect(gotMissing.payload.error).toBe("mode_not_found");

    const created = await invoke(
      "contacts.modes.create",
      {
        name: "Weekend",
        routing: {
          urgent: { channels: [], strategy: "all-at-once" },
          normal: { channels: [], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "Only truly urgent items.",
      },
      owner,
    );
    expect(created.ok).toBe(true);
    const createdMode = created.payload.mode as { id: string; name: string };
    expect(createdMode.name).toBe("Weekend");
    expect((created.payload.warnings as Array<{ code: string }>)[0]?.code).toBe("urgent_goes_nowhere");

    const badRef = await invoke(
      "contacts.modes.create",
      {
        name: "Invalid",
        routing: {
          urgent: { channels: ["ROW:bad"], strategy: "all-at-once" },
          normal: { channels: [], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
      },
      owner,
    );
    expect(badRef.ok).toBe(false);
    expect(badRef.payload.error).toBe("invalid_mode_channel_ref");

    const updated = await invoke("contacts.modes.update", { modeId: createdMode.id, name: "Weekend Quiet" }, owner);
    expect(updated.ok).toBe(true);
    expect((updated.payload.mode as { name: string }).name).toBe("Weekend Quiet");

    const switched = await invoke(
      "contacts.modes.switch",
      {
        modeId: createdMode.id,
        endsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        // Wire setBy is ignored; handler derives actor from the authenticated caller (P3-3).
        setBy: { kind: "system", id: "migration", label: "Spoofed" },
      },
      owner,
    );
    expect(switched.ok).toBe(true);
    const activeAfterSwitch = switched.payload.active as { modeId: string; setBy: { kind: string; label?: string } };
    expect(activeAfterSwitch.modeId).toBe(createdMode.id);
    expect(activeAfterSwitch.setBy).toEqual({ kind: "operator", label: "You" });
    expect((switched.payload.previous as { modeId: string }).modeId).toBe("current");

    const deleteActive = await invoke("contacts.modes.delete", { modeId: createdMode.id }, owner);
    expect(deleteActive.ok).toBe(false);
    expect(deleteActive.payload.error).toBe("mode_is_active");

    const apiKeyClient = {
      ...makeWsClient([WRITE_SCOPE]).client,
      internal: {
        apiKeyCaller: {
          keyId: "ak_test",
          contactId: "contact_harness_1",
          displayName: "Codex Harness",
          scopes: [],
          allowedMethods: new Set(["contacts.modes.end"]),
        },
      },
    } as GatewayWsClient;
    // An API key without owner authority is refused on every contact's modes.
    const supplier = createContact({ displayName: "Supplier", kind: "customer" });
    const supplierRouting = {
      urgent: { channels: ["*"], strategy: "best-one" },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    };
    const supplierModeIds: string[] = [];
    for (const name of ["Away", "Out"]) {
      const made = await invoke(
        "contacts.modes.create",
        { contactId: supplier.id, name, routing: supplierRouting },
        owner,
      );
      expect(made.ok, JSON.stringify(made.payload)).toBe(true);
      supplierModeIds.push((made.payload.mode as { id: string }).id);
    }
    const [awayId, outId] = supplierModeIds;
    expect((await invoke("contacts.modes.switch", { contactId: supplier.id, modeId: awayId }, owner)).ok).toBe(true);
    const supplierSwitched = await invoke(
      "contacts.modes.switch",
      { contactId: supplier.id, modeId: outId, endsAt: new Date(Date.now() + 60 * 60_000).toISOString() },
      owner,
    );
    expect(supplierSwitched.ok, JSON.stringify(supplierSwitched.payload)).toBe(true);
    const refusedEnd = await invoke(
      "contacts.modes.end",
      { contactId: supplier.id, setBy: { kind: "system", id: "spoof", label: "Spoofed" } },
      apiKeyClient,
    );
    expect(refusedEnd.ok).toBe(false);
    expect(refusedEnd.payload.error).toBe("owner_only");
    const ended = await invoke(
      "contacts.modes.end",
      { contactId: supplier.id, setBy: { kind: "system", id: "spoof", label: "Spoofed" } },
      owner,
    );
    expect(ended.ok, JSON.stringify(ended.payload)).toBe(true);
    expect(ended.payload.ended).toBe(true);
    const activeAfterEnd = ended.payload.active as {
      modeId: string;
      setBy: { kind: string; id?: string; label?: string };
    };
    expect(activeAfterEnd.modeId).toBe(awayId);
    expect(activeAfterEnd.setBy).toEqual({
      kind: "operator",
      label: "You",
    });

    // This installation's own apps are stamped as an agent with their app caller key and title (N4). This one an owner
    // minted, so it holds the owner flag on the operator card.
    const appClient = {
      ...makeWsClient([WRITE_SCOPE]).client,
      internal: {
        app: {
          source: "arc",
          name: "mode-switcher",
          title: "Mode Switcher",
          scopeProjectId: "proj-1",
          credential: "cred-1",
          mintedByOwner: true,
        },
      },
    } as GatewayWsClient;
    const switchedByApp = await invoke(
      "contacts.modes.switch",
      {
        modeId: "sleep",
        setBy: { kind: "operator", label: "Spoofed" },
      },
      appClient,
    );
    expect(switchedByApp.ok).toBe(true);
    expect((switchedByApp.payload.active as { setBy: unknown }).setBy).toEqual({
      kind: "agent",
      id: "app:arc:mode-switcher",
      label: "Mode Switcher (Arc app)",
    });

    const endedByApp = await invoke("contacts.modes.end", {}, appClient);
    expect(endedByApp.ok).toBe(true);
    expect((endedByApp.payload.active as { setBy: unknown }).setBy).toEqual({
      kind: "agent",
      id: "app:arc:mode-switcher",
      label: "Mode Switcher (Arc app)",
    });

    const deleted = await invoke("contacts.modes.delete", { modeId: createdMode.id }, owner);
    expect(deleted.ok).toBe(true);
    expect(deleted.payload.deleted).toBe(true);
  });

  it("refuses the five writes on every contact to a caller without the owner flag; the owner's paths keep working", async () => {
    const operator = ensureOperatorCard();
    const owner = makeWsClient([ADMIN_SCOPE, WRITE_SCOPE]).client;
    const routing = {
      urgent: { channels: ["*"], strategy: "best-one" },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    };
    const seeded = await invoke("contacts.modes.create", { name: "Seeded", routing }, owner);
    expect(seeded.ok, JSON.stringify(seeded.payload)).toBe(true);
    const seededId = (seeded.payload.mode as { id: string }).id;

    const app = (mintedByOwner: boolean): GatewayWsClient =>
      ({
        ...makeWsClient([WRITE_SCOPE]).client,
        internal: {
          app: {
            source: "arc",
            name: "mode-switcher",
            title: "Mode Switcher",
            scopeProjectId: "proj-1",
            credential: `appcred_${"c".repeat(32)}`, // secret-scan-ok -- test mark
            mintedByOwner,
          },
        },
      }) as GatewayWsClient;
    const refused: Array<[string, GatewayWsClient | null]> = [
      ["write-only device", makeWsClient([WRITE_SCOPE]).client],
      ["app no owner minted", app(false)],
      [
        "API key without the owner switch",
        {
          ...makeWsClient([WRITE_SCOPE]).client,
          internal: {
            apiKeyCaller: {
              keyId: "ak_test",
              contactId: "contact_harness_1",
              displayName: "Codex Harness",
              scopes: [],
              allowedMethods: new Set(["contacts.modes.switch"]),
            },
          },
        } as GatewayWsClient,
      ],
      ["no connection", null],
    ];
    const writes: Array<[keyof typeof contactModesHandlers, Record<string, unknown>]> = [
      ["contacts.modes.create", { name: "Extra", routing }],
      ["contacts.modes.update", { modeId: seededId, name: "Renamed" }],
      ["contacts.modes.delete", { modeId: seededId }],
      ["contacts.modes.switch", { modeId: "sleep" }],
      ["contacts.modes.end", {}],
    ];
    for (const [who, client] of refused) {
      for (const [method, params] of writes) {
        // Both shapes: contactId left out (it defaults to the operator card) and named.
        for (const target of [{}, { contactId: operator.id }]) {
          const result = await invoke(method, { ...params, ...target }, client);
          expect(result.ok, `${who} ${method} ${JSON.stringify(target)}`).toBe(false);
          expect(result.payload.error, `${who} ${method}`).toBe("owner_only");
        }
      }
    }
    // Nothing moved: the seeded mode is still there under its name and the operator is still in Current.
    const after = await invoke("contacts.modes.list", {}, owner);
    expect((after.payload.active as { modeId: string }).modeId).toBe("current");
    const modes = after.payload.modes as Array<{ id: string; name: string }>;
    expect(modes.find((m) => m.id === seededId)?.name).toBe("Seeded");
    expect(modes.some((m) => m.name === "Extra")).toBe(false);

    // The owner's paths: the Control UI, the phone and the admin CLI (admin operator connections) and an app an owner
    // minted.
    const allowed: Array<[string, GatewayWsClient]> = [
      ["Control UI", makeWsClient([ADMIN_SCOPE, WRITE_SCOPE], GATEWAY_CLIENT_IDS.CONTROL_UI).client],
      ["phone", makeWsClient([ADMIN_SCOPE, WRITE_SCOPE], GATEWAY_CLIENT_IDS.IOS_APP).client],
      ["admin CLI", makeWsClient([ADMIN_SCOPE], GATEWAY_CLIENT_IDS.CLI).client],
      ["owner-minted app", app(true)],
    ];
    for (const [who, client] of allowed) {
      const switched = await invoke("contacts.modes.switch", { modeId: "sleep" }, client);
      expect(switched.ok, `${who} switch ${JSON.stringify(switched.payload)}`).toBe(true);
      const ended = await invoke("contacts.modes.end", {}, client);
      expect(ended.ok, `${who} end ${JSON.stringify(ended.payload)}`).toBe(true);
      const created = await invoke("contacts.modes.create", { name: `By ${who}`, routing }, client);
      expect(created.ok, `${who} create ${JSON.stringify(created.payload)}`).toBe(true);
      const createdId = (created.payload.mode as { id: string }).id;
      const updated = await invoke("contacts.modes.update", { modeId: createdId, name: `By ${who} 2` }, client);
      expect(updated.ok, `${who} update`).toBe(true);
      const deleted = await invoke("contacts.modes.delete", { modeId: createdId }, client);
      expect(deleted.ok, `${who} delete`).toBe(true);
    }

    // Another contact's modes: write-only devices are refused; owner connections still write them.
    const writer = makeWsClient([WRITE_SCOPE]).client;
    const other = createContact({ displayName: "Supplier", kind: "customer" });
    const otherIds: string[] = [];
    for (const name of ["Away", "Out"]) {
      const made = await invoke("contacts.modes.create", { contactId: other.id, name, routing }, owner);
      expect(made.ok, JSON.stringify(made.payload)).toBe(true);
      otherIds.push((made.payload.mode as { id: string }).id);
    }
    const [otherAway, otherOut] = otherIds;
    for (const [who, client] of refused) {
      for (const [method, params] of [
        ["contacts.modes.create", { contactId: other.id, name: "Blocked", routing }],
        ["contacts.modes.update", { contactId: other.id, modeId: otherOut, name: "Blocked" }],
        ["contacts.modes.delete", { contactId: other.id, modeId: otherOut }],
        ["contacts.modes.switch", { contactId: other.id, modeId: otherAway }],
        ["contacts.modes.end", { contactId: other.id }],
      ] as Array<[keyof typeof contactModesHandlers, Record<string, unknown>]>) {
        const res = await invoke(method, params, client);
        expect(res.ok, `${who} ${method} other`).toBe(false);
        expect(res.payload.error, `${who} ${method} other`).toBe("owner_only");
      }
    }
    const otherUpdated = await invoke(
      "contacts.modes.update",
      { contactId: other.id, modeId: otherOut, name: "Off" },
      owner,
    );
    expect(otherUpdated.ok).toBe(true);
    expect((await invoke("contacts.modes.switch", { contactId: other.id, modeId: otherAway }, owner)).ok).toBe(true);
    const timed = { contactId: other.id, modeId: otherOut, endsAt: new Date(Date.now() + 60 * 60_000).toISOString() };
    expect((await invoke("contacts.modes.switch", timed, app(true))).ok).toBe(true);
    const otherEnded = await invoke("contacts.modes.end", { contactId: other.id }, owner);
    expect(otherEnded.payload.ended).toBe(true);
    expect((await invoke("contacts.modes.delete", { contactId: other.id, modeId: otherOut }, owner)).ok).toBe(true);

    // An unknown contact still answers as the store does for an owner caller, and refuses a write-only device.
    const unknownRefused = await invoke(
      "contacts.modes.switch",
      { contactId: "no-such-contact", modeId: "sleep" },
      writer,
    );
    expect(unknownRefused.payload.error).toBe("owner_only");
    const unknown = await invoke("contacts.modes.switch", { contactId: "no-such-contact", modeId: "sleep" }, owner);
    expect(unknown.payload.error).toBe("contact_not_found");
  });

  it("bridges contacts.modes.changed to WRITE_SCOPE clients only and drops on unsubscribe", () => {
    const readOnly = makeWsClient([READ_SCOPE]);
    const writer = makeWsClient([WRITE_SCOPE]);
    const clients = new Set<GatewayWsClient>([readOnly.client, writer.client]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const unsub = wireContactModesChangedEvents({
      broadcast: (event, payload) => broadcast(event, payload),
    });

    try {
      emitContactModesChanged({
        contactId: "contact_1",
        activeModeId: "sleep",
        modeName: "Sleep",
        setAt: "2026-11-30T22:00:00.000Z",
        endsAt: "2026-12-01T07:00:00.000Z",
      });

      expect(readOnly.frames).toEqual([]);
      expect(writer.frames).toHaveLength(1);
      expect(writer.frames[0]?.event).toBe(CONTACTS_MODES_CHANGED_EVENT);
      expect(writer.frames[0]?.payload).toEqual({
        contactId: "contact_1",
        activeModeId: "sleep",
        modeName: "Sleep",
        setAt: "2026-11-30T22:00:00.000Z",
        endsAt: "2026-12-01T07:00:00.000Z",
      });
    } finally {
      unsub();
    }

    const afterUnsub = vi.fn();
    const unsub2 = wireContactModesChangedEvents({ broadcast: afterUnsub });
    unsub2();
    emitContactModesChanged({
      contactId: "contact_1",
      activeModeId: "work",
      modeName: "Work",
      setAt: "2026-12-01T07:00:00.000Z",
    });
    expect(afterUnsub).not.toHaveBeenCalled();
  });
});
