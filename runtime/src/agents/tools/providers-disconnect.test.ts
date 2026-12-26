// `providers` action=disconnect (T-763d03a052cd): with nothing naming the connection it is removed at once, as before;
// with things left, `providers.delete` removes nothing and the tool asks to confirm with the counted list, and only the
// confirmed call (bound to that list) removes it. While anything but chats names it, the gateway refuses for good
// and the tool passes that refusal on with no confirm.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";

const record = vi.hoisted(() => ({ recordConfirmedCall: vi.fn(async () => {}) }));
vi.mock("../confirm/record.js", () => record);

const { executeDisconnect } = await import("./providers-disconnect.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

function refusal(fingerprint: string, total = 3, refuses = false) {
  return Object.assign(new Error("3 chats still name cliproxy."), {
    gatewayCode: "references_left",
    details: {
      error: "references_left",
      refuses,
      message: `${total} chats still name cliproxy. Disconnecting leaves them on models nothing serves until each is changed.`,
      check: {
        from: "cliproxy",
        counts: { harnessAgents: 0, cronJobs: 0, chats: total, routing: 0, settings: 0 },
        total,
        references: [{ group: "chats", where: "chat agent:main:aa:1" }],
        more: 0,
        unread: [],
        fingerprint,
      },
    },
  });
}

/** A gateway whose providers.delete answers what `deleteAnswer` says, recording every call. */
function gateway(deleteAnswer: (params: Record<string, unknown>) => unknown) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "providers.list") {
      return { providers: [{ id: "cliproxy" }] };
    }
    if (method === "providers.delete") {
      const answer = deleteAnswer(params);
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    }
    return {};
  });
  return { client: { request } as never, calls, deletes: () => calls.filter((c) => c.method === "providers.delete") };
}

beforeEach(() => {
  clearConfirmTokensForTest();
  record.recordConfirmedCall.mockClear();
});

