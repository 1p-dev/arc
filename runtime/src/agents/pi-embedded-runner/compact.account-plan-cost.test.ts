import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import {
  getApiKeyForModelMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
  resolveModelMock,
  sessionCompactImpl,
  sessionMessages,
} from "./compact.hooks.harness.js";

/**
 * The account-plan cost seam on an explicit compaction: compact.ts hands the
 * compaction session a model priced for the account it resolved, so the
 * system-call figures a compaction writes are zero under an account on a plan
 * and the listed price under a per-token one.
 *
 * The provider is the fixture's priced provider with the plan switch
 * (runtime/test/fixtures/models/player-one-fixture-l5-plan.jsonc), installed from the
 * compaction's own module registry after the harness resets it.
 */

const storeState = vi.hoisted(() => ({ store: undefined as AuthProfileStore | undefined }));

vi.mock("../auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) =>
      storeState.store ?? actual.ensureAuthProfileStore(...args),
  };
});

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LISTED = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

let compactEmbeddedPiSessionDirect: Awaited<
  ReturnType<typeof loadCompactHooksHarness>
>["compactEmbeddedPiSessionDirect"];
let createHeadlessAgentSession: ReturnType<typeof vi.fn>;
let uninstallFixture: (() => void) | undefined;
let provider = "";
let modelId = "";

beforeAll(async () => {
  const loaded = await loadCompactHooksHarness();
  compactEmbeddedPiSessionDirect = loaded.compactEmbeddedPiSessionDirect;
  // The session factory the harness mocked, read from the same registry compact.ts uses.
  createHeadlessAgentSession = (await import("../pi-agent-session.runtime.js"))
    .createHeadlessAgentSession as unknown as ReturnType<typeof vi.fn>;
  const helpers = await import("../../../test/helpers/models.js");
  uninstallFixture = helpers.installFixtureCatalogue();
  const plan = helpers.fixtureModel("plan-priced");
  provider = plan.provider;
  modelId = plan.id;
});

afterAll(() => {
  uninstallFixture?.();
  storeState.store = undefined;
});

beforeEach(() => {
  resetCompactHooksHarnessMocks();
  createHeadlessAgentSession.mockClear();
  sessionCompactImpl.mockResolvedValue({
    summary: "summary",
    firstKeptEntryId: "entry-1",
    tokensBefore: 120,
    details: { ok: true },
  });
  sessionMessages.splice(
    0,
    sessionMessages.length,
    { role: "user", content: "hello", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
  );
  resolveModelMock.mockReturnValue({
    model: {
      provider,
      api: "openai-completions",
      id: modelId,
      input: ["text"],
      cost: { ...LISTED },
      contextWindow: 128_000,
      maxTokens: 8_000,
    },
    error: null,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  } as never);
  storeState.store = {
    version: 1,
    profiles: {
      [`${provider}:flat`]: { type: "api_key", provider, metadata: accountPlanMetadata(true) },
      [`${provider}:metered`]: { type: "api_key", provider, metadata: accountPlanMetadata(false) },
    } as AuthProfileStore["profiles"],
  };
});

async function compactUnder(account: string) {
  getApiKeyForModelMock.mockResolvedValue({
    apiKey: `fixture-key-${account}`, // secret-scan-ok: test fixture
    mode: "api-key",
    profileId: `${provider}:${account}`,
    source: `profile:${provider}:${account}`,
  });
  await compactEmbeddedPiSessionDirect({
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp",
    agentDir: "/tmp/agent",
    provider,
    model: modelId,
  } as never);
  const call = createHeadlessAgentSession.mock.calls.at(-1)?.[0] as { model?: { cost?: unknown } } | undefined;
  return call?.model?.cost;
}

describe("an explicit compaction is priced for the account it resolved", () => {
  it("hands the compaction session a zero cost under an account on a plan", async () => {
    expect(await compactUnder("flat")).toEqual(ZERO);
  });

  it("hands it the listed price under a per-token account", async () => {
    expect(await compactUnder("metered")).toEqual(LISTED);
  });
});
