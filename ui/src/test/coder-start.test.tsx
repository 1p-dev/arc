/** @vitest-environment jsdom */

/** Coders on a computer's own sign-in: the page says one can start only when the runtime's check of it passed. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWN_SIGN_IN_CODE } from "@/components/chat/model-picker/useEligibleHarnesses";
import {
  HarnessManagerSourceProvider,
  type CoderProjectRef,
  type HarnessCoderOverviewRow,
  type HarnessManagerDataSource,
} from "@/gateway/harnessManager";
import { forgetHarnessPools } from "@/gateway/harnessPool";
import { localizeInstantsInText } from "@/lib/modelAvailability";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    httpBaseUrl: "https://arc.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: { getTable: vi.fn(async () => ({ rules: [] })) },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/gateway/routing", async (original) => ({
  ...(await original<typeof import("@/gateway/routing")>()),
  useRoutingApi: () => state.routing,
}));
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }),
}));
vi.mock("@/components/ModelRoutingEditor", () => ({ ModelRoutingEditor: () => null }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import { coderStartAsks, coderStartKey } from "@/pages/admin/harnesses/coder-start-model";
import { useCoderStarts } from "@/pages/admin/harnesses/useCoderStarts";

const project = (id: string, name: string, defaultPoolId: string | null = null): CoderProjectRef => ({
  id,
  name,
  defaultPoolId,
  defaultPoolName: defaultPoolId,
});
const DEFAULT = project(DEFAULT_PROJECT_ID, "Default Project");
const ONE = project("one", "Project One");
const TWO = project("two", "Project Two", "team");

const AGY: HarnessCoderOverviewRow = {
  agentId: "agy",
  name: "Coder Two",
  harnessId: "antigravity",
  harnessName: "Antigravity CLI",
  transportMode: "machine-signed-in",
  machine: "studio",
  machineKind: "sidekick",
  machineOnline: true,
  mayChange: "folder",
  projects: [ONE],
  agentPoolId: null,
  machineSignIn: { storeId: "default", email: "dev@example.com", isolated: true },
  seat: null,
  runningCount: 0,
  runningSessions: [],
};

const DEFAULT_POOL = {
  id: "default",
  name: "Default Pool",
  isDefault: true,
  accountOrder: [],
  strategy: { kind: "inherit" },
  accountCount: 0,
  allowedHarnessesPolicy: { mode: "all-compatible" },
};

type Frame = { ok: boolean; payload?: unknown; error?: unknown };
const agyRow = (row: Record<string, unknown>): Frame => ({
  ok: true,
  payload: { harnesses: [{ harness: "arc", eligible: true }, { harness: "antigravity", ...row }] },
});
const STARTS = agyRow({ eligible: true, code: OWN_SIGN_IN_CODE.checked });
const EXPIRED =
  "The Google sign-in on studio has expired. On Accounts & Pools, press Sign in again beside it.";
const refusedWith = (code: string, reason: string) => agyRow({ eligible: false, code, reason });

/** Answers the project's own question as today, and a coder's by `forCoder`. */
function answer(forCoder: (projectId: unknown) => Frame | Promise<Frame>) {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "routing.eligibleHarnesses") {
      return params?.agentId ? await forCoder(params.projectId) : agyRow({ eligible: true });
    }
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: [DEFAULT_POOL], agentPools: {} } };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
}

function open(
  coders: HarnessCoderOverviewRow[] = [AGY],
  projectsUnreadable = false,
  projects: CoderProjectRef[] = [ONE, TWO],
) {
  const no = async () => ({ supported: false as const });
  const source = {
    getMachines: no,
    getMachine: no,
    getEffectivePool: no,
    listSignIns: no,
    refreshSignIns: no,
    getQuota: no,
    refreshQuota: no,
    getOverview: async () => ({
      supported: true as const,
      data: {
        now: Date.UTC(2026, 11, 23, 10),
        projects,
        ...(projectsUnreadable ? { projectsUnreadable: true } : {}),
        availableMachines: [{ name: "studio", kind: "sidekick" as const, online: true, nodeId: "node-on" }],
        coders,
      },
    }),
  } as unknown as HarnessManagerDataSource;
  return render(
    <MemoryRouter initialEntries={["/admin/harnesses"]}>
      <HarnessManagerSourceProvider value={source}>
        <AdminHarnesses />
      </HarnessManagerSourceProvider>
    </MemoryRouter>,
  ).container;
}

