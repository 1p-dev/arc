import { beforeEach, describe, expect, it, vi } from "vitest";
import { CURATED, CURATED_GOOGLE_IDS } from "easy/plugin-sdk/curated-models";

/**
 * The `easy-models` extension is what makes the picker show a curated subset
 * instead of every model a bundled provider knows about. Only its
 * `auth-state.ts` helper had tests; the nine suppression hooks -- their ids and,
 * more importantly, WHICH of them are credential-gated -- had none.
 *
 * The gating split is the part worth holding, and the module argues for it at
 * length: anthropic / openai / openai-codex are auth-INDEPENDENT, so a missing
 * or mid-reauth key surfaces as a recoverable auth error on the call rather
 * than a misleading `model_not_found`; xai / zai / moonshot / kimi are gated, so
 * a box without that credential never advertises rows it cannot serve. And the
 * gate is tri-state: only a POSITIVE "absent" suppresses, because an unreadable
 * profile store must never blank the picker.
 */

let authState: "present" | "absent" | "unknown" = "present";
const authQueries: Array<{ providers: string[]; envVars?: string[] }> = [];

vi.mock("../../easyclaw/extensions/easy-models/auth-state.js", () => ({
  providerAuthState: (providers: string[], envVars?: string[]) => {
    authQueries.push({ providers, envVars });
    return authState;
  },
}));

const entry = (await import("../../easyclaw/extensions/easy-models/index.js")).default;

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

const GATED = ["easy-curated-xai", "easy-curated-zai", "easy-curated-moonshot", "easy-curated-kimi"];
const UNGATED = [
  "easy-curated-anthropic",
  "easy-curated-openai",
  "easy-curated-openai-codex",
  "easy-curated-google",
  "easy-curated-cloud-ollama",
];
const PROVIDER_OF: Record<string, string> = {
  "easy-curated-anthropic": "anthropic",
  "easy-curated-openai": "openai",
  "easy-curated-openai-codex": "openai-codex",
  "easy-curated-xai": "xai",
  "easy-curated-google": "google",
  "easy-curated-cloud-ollama": "cloud-ollama",
  "easy-curated-zai": "zai",
  "easy-curated-moonshot": "moonshot",
  "easy-curated-kimi": "kimi",
};
const CURATED_OF: Record<string, readonly string[]> = {
  "easy-curated-anthropic": CURATED.anthropic.map((m) => m.id),
  "easy-curated-openai": CURATED.openai.map((m) => m.id),
  "easy-curated-openai-codex": CURATED.codex.map((m) => m.id),
  "easy-curated-xai": CURATED.xai.map((m) => m.id),
  "easy-curated-google": CURATED_GOOGLE_IDS,
  "easy-curated-cloud-ollama": CURATED.cloudOllama.map((m) => m.id),
  "easy-curated-zai": CURATED.zai.map((m) => m.id),
  "easy-curated-moonshot": CURATED.moonshot.map((m) => m.id),
  "easy-curated-kimi": CURATED.kimi.map((m) => m.id),
};

beforeEach(() => {
  authState = "present";
  authQueries.length = 0;
});

describe("the easy-models entry", () => {
  it("is the plugin the boot trust hook names", () => {
    expect((entry as { id: string }).id).toBe("easy-models");
  });

  it("registers exactly the nine curated suppression hooks", () => {
    const { hooks, logs } = register();
    expect([...hooks.keys()].sort()).toEqual([...GATED, ...UNGATED].sort());
    expect(logs.join("\n")).toContain("registering curated suppression hooks");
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

describe("suppression, with a credential present", () => {
  it("keeps every curated id and suppresses anything else, for all nine providers", () => {
    const { hooks } = register();
    for (const [id, registration] of hooks) {
      const provider = PROVIDER_OF[id]!;
      const curated = CURATED_OF[id]!;
      expect(curated.length, `${id} has no curated ids`).toBeGreaterThan(0);
      for (const modelId of curated) {
        expect(registration.suppressBuiltInModel({ provider, modelId }), `${id} ${modelId}`)
          .toBeUndefined();
      }
      expect(
        registration.suppressBuiltInModel({ provider, modelId: "not-a-curated-id" }),
        id,
      ).toEqual({ suppress: true });
    }
  });

  it("trims the model id before matching", () => {
    const { hooks } = register();
    const registration = hooks.get("easy-curated-anthropic")!;
    const curated = CURATED.anthropic[0]!.id;
    expect(
      registration.suppressBuiltInModel({ provider: "anthropic", modelId: `  ${curated}  ` }),
    ).toBeUndefined();
  });
});

describe("the credential gate", () => {
  it("suppresses EVERY row of a gated provider when auth is positively absent", () => {
    authState = "absent";
    const { hooks } = register();
    for (const id of GATED) {
      const registration = hooks.get(id)!;
      const provider = PROVIDER_OF[id]!;
      // Even a curated id goes: without the credential the rows cannot be served.
      expect(registration.suppressBuiltInModel({ provider, modelId: CURATED_OF[id]![0]! }), id)
        .toEqual({ suppress: true });
    }
  });

  it("FAILS OPEN on unknown: an unreadable profile store never blanks the picker", () => {
    authState = "unknown";
    const { hooks } = register();
    for (const id of GATED) {
      const registration = hooks.get(id)!;
      const provider = PROVIDER_OF[id]!;
      expect(registration.suppressBuiltInModel({ provider, modelId: CURATED_OF[id]![0]! }), id)
        .toBeUndefined();
    }
  });

  it("leaves the ungated providers curated-but-visible with no credential at all", () => {
    // The deliberate asymmetry: a missing Anthropic key must surface as a
    // recoverable auth error on the call, not as model_not_found.
    authState = "absent";
    const { hooks } = register();
    for (const id of UNGATED) {
      const registration = hooks.get(id)!;
      const provider = PROVIDER_OF[id]!;
      expect(registration.suppressBuiltInModel({ provider, modelId: CURATED_OF[id]![0]! }), id)
        .toBeUndefined();
      expect(registration.suppressBuiltInModel({ provider, modelId: "not-curated" }), id).toEqual({
        suppress: true,
      });
    }
  });

  it("asks the auth probe with the provider aliases and env keys each gate owns", () => {
    // The aliases are not decoration: the bundled extensions write zai:default /
    // kimi:default, and an operator-renamed row or a legacy alias must still
    // count as a credential.
    authState = "absent";
    const { hooks } = register();
    for (const id of GATED) {
      hooks.get(id)!.suppressBuiltInModel({ provider: PROVIDER_OF[id]!, modelId: "x" });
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

  it("asks nothing of the auth probe for an ungated provider", () => {
    const { hooks } = register();
    for (const id of UNGATED) {
      hooks.get(id)!.suppressBuiltInModel({ provider: PROVIDER_OF[id]!, modelId: "x" });
    }
    expect(authQueries).toEqual([]);
  });
});
