import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { resetMachineFreshnessForTests } from "./machine-sessions.js";
import { readHarnessPoolView, type HarnessPoolViewDeps } from "./view.js";

// Each session says where it runs, by the one name the machines list gives its computer: a machine-signed-in session
// names its computer, its sign-in home and the sign-in's account; an endpoint-routed session names its agent's pinned
// machine. The machine rows carry the same name beside the device name Sidekick reports.

const NOW = 1_800_000_000_000;
const HOME = "agy-2";

function row(sessionKey: string, agent: string, entry: Partial<SessionEntry> = {}) {
  return {
    sessionKey,
    entry: { sessionId: sessionKey, updatedAt: NOW - 60_000, ...entry } as SessionEntry,
    acp: {
      backend: "acpx",
      agent,
      runtimeSessionName: sessionKey,
      mode: "persistent",
      state: "idle",
      lastActivityAt: NOW - 60_000,
    } as SessionAcpMeta,
  };
}

const agyStore = (): AuthProfileStore => ({
  version: 1,
  profiles: {
    "google-antigravity:node-pc": {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      email: "own@example.com",
      status: "signed-in",
      statusAt: NOW,
    },
    [`google-antigravity:node-pc~${HOME}`]: {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      home: HOME,
      email: "home@example.com",
      status: "signed-in",
      statusAt: NOW,
    },
  },
});

function deps(over: Partial<HarnessPoolViewDeps>): HarnessPoolViewDeps {
  return {
    now: NOW,
    store: agyStore,
    findRule: () => undefined,
    ruleModels: () => [],
    providerOfEntry: () => undefined,
    sessions: async () => [],
    seatKeysOf: () => [],
    hasLiveTurn: () => false,
    readList: () => [],
    nodes: async () => [
      {
        nodeId: "node-pc",
        displayName: "DESK-PC",
        paired: true,
        connected: true,
        commands: ["shell.run"],
        caps: [],
      },
    ],
    ...over,
  };
}

const AGY_SESSIONS = [
  // Names its node itself: the agent's row gives the home.
  row("agent:agy-home:acp:a", "antigravity", { execNode: "node-pc" } as Partial<SessionEntry>),
  // Names nothing: its agent's row gives the computer, on the account's own home.
  row("agent:agy-own:acp:b", "antigravity"),
  // Its agent is on no computer.
  row("agent:agy-none:acp:c", "antigravity"),
];

function agyDeps(machineName: string | undefined): HarnessPoolViewDeps {
  return deps({
    sessions: async () => AGY_SESSIONS,
    sessionNodeIdOf: (key) =>
      key.startsWith("agent:agy-home:")
        ? { nodeId: "node-pc", home: HOME }
        : key.startsWith("agent:agy-own:")
          ? "node-pc"
          : undefined,
    machineNameOf: (nodeId) => (nodeId === "node-pc" ? machineName : undefined),
  });
}

afterEach(() => {
  resetMachineFreshnessForTests();
});

describe("where each harness session runs", () => {
  it("names a machine-signed-in session's computer, home and account, by the machines list's name", async () => {
    const view = await readHarnessPoolView("antigravity", agyDeps("desk-wsl"));
    const machineOf = (key: string) => view.sessions.find((s) => s.sessionKey === key)?.machine;

    expect(machineOf("agent:agy-home:acp:a")).toEqual({
      nodeId: "node-pc",
      home: HOME,
      name: "desk-wsl",
      profileId: `google-antigravity:node-pc~${HOME}`,
      account: "home@example.com",
    });
    expect(machineOf("agent:agy-own:acp:b")).toEqual({
      nodeId: "node-pc",
      name: "desk-wsl",
      profileId: "google-antigravity:node-pc",
      account: "own@example.com",
    });
    expect(machineOf("agent:agy-none:acp:c")).toBeUndefined();

    expect(view.machines?.map(({ name, displayName, home }) => ({ name, displayName, home }))).toEqual([
      { name: "desk-wsl", displayName: "DESK-PC", home: undefined },
      { name: "desk-wsl", displayName: `DESK-PC (~/${HOME})`, home: HOME },
    ]);
  });

  it("shows a rename in the machines list on the machine rows and every session alike", async () => {
    const view = await readHarnessPoolView("antigravity", agyDeps("studio-pc"));

    expect(new Set(view.machines?.map((m) => m.name))).toEqual(new Set(["studio-pc"]));
    expect(view.sessions.flatMap((s) => (s.machine ? [s.machine.name] : []))).toEqual(["studio-pc", "studio-pc"]);
  });

  it("falls back to the device name for a computer the machines list does not have", async () => {
    const view = await readHarnessPoolView("antigravity", agyDeps(undefined));

    expect(view.machines?.[0]?.name).toBe("DESK-PC");
    expect(view.sessions.find((s) => s.sessionKey === "agent:agy-own:acp:b")?.machine?.name).toBe("DESK-PC");
  });

  it("gives no account for a computer with no sign-in stored", async () => {
    const view = await readHarnessPoolView("antigravity", {
      ...agyDeps("desk-wsl"),
      store: () => ({ version: 1, profiles: {} }),
    });

    expect(view.sessions.find((s) => s.sessionKey === "agent:agy-own:acp:b")?.machine).toEqual({
      nodeId: "node-pc",
      name: "desk-wsl",
    });
  });

  it("names an endpoint-routed session's machine by its agent's pin, and none for an agent with no pin", async () => {
    const view = await readHarnessPoolView(
      "claude",
      deps({
        store: () => ({ version: 1, profiles: {} }),
        sessions: async () => [
          row("agent:on-pc:acp:a", "claude"),
          row("agent:on-server:acp:b", "claude"),
          row("agent:unpinned:acp:c", "claude"),
        ],
        agentMachineOf: (key) =>
          key.startsWith("agent:on-pc:")
            ? { name: "desk-wsl", nodeId: "node-pc" }
            : key.startsWith("agent:on-server:")
              ? { name: "ci-server" }
              : undefined,
      }),
    );
    const machineOf = (key: string) => view.sessions.find((s) => s.sessionKey === key)?.machine;

    expect(machineOf("agent:on-pc:acp:a")).toEqual({ name: "desk-wsl", nodeId: "node-pc" });
    expect(machineOf("agent:on-server:acp:b")).toEqual({ name: "ci-server" });
    expect(view.sessions.find((s) => s.sessionKey === "agent:unpinned:acp:c")).not.toHaveProperty("machine");
  });
});
