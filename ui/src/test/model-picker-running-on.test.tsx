/** @vitest-environment jsdom */

/**
 * The model picker of a started chat on a harness: where the chat runs, what chose that, and who pays. The runtime's
 * answers are stubbed at the gateway; the readers and the picker are the real ones.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const mocks = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: () => () => {},
    onStatus: () => () => {},
  },
  models: [] as unknown[],
  agents: [] as unknown[],
  started: true,
  picked: null as string | null,
  mobile: false,
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(mocks.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => mocks.agents,
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    providers: [],
    loading: false,
    error: null,
  }),
  useSingleModelLookup: () => ({ model: mocks.models[0] ?? null, settled: true }),
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: null }) }));
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.mobile }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => {
    const model = mocks.models[0] as ModelChoice;
    const ref = `${model.provider}/${model.id}`;
    return {
      activeModel: mocks.picked,
      effectiveModel: ref,
      routingModel: ref,
      agentId: "robin",
      modelReady: true,
      activeEffort: null,
      routeThinking: null,
      routedEntryEfforts: null,
      activeFast: null,
      pendingApply: false,
      modelFallback: null,
      isChatStarted: () => mocks.started,
      selectModel: vi.fn(),
      selectEffort: vi.fn(),
      selectFast: vi.fn(),
      cancelQueuedModelChange: () => false,
    };
  },
}));

import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { invalidateProviderAccounts } from "@/gateway/providerAccounts";
import type { HarnessChatModels } from "@/lib/harness-chat-models";
import { harnessChosenBySentence, readHarnessChosenBy } from "@/lib/harnessChosenBy";

const CHAT = "agent:robin:acp:one";
const WORK_PC = { name: "Work PC", nodeId: "node-1" };
const ON_WORK_PC = { kind: "harness", harness: "claude", place: "sidekick", computer: WORK_PC };
const ON_ANTIGRAVITY = { ...ON_WORK_PC, harness: "antigravity", signInHome: "work" };

const pool = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  isDefault: id === "default",
  accountOrder: ["anthropic:studio"],
  strategy: { kind: "inherit" },
  accountCount: 1,
  allowedHarnessesPolicy: { mode: "all-compatible" },
  harnessSignInRefs: ["google:node-1:work"],
  harnessSignIns: [
    { profileId: "google:node-1:work", provider: "google", nodeId: "node-1", home: "work", status: "signed-in", available: true },
  ],
  ...over,
});
const poolsWith = (over: Record<string, unknown>) => ({
  defaultPoolId: "default",
  pools: [pool("default", "Default Pool"), pool("work", "Work Pool", over)],
});
const studio = (over: Record<string, unknown> = {}) => ({
  id: "anthropic:studio",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Studio",
  account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Max 20x", fetchedAt: 1 },
  ...over,
});
/** As the runtime sends it; without an adapter and a label the page reads no router at all. */
const ROUTER = { adapter: "router", connectionProfileId: "router:one", prefix: "a1", ref: "1", label: "Router" };
/** The account Arc expects at each sign-in, which is also the one its computer shows unless a test says otherwise. */
const EXPECTED: Record<string, string> = { home: "home@example.com", work: "shop@example.com" };
const googleSignIn = (home: string, over: Record<string, unknown> = {}) => ({
  id: `google:node-1:${home}`,
  provider: "google",
  source: "profile",
  type: "machine",
  routable: false,
  machineSignIn: { nodeId: "node-1", status: "signed-in", statusAt: 1, email: EXPECTED[home] },
  ...over,
});
const ORDINARY = { id: "robin", name: "Robin", executionKind: "embedded" };
const harnessAgent = (id: string) => ({ id: "robin", name: "Robin", executionKind: "acp", harness: { id } });
const effectivePool = (over: Record<string, unknown> = {}) => ({
  sessionKey: CHAT,
  harness: "claude",
  projectId: "shop",
  source: "project",
  poolId: "work",
  poolName: "Work Pool",
  unreadable: false,
  ...over,
});
const signIn = (
  home: string,
  customName: string,
  email: string | null = EXPECTED[home],
  over: Record<string, unknown> = {},
) => ({
  id: `Work PC:home:${home}`,
  profileId: `google:node-1:${home}`,
  storeId: `home:${home}`,
  nodeId: WORK_PC.nodeId,
  home,
  customName,
  email,
  plan: "Google AI Ultra",
  signedIn: true,
  probeStatus: "ok",
  ...over,
});

let row: Record<string, unknown>;
let answers: Record<string, unknown>;

const section = () => document.querySelector<HTMLElement>("[data-running-on-section]");
const payer = () => document.querySelector<HTMLElement>("[data-running-on-payer]");
const asked = (method: string) => mocks.gateway.request.mock.calls.filter(([name]) => name === method);

/** Waits for the payer to be read, whatever it then says. */
const settledPayer = () =>
  waitFor(() => {
    expect(section()).toHaveTextContent("Running on");
    expect(section()).not.toHaveTextContent("Checking");
  });

async function openPicker(onNewChat = vi.fn(), harness?: HarnessChatModels) {
  render(
    <MemoryRouter>
      <ModelEffortPicker harnessChatKey={CHAT} onNewChat={onNewChat} harness={harness} disableRunOn />
    </MemoryRouter>,
  );
  await act(async () => {
    fireEvent.click(document.querySelector("[data-composer-model-trigger]")!);
  });
  await screen.findByRole("dialog", { name: "Choose a model" });
  return onNewChat;
}

