import { beforeEach, describe, expect, it, vi } from "vitest";
import { CURATED, curatedRowsForProvider } from "player-one/plugin-sdk/curated-models";
import { normalizeProviderIdForAuth } from "../../runtime/src/agents/provider-id.js";
import { getProviderEnvVars } from "player-one/plugin-sdk/provider-env-vars";

/**
 * The `player-one-models` extension is what makes the picker show a curated subset
 * instead of every model a bundled provider knows about. Only its
 * `auth-state.ts` helper had tests; the suppression hooks -- their ids and,
 * more importantly, WHICH of them are credential-gated -- had none.
 *
 * The gating split is the part worth holding, and the module argues for it at
 * length: anthropic / openai / openai-codex are auth-INDEPENDENT, so a missing
 * or mid-reauth key surfaces as a recoverable auth error on the call rather
 * than a misleading `model_not_found` (anthropic-vertex too, whose Google Cloud
 * credentials are no auth profile at all); xai / zai / moonshot / kimi are gated, so
 * a box without that credential never advertises rows it cannot serve. And the
 * gate is tri-state: only a POSITIVE "absent" suppresses, because an unreadable
 * profile store must never blank the picker.
 *
 * Every other curated provider (one the catalogue added after these hooks were
 * written) takes the generic `player-one-curated-catalogue` hook, gated like the
 * others on its own credential. Which providers those are is read from the
 * catalogue, never listed here, so a provider joining it is covered at once.
 */

let authState: "present" | "absent" | "unknown" = "present";
const authQueries: Array<{ providers: string[]; envVars?: string[] }> = [];

vi.mock("../../runtime/extensions/player-one-models/auth-state.js", () => ({
  providerAuthState: (providers: string[], envVars?: string[]) => {
    authQueries.push({ providers, envVars });
    return authState;
  },
}));

const entry = (await import("../../runtime/extensions/player-one-models/index.js")).default;

type Hook = (ctx: { provider: string; modelId: string }) => { suppress?: boolean } | undefined;
type Registration = { id: string; label: string; suppressBuiltInModel: Hook };

function register(): { hooks: Map<string, Registration>; logs: string[] } {
  const hooks = new Map<string, Registration>();
  const logs: string[] = [];
  const api = {
    logger: {
      info: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
      error: (m: string) => logs.push(m),
      debug: (m: string) => logs.push(m),
    },
    registerProvider: (registration: Registration) => hooks.set(registration.id, registration),
  };
  (entry as { register: (api: unknown) => void }).register(api);
  return { hooks, logs };
}

// The policy under test: which dedicated hooks are gated. A dedicated hook's id
// is `player-one-curated-<provider id>`.
const GATED = ["player-one-curated-xai", "player-one-curated-zai", "player-one-curated-moonshot", "player-one-curated-kimi"];
const UNGATED = [
  "player-one-curated-anthropic",
  "player-one-curated-anthropic-vertex",
  "player-one-curated-amazon-bedrock",
  "player-one-curated-openai",
  "player-one-curated-openai-codex",
  "player-one-curated-google",
  "player-one-curated-cloud-ollama",
];
const GENERIC = "player-one-curated-catalogue";
const providerOf = (hookId: string): string => hookId.slice("player-one-curated-".length);
const curatedIdsOf = (provider: string): string[] => curatedRowsForProvider(provider).map((row) => row.id);

// The providers the generic hook answers for, from the catalogue: every
// curated provider with a dispatchable row and no dedicated hook. fal and
// typesafe have no dispatchable row, so the generic hook leaves them alone.
const DEDICATED_PROVIDERS = new Set([...GATED, ...UNGATED].map(providerOf));
const GENERIC_PROVIDERS = [
  ...new Set(
    Object.values(CURATED)
      .flat()
      .map((row) => row.provider),
  ),
].filter(
  (provider) =>
    !DEDICATED_PROVIDERS.has(provider) && curatedRowsForProvider(provider).some((row) => row.api !== undefined),
);

/** Every (hook, provider) pair a hook answers for, the dedicated ones first. */
function answeredPairs(hooks: Map<string, Registration>): Array<{ id: string; provider: string; hook: Hook }> {
  return [
    ...[...GATED, ...UNGATED].map((id) => ({ id, provider: providerOf(id), hook: hooks.get(id)!.suppressBuiltInModel })),
    ...GENERIC_PROVIDERS.map((provider) => ({ id: GENERIC, provider, hook: hooks.get(GENERIC)!.suppressBuiltInModel })),
  ];
}

beforeEach(() => {
  authState = "present";
  authQueries.length = 0;
});

describe("the player-one-models entry", () => {
  it("is the plugin the boot trust hook names", () => {
    expect((entry as { id: string }).id).toBe("player-one-models");
  });

  it("registers the dedicated hooks and one generic hook for every other curated provider", () => {
    const { hooks, logs } = register();
    expect([...hooks.keys()].sort()).toEqual([...GATED, ...UNGATED, GENERIC].sort());
    expect(logs.join("\n")).toContain("registering curated suppression hooks");
    expect(logs.join("\n")).toContain(`all ${hooks.size} curated suppression hooks registered`);
  });

  it("every hook declines to answer for a provider that is not its own", () => {
    // A hook that answered for another provider would suppress rows it knows
    // nothing about; `undefined` means "no opinion", not "keep".
    const { hooks } = register();
    for (const [id, registration] of hooks) {
      expect(
        registration.suppressBuiltInModel({ provider: "some-other-provider", modelId: "x" }),
        id,
      ).toBeUndefined();
    }
  });
});

