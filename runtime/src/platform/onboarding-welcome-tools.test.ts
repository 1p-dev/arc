import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTools } from "../agents/tools/policy/agent-groups.js";
import { readAgentToolAllowlist } from "../agents/tools/policy/allowlist.js";
import { getLoadedTools } from "../agents/tools/policy/session-loaded-tools.js";
import { isToolHardExcluded } from "../agents/tools/policy/tool-hard-exclusions.js";
import { resolveTurnToolDispatch, type ToolVisibilityTurnInputs } from "../agents/tools/policy/turn-allow-list.js";
import { recordPluginTool } from "../agents/tools/registry/catalog.js";
import { SessionStore, type SessionEntry } from "../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { ONBOARDING_SESSION_KEY } from "./onboarding-constants.js";
import { declareWelcomeTools, WELCOME_TOOLS } from "./onboarding-welcome-tools.js";

vi.mock("../agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
}));

const OTHER_CHAT = "agent:main:aa:other";
const mainPolicy = () => {
  const tools = resolveTools("main");
  return new Set([...(tools.allow ?? []), ...(tools.alsoAllow ?? [])]);
};

let dir: string;
let store: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "welcome-tools-"));
  setSessionsDbPathForTests(path.join(dir, "sessions.db"));
  store = resolveDefaultSessionStorePath("main");
  for (const name of WELCOME_TOOLS) {
    recordPluginTool({ name, description: `${name}.` });
  }
  vi.mocked(readAgentToolAllowlist).mockResolvedValue(mainPolicy());
  for (const key of [ONBOARDING_SESSION_KEY, OTHER_CHAT]) {
    await SessionStore.upsert(store, key, { sessionId: key, updatedAt: 1 } as SessionEntry);
  }
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  vi.clearAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const loaded = (key = ONBOARDING_SESSION_KEY) => getLoadedTools("main", key).toSorted();

describe("the welcome's tools", () => {
  it("are all tools the main agent's own policy grants, and none that no policy can", () => {
    const allowed = mainPolicy();
    expect(WELCOME_TOOLS.filter((name) => !allowed.has(name))).toEqual([]);
    expect(WELCOME_TOOLS.filter((name) => isToolHardExcluded(name, { agentId: "main", isSandbox: false }))).toEqual([]);
  });

  it("go on the onboarding chat and on no other, once", async () => {
    await declareWelcomeTools();
    await declareWelcomeTools();
    expect(loaded()).toEqual([...WELCOME_TOOLS].toSorted());
    expect(loaded(OTHER_CHAT)).toEqual([]);
  });

  it("leave out what this install's policy keeps from the agent", async () => {
    const allowed = mainPolicy();
    allowed.delete("web_search");
    vi.mocked(readAgentToolAllowlist).mockResolvedValue(allowed);
    await declareWelcomeTools();
    expect(loaded()).toEqual(WELCOME_TOOLS.filter((name) => name !== "web_search").toSorted());
  });

  it("never hold up the kickoff", async () => {
    vi.mocked(readAgentToolAllowlist).mockRejectedValue(new Error("policy unreadable"));
    await expect(declareWelcomeTools()).resolves.toBeUndefined();
    expect(loaded()).toEqual([]);
  });

  it("are in the first turn's tool list, so a later load changes nothing, and leave another chat's list alone", async () => {
    await declareWelcomeTools();
    const inputs = (loadedTools: string[]): ToolVisibilityTurnInputs =>
      ({
        agentId: "main",
        isSandbox: false,
        effective: { forceLoaded: ["context_search", "tools_load", "skills_load"], hinted: [] },
        allowlist: [...mainPolicy(), "context_search", "tools_load", "skills_load"],
        toolPolicy: null,
        loadedTools,
        registryToolNames: ["context_search", "tools_load", "skills_load", ...WELCOME_TOOLS],
        modeForcedTools: [],
      }) as unknown as ToolVisibilityTurnInputs;
    const first = resolveTurnToolDispatch(inputs(getLoadedTools("main", ONBOARDING_SESSION_KEY))).kernel;
    expect(first).toEqual(expect.arrayContaining([...WELCOME_TOOLS]));
    // Another chat of the same agent keeps the list it had.
    expect(resolveTurnToolDispatch(inputs(getLoadedTools("main", OTHER_CHAT))).kernel).toEqual(
      resolveTurnToolDispatch(inputs([])).kernel,
    );

    const { loadTools } = await import("../agents/tools/policy/session-loaded-tools.js");
    expect(await loadTools("main", ONBOARDING_SESSION_KEY, ["ui_show", "oc_cron"])).toMatchObject({ added: [] });
    expect(resolveTurnToolDispatch(inputs(getLoadedTools("main", ONBOARDING_SESSION_KEY))).kernel).toEqual(first);
  });
});
