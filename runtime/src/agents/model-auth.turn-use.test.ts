import type { Api, Model } from "@earendil-works/pi-ai";
/**
 * The key pick for a turn never hands it an account its switches keep from that kind of turn (Use in Arc step 7,
 * T-1206): not when the call names the account, and not from the order.
 */
import { afterEach, describe, expect, it } from "vitest";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { getApiKeyForModel, resolveApiKeyForProvider } from "./model-auth.js";
import { withStandInsInErrors } from "./tools/sandboxed-profile-ids.js";
import { OUTSIDE_ANY_TURN, runForSandboxedReader, runInTurnUseScope } from "./turn-use-scope.js";

const OFF_KEY = "fixture-off-key"; // secret-scan-ok: inert fixture
const ON_KEY = "fixture-on-key"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:off": { type: "api_key", provider: "anthropic", key: OFF_KEY },
      "anthropic:on": { type: "api_key", provider: "anthropic", key: ON_KEY },
    },
    order: { anthropic: ["anthropic:off", "anthropic:on"] },
    othersUse: { "anthropic:off": OFF },
  } as AuthProfileStore;
}

describe("resolveApiKeyForProvider for a turn from outside", () => {
  it("refuses an account named for the call when it is switched off for other people's use", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        profileId: "anthropic:off",
        allowProviderPlugins: false,
        turnContext: { outside: true },
      }),
    ).rejects.toThrow(/^This isn't used for other people's chats\.$/);
  });

  it("refuses the named account to a call with no turn context outside any run: an unknown turn is outside (T-1207)", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        profileId: "anthropic:off",
        allowProviderPlugins: false,
      }),
    ).rejects.toMatchObject({ reason: "no_usable_account", code: "not_for_others" });
  });

  it("gives the named account to a caller outside any turn (OUTSIDE_ANY_TURN) and to an inside turn", async () => {
    for (const turnContext of [OUTSIDE_ANY_TURN, { outside: false, unattended: false }]) {
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          store: store(),
          profileId: "anthropic:off",
          allowProviderPlugins: false,
          turnContext,
        }),
      ).resolves.toMatchObject({ profileId: "anthropic:off" });
    }
  });

  it("judges a call that passes nothing by the run's scope, and never lets an inside context widen an outsider's run", async () => {
    await runInTurnUseScope({ outside: true, unattended: false }, async () => {
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          store: store(),
          profileId: "anthropic:off",
          allowProviderPlugins: false,
        }),
      ).rejects.toMatchObject({ code: "not_for_others" });
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          store: store(),
          profileId: "anthropic:off",
          allowProviderPlugins: false,
          turnContext: OUTSIDE_ANY_TURN,
        }),
      ).rejects.toMatchObject({ code: "not_for_others" });
    });
    await runInTurnUseScope({ outside: false, unattended: false }, async () => {
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          store: store(),
          profileId: "anthropic:off",
          allowProviderPlugins: false,
        }),
      ).resolves.toMatchObject({ profileId: "anthropic:off" });
    });
  });

  it("refuses, naming the one switch, when the turn refuses every account: never the keyless answer", async () => {
    const only = store();
    delete only.profiles["anthropic:on"];
    only.order = { anthropic: ["anthropic:off"] };
    const refusal = resolveApiKeyForProvider({
      provider: "anthropic",
      store: only,
      allowProviderPlugins: false,
      turnContext: { outside: true },
    });
    await expect(refusal).rejects.toMatchObject({
      reason: "no_usable_account",
      code: "not_for_others",
      profileId: "anthropic:off",
    });
    // Read by the outsider: the reason only, never the account, its key or "turn it on" (T-1207 Done Gate).
    await expect(refusal).rejects.toThrow(/^This isn't used for other people's chats\.$/);
  });

  it("names the account and its switch to the operator's own unattended job, and the reason only to an unknown turn", async () => {
    const only = store();
    delete only.profiles["anthropic:on"];
    delete only.othersUse;
    only.order = { anthropic: ["anthropic:off"] };
    only.unattendedUse = { "anthropic:off": OFF };
    const operators = resolveApiKeyForProvider({
      provider: "anthropic",
      store: only,
      allowProviderPlugins: false,
      turnContext: { outside: false, unattended: true },
    });
    await expect(operators).rejects.toMatchObject({ code: "not_for_unattended" });
    await expect(operators).rejects.toThrow(
      /^.+ is not used for unattended work\. Turn it on in its account window\.$/,
    );
    await expect(operators).rejects.not.toThrow(/^This isn't/);
    const unknown = resolveApiKeyForProvider({
      provider: "anthropic",
      store: store(),
      profileId: "anthropic:off",
      allowProviderPlugins: false,
    });
    await expect(unknown).rejects.toThrow(/^This isn't used for other people's chats\.$/);
  });

  it("getApiKeyForModel judges the same turn on every path", async () => {
    const model = { provider: "anthropic", id: "claude-x", api: "anthropic-messages" } as Model<Api>;
    await expect(
      getApiKeyForModel({ model, store: store(), profileId: "anthropic:off", allowProviderPlugins: false }),
    ).rejects.toMatchObject({
      code: "not_for_others",
    });
    await expect(getApiKeyForModel({ model, store: store(), allowProviderPlugins: false })).resolves.toMatchObject({
      profileId: "anthropic:on",
    });
  });

  it("skips it in the order and takes the next account", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        allowProviderPlugins: false,
        turnContext: { outside: true },
      }),
    ).resolves.toMatchObject({ profileId: "anthropic:on", apiKey: ON_KEY }); // secret-scan-ok: inert fixture
  });
});

