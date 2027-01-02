import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import { setProviderExtensionInstalledStateResolver } from "../canon/provider-extension-installed.js";
import { isModelRefusalReason } from "../canon/reason-policy.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles/types.js";
import { FailoverError, resolveFailoverStatus } from "./failover-error.js";
import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  type ModelFallbackFailureError,
  resolveCooldownWaitResetAt,
  serializeOwnersModelFailure,
} from "./model-fallback-failure.js";
import { runWithModelFallback, shouldPromoteFallback } from "./model-fallback.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { isModelOutageFailure, SessionInputTurnFailedError } from "./session-input/outage-retry.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

const PROVIDER = "anthropic";
const MODEL = "claude-opus-5-6";
const MODEL_NAME = "Claude Opus 5.6";
const OTHER_MODEL = "claude-sonnet-5-5";
const POOL_ID = "pool-alpha";
const POOL_NAME = "Pool Alpha";
const ROUTER_LABEL = "CLIProxyAPI";
const ACCOUNT_A = "anthropic:via:cliproxy:a1";
const ACCOUNT_B = "anthropic:via:cliproxy:a2";
const USE_ON = { allowed: true, by: "operator", at: "2026-01-01T00:00:00.000Z" };

function makeRouterAccount(ref: string, displayName: string, servedModels: string[]): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: PROVIDER,
    accountKind: "subscription",
    key: `fixture-key-${ref}`, // secret-scan-ok: inert fixture
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: ref,
      ref,
      label: ROUTER_LABEL,
    },
    servedModels,
    servedKinds: ["chat"],
    metadata: { displayName },
  };
}

function makePoolStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [ACCOUNT_A]: makeRouterAccount("a1", "Work Claude", [OTHER_MODEL]),
      [ACCOUNT_B]: makeRouterAccount("a2", "Backup Claude", [OTHER_MODEL]),
    },
    accountPlace: {
      [ACCOUNT_A]: "routable",
      [ACCOUNT_B]: "routable",
    },
    arcUse: { [ACCOUNT_A]: USE_ON, [ACCOUNT_B]: USE_ON },
    unattendedUse: { [ACCOUNT_A]: USE_ON, [ACCOUNT_B]: USE_ON },
    othersUse: { [ACCOUNT_A]: USE_ON, [ACCOUNT_B]: USE_ON },
    ...extra,
  } as AuthProfileStore;
}

type RunTurnParams = {
  store: AuthProfileStore;
  poolId?: string;
  poolName?: string;
  poolAccounts?: string[];
  unattended: boolean;
  outside: boolean;
  runError?: () => never;
};

async function runFailingWalk(params: RunTurnParams): Promise<ModelFallbackFailureError> {
  return await withStateDirEnv("router-not-listed-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(params.store, agentDir);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `${PROVIDER}/${MODEL}` } } },
    } as never);
    const poolId = params.poolId ?? POOL_ID;
    writeAccountPool({
      id: poolId,
      name: params.poolName ?? POOL_NAME,
      isDefault: poolId === "default",
      accountOrder: params.poolAccounts ?? [ACCOUNT_A, ACCOUNT_B],
      strategy: { kind: "inherit" },
    });
    const failure: unknown = await runWithModelFallback({
      cfg,
      provider: PROVIDER,
      model: MODEL,
      agentDir,
      poolId,
      pickedModel: true,
      fallbacksOverride: [],
      ownMessage: !params.outside && !params.unattended,
      turnContext: { outside: params.outside, unattended: params.unattended, poolId },
      run: async () => {
        if (params.runError) {
          params.runError();
        }
        throw new Error("should-not-run");
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!isModelFallbackFailureError(failure)) {
      throw new Error(`expected ModelFallbackFailureError, got ${String(failure)}`);
    }
    return failure;
  });
}