const pill = (container: HTMLElement) => container.querySelector("[data-coder-row='agy'] [data-coder-start]");
const pillSays = (container: HTMLElement, text: string) =>
  waitFor(() => expect(pill(container)?.textContent).toBe(text));
const reasonIn = (container: HTMLElement) =>
  container.querySelector("[data-coder-row='agy'] [data-coder-start-reason]")?.textContent;
const countIn = (container: HTMLElement) => container.querySelector("[data-coders-available-count]")?.textContent;

async function pick(container: HTMLElement, name: string) {
  fireEvent.click(container.querySelector("[data-coders-project-filter]") as HTMLElement);
  fireEvent.click(await screen.findByRole("option", { name }));
}

const strip = (container: HTMLElement) =>
  waitFor(() => {
    const line = container.querySelector("[data-project-harnesses-available]");
    expect(line).not.toBeNull();
    return line!.textContent;
  });

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  vi.stubGlobal("PointerEvent", MouseEvent);
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a coder on a computer's own sign-in", () => {
  it("is available, and counted, when the runtime's check passed", async () => {
    answer(() => STARTS);
    const container = open();
    await pillSays(container, "Available");
    expect(reasonIn(container)).toBeUndefined();
    expect(countIn(container)).toBe("1 available for new sessions");
    await pick(container, "Project One");
    expect(await strip(container)).toBe("Can start a new chat: Arc · Antigravity CLI (studio)");
  });

  it.each([
    ["has expired", OWN_SIGN_IN_CODE.refused, EXPIRED],
    ["is turned off", OWN_SIGN_IN_CODE.refused, "Its account on studio is turned off on Accounts."],
    ["was taken out of the list", OWN_SIGN_IN_CODE.refused, "Its account was taken out of Antigravity CLI's account list."],
    ["changed", OWN_SIGN_IN_CODE.refused, "Its account is expected to be a@example.com, but b@example.com is signed in."],
    ["is at its limit", OWN_SIGN_IN_CODE.resting, "Its account on studio is at its limit until 12:00."],
  ])("is not available when its sign-in %s, with the runtime's reason on its row and one word in the strip", async (_n, code, reason) => {
    answer(() => refusedWith(code, reason));
    const container = open();
    await pillSays(container, "Unavailable");
    expect(reasonIn(container)).toBe(reason);
    expect(countIn(container)).toBeUndefined();

    await pick(container, "Project One");
    expect(await strip(container)).toBe("Can start a new chat: Arc");
    expect(container.querySelector("[data-project-coder-refused='agy']")?.textContent).toBe(
      "Antigravity CLI (Coder Two)Unavailable",
    );
  });

  it("says the runtime's times as the reader's own", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const reason = `Its account on studio is at its limit until ${until}.`;
    answer(() => refusedWith(OWN_SIGN_IN_CODE.resting, reason));
    const container = open();
    await pillSays(container, "Unavailable");
    expect(reasonIn(container)).toBe(localizeInstantsInText(reason));
    expect(reasonIn(container)).not.toContain(until);
  });

  it.each<[string, () => Frame | Promise<Frame>, string]>([
    ["the runtime can't tell", () => agyRow({ eligible: true, warning: "Arc can't tell." }), "Arc can't tell."],
    ["the check wasn't made", () => agyRow({ eligible: true }), "Arc couldn't check this coder's own sign-in"],
    ["the answer fails", () => ({ ok: false, error: { message: "Routing is shut." } }), "Routing is shut."],
    ["the answer runs out of time", () => Promise.reject(new Error("Request timed out")), "Request timed out"],
    ["the answer can't be read", () => ({ ok: true, payload: {} }), "Could not read available harnesses"],
  ])("says it can't tell when %s, never that it can start", async (_name, reply, words) => {
    answer(reply);
    const container = open();
    await pillSays(container, "Can't tell");
    expect(reasonIn(container)).toContain(words);
    expect(countIn(container)).toBeUndefined();
    await pick(container, "Project One");
    expect(await strip(container)).toBe("Can start a new chat: Arc");
    const held = container.querySelector("[data-project-harness-held='antigravity']");
    expect(held?.textContent).toContain("Sign-in not known");
    expect(held?.textContent).toContain(words);
  });

  it("says it is checking, and claims nothing in the strip, until the answer is here", async () => {
    let settle: (frame: Frame) => void = () => {};
    answer(() => new Promise<Frame>((done) => (settle = done)));
    const container = open();
    await pillSays(container, "Checking");
    expect(countIn(container)).toBeUndefined();
    await pick(container, "Project One");
    // The other harnesses don't wait for the coder's answer.
    expect(await strip(container)).toBe("Can start a new chat: Arc");
    await waitFor(() =>
      expect(container.querySelector("[data-project-harness-checking='antigravity']")?.textContent).toBe(
        "Antigravity CLIChecking",
      ),
    );
    settle(STARTS);
    await pillSays(container, "Available");
    await waitFor(() =>
      expect(container.querySelector("[data-project-harnesses-available]")?.textContent).toBe(
        "Can start a new chat: Arc · Antigravity CLI (studio)",
      ),
    );
    expect(container.querySelector("[data-project-harness-checking]")).toBeNull();
  });

  it("depends on the model when only the quota of the coder's own model is held, with the reason once on its row", async () => {
    const reason = "Gemini 5-hour quota is at 2% on studio.";
    const said = `${reason} A chat on another model may still start.`;
    answer(() => refusedWith(OWN_SIGN_IN_CODE.held, reason));
    const container = open();
    await pillSays(container, "Depends on the model");
    expect(reasonIn(container)).toBe(said);
    expect(countIn(container)).toBeUndefined();
    await pick(container, "Project One");
    expect(await strip(container)).toBe("Can start a new chat: Arc");
    expect(container.querySelector("[data-project-harness-held='antigravity']")?.textContent).toBe(
      "Antigravity CLIDepends on the modelstudio",
    );
    expect(container.querySelector("[data-project-coder-refused='agy']")?.textContent).toBe(
      "Antigravity CLI (Coder Two)Depends on the model",
    );
    expect(reasonIn(container)).toBe(said);
    expect(container.textContent?.split(said)).toHaveLength(2);
  });

  it.each<[string, string, string, string]>([
    ["has expired", OWN_SIGN_IN_CODE.refused, EXPIRED, EXPIRED],
    [
      "is held by quota",
      OWN_SIGN_IN_CODE.held,
      "Gemini 5-hour quota is at 2% on studio.",
      "Gemini 5-hour quota is at 2% on studio. A chat on another model may still start.",
    ],
  ])(
    "keeps the reason in the Default Project strip when an unlinked coder has no row below (%s)",
    async (_name, code, reason, expected) => {
      answer(() => refusedWith(code, reason));
      const container = open([{ ...AGY, projects: [] }], false, [DEFAULT, ONE, TWO]);
      await pillSays(container, code === OWN_SIGN_IN_CODE.held ? "Depends on the model" : "Unavailable");
      await pick(container, "Default Project");
      expect(container.querySelector("[data-coder-row='agy']")).toBeNull();
      await waitFor(() =>
        expect(container.querySelector("[data-project-coder-refused='agy']")?.textContent).toBe(
          `Antigravity CLI (Coder Two): ${expected}`,
        ),
      );
    },
  );

  describe("whose new chats a routing rule or its profile sends elsewhere", () => {
    const sent = (row: Frame, start: unknown): Frame => ({ ...row, payload: { ...(row.payload as object), start } });
    const EXPIRED_ROW = refusedWith(OWN_SIGN_IN_CODE.refused, EXPIRED);

    it("is available, and counted, though its own sign-in has expired, and says where they start", async () => {
      answer(() => sent(EXPIRED_ROW, { harness: "codex" }));
      const container = open();
      await pillSays(container, "Available");
      expect(reasonIn(container)).toBe(
        "A routing rule or profile starts its new chats on Codex, so the sign-in shown here doesn't pay for them.",
      );
      expect(countIn(container)).toBe("1 available for new sessions");
      // The strip is about Antigravity itself, which the sign-in still stops.
      await pick(container, "Project One");
      expect(await strip(container)).toBe("Can start a new chat: Arc");
      expect(container.querySelector("[data-project-coder-refused='agy']")?.textContent).toContain(EXPIRED);
    });

    it("keeps a quota-hold reason in the strip when the row says where a rule sends its chats instead", async () => {
      const reason = "Gemini 5-hour quota is at 2% on studio.";
      const said = `${reason} A chat on another model may still start.`;
      answer(() => sent(refusedWith(OWN_SIGN_IN_CODE.held, reason), { harness: "codex" }));
      const container = open();
      await pillSays(container, "Available");
      expect(reasonIn(container)).toBe(
        "A routing rule or profile starts its new chats on Codex, so the sign-in shown here doesn't pay for them.",
      );
      await pick(container, "Project One");
      expect(await strip(container)).toBe("Can start a new chat: Arc");
      expect(container.querySelector("[data-project-coder-refused='agy']")?.textContent).toBe(
        `Antigravity CLI (Coder Two): ${said}`,
      );
    });

    it.each<[string, Frame, unknown, string, string]>([
      ["to Arc, which has to be picked", EXPIRED_ROW, { harness: "arc" }, "Can't tell", "Pick Arc under Run on"],
      ["nowhere, while its own sign-in works", STARTS, { refused: "No usable account." }, "Can't tell", "No usable account."],
      ["nowhere, and its own sign-in is refused", EXPIRED_ROW, { refused: "No usable account." }, "Unavailable", "No usable account."],
      ["somewhere Arc couldn't work out", STARTS, { unread: true }, "Can't tell", "couldn't work out where"],
    ])("sent %s", async (_name, row, start, status, words) => {
      answer(() => sent(row, start));
      const container = open();
      await pillSays(container, status);
      expect(reasonIn(container)).toContain(words);
      expect(countIn(container)).toBeUndefined();
    });

    it("asks for each project, since a rule can be for one alone", async () => {
      answer((projectId) => (projectId === "two" ? sent(EXPIRED_ROW, { harness: "codex" }) : EXPIRED_ROW));
      const container = open([{ ...AGY, projects: [ONE, { ...TWO, defaultPoolId: null, defaultPoolName: null }] }]);
      await pillSays(container, "Depends on the project");
      expect(reasonIn(container)).toBe(`In some of its projects: ${EXPIRED}`);
    });
  });

  it("depends on the project when only some of the coder's projects refuse it", async () => {
    const reason = 'Account pool "team" does not allow Antigravity CLI.';
    answer((projectId) => (projectId === "two" ? refusedWith("pool_harness_not_allowed", reason) : STARTS));
    const container = open([{ ...AGY, projects: [ONE, TWO] }]);
    await pillSays(container, "Depends on the project");
    expect(reasonIn(container)).toBe(`In some of its projects: ${reason}`);
    await pick(container, "Project Two");
    await pillSays(container, "Unavailable");
    expect(reasonIn(container)).toBe(reason);
    await pick(container, "Project One");
    await pillSays(container, "Available");
  });

  it.each<[string, Frame, string]>([
    [
      "the Default Project would start it",
      STARTS,
      "start on another harness, which the sign-in shown here doesn't pay for.",
    ],
    [
      "the Default Project's pool refuses it",
      refusedWith("pool_harness_not_allowed", "Not in this pool."),
      "start on another harness, which the sign-in shown here doesn't pay for.",
    ],
    [
      "the Default Project's rule sends it elsewhere",
      { ...STARTS, payload: { ...(STARTS.payload as object), start: { harness: "codex" } } },
      "start on another harness, which the sign-in shown here doesn't pay for.",
    ],
    [
      "its own sign-in is refused",
      refusedWith(OWN_SIGN_IN_CODE.refused, EXPIRED),
      `${EXPIRED} Arc couldn't read which projects`,
    ],
    [
      "its own model's quota is held",
      refusedWith(OWN_SIGN_IN_CODE.held, "Gemini 5-hour quota is at 2% on studio."),
      "A chat on another model may still start. Arc couldn't read which projects",
    ],
    ["the check failed", { ok: false, error: { message: "Routing is shut." } }, "Routing is shut."],
  ])(
    "can't tell while its projects can't be read, and says what it knows of its sign-in: %s",
    async (_name, reply, words) => {
      answer(() => reply);
      const container = open([{ ...AGY, projects: [] }], true);
      await pillSays(container, "Can't tell");
      expect(reasonIn(container)).toContain(words);
      expect(reasonIn(container)).toContain("Arc couldn't read which projects this coder is in");
      expect(reasonIn(container)).not.toMatch(/Not in this pool|on Codex/);
      expect(countIn(container)).toBeUndefined();
    },
  );

  it("isn't asked about while its computer is offline, which stays the reason", async () => {
    answer(() => STARTS);
    const container = open([{ ...AGY, machineOnline: false }]);
    await screen.findByText("Coder Two");
    expect(container.querySelector("[data-coder-row='agy']")?.textContent).toContain("Offline");
    expect(pill(container)).toBeNull();
    expect(state.gateway.request.mock.calls.filter(([, params]) => params?.agentId)).toEqual([]);
  });

  it("keeps its longest status inside the Status column, on two lines, instead of over the column beside it", async () => {
    answer((projectId) => (projectId === "two" ? refusedWith("pool_harness_not_allowed", "Not in this pool.") : STARTS));
    const container = open([{ ...AGY, projects: [ONE, TWO] }]);
    await pillSays(container, "Depends on the project");
    for (const shown of container.querySelectorAll("[data-coder-row='agy'] [data-coder-start]")) {
      expect([...shown.classList]).toEqual(expect.arrayContaining(["max-w-full", "whitespace-normal", "h-auto"]));
      expect([...shown.classList]).not.toEqual(expect.arrayContaining(["whitespace-nowrap"]));
      expect([...shown.classList]).not.toEqual(expect.arrayContaining(["h-5"]));
    }
  });
});

