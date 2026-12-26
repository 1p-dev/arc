import { afterEach, describe, expect, it } from "vitest";
import type { HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { COMPUTER_CLI_SHELL, resetComputerCliForTests } from "./computer-cli.js";
import { HarnessComputerSide } from "./computer-session.js";
import type { HarnessSessionPlan, LiveSessionDeps } from "./live-session.js";
import { POSIX_PATHS } from "./place/posix.js";
import { signInHomeEnv } from "./place/sign-in-home-env.js";
import { prepareHarnessOpen } from "./session-open-plan.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * An Antigravity agent with a sign-in home of its own on its paired computer starts agy with HOME set to that
 * folder under the account's home, and git's and the XDG settings kept the account's own. The place's PATH is kept, the
 * home is in the launch (so in the signature), and a Windows computer refuses a home before anything starts.
 */

const SESSION = "agent:agy-code:acp:55555555-5555-4555-8555-555555555555";
const ACCOUNT_HOME = "/home/sam";
const AGENT_FOLDER = `${ACCOUNT_HOME}/.player-one/agents/agy-code`;
const PLACE_PATH = `${ACCOUNT_HOME}/.local/bin:/usr/bin:/bin`;
const COMPANIONS = ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];

/** Sidekick on the computer: the account's home for a node helper, agy's path for the look, nothing else started. */
function sidekick() {
  const launches: AcpLaunch[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const answer =
        launch.command === "node"
          ? ACCOUNT_HOME
          : launch.command === COMPUTER_CLI_SHELL
            ? `${ACCOUNT_HOME}/.local/bin/agy`
            : undefined;
      if (answer === undefined) {
        throw new Error("no adapter is started in this test");
      }
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(0),
      };
    },
  };
  return { transport, launches };
}

type StoreEnv = Readonly<Record<string, string>> | undefined;

function open(computer: AcpRuntimeComputer, platform = "linux", signInStoreEnv: () => StoreEnv = () => undefined) {
  const { transport, launches } = sidekick();
  const facts: HarnessComputerFacts = { connected: true, platform, displayName: computer.name, relay: true };
  const computerDeps = {
    transport: () => transport,
    facts: () => facts,
    publicEndpoints: () => undefined,
    ensureHome: async () => AGENT_FOLDER,
    launchEnv: async () => ({ PATH: PLACE_PATH }),
    signInStoreEnv: async () => signInStoreEnv(),
  };
  const plan: HarnessSessionPlan = {
    sessionKey: SESSION,
    definition: HARNESSES.antigravity,
    mode: "persistent",
    cwd: "/unused",
    additionalDirectories: [],
    readOnly: false,
    mcpServers: [],
    computer,
  };
  const deps = {
    arcMcp: async () => ({ servers: () => [], env: {} }),
    sharedProcessCwd: () => "/unused",
    computer: computerDeps,
  } as unknown as LiveSessionDeps;
  const computerSide = new HarnessComputerSide(computer, plan, computerDeps, async () => null);
  const prepare = () => prepareHarnessOpen({ plan, deps, computerSide, arcMcp: undefined });
  return { launches, prepare, prepared: prepare() };
}

const SAMS: AcpRuntimeComputer = { name: "sams-server", nodeId: "node-1", reach: "computer" };

afterEach(() => {
  resetComputerCliForTests();
});

describe("signInHomeEnv", () => {
  it("gives exactly HOME and its four companions under the account's home, no PATH and no secret", () => {
    const env = signInHomeEnv({ accountHome: ACCOUNT_HOME, home: "agy2-home" }, POSIX_PATHS);
    expect(env).toEqual({
      HOME: "/home/sam/agy2-home",
      GIT_CONFIG_GLOBAL: "/home/sam/.gitconfig",
      XDG_CONFIG_HOME: "/home/sam/.config",
      XDG_CACHE_HOME: "/home/sam/.cache",
      XDG_DATA_HOME: "/home/sam/.local/share",
    });
    expect(env).not.toHaveProperty("PATH");
    for (const value of Object.values(env)) {
      expect(value.startsWith(`${ACCOUNT_HOME}/`)).toBe(true);
    }
  });
});

describe("an Antigravity session's launch on its paired computer", () => {
  it("with no sign-in home sets no HOME and none of its companions, and keeps the place's PATH", async () => {
    const { launch } = await open(SAMS).prepared;
    expect(launch.command).toBe(`${ACCOUNT_HOME}/.local/bin/agy`);
    expect(launch.env).not.toHaveProperty("HOME");
    for (const name of COMPANIONS) {
      expect(launch.env, name).not.toHaveProperty(name);
    }
    expect(launch.env.PATH).toBe(PLACE_PATH);
  });

  it("with a sign-in home sets HOME there and the four companions, and keeps the place's PATH", async () => {
    const { launch } = await open({ ...SAMS, home: "agy2-home" }).prepared;
    expect(launch.env).toMatchObject({
      HOME: "/home/sam/agy2-home",
      GIT_CONFIG_GLOBAL: "/home/sam/.gitconfig",
      XDG_CONFIG_HOME: "/home/sam/.config",
      XDG_CACHE_HOME: "/home/sam/.cache",
      XDG_DATA_HOME: "/home/sam/.local/share",
      PATH: PLACE_PATH,
    });
    expect(launch.command).toBe(`${ACCOUNT_HOME}/.local/bin/agy`);
    expect(launch.args).toEqual(["acp", "--disable-telemetry"]);
  });

  it("gives a different signature for each home, and for no home", async () => {
    const none = (await open(SAMS).prepared).signature;
    resetComputerCliForTests();
    const first = (await open({ ...SAMS, home: "agy2-home" }).prepared).signature;
    resetComputerCliForTests();
    const second = (await open({ ...SAMS, home: "agy3-home" }).prepared).signature;
    resetComputerCliForTests();
    const again = (await open({ ...SAMS, home: "agy2-home" }).prepared).signature;
    expect(new Set([none, first, second]).size).toBe(3);
    expect(again).toBe(first);
  });

  it("starts on the coders' own sign-in store when it holds a sign-in, and keeps it for the session", async () => {
    const own = { CODER_STORE: "1" };
    let held: StoreEnv;
    const { prepare, prepared } = open(SAMS, "linux", () => held);
    const before = await prepared;
    expect(before.launch.env).not.toHaveProperty("CODER_STORE");
    held = own;
    const signedIn = await prepare();
    expect(signedIn.launch.env).toMatchObject({ ...own, PATH: PLACE_PATH });
    expect(signedIn.signature).not.toBe(before.signature);
    // A sign-in that lapses later never moves the session to another account.
    held = undefined;
    expect((await prepare()).signature).toBe(signedIn.signature);
  });

  it("runs in the agent's sign-in home when it has one, whatever the account's own store holds", async () => {
    const { launch } = await open({ ...SAMS, home: "agy2-home" }, "linux", () => ({ CODER_STORE: "1" })).prepared;
    expect(launch.env.HOME).toBe("/home/sam/agy2-home");
    expect(launch.env).not.toHaveProperty("CODER_STORE");
  });

  it("refuses a sign-in home on a Windows computer before anything starts", async () => {
    const { prepared, launches } = open({ ...SAMS, home: "agy2-home" }, "win32");
    await expect(prepared).rejects.toThrow(
      "Antigravity CLI was not started on sams-server: its agent has the sign-in home ~/agy2-home, and sign-in homes are not supported on Windows yet.",
    );
    expect(launches).toEqual([]);
  });
});