describe("the key pick's refusals read by a sandboxed session", () => {
  const SAMS = "anthropic:sam@example.com";
  const JOB = { outside: false, unattended: true };

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
  });

  function samsStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        [SAMS]: { type: "api_key", provider: "anthropic", key: OFF_KEY, metadata: { displayName: "Sam" } },
      },
      ...extra,
    } as AuthProfileStore;
  }

  const refusalOf = (store: AuthProfileStore, pick: { profileId?: string }, sandboxed: boolean) => {
    const ask = () =>
      resolveApiKeyForProvider({
        provider: "anthropic",
        store,
        allowProviderPlugins: false,
        turnContext: JOB,
        ...pick,
      }).then(
        () => undefined,
        (error: unknown) => error as Error & { code?: string; profileId?: string },
      );
    return sandboxed ? runForSandboxedReader(ask) : ask();
  };

  it.each([
    { pick: "named", params: { profileId: SAMS } },
    { pick: "from the order", params: {} },
  ])("gives the reason alone for an account switched off for unattended work, $pick", async ({ params }) => {
    const store = samsStore({ unattendedUse: { [SAMS]: OFF } } as Partial<AuthProfileStore>);

    const inSandbox = await refusalOf(store, params, true);
    expect(inSandbox).toMatchObject({ code: "not_for_unattended", profileId: SAMS });
    expect(inSandbox?.message).toBe("This isn't used for unattended work.");

    const operators = await refusalOf(store, params, false);
    expect(operators?.message).toContain("Sam");
  });

  it.each([
    { pick: "named", params: { profileId: SAMS } },
    { pick: "from the order", params: {} },
  ])("names the provider, not the account, whose extension is not installed, $pick", async ({ params }) => {
    setProviderExtensionInstalledResolver(() => false);

    const inSandbox = await refusalOf(samsStore(), params, true);
    expect(inSandbox).toMatchObject({ code: "extension_not_installed", profileId: SAMS });
    expect(inSandbox?.message).toBe(
      'Provider "anthropic" is unavailable because the "anthropic" provider extension is not installed.',
    );

    const operators = await refusalOf(samsStore(), params, false);
    expect(operators?.message).toBe(inSandbox?.message);
  });

  it("rewrites a custom provider's personal account id from the passed store in thrown errors", async () => {
    const customId = "acme-proxy:sam@example.com";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [customId]: { type: "api_key", provider: "acme-proxy", key: OFF_KEY },
      },
    };
    const caught = await withStandInsInErrors(
      async () => {
        throw new Error(`No credentials found for profile "${customId}".`);
      },
      { store },
    ).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(caught?.message).toMatch(/acme-proxy:acct-[0-9a-f]{10}/);
    expect(caught?.message).not.toContain("sam@example.com");
  });
});