describe("useCoderStarts", () => {
  /** Requests that wait to be answered by hand, in the order they went out. */
  const waiting = () => {
    const out: Array<{ agentId: unknown; reply: (frame: Frame) => Promise<void> }> = [];
    state.gateway.request.mockImplementation(
      (_method: string, params?: Record<string, unknown>) =>
        new Promise((resolve) => {
          const reply = (frame: Frame) =>
            act(async () => {
              resolve(frame);
              await new Promise((done) => setTimeout(done));
            });
          out.push({ agentId: params?.agentId, reply });
        }),
    );
    return out;
  };
  const asksFor = (...coders: HarnessCoderOverviewRow[]) => coderStartAsks(coders, undefined);
  const KEY = coderStartKey("agy", "one");

  it.each([
    ["computer", { machine: "laptop" }],
    ["sign-in home", { machineSignIn: { storeId: "home:work", email: null, isolated: true } }],
  ])("drops an answer about another %s, also one that comes late", async (_name, moved) => {
    const out = waiting();
    const before = asksFor(AGY);
    const { result, rerender } = renderHook(({ asks }) => useCoderStarts(asks), { initialProps: { asks: before } });
    await out[0].reply(STARTS);
    expect(result.current.get(KEY)?.state).toBe("starts");

    rerender({ asks: asksFor(AGY) });
    expect(result.current.get(KEY)?.state).toBe("starts");
    rerender({ asks: asksFor({ ...AGY, ...moved }) });
    expect(result.current.get(KEY)).toBeUndefined();
    await out[1].reply(STARTS);
    expect(result.current.get(KEY)).toBeUndefined();
    await out[2].reply(refusedWith(OWN_SIGN_IN_CODE.refused, EXPIRED));
    expect(result.current.get(KEY)?.state).toBe("refused");
  });

  it("asks a few at a time, and the next round starts with those that never got an answer", async () => {
    const out = waiting();
    const coders = ["a", "b", "c", "d", "e", "f"].map((agentId) => ({ ...AGY, agentId }));
    const first = asksFor(...coders);
    const { rerender } = renderHook(({ asks }) => useCoderStarts(asks), { initialProps: { asks: first } });
    expect(out.map((request) => request.agentId)).toEqual(["a", "b", "c", "d"]);
    await out[0].reply(STARTS);
    expect(out.map((request) => request.agentId)).toEqual(["a", "b", "c", "d", "e"]);

    const second = asksFor(...coders);
    rerender({ asks: second });
    expect(out.slice(5).map((request) => request.agentId)).toEqual(["b", "c", "d", "e"]);
  });
});

describe("the own sign-in codes", () => {
  it("are the runtime's", () => {
    const source = readFileSync(resolve(process.cwd(), "..", "runtime/src/acp/control-plane/own-sign-in-check.ts"), "utf8");
    const declared = source.match(/export const OWN_SIGN_IN_CODE = \{([\s\S]*?)\} as const;/);
    expect(declared, "the runtime no longer declares OWN_SIGN_IN_CODE as a literal").not.toBeNull();
    const codes = Object.fromEntries([...declared![1].matchAll(/^\s*(\w+): "([^"]+)",$/gm)].map((m) => [m[1], m[2]]));
    expect(codes).toEqual({ ...OWN_SIGN_IN_CODE });
  });
});