describe("when every pool account only omits the requested model from its router list", () => {
  beforeEach(() => {
    clearModelAccountRefusals();
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledStateResolver(() => "installed");
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => ({
        baseUrl: "http://127.0.0.1:8317",
        api: "anthropic-messages",
        token: "fixture-token", // secret-scan-ok: inert fixture
        wireModelId: OTHER_MODEL,
        headers: {},
      }),
      fetchAccountUsage: async () => ({ provider: PROVIDER as never, displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
  });

  afterEach(() => {
    clearModelAccountRefusals();
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledStateResolver(undefined);
    resetModelFallbackFixture();
  });

  it("gives an unattended turn name-free model-unavailable words, keeps attempt reason/code, and preserves routing behavior", async () => {
    const failure = await runFailingWalk({
      store: makePoolStore(),
      unattended: true,
      outside: false,
    });
    const expectedSentence = `The connection doesn't offer ${MODEL_NAME} at the moment.`;
    const expectedMessage = `${expectedSentence} Try again later or pick another model.`;

    expect(failure.presentation.title).toBe("This model isn't available right now");
    expect(failure.presentation.message).toBe(expectedMessage);
    expect(failure.presentation.action).toEqual({ label: "Review model routing", path: "/admin/models" });
    expect(failure.message).toBe(`All models failed (1): ${PROVIDER}/${MODEL}: ${expectedSentence}`);

    const userText = formatTerminalModelFailureForUser(failure);
    const combined = `${userText} ${failure.presentation.why} ${failure.presentation.remedy} ${failure.message}`;
    expect(combined).not.toMatch(
      /Work Claude|Backup Claude|CLIProxyAPI|Pool Alpha|pool-alpha|Reconnect|credentials rejected|isn't in this chat's account pool|none of their plans/i,
    );

    // Attempts keep their exact reason and code so routing, promotion, cooldown-wait, retries, and HTTP status stay unchanged.
    expect(failure.attempts).toHaveLength(1);
    const [attempt] = failure.attempts;
    expect(attempt).toBeDefined();
    expect(attempt?.reason).toBe("auth");
    expect(attempt?.code).toBeUndefined();
    expect(failure.presentation.reason).toBe("auth");
    expect(failure.status).toBe(resolveFailoverStatus("auth"));
    expect(shouldPromoteFallback(failure.attempts)).toBe(true);
    expect(isModelRefusalReason(attempt?.reason)).toBe(false);
    expect(
      isModelOutageFailure(new SessionInputTurnFailedError(failure.message, failure.presentation.reason), true),
    ).toBe(true);

    const now = Date.now();
    const resetAt = now + 60_000;
    const mixedCooldownError = createModelFallbackFailureError({
      message: "All models failed",
      requestedRef: "openai/gpt-6",
      attempts: [
        { provider: "openai", model: "gpt-6", error: "rate limited", reason: "rate_limit", until: resetAt },
        ...(attempt ? [attempt] : []),
      ],
    });
    expect(resolveCooldownWaitResetAt(mixedCooldownError, now)).toBe(resetAt);
  });

  it("keeps attended owner card words while fixing the raw summary and non-reconnect button", async () => {
    const failure = await runFailingWalk({
      store: makePoolStore(),
      unattended: false,
      outside: false,
    });

    expect(failure.presentation.title).toBe(`${MODEL_NAME} can't answer right now`);
    expect(failure.presentation.message).toContain(`${ROUTER_LABEL} doesn't offer this model on this account.`);
    expect(failure.presentation.action).toEqual({ label: "Review model routing", path: "/admin/models" });
    expect(failure.message).toBe(
      `All models failed (1): ${PROVIDER}/${MODEL}: The connection doesn't offer ${MODEL_NAME} at the moment.`,
    );
    expect(failure.attempts[0]?.reason).toBe("auth");
    expect(failure.attempts[0]?.code).toBeUndefined();
  });

  it.each([{ unattended: false }, { unattended: true }])(
    "gives an outsider turn name-free words and summary without leaking accounts, routers, or pools (unattended: $unattended)",
    async ({ unattended }) => {
      const failure = await runFailingWalk({
        store: makePoolStore(),
        unattended,
        outside: true,
      });
      const expectedSentence = `The connection doesn't offer ${MODEL_NAME} at the moment.`;

      expect(failure.presentation.noAnswer).toBeUndefined();
      expect(failure.presentation.title).toBe("This model isn't available right now");
      expect(failure.presentation.message).toBe("Try again later.");
      expect(failure.presentation.why).toBe("Try again later.");
      expect(failure.presentation.remedy).toBe("Try again later.");
      expect(failure.presentation.action).toEqual({ label: "Back to the chat", path: "/" });
      expect(failure.message).toBe(`All models failed (1): ${PROVIDER}/${MODEL}: ${expectedSentence}`);
      expect(failure.attempts[0]?.reason).toBe("auth");
      expect(failure.attempts[0]?.code).toBeUndefined();

      const outsiderCardText = [
        failure.presentation.title,
        failure.presentation.message,
        failure.presentation.why,
        failure.presentation.remedy,
      ].join(" ");
      expect(outsiderCardText).not.toMatch(
        /Claude Opus 5\.6|claude-opus-5-6|pick another model|Work Claude|Backup Claude|CLIProxyAPI|Pool Alpha|pool-alpha|Reconnect|credentials rejected|isn't in this chat's account pool/i,
      );
      expect(failure.message).not.toMatch(
        /Work Claude|Backup Claude|CLIProxyAPI|Pool Alpha|pool-alpha|Reconnect|credentials rejected|isn't in this chat's account pool/i,
      );

      const owners = serializeOwnersModelFailure(failure);
      expect(owners.noAnswer?.accounts).toHaveLength(2);
      expect(owners.action.label).not.toMatch(/reconnect/i);
    },
  );

  it("replaces the plan-mismatch wording on an unattended Default-pool walk while keeping model_unavailable_on_account", async () => {
    const failure = await runFailingWalk({
      store: makePoolStore(),
      poolId: "default",
      poolName: "Default Pool",
      unattended: true,
      outside: false,
      runError: () => {
        throw new FailoverError(`No account on "${PROVIDER}" serves model "${MODEL}".`, {
          reason: "model_unavailable_on_account",
          provider: PROVIDER,
          model: MODEL,
        });
      },
    });

    expect(failure.presentation.title).toBe("This model isn't available right now");
    expect(failure.presentation.message).toBe(
      `The connection doesn't offer ${MODEL_NAME} at the moment. Try again later or pick another model.`,
    );
    expect(failure.presentation.message).not.toContain("none of their plans include");
    expect(failure.attempts[0]?.reason).toBe("model_unavailable_on_account");
    expect(failure.attempts[0]?.code).toBeUndefined();
  });

  it("keeps today's words for a mixed pool where one account is switched off and another omits the model", async () => {
    const failure = await runFailingWalk({
      store: makePoolStore({
        operatorDisabled: { [ACCOUNT_B]: { setAt: Date.now() } },
      }),
      unattended: true,
      outside: false,
    });

    expect(failure.presentation.noAnswer?.accounts.map((account) => account.reason)).toEqual([
      "model_not_offered",
      "turned_off",
    ]);
    expect(failure.message).toContain(`Anthropic isn't in this chat's account pool, ${POOL_NAME}. (auth)`);
    expect(failure.presentation.title).toBe("Claude credentials rejected");
    expect(failure.attempts[0]?.reason).toBe("auth");
  });

  it("keeps today's not-in-pool words when the pool truly has no account of the provider", async () => {
    const failure = await runFailingWalk({
      store: makePoolStore(),
      poolAccounts: [],
      unattended: true,
      outside: false,
    });

    expect(failure.message).toContain(`Anthropic isn't in this chat's account pool, ${POOL_NAME}. (auth)`);
    expect(failure.presentation.title).toBe("Claude credentials rejected");
  });
});