describe("providers action=disconnect", () => {
  it("removes a connection nothing names at once, with no confirm", async () => {
    const gw = gateway(() => ({ ok: true }));
    const done = (await executeDisconnect({ action: "disconnect", provider: "cliproxy" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(done.status).toBe("ok");
    expect(gw.deletes()).toEqual([{ method: "providers.delete", params: { id: "cliproxy" } }]);
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("asks to confirm with the counted list, removing nothing, then removes it on the confirmed call", async () => {
    const gw = gateway((params) => (params.acknowledgeReferences === "fp-1" ? { ok: true } : refusal("fp-1")));
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    expect(asked.error).toBe("confirm_required");
    expect(String(asked.message)).toContain("3 chats still name cliproxy");
    expect(asked.references).toMatchObject({ total: 3, counts: { chats: 3 } });
    // The only delete so far is the checked one, which the gateway refused: nothing removed.
    expect(gw.deletes()).toHaveLength(1);

    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect(
      { ...params, confirm: token, reason: "moving to the new router" },
      CTX,
      gw.client,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(done.referencesLeft).toMatchObject({ chats: 3 });
    expect(gw.deletes().at(-1)?.params).toEqual({ id: "cliproxy", acknowledgeReferences: "fp-1" });
    expect(record.recordConfirmedCall).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "providers:disconnect", reason: "moving to the new router" }),
    );
  });

  it("passes a refusal for good on with its list, offering no confirm and removing nothing", async () => {
    const gw = gateway(() => refusal("fp-1", 3, true));
    const answer = (await executeDisconnect({ action: "disconnect", provider: "cliproxy" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(answer.error).toBe("references_left");
    expect(String(answer.message)).not.toContain("confirm");
    expect(answer.references).toMatchObject({ fingerprint: "fp-1" });
    expect(gw.deletes()).toHaveLength(1);
  });

  it("reads an answer without the refuses flag (an older gateway) as refusing", async () => {
    const older = refusal("fp-1", 3);
    delete (older.details as { refuses?: boolean }).refuses;
    const gw = gateway(() => older);
    const answer = (await executeDisconnect({ action: "disconnect", provider: "cliproxy" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(answer.error).toBe("references_left");
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("asks again when the list changed between the ask and the yes", async () => {
    let fingerprint = "fp-1";
    const gw = gateway((params) =>
      params.acknowledgeReferences === fingerprint ? { ok: true } : refusal(fingerprint),
    );
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    fingerprint = "fp-2"; // a new chat pinned it in between
    const again = (await executeDisconnect({ ...params, confirm: token, reason: "x" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(again.error).toBe("confirm_required");
    expect(String(again.message)).toContain("changed since that token was issued");
    expect(gw.deletes().every((call) => call.params.acknowledgeReferences === undefined)).toBe(true);
  });

  it("removes nothing when the list moves between the confirm and the removal", async () => {
    let calls = 0;
    const gw = gateway(() => {
      calls += 1;
      // First the ask, then the confirmed call's own check: both see fp-1; the removal itself sees fp-2.
      return calls <= 2 ? refusal("fp-1") : refusal("fp-2", 4);
    });
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const moved = (await executeDisconnect({ ...params, confirm: token, reason: "x" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(moved.error).toBe("references_changed");
    expect(String(moved.message)).toContain("Nothing was removed");
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("says when the provider is not connected, and passes other failures on", async () => {
    const gw = gateway(() => ({ ok: true }));
    const missing = (await executeDisconnect({ action: "disconnect", provider: "nope" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(missing.error).toBe("not_found");
    const failing = gateway(() => new Error("auth profile storage is unavailable"));
    await expect(
      executeDisconnect({ action: "disconnect", provider: "cliproxy" }, CTX, failing.client),
    ).rejects.toThrow("auth profile storage is unavailable");
  });
});

// Player One AI (A-1201-11): removing the plan accounts is a confirm, never a refusal (Frank's standing rule).
describe("providers action=disconnect on Player One Provider's plan accounts", () => {
  function planGateway(answer: (params: Record<string, unknown>) => unknown) {
    const deletes: Array<Record<string, unknown>> = [];
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "providers.list") {
        return { providers: [{ id: "player-one-provider" }] };
      }
      if (method === "providers.delete") {
        deletes.push(params);
        const result = answer(params);
        if (result instanceof Error) {
          throw result;
        }
        return result;
      }
      return {};
    });
    return { client: { request } as never, deletes };
  }
  const planRefusal = () =>
    Object.assign(new Error("Player One AI is your only AI"), {
      gatewayCode: "player_one_plan_remove_confirm",
      details: { planProfiles: ["player-one-provider:plan-trial"] },
    });

  it("asks with the plain words, removes nothing, then removes it on the confirmed call", async () => {
    const gw = planGateway((params) => (params.confirmPlayerOnePlanRemove === true ? { ok: true } : planRefusal()));
    const params = { action: "disconnect", provider: "player-one-provider" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    expect(asked.error).toBe("confirm_required");
    expect(String(asked.message)).toContain(
      "Player One AI is your only AI account. Once it is removed, only a local model or this computer's own cloud login, which bills per use, can still answer, if you have one. To bring it back, choose Use this plan on the Player One Provider card.",
    );
    expect(gw.deletes).toEqual([{ id: "player-one-provider" }]);

    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect(
      { ...params, confirm: token, reason: "the owner asked" },
      CTX,
      gw.client,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(String(done.note)).toContain("Player One AI was removed and stays removed");
    expect(gw.deletes.at(-1)).toEqual({ id: "player-one-provider", confirmPlayerOnePlanRemove: true });
  });

  it("covers the references and the plan accounts with one confirm when both are asked", async () => {
    const both = () =>
      Object.assign(refusal("fp-9"), {
        details: {
          ...(refusal("fp-9") as unknown as { details: Record<string, unknown> }).details,
          playerOnePlan: { planProfiles: ["player-one-provider:plan-trial"] },
        },
      });
    const gw = planGateway((params) =>
      params.acknowledgeReferences === "fp-9" && params.confirmPlayerOnePlanRemove === true ? { ok: true } : both(),
    );
    const params = { action: "disconnect", provider: "player-one-provider" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    expect(String(asked.message)).toContain("3 chats still name cliproxy");
    expect(String(asked.message)).toContain("Player One AI is your only AI");
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect({ ...params, confirm: token, reason: "x" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(done.status).toBe("ok");
    expect(gw.deletes.at(-1)).toEqual({
      id: "player-one-provider",
      acknowledgeReferences: "fp-9",
      confirmPlayerOnePlanRemove: true,
    });
  });

  it("reports routerClientKeyLeftovers clearly when disconnect could not remove the minted key from CLIProxyAPI", async () => {
    const gw = gateway(() => ({
      ok: true,
      routerClientKeyLeftovers: [
        { label: "default", message: "the router answered HTTP 500 when Arc tried to read the client keys" },
      ],
    }));
    const done = (await executeDisconnect({ action: "disconnect", provider: "cliproxy" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(done.status).toBe("ok");
    expect(done.routerClientKeyLeftovers).toEqual([
      { label: "default", message: "the router answered HTTP 500 when Arc tried to read the client keys" },
    ]);
    expect(String(done.note)).toContain("could not be removed from CLIProxyAPI");
    expect(String(done.note)).toContain("cliproxy:default");
    expect(String(done.note)).toContain("remove the unused key in CLIProxyAPI's panel");
  });

  it("asks once naming the pools on pool_disconnect_confirm and sends confirmPoolIds on retry", async () => {
    const poolRefusal = (pools: Array<{ id: string; name: string }>) =>
      Object.assign(new Error("This account is in pools."), {
        gatewayCode: "pool_disconnect_confirm",
        details: { pools },
      });
    const gw = gateway((params) => {
      const confirmed = Array.isArray(params.confirmPoolIds) ? [...(params.confirmPoolIds as string[])].toSorted() : [];
      if (confirmed.join(",") === "default,g1") {
        return { ok: true };
      }
      throw poolRefusal([
        { id: "default", name: "Default Pool" },
        { id: "g1", name: "G1" },
      ]);
    });
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    expect(asked.error).toBe("confirm_required");
    expect(String(asked.message)).toContain("Default Pool, G1");

    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect(
      { ...params, confirm: token, reason: "owner confirmed" },
      CTX,
      gw.client,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(gw.deletes().at(-1)?.params).toEqual({
      id: "cliproxy",
      confirmPoolIds: ["default", "g1"],
    });
  });

  it("refuses with references_changed if pool membership changes between confirm and retry", async () => {
    let calls = 0;
    const gw = gateway(() => {
      calls += 1;
      const pools =
        calls <= 2
          ? [{ id: "default", name: "Default Pool" }]
          : [
              { id: "default", name: "Default Pool" },
              { id: "g1", name: "G1" },
            ];
      throw Object.assign(new Error("Pools changed."), {
        gatewayCode: "pool_disconnect_confirm",
        details: { pools },
      });
    });
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const moved = (await executeDisconnect({ ...params, confirm: token, reason: "x" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(moved.error).toBe("references_changed");
    expect(moved.pools).toEqual([
      { id: "default", name: "Default Pool" },
      { id: "g1", name: "G1" },
    ]);
  });
});

// 1p.json cleanup & orphan confirm (T-1209): disconnect names every 1p.json entry it will remove, and cleans
// 1p.json-only orphans absent from providers.list through the same confirm.
describe("providers action=disconnect 1p.json confirm and orphan cleanup (T-1209)", () => {
  function configConfirmError(provider: string, configEntries: string[]) {
    return Object.assign(
      new Error(`Disconnecting ${provider} also removes these 1p.json entries: ${configEntries.join(", ")}.`),
      {
        gatewayCode: "config_entries_remove_confirm",
        details: { provider, configEntries },
      },
    );
  }

  it("names every 1p.json entry in the confirm and passes confirmConfigEntries on the confirmed call", async () => {
    const entries = ["models.providers.cliproxy", "auth.profiles.cliproxy:default"];
    const gw = gateway((params) =>
      Array.isArray(params.confirmConfigEntries) && params.confirmConfigEntries.length === 2
        ? { ok: true, removedConfigEntries: entries }
        : configConfirmError("cliproxy", entries),
    );
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    expect(asked.error).toBe("confirm_required");
    expect(asked.configEntries).toEqual(entries);
    expect(String(asked.message)).toContain("models.providers.cliproxy");
    expect(String(asked.message)).toContain("auth.profiles.cliproxy:default");

    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect(
      { ...params, confirm: token, reason: "removing cliproxy" },
      CTX,
      gw.client,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(done.removedConfigEntries).toEqual(entries);
    expect(String(done.note)).toContain("models.providers.cliproxy");
    expect(gw.deletes().at(-1)?.params).toEqual({ id: "cliproxy", confirmConfigEntries: entries });
  });

  it("finds a 1p.json-only orphan absent from providers.list and cleans it through the same confirm", async () => {
    const entries = ["models.providers.1p-provider", "auth.profiles.1p-provider:default"];
    const deletes: Array<Record<string, unknown>> = [];
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "providers.list") {
        return { providers: [{ id: "cliproxy" }] };
      }
      if (method === "config.get") {
        return {
          parsed: {
            models: { providers: { "1p-provider": { baseUrl: "https://providers.1p.dev", models: [] } } },
            auth: { profiles: { "1p-provider:default": { provider: "1p-provider", mode: "api_key" } } },
          },
        };
      }
      if (method === "providers.delete") {
        deletes.push(params);
        if (Array.isArray(params.confirmConfigEntries)) {
          return { ok: true, removedConfigEntries: entries };
        }
        throw configConfirmError("1p-provider", entries);
      }
      return {};
    });

    const asked = (await executeDisconnect({ action: "disconnect", provider: "1p-provider" }, CTX, {
      request,
    } as never)) as Record<string, unknown>;
    expect(asked.error).toBe("confirm_required");
    expect(asked.configEntries).toEqual(entries);

    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const done = (await executeDisconnect(
      { action: "disconnect", provider: "1p-provider", confirm: token, reason: "clear mai leftover" },
      CTX,
      { request } as never,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(deletes.at(-1)).toEqual({ id: "1p-provider", confirmConfigEntries: entries });
  });

  it("removes nothing when 1p.json entries change between confirm and removal", async () => {
    let calls = 0;
    const gw = gateway(() => {
      calls += 1;
      return calls <= 2
        ? configConfirmError("cliproxy", ["models.providers.cliproxy"])
        : configConfirmError("cliproxy", ["models.providers.cliproxy", "auth.profiles.cliproxy:default"]);
    });
    const params = { action: "disconnect", provider: "cliproxy" };
    const asked = (await executeDisconnect(params, CTX, gw.client)) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    const moved = (await executeDisconnect({ ...params, confirm: token, reason: "x" }, CTX, gw.client)) as Record<
      string,
      unknown
    >;
    expect(moved.error).toBe("references_changed");
    expect(String(moved.message)).toContain("Nothing was removed");
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("surfaces configCleanupFailed and skippedConfigEntries in the result and note (P2-2 / P3-3)", async () => {
    const gwFail = gateway(() => ({ ok: true, configCleanupFailed: true }));
    const failed = (await executeDisconnect(
      { action: "disconnect", provider: "cliproxy" },
      CTX,
      gwFail.client,
    )) as Record<string, unknown>;
    expect(failed.status).toBe("ok");
    expect(failed.configCleanupFailed).toBe(true);
    expect(String(failed.note)).toContain("1p.json could not be updated");

    const gwSkip = gateway(() => ({ ok: true, skippedConfigEntries: ["models.providers.cliproxy"] }));
    const skipped = (await executeDisconnect(
      { action: "disconnect", provider: "cliproxy" },
      CTX,
      gwSkip.client,
    )) as Record<string, unknown>;
    expect(skipped.status).toBe("ok");
    expect(skipped.skippedConfigEntries).toEqual(["models.providers.cliproxy"]);
    expect(String(skipped.note)).toContain("models.providers.cliproxy");
  });
});