beforeEach(() => {
  invalidateProviderAccounts();
  mocks.models = [{ ...fixtureModel("api-flagship"), connected: true }];
  mocks.agents = [harnessAgent("claude")];
  mocks.picked = null;
  mocks.started = true;
  mocks.mobile = false;
  row = {
    key: CHAT,
    projectId: "shop",
    sessionTarget: ON_WORK_PC,
    harnessChosenBy: { by: "you" },
    providerAccount: { profileId: "anthropic:studio", source: "harness-pin" },
  };
  answers = {
    "pools.list": poolsWith({}),
    "onboard.status": { providers: [studio(), googleSignIn("home"), googleSignIn("work")] },
    "cooldowns.list": { cooldowns: [] },
    "providers.health": { issues: [] },
    "agent.harness.models": { agentId: "robin", harness: "claude", models: [], running: "anthropic/claude-opus-5-6" },
    "routing.test": { activePool: { id: "work", name: "Work Pool", source: "project", exists: true } },
    "harnesses.pool.effective": effectivePool(),
    "harnesses.signIns.list": { signIns: [signIn("home", "Personal Google"), signIn("work", "Workshop Google")] },
  };
  mocks.gateway.request.mockReset();
  mocks.gateway.request.mockImplementation(async (method: string) => {
    if (method === "sessions.list") return { ok: true, payload: { sessions: [row] } };
    if (method in answers) {
      return answers[method] === null
        ? { ok: false, error: { message: "The store is busy." } }
        : { ok: true, payload: answers[method] };
    }
    return { ok: true, payload: {} };
  });
});
afterEach(cleanup);

