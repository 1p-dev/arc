import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { authorizeOperatorScopesForMethod, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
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

function makeWsClient(scopes: string[]) {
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
      client: { id: "webchat-ui", version: "1.0.0", platform: "web", mode: "ui" },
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

    const listed = await invoke("contacts.modes.list");
    expect(listed.ok).toBe(true);
    expect(listed.payload.contactId).toBe(operator.id);
    expect((listed.payload.modes as Array<{ id: string }>).map((m) => m.id)).toEqual([
      "current",
      "work",
      "home",
      "travelling",
      "sleep",
    ]);

    const gotDefault = await invoke("contacts.modes.get");
    expect(gotDefault.ok).toBe(true);
    expect((gotDefault.payload.mode as { id: string }).id).toBe("current");

    const gotMissing = await invoke("contacts.modes.get", { modeId: "does-not-exist" });
    expect(gotMissing.ok).toBe(false);
    expect(gotMissing.payload.error).toBe("mode_not_found");

    const created = await invoke("contacts.modes.create", {
      name: "Weekend",
      routing: {
        urgent: { channels: [], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "Only truly urgent items.",
    });
    expect(created.ok).toBe(true);
    const createdMode = created.payload.mode as { id: string; name: string };
    expect(createdMode.name).toBe("Weekend");
    expect((created.payload.warnings as Array<{ code: string }>)[0]?.code).toBe("urgent_goes_nowhere");

    const badRef = await invoke("contacts.modes.create", {
      name: "Invalid",
      routing: {
        urgent: { channels: ["ROW:bad"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
    });
    expect(badRef.ok).toBe(false);
    expect(badRef.payload.error).toBe("invalid_mode_channel_ref");

    const updated = await invoke("contacts.modes.update", {
      modeId: createdMode.id,
      name: "Weekend Quiet",
    });
    expect(updated.ok).toBe(true);
    expect((updated.payload.mode as { name: string }).name).toBe("Weekend Quiet");

    const switched = await invoke("contacts.modes.switch", {
      modeId: createdMode.id,
      endsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      // Wire setBy is ignored; handler derives actor from the authenticated caller (P3-3).
      setBy: { kind: "system", id: "migration", label: "Spoofed" },
    });
    expect(switched.ok).toBe(true);
    const activeAfterSwitch = switched.payload.active as { modeId: string; setBy: { kind: string; label?: string } };
    expect(activeAfterSwitch.modeId).toBe(createdMode.id);
    expect(activeAfterSwitch.setBy).toEqual({ kind: "operator", label: "You" });
    expect((switched.payload.previous as { modeId: string }).modeId).toBe("current");

    const deleteActive = await invoke("contacts.modes.delete", { modeId: createdMode.id });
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
    const ended = await invoke(
      "contacts.modes.end",
      { setBy: { kind: "system", id: "spoof", label: "Spoofed" } },
      apiKeyClient,
    );
    expect(ended.ok).toBe(true);
    expect(ended.payload.ended).toBe(true);
    const activeAfterEnd = ended.payload.active as {
      modeId: string;
      setBy: { kind: string; id?: string; label?: string };
    };
    expect(activeAfterEnd.modeId).toBe("current");
    expect(activeAfterEnd.setBy).toEqual({
      kind: "agent",
      id: "contact_harness_1",
      label: "Codex Harness",
    });

    // This installation's own apps are stamped as an agent with their app caller key and title (N4).
    const appClient = {
      ...makeWsClient([WRITE_SCOPE]).client,
      internal: {
        app: {
          source: "arc",
          name: "mode-switcher",
          title: "Mode Switcher",
          scopeProjectId: "proj-1",
          credential: "cred-1",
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

    const deleted = await invoke("contacts.modes.delete", { modeId: createdMode.id });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload.deleted).toBe(true);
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