/**
 * What a hook returns for an id its provider does not curate: `{ suppress: true }`,
 * except that Amazon Bedrock also says why and names the row to choose, since a
 * pin it refuses is never moved for the operator (player-one-models,
 * amazonBedrockRefusal).
 */
function suppressedAs(provider: string, modelId: string): unknown {
  if (provider !== "amazon-bedrock") {
    return { suppress: true };
  }
  return {
    suppress: true,
    errorMessage: expect.stringMatching(
      new RegExp(`^amazon-bedrock/${modelId} .*Choose amazon-bedrock/global\\.anthropic\\.`),
    ),
  };
}

describe("suppression, with a credential present", () => {
  it("keeps every curated id and suppresses anything else, for every provider a hook answers for", () => {
    const { hooks } = register();
    for (const { id, provider, hook } of answeredPairs(hooks)) {
      const curated = curatedIdsOf(provider);
      expect(curated.length, `${id} ${provider} has no curated ids`).toBeGreaterThan(0);
      for (const modelId of curated) {
        expect(hook({ provider, modelId }), `${id} ${provider}/${modelId}`).toBeUndefined();
      }
      expect(hook({ provider, modelId: "not-a-curated-id" }), `${id} ${provider}`).toEqual(
        suppressedAs(provider, "not-a-curated-id"),
      );
    }
  });

  it("trims the model id before matching", () => {
    const { hooks } = register();
    const registration = hooks.get("player-one-curated-anthropic")!;
    const curated = curatedIdsOf("anthropic")[0]!;
    expect(
      registration.suppressBuiltInModel({ provider: "anthropic", modelId: `  ${curated}  ` }),
    ).toBeUndefined();
  });
});

describe("the credential gate", () => {
  const gatedPairs = (hooks: Map<string, Registration>) =>
    answeredPairs(hooks).filter(({ id }) => GATED.includes(id) || id === GENERIC);

  it("suppresses EVERY row of a gated provider when auth is positively absent", () => {
    authState = "absent";
    const { hooks } = register();
    for (const { id, provider, hook } of gatedPairs(hooks)) {
      // Even a curated id goes: without the credential the rows cannot be served.
      expect(hook({ provider, modelId: curatedIdsOf(provider)[0]! }), `${id} ${provider}`).toEqual({
        suppress: true,
      });
    }
  });

  it("FAILS OPEN on unknown: an unreadable profile store never blanks the picker", () => {
    authState = "unknown";
    const { hooks } = register();
    for (const { id, provider, hook } of gatedPairs(hooks)) {
      expect(hook({ provider, modelId: curatedIdsOf(provider)[0]! }), `${id} ${provider}`).toBeUndefined();
    }
  });

  it("leaves the ungated providers curated-but-visible with no credential at all", () => {
    // The deliberate asymmetry: a missing Anthropic key must surface as a
    // recoverable auth error on the call, not as model_not_found.
    authState = "absent";
    const { hooks } = register();
    for (const id of UNGATED) {
      const registration = hooks.get(id)!;
      const provider = providerOf(id);
      expect(registration.suppressBuiltInModel({ provider, modelId: curatedIdsOf(provider)[0]! }), id)
        .toBeUndefined();
      expect(registration.suppressBuiltInModel({ provider, modelId: "not-curated" }), id).toEqual(
        suppressedAs(provider, "not-curated"),
      );
    }
  });

  it("asks the auth probe with the provider aliases and env keys each gate owns", () => {
    // The aliases are not decoration: the bundled extensions write zai:default /
    // kimi:default, and an operator-renamed row or a legacy alias must still
    // count as a credential.
    authState = "absent";
    const { hooks } = register();
    for (const id of GATED) {
      hooks.get(id)!.suppressBuiltInModel({ provider: providerOf(id), modelId: "x" });
    }
    expect(authQueries).toEqual([
      { providers: ["xai"], envVars: ["XAI_API_KEY"] },
      { providers: ["zai", "z-ai"], envVars: ["ZAI_API_KEY", "Z_AI_API_KEY"] },
      { providers: ["moonshot"], envVars: ["MOONSHOT_API_KEY"] },
      {
        providers: ["kimi", "kimi-code", "kimi-coding"],
        envVars: ["KIMI_API_KEY", "KIMICODE_API_KEY"],
      },
    ]);
  });

  it("asks the auth probe with the provider's own id and its manifest env keys, for the generic hook", () => {
    authState = "absent";
    const { hooks } = register();
    expect(GENERIC_PROVIDERS.length, "the catalogue has a provider for the generic hook").toBeGreaterThan(0);
    for (const provider of GENERIC_PROVIDERS) {
      hooks.get(GENERIC)!.suppressBuiltInModel({ provider, modelId: "x" });
    }
    // A provider's own env vars, plus those of the provider its auth id
    // normalises to (a plan variant shares its base's key).
    const envVarsOf = (provider: string) => {
      const authId = normalizeProviderIdForAuth(provider);
      return [...new Set([...getProviderEnvVars(provider), ...(authId === provider ? [] : getProviderEnvVars(authId))])];
    };
    expect(authQueries).toEqual(
      GENERIC_PROVIDERS.map((provider) => ({ providers: [provider], envVars: envVarsOf(provider) })),
    );
  });

  it("asks nothing of the auth probe for an ungated provider", () => {
    const { hooks } = register();
    for (const id of UNGATED) {
      hooks.get(id)!.suppressBuiltInModel({ provider: providerOf(id), modelId: "x" });
    }
    expect(authQueries).toEqual([]);
  });
});