describe("a started chat on a harness", () => {
  it("says where it runs, why, and which account and pool pay", async () => {
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio"));
    expect(section()).toHaveTextContent("Running on Claude Code · Work PC");
    expect(section()).toHaveTextContent("You picked it for this chat. A chat stays where it started.");
    expect(payer()).toHaveTextContent("Studio (Claude Max 20x) · Work Pool, this project's pool");
  });

  it("closes the picker and starts a new chat from New chat", async () => {
    const onNewChat = await openPicker();
    await waitFor(() => expect(section()).toHaveTextContent("Running on"));
    fireEvent.click(document.querySelector("[data-running-on-new-chat]")!);
    expect(onNewChat).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a model" })).toBeNull());
  });

  it.each([undefined, null, { by: "someone" }, "you"])("gives no reason when the runtime sends %j", async (sent) => {
    row.harnessChosenBy = sent;
    await openPicker();
    await waitFor(() => expect(section()).toHaveTextContent("Running on"));
    expect(section()!.querySelectorAll("p")[1].textContent).toBe("A chat stays where it started.");
  });

  it("calls Arc's own computer this installation", async () => {
    row.sessionTarget = { kind: "harness", harness: "claude", place: "gateway" };
    await openPicker();
    await waitFor(() => expect(section()).toHaveTextContent("Running on Claude Code · this installation"));
  });

  it("names the sign-in the chat started on, not another of the same computer", async () => {
    mocks.agents = [harnessAgent("antigravity")];
    row.sessionTarget = ON_ANTIGRAVITY;
    row.providerAccount = undefined;
    await openPicker();
    await waitFor(() =>
      expect(payer()).toHaveTextContent("Workshop Google (Google AI Ultra) · Work Pool, this project's pool"),
    );
    expect(section()).toHaveTextContent("Running on Antigravity · Work PC");
    expect(section()).not.toHaveTextContent("Personal Google");
  });

  it("names the pool alone before any account has served the chat", async () => {
    row.providerAccount = undefined;
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("puts New chat under the words on a phone, and beside them on a desktop", async () => {
    mocks.mobile = true;
    await openPicker();
    await waitFor(() => expect(payer()).not.toBeNull());
    const words = () => section()!.querySelector("p")!.parentElement!;
    expect(words().querySelector("[data-running-on-new-chat]")).not.toBeNull();
    cleanup();
    mocks.mobile = false;
    await openPicker();
    await waitFor(() => expect(payer()).not.toBeNull());
    expect(words().querySelector("[data-running-on-new-chat]")).toBeNull();
    expect(section()!.querySelector("[data-running-on-new-chat]")).not.toBeNull();
  });
});

describe("the pool that pays", () => {
  beforeEach(() => {
    answers["harnesses.pool.effective"] = effectivePool({ source: "harness", poolId: "work" });
    answers["routing.test"] = {
      activePool: { id: "default", name: "Default Pool", source: "default", exists: true },
    };
  });

  it("is the harness's own fallback for a harness agent", async () => {
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Work Pool, Claude Code's harness default"));
  });

  it("is the Default Pool for an ordinary agent with no pool set", async () => {
    answers["harnesses.pool.effective"] = effectivePool({
      source: "agent",
      poolId: "default",
      poolName: "Default Pool",
    });
    mocks.agents = [ORDINARY];
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Default Pool, no chat, agent or project pool is set"));
  });

  // The runtime then took the agent for a harness's own, so one of the two reads is wrong.
  it.each([
    ["the harness's own pool", { source: "harness", poolId: "work" }],
    ["a harness's pool that can't be read", { source: "harness", poolId: null, poolName: null, unreadable: true }],
    ["the harness's own account list", { source: "legacy", poolId: null, poolName: null }],
  ])("isn't named for an ordinary agent when the runtime names %s", async (_name, answer) => {
    answers["harnesses.pool.effective"] = effectivePool(answer);
    mocks.agents = [ORDINARY];
    await openPicker();
    await settledPayer();
    expect(section()).not.toHaveTextContent(/Paid by|account list|Pool/);
  });

  it("is the agent's own when that is set to the Default Pool", async () => {
    answers["harnesses.pool.effective"] = effectivePool({
      source: "agent",
      poolId: "default",
      poolName: "Default Pool",
    });
    answers["routing.test"] = { activePool: { id: "default", name: "Default Pool", source: "agent", exists: true } };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Default Pool, this agent's own pool"));
  });

  it("isn't named while the roster doesn't have the agent", async () => {
    mocks.agents = [];
    await openPicker();
    await settledPayer();
    expect(section()).not.toHaveTextContent(/Paid by|Pool/);
  });

  it("is said to be unread when its read fails", async () => {
    answers["harnesses.pool.effective"] = null;
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Couldn't read which pool pays."));
  });

  it("says a deleted pool pays for nothing, and names no account", async () => {
    answers["harnesses.pool.effective"] = effectivePool({ poolId: "gone", poolName: "gone" });
    await openPicker();
    await waitFor(() =>
      expect(payer()?.textContent).toBe("The account pool set here was deleted, so this chat can't continue."),
    );
  });

  it.each([
    [
      "can't be read",
      { poolId: "work", poolName: null, unreadable: true },
      "The account pool for this chat can't be read, so this chat can't continue.",
    ],
    ["isn't named by the answer", { poolId: null, poolName: null }, "Couldn't read which pool pays."],
  ])("is said in a sentence when it %s", async (_name, answer, words) => {
    answers["harnesses.pool.effective"] = effectivePool(answer);
    await openPicker();
    await waitFor(() => expect(payer()?.textContent).toBe(words));
  });

  it("is the harness's own account list for its own agent while no pool is bound", async () => {
    answers["harnesses.pool.effective"] = effectivePool({ source: "legacy", poolId: null, poolName: null });
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Claude Code's own account list"));
  });

  it("isn't named for a chat on another harness than its agent's while no pool is bound", async () => {
    mocks.agents = [harnessAgent("codex")];
    answers["harnesses.pool.effective"] = effectivePool({ source: "legacy", poolId: null, poolName: null });
    await openPicker();
    await settledPayer();
    expect(section()).not.toHaveTextContent(/Paid by|account list|Pool/);
  });
});

describe("the account that pays", () => {
  const POOL_ALONE = "Work Pool, this project's pool";

  it.each<[string, () => void]>([
    ["left the pool since", () => (answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:other"] }))],
    ["was removed", () => (answers["onboard.status"] = { providers: [] })],
    ["is switched off", () => (answers["onboard.status"] = { providers: [studio({ disabled: { until: null, setAt: 1 } })] })],
    [
      "is off in Arc",
      // The runtime always sends the default too; the page reads no switch without it.
      () => (answers["onboard.status"] = { providers: [studio({ uses: { arc: { allowed: false, default: "on" } } })] }),
    ],
    [
      "is resting at a limit",
      () =>
        (answers["cooldowns.list"] = {
          cooldowns: [{ profileId: "anthropic:studio", until: Date.now() + 60_000, reason: "limit" }],
        }),
    ],
    ["may be resting, which can't be read", () => (answers["cooldowns.list"] = null)],
    [
      "has a sign-in that is dead",
      () =>
        (answers["providers.health"] = {
          issues: [{ profileId: "anthropic:studio", provider: "anthropic", source: "oauth_refresh", reason: "auth_permanent" }],
        }),
    ],
    ["may have a dead sign-in, which can't be read", () => (answers["providers.health"] = null)],
    [
      "is another provider's than the agent's default, with no pick on the chat",
      () =>
        (answers["agent.harness.models"] = {
          agentId: "robin",
          harness: "claude",
          models: [],
          running: "anthropic/claude-opus-5-6",
          agentDefault: "openai/gpt-6-sol",
        }),
    ],
    [
      "is behind a router and another of its provider's models is picked",
      () => {
        answers["onboard.status"] = { providers: [studio({ via: ROUTER })] };
        mocks.picked = "anthropic/claude-sonnet-5-6";
      },
    ],
    [
      "was picked for the chat, since another of the pool may stand in for it",
      () => (row.providerAccount = { profileId: "anthropic:studio", source: "override-user" }),
    ],
    [
      "is another provider's than the model that runs",
      () => (answers["agent.harness.models"] = { agentId: "robin", harness: "claude", models: [], running: "openai/gpt-6-sol" }),
    ],
    ["is another provider's than the model picked next", () => (mocks.picked = "openai/gpt-6-sol")],
    ["can't be matched to a model", () => (answers["agent.harness.models"] = null)],
  ])("isn't named when it %s: the pool stands alone", async (_name, change) => {
    change();
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });
});

describe("an account that stands", () => {
  it.each<[string, () => void]>([
    [
      "the chat has a pick, whatever the agent's default is",
      () => {
        mocks.picked = "anthropic/claude-opus-5-6";
        answers["agent.harness.models"] = {
          agentId: "robin",
          harness: "claude",
          models: [],
          running: "anthropic/claude-opus-5-6",
          agentDefault: "openai/gpt-6-sol",
        };
      },
    ],
    [
      "only another account has an issue",
      () => (answers["providers.health"] = { issues: [{ profileId: "anthropic:other", source: "oauth_refresh" }] }),
    ],
  ])("is named when %s", async (_name, change) => {
    change();
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio"));
  });
});

describe("the model the next message goes to", () => {
  const CLAUDE = "anthropic/claude-opus-5-6";
  const GPT = "openai/gpt-6-sol";
  const readAs: HarnessChatModels = {
    agentId: "robin",
    harness: "claude",
    models: [CLAUDE, GPT],
    source: "arc",
    running: CLAUDE,
  };

  it("lets the account be named when the model shown, the runtime's and the pick are its provider's", async () => {
    mocks.picked = CLAUDE;
    await openPicker(vi.fn(), { ...readAs, readAs });
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x)"));
  });

  // The picker then shows the model that answered, while the next message still asks for the pick.
  it("is the stored pick, also while another model answered in its place", async () => {
    mocks.picked = GPT;
    await openPicker(vi.fn(), { ...readAs, pickSetAside: true, readAs });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  // The picker's own copy leaves the agent's default out; the runtime's answer has it.
  it("may be the agent's default once the pick is cleared, while the chat still runs the old model", async () => {
    await openPicker(vi.fn(), { ...readAs, readAs: { ...readAs, agentDefault: GPT } });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  // An ordinary agent's chat: the picker gets a stand-in for the runtime's answer until that is read.
  it("isn't known from the model that answered last alone, while the runtime's answer isn't read", async () => {
    mocks.agents = [ORDINARY];
    const unread: HarnessChatModels = { agentId: "", harness: "claude", models: [], source: "none" };
    await openPicker(vi.fn(), { ...unread, running: CLAUDE, readAs: unread });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("isn't settled while the runtime says the chat runs another provider's than the one that answered", async () => {
    await openPicker(vi.fn(), { ...readAs, readAs: { ...readAs, running: GPT } });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("still names the account when useStartedHarnessChat cleared display running before a reply, while the runtime answered running", async () => {
    mocks.agents = [ORDINARY];
    const { running: _cleared, ...withoutDisplayRunning } = readAs;
    await openPicker(vi.fn(), { ...withoutDisplayRunning, readAs: { ...readAs, agentDefault: CLAUDE } });
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x)"));
    cleanup();
    // Still fails closed when the agent default belongs to another provider.
    await openPicker(vi.fn(), { ...withoutDisplayRunning, readAs: { ...readAs, agentDefault: GPT } });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("doesn't name a router account until models.running is known too, and names it once models.running matches", async () => {
    mocks.agents = [ORDINARY];
    answers["onboard.status"] = { providers: [studio({ via: ROUTER })] };
    const { running: _cleared, ...withoutDisplayRunning } = readAs;
    // With models.running cleared before a reply, the router's servedModels may lack the model (protocol-proxy-account-walk.ts:368).
    await openPicker(vi.fn(), { ...withoutDisplayRunning, readAs: { ...readAs, agentDefault: CLAUDE } });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
    cleanup();
    // Once models.running is present and every candidate model matches it, the router account is named.
    await openPicker(vi.fn(), { ...readAs, readAs: { ...readAs, agentDefault: CLAUDE } });
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x)"));
    cleanup();
    // If models.running is present but another same-provider model may run next, the router account isn't named.
    const SONNET = "anthropic/claude-sonnet-5-6";
    await openPicker(vi.fn(), { ...readAs, readAs: { ...readAs, agentDefault: SONNET } });
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("doesn't name a router account in a harness agent's own chat before a model-named reply (no models.readAs)", async () => {
    answers["onboard.status"] = { providers: [studio({ via: ROUTER })] };
    // Before any model-named reply, useStartedHarnessChat.ts:192 returns raw runtime models without readAs, whose
    // running is only what the runtime expects (not a reply the router already served).
    await openPicker(vi.fn(), readAs);
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
    cleanup();
    // Same when useChatPayer asks agent.harness.models directly (no readAs).
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
    cleanup();
    // Once a model-named reply has arrived (models.readAs is set) and matches nextModels, the router account is named.
    await openPicker(vi.fn(), { ...readAs, readAs });
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x)"));
    cleanup();
    // A direct non-router account is still named without readAs.
    answers["onboard.status"] = { providers: [studio()] };
    await openPicker(vi.fn(), readAs);
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x)"));
  });
});

describe("a pay-per-use key when the pool also holds a plan (planFor)", () => {
  const POOL_ALONE = "Work Pool, this project's pool";
  const apiKey = (over: Record<string, unknown> = {}) => ({
    id: "anthropic:billing-key",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    customName: "Anthropic API",
    ...over,
  });
  const includedPlan = (over: Record<string, unknown> = {}) => ({
    id: "anthropic:included",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    accountKind: "included",
    customName: "Included Plan",
    ...over,
  });

  beforeEach(() => {
    row.providerAccount = { profileId: "anthropic:billing-key", source: "harness-pin" };
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:studio", "anthropic:billing-key"] });
    answers["onboard.status"] = { providers: [studio(), apiKey()] };
  });

  it.each<[string, () => void]>([
    ["a subscription plan stands in the pool (default spread placement)", () => {}],
    [
      "a subscription plan sits after the key in default spread placement",
      () => (answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:billing-key", "anthropic:studio"] })),
    ],
    [
      "a subscription plan sits ahead of the key in fill placement",
      () =>
        (answers["pools.list"] = poolsWith({
          placement: "fill",
          accountOrder: ["anthropic:studio", "anthropic:billing-key"],
        })),
    ],
    [
      "an included plan stands in the pool",
      () => {
        answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:included", "anthropic:billing-key"] });
        answers["onboard.status"] = { providers: [includedPlan(), apiKey()] };
      },
    ],
    [
      "the plan is switched off only for agents (operator's own chat can still return to it)",
      () =>
        (answers["onboard.status"] = {
          providers: [studio({ uses: { arc: { allowed: true, default: "on" }, agents: { allowed: false, default: "on" } } }), apiKey()],
        }),
    ],
    [
      "the plan only has a model-scoped cooldown for a different model",
      () =>
        (answers["cooldowns.list"] = {
          cooldowns: [
            {
              profileId: "anthropic:studio",
              provider: "anthropic",
              label: "Studio",
              until: Date.now() + 60_000,
              reason: "limit",
              scope: "model",
              models: ["claude-sonnet-5-6"],
            },
          ],
        }),
    ],
  ])("doesn't name the key when %s", async (_name, change) => {
    change();
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });

  it.each<[string, () => void]>([
    [
      "the plan rests at an account-wide limit",
      () =>
        (answers["cooldowns.list"] = {
          cooldowns: [{ profileId: "anthropic:studio", until: Date.now() + 60_000, reason: "limit", scope: "account" }],
        }),
    ],
    [
      "the plan rests on a model-scoped cooldown covering the chat's model",
      () =>
        (answers["cooldowns.list"] = {
          cooldowns: [
            {
              profileId: "anthropic:studio",
              provider: "anthropic",
              label: "Studio",
              until: Date.now() + 60_000,
              reason: "limit",
              scope: "model",
              models: ["claude-opus-5-6"],
            },
          ],
        }),
    ],
    [
      "the plan has a dead sign-in",
      () =>
        (answers["providers.health"] = {
          issues: [{ profileId: "anthropic:studio", provider: "anthropic", source: "oauth_refresh", reason: "auth_permanent" }],
        }),
    ],
    [
      "the plan is disabled by the operator",
      () => (answers["onboard.status"] = { providers: [studio({ disabled: { until: null, setAt: 1 } }), apiKey()] }),
    ],
    [
      "the plan is switched off in Arc",
      () =>
        (answers["onboard.status"] = {
          providers: [studio({ uses: { arc: { allowed: false, default: "on" } } }), apiKey()],
        }),
    ],
    [
      "the plan is kept only for explicit picks (not routable)",
      () => (answers["onboard.status"] = { providers: [studio({ routable: false }), apiKey()] }),
    ],
    [
      "the pool uses fill placement with the key ahead of the plan",
      () =>
        (answers["pools.list"] = poolsWith({
          placement: "fill",
          accountOrder: ["anthropic:billing-key", "anthropic:studio"],
        })),
    ],
    [
      "the provider does not rotate accounts (noAccountRotation)",
      () =>
        (answers["onboard.status"] = {
          providers: [studio(), apiKey({ catalogueAccount: { noAccountRotation: true } })],
        }),
    ],
    [
      "the pool holds only pay-per-use keys (no plan)",
      () => {
        const secondKey = apiKey({ id: "anthropic:backup-key", customName: "Backup Key" });
        answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:backup-key", "anthropic:billing-key"] });
        answers["onboard.status"] = { providers: [secondKey, apiKey()] };
      },
    ],
    [
      "the plan belongs to a different provider",
      () => {
        const otherPlan = studio({ id: "openai:plus", provider: "openai", customName: "OpenAI Plus" });
        answers["pools.list"] = poolsWith({ accountOrder: ["openai:plus", "anthropic:billing-key"] });
        answers["onboard.status"] = { providers: [otherPlan, apiKey()] };
      },
    ],
  ])("still names the key when %s", async (_name, change) => {
    change();
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Anthropic API · Work Pool, this project's pool"));
  });
});

describe("a model billed differently from its account (ownerBilling)", () => {
  const POOL_ALONE = "Work Pool, this project's pool";
  const AT = "2026-12-25T00:00:00Z";
  const override = (mode: "pay_per_use" | "flat_rate" | "free") => ({ mode, by: "operator", at: AT });
  const apiKey = (over: Record<string, unknown> = {}) => ({
    id: "anthropic:billing-key",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    customName: "Anthropic API",
    ...over,
  });

  it("names only the pool when the account that would be named has a per-model ownerBilling override for nextModels", async () => {
    answers["onboard.status"] = {
      providers: [
        studio({
          ownerBilling: { configurable: true, default: override("flat_rate"), models: { "claude-opus-5-6": override("pay_per_use") } },
        }),
      ],
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
    cleanup();
    // Same for an api key whose model override matches case-insensitively.
    row.providerAccount = { profileId: "anthropic:billing-key", source: "harness-pin" };
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:billing-key"] });
    answers["onboard.status"] = {
      providers: [
        apiKey({
          ownerBilling: { configurable: true, models: { "Claude-Opus-5-6": override("flat_rate") } },
        }),
      ],
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });

  it("names only the pool when a pay-per-use key shares a pool with another api account that overrides nextModels", async () => {
    const otherApi = apiKey({
      id: "anthropic:custom",
      customName: "Custom Gateway",
      ownerBilling: { configurable: true, models: { "claude-opus-5-6": override("flat_rate") } },
    });
    row.providerAccount = { profileId: "anthropic:billing-key", source: "harness-pin" };
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:custom", "anthropic:billing-key"] });
    answers["onboard.status"] = { providers: [otherApi, apiKey()] };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });

  it("still names the account when ownerBilling has only a connection default or overrides only other models", async () => {
    answers["onboard.status"] = {
      providers: [
        studio({
          ownerBilling: {
            configurable: true,
            default: override("flat_rate"),
            models: { "claude-sonnet-5-6": override("pay_per_use") },
          },
        }),
      ],
    };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x) · Work Pool, this project's pool"));
    cleanup();
    // Another api account whose per-model override is only for a different model does not hide the key.
    const otherApi = apiKey({
      id: "anthropic:custom",
      customName: "Custom Gateway",
      ownerBilling: { configurable: true, models: { "claude-sonnet-5-6": override("flat_rate") } },
    });
    row.providerAccount = { profileId: "anthropic:billing-key", source: "harness-pin" };
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:custom", "anthropic:billing-key"] });
    answers["onboard.status"] = { providers: [otherApi, apiKey()] };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Anthropic API · Work Pool, this project's pool"));
    cleanup();
    // Another api account with a matching override that rests at a limit (or sits behind in fill) still lets the key be named.
    const restingOther = apiKey({
      id: "anthropic:custom",
      customName: "Custom Gateway",
      ownerBilling: { configurable: true, models: { "claude-opus-5-6": override("flat_rate") } },
    });
    answers["onboard.status"] = { providers: [restingOther, apiKey()] };
    answers["cooldowns.list"] = {
      cooldowns: [{ profileId: "anthropic:custom", until: Date.now() + 60_000, reason: "limit", scope: "account" }],
    };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Anthropic API · Work Pool, this project's pool"));
    cleanup();
    answers["cooldowns.list"] = { cooldowns: [] };
    answers["pools.list"] = poolsWith({
      placement: "fill",
      accountOrder: ["anthropic:billing-key", "anthropic:custom"],
    });
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Anthropic API · Work Pool, this project's pool"));
  });
});

describe("a routing entry that names an account (model@account)", () => {
  const POOL_ALONE = "Work Pool, this project's pool";
  const OPUS = "anthropic/claude-opus-5-6";
  const SONNET = "anthropic/claude-sonnet-5-6";
  const workAcct = (over: Record<string, unknown> = {}) =>
    studio({ id: "anthropic:work", customName: "Work", ...over });
  const apiKey = (over: Record<string, unknown> = {}) => ({
    id: "anthropic:billing-key",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    customName: "Anthropic API",
    ...over,
  });

  it("doesn't name another account on the chat's row when the entry names a different account, even while the entry's account rests", async () => {
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:work", "anthropic:studio"] });
    answers["onboard.status"] = { providers: [workAcct(), studio()] };
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [OPUS],
      source: "arc",
      running: OPUS,
      entryAccounts: { [OPUS]: "anthropic:work" },
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
    cleanup();
    // Even while anthropic:work rests at a limit, the stand-in is memory-only (sticky.ts:52) and lost on restart.
    answers["cooldowns.list"] = {
      cooldowns: [{ profileId: "anthropic:work", until: Date.now() + 60_000, reason: "limit", scope: "account" }],
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });

  it("still names the account when the chat's row matches the routing entry's named account", async () => {
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [OPUS],
      source: "arc",
      running: OPUS,
      entryAccounts: { [OPUS]: "anthropic:studio" },
    };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio (Claude Max 20x) · Work Pool, this project's pool"));
  });

  it("keeps naming a pay-per-use key when the routing entry explicitly names that key (pool.ts:739 skips planFor)", async () => {
    row.providerAccount = { profileId: "anthropic:billing-key", source: "harness-pin" };
    answers["pools.list"] = poolsWith({ accountOrder: ["anthropic:studio", "anthropic:billing-key"] });
    answers["onboard.status"] = { providers: [studio(), apiKey()] };
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [OPUS],
      source: "arc",
      running: OPUS,
      entryAccounts: { [OPUS]: "anthropic:billing-key" },
    };
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Anthropic API · Work Pool, this project's pool"));
  });

  it("doesn't name the chat's row when a picked next model's routing entry names another account", async () => {
    mocks.picked = SONNET;
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [OPUS, SONNET],
      source: "arc",
      running: OPUS,
      entryAccounts: { [SONNET]: "anthropic:work" },
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });

  it("doesn't name an account when agent.harness.models reports source unreadable (entryAccounts unreadable)", async () => {
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [],
      source: "unreadable",
      running: OPUS,
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
    cleanup();
    // Same when the agent's own list was readable (source: "agent") but the route could not be read.
    answers["agent.harness.models"] = {
      agentId: "robin",
      harness: "claude",
      models: [OPUS],
      source: "agent",
      running: OPUS,
      routeUnreadable: true,
    };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe(POOL_ALONE));
  });
});

describe("an account picked for the chat that left its pool", () => {
  it.each([
    ["it served last", { profileId: "anthropic:other", source: "override-user" }],
    [
      "another stood in for it",
      {
        profileId: "anthropic:studio",
        source: "last-turn",
        override: { profileId: "anthropic:other", source: "override-user" },
      },
    ],
  ])("stops the chat, so no pool is said to pay: %s", async (_name, providerAccount) => {
    row.providerAccount = providerAccount;
    await openPicker();
    await settledPayer();
    expect(section()).not.toHaveTextContent(/Paid by|Pool|Studio/);
  });
});

describe("accounts read before", () => {
  it("aren't named from the last good copy when they can't be read now", async () => {
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio"));
    cleanup();
    answers["onboard.status"] = null;
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("aren't named when one was removed since, however fresh the copy", async () => {
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Studio"));
    cleanup();
    answers["onboard.status"] = { providers: [] };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });
});

describe("a pool that can't pay", () => {
  it.each<[string, () => void, string]>([
    [
      "chat is off in it",
      () => (answers["pools.list"] = poolsWith({ disabledKinds: { chat: true } })),
      "Chat is off in Work Pool, so this chat can't continue.",
    ],
    [
      "it has no accounts",
      () => (answers["pools.list"] = poolsWith({ accountOrder: [] })),
      "Work Pool has no accounts, so this chat can't continue.",
    ],
    [
      "it looks empty and the accounts can't be read",
      () => {
        answers["pools.list"] = poolsWith({ accountOrder: [] });
        answers["onboard.status"] = null;
      },
      "Couldn't read which pool pays.",
    ],
    [
      "it doesn't allow the harness",
      () => (answers["pools.list"] = poolsWith({ allowedHarnessesPolicy: { mode: "restricted", harnesses: ["codex"] } })),
      "Work Pool doesn't allow Claude Code, so this chat can't continue.",
    ],
    [
      "the harnesses it allows can't be read",
      () => (answers["pools.list"] = poolsWith({ allowedHarnessesPolicy: { mode: "invalid", reason: "Damaged." } })),
      "Which harnesses Work Pool allows can't be read, so this chat can't continue.",
    ],
    [
      "it was deleted and the pools can't be read",
      () => {
        answers["harnesses.pool.effective"] = effectivePool({ poolId: "gone", poolName: "gone" });
        answers["pools.list"] = null;
      },
      "Couldn't read which pool pays.",
    ],
  ])("isn't named as paying when %s", async (_name, change, words) => {
    change();
    await openPicker();
    await waitFor(() => expect(payer()?.textContent).toBe(words));
  });

  it("gives the fallback of the harness the agent is set to, not of the one the chat runs on", async () => {
    mocks.agents = [harnessAgent("codex")];
    answers["harnesses.pool.effective"] = effectivePool({ source: "harness" });
    answers["routing.test"] = {};
    await openPicker();
    await waitFor(() => expect(payer()).toHaveTextContent("Work Pool, Codex's harness default"));
    expect(section()).toHaveTextContent("Running on Claude Code");
  });
});

describe("a chat on a computer's own sign-in", () => {
  const OWN = harnessAgent("antigravity");
  const SWITCHED = harnessAgent("claude");
  // As the runtime sends them: `harnessSignIns` is left out of both.
  const EMPTY_LIST = { harnessSignInRefs: [], harnessSignIns: undefined };
  const NEVER_LISTED = { harnessSignInRefs: undefined, harnessSignIns: undefined };
  const NOT_HELD = "Work Pool doesn't hold this chat's sign-in, so this chat can't continue.";

  beforeEach(() => {
    row.sessionTarget = ON_ANTIGRAVITY;
    row.providerAccount = undefined;
  });

  it.each([
    ["its own agent, when the pool's list is empty", OWN, EMPTY_LIST],
    [
      "its own agent, when the pool lists another sign-in",
      OWN,
      {
        harnessSignInRefs: ["google:node-1:home"],
        harnessSignIns: [
          { profileId: "google:node-1:home", provider: "google", nodeId: "node-1", home: "home", status: "signed-in", available: true },
        ],
      },
    ],
    ["an ordinary agent, when the pool's list is empty", ORDINARY, EMPTY_LIST],
    ["an ordinary agent, when the pool never had a list", ORDINARY, NEVER_LISTED],
    ["an agent set to another harness, when the pool never had a list", SWITCHED, NEVER_LISTED],
  ])("says the pool doesn't hold it for %s", async (_name, agent, over) => {
    mocks.agents = [agent];
    answers["pools.list"] = poolsWith(over);
    await openPicker();
    await waitFor(() => expect(payer()?.textContent).toBe(NOT_HELD));
  });

  it("says nothing for its own agent when the pool never had a list, since the page can't check the exception", async () => {
    mocks.agents = [OWN];
    answers["pools.list"] = poolsWith(NEVER_LISTED);
    await openPicker();
    await settledPayer();
    expect(section()).toHaveTextContent("Running on Antigravity · Work PC");
    expect(section()).not.toHaveTextContent(/Paid by|Workshop Google|Pool/);
  });

  it("says so when the pool's sign-ins can't be read", async () => {
    mocks.agents = [OWN];
    answers["pools.list"] = poolsWith({ ...NEVER_LISTED, harnessSignInRefsError: "Damaged." });
    await openPicker();
    await waitFor(() =>
      expect(payer()?.textContent).toBe("The sign-ins in Work Pool can't be read, so this chat can't continue."),
    );
  });

  it("goes by the Default Pool's sign-ins for its own agent when no pool is set", async () => {
    mocks.agents = [OWN];
    answers["harnesses.pool.effective"] = effectivePool({ source: "legacy", poolId: null, poolName: null });
    answers["routing.test"] = { activePool: { id: "default", name: "Default Pool", source: "default", exists: true } };
    await openPicker();
    await waitFor(() =>
      expect(payer()?.querySelector("dd")?.textContent).toBe(
        "Workshop Google (Google AI Ultra) · Default Pool, no chat, agent or project pool is set",
      ),
    );
  });

  it("says the pool settings can't be read when its own agent has no pool and the Default Pool's are lost", async () => {
    mocks.agents = [OWN];
    answers["harnesses.pool.effective"] = effectivePool({ source: "legacy", poolId: null, poolName: null });
    answers["routing.test"] = {
      activePool: { id: "default", name: "Default Pool", source: "default", exists: true, storeUnavailableFenced: true },
    };
    await openPicker();
    await waitFor(() =>
      expect(payer()?.textContent).toBe("Account pool settings can't be read, so this chat can't continue."),
    );
  });

  it("says another harness's own account list doesn't hold it", async () => {
    mocks.agents = [SWITCHED];
    answers["harnesses.pool.effective"] = effectivePool({ source: "legacy", poolId: null, poolName: null });
    await openPicker();
    await waitFor(() =>
      expect(payer()?.textContent).toBe(
        "Claude Code's own account list doesn't hold this chat's sign-in, so this chat can't continue.",
      ),
    );
  });

  it.each([
    ["isn't named when another sign-in of the same account rests", "Shop@example.com", "shop@example.com", false],
    ["isn't named when a resting sign-in may be the same account", null, "shop@example.com", false],
    ["is named when the one that rests is another account's", "home@example.com", "shop@example.com", true],
  ])("%s", async (_name, restingEmail, ownEmail, named) => {
    mocks.agents = [OWN];
    answers["harnesses.signIns.list"] = {
      signIns: [signIn("home", "Personal Google", restingEmail), signIn("work", "Workshop Google", ownEmail)],
    };
    answers["cooldowns.list"] = {
      cooldowns: [{ profileId: "google:node-1:home", until: Date.now() + 60_000, reason: "limit" }],
    };
    await openPicker();
    await waitFor(() =>
      expect(payer()?.querySelector("dd")?.textContent).toBe(
        `${named ? "Workshop Google (Google AI Ultra) · " : ""}Work Pool, this project's pool`,
      ),
    );
  });

  it.each<[string, string | null, Record<string, unknown>]>([
    ["another account is signed in there now", "other@example.com", {}],
    ["the computer didn't say who is signed in", null, {}],
    ["the computer hasn't answered yet", "shop@example.com", { probeStatus: "not_checked" }],
    ["the computer is offline", "shop@example.com", { probeStatus: "offline" }],
  ])("isn't named when %s: the pool stands alone", async (_name, email, over) => {
    mocks.agents = [OWN];
    answers["harnesses.signIns.list"] = { signIns: [signIn("work", "Workshop Google", email, over)] };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });

  it("doesn't name a sign-in that was removed from Arc", async () => {
    mocks.agents = [OWN];
    answers["onboard.status"] = { providers: [studio(), googleSignIn("home")] };
    await openPicker();
    await waitFor(() => expect(payer()?.querySelector("dd")?.textContent).toBe("Work Pool, this project's pool"));
  });
});

describe("a chat with nothing to say", () => {
  it.each([
    ["on Arc itself", { kind: "native", harness: "arc" }],
    ["with no recorded target", undefined],
  ])("shows nothing extra and reads no pool: %s", async (_name, target) => {
    row.sessionTarget = target;
    await openPicker();
    expect(asked("sessions.list")).toHaveLength(1);
    await waitFor(() => expect(section()).toBeNull());
    expect(asked("harnesses.pool.effective")).toHaveLength(0);
  });

  it("comes with the chat's start, not before", async () => {
    mocks.started = false;
    await openPicker();
    expect(section()).toBeNull();
    expect(asked("sessions.list")).toHaveLength(0);
    cleanup();
    mocks.started = true;
    await openPicker();
    await waitFor(() => expect(section()).toHaveTextContent("Running on Claude Code"));
  });

  it("keeps its place from the start, with New chat out of reach until the chat's row is read", async () => {
    const answer = mocks.gateway.request.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "sessions.list") await held;
      return answer(method);
    });
    await openPicker();
    expect(section()).toHaveTextContent("Checking where this chat runs");
    const newChat = () => document.querySelector("[data-running-on-new-chat]");
    expect(newChat()).toHaveClass("invisible");
    await act(async () => release());
    await waitFor(() => expect(newChat()).not.toHaveClass("invisible"));
    expect(section()).toHaveTextContent("Running on Claude Code · Work PC");
  });

  it("says so when the recorded target can't be read, and names no harness", async () => {
    row.sessionTarget = { kind: "unreadable" };
    await openPicker();
    await waitFor(() => expect(section()).toHaveTextContent("Where this chat runs can't be read"));
    expect(section()).not.toHaveTextContent("Claude Code");
    expect(payer()).toBeNull();
  });
});

describe("what chose where a chat runs", () => {
  it.each([
    [{ by: "you" }, "You picked it for this chat."],
    [{ by: "rule", ruleId: "r1" }, "A rule in Advanced Routing chose it."],
    [{ by: "agent-default" }, "It's this agent's usual place."],
    [{ by: "auto" }, "It's this agent's usual place."],
    [{ by: "agent" }, "An agent picked it for this chat."],
  ])("reads %j", (sent, words) => {
    expect(harnessChosenBySentence(readHarnessChosenBy(sent)!)).toBe(words);
  });
});
