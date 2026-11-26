import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS, HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { NodeProcessStreamError } from "../../infra/node-process-stream-call.js";
import { SIDEKICK_STREAM_SPAWN_FAILED } from "../../infra/sidekick-process-stream.js";
import {
  COMPUTER_CLI_SCRIPT,
  COMPUTER_CLI_SHELL,
  findComputerCli,
  harnessCliIsFoundOnComputer,
  resetComputerCliForTests,
  withComputerCli,
} from "./computer-cli.js";
import { harnessAdapterCommand, harnessAdapterLaunch } from "./launch.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * T-4f7c2a9e0b13 (26 Nov 2026): Sidekick's PATH on the computer held no `~/.local/bin`, where Google's installer put
 * `agy`, so a launch by its bare name failed "No such file or directory (os error 2)". Arc finds agy there itself and
 * launches it by its absolute path; every other harness's launch is unchanged.
 */

const SAMS = { nodeId: "node-1", name: "sams-server" };
/** A PATH like the one Sidekick ran with: no `~/.local/bin`, and no agy anywhere on it. */
const SIDEKICK_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const spawnFailed = () =>
  new NodeProcessStreamError(SIDEKICK_STREAM_SPAWN_FAILED, "the process did not start: No such file or directory");

/** A computer that answers each look with the next of `answers`, and records every launch. */
function scripted(answers: Array<{ answer: string; code?: number } | Error>) {
  const launches: AcpLaunch[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const next = answers.shift() ?? new Error("no more answers in this test");
      if (next instanceof Error) {
        throw next;
      }
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(next.answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(next.code ?? 0),
      };
    },
  };
  return { transport, launches };
}

afterEach(() => {
  resetComputerCliForTests();
});

describe.skipIf(process.platform === "win32")("the look for agy on the computer, run by its real script", () => {
  let home: string;
  /** Runs what Arc sends as Sidekick would: in Sidekick's environment (its HOME and PATH), plus the launch's own. */
  const computer: AcpTransport = {
    open: async (launch) =>
      await new LocalProcessTransport().open({
        ...launch,
        env: { HOME: home, PATH: SIDEKICK_PATH, ...launch.env },
      }),
  };
  const where = () => ({ transport: computer, computer: SAMS });
  const executable = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  };

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-")));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("finds it in ~/.local/bin with nothing for it on Sidekick's PATH, before the login PATH", async () => {
    executable(path.join(home, ".local/bin/agy"));
    // A second agy the login shell would find: the installer's place is looked at first.
    executable(path.join(home, "tools/agy"));
    fs.writeFileSync(path.join(home, ".profile"), 'PATH="$HOME/tools:$PATH"\n');
    expect(SIDEKICK_PATH.split(":").some((dir) => fs.existsSync(path.join(dir, "agy")))).toBe(false);
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, where())).toBe(path.join(home, ".local/bin/agy"));
  });

  it("finds it on the login shell's PATH when it is not in ~/.local/bin", async () => {
    executable(path.join(home, "tools/agy"));
    fs.writeFileSync(path.join(home, ".profile"), 'PATH="$HOME/tools:$PATH"\n');
    fs.writeFileSync(path.join(home, ".bash_profile"), ". \"$HOME/.profile\"\n");
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, where())).toBe(path.join(home, "tools/agy"));
  });

  it("skips a file there that is not executable", async () => {
    fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local/bin/agy"), "not a program", { mode: 0o644 });
    await expect(findComputerCli(ANTIGRAVITY_HARNESS, where())).rejects.toThrow(/is not installed/u);
  });

  it("refuses with what to do when neither has it, never os error 2", async () => {
    await expect(findComputerCli(ANTIGRAVITY_HARNESS, where())).rejects.toThrow(
      "Antigravity CLI is not installed for the account Sidekick runs as on sams-server (looked in ~/.local/bin and the login PATH); the antigravity-setup skill installs it.",
    );
  });
});

describe("finding a harness's CLI on the computer", () => {
  it("runs one fixed script by the shell's absolute path, with only the binary and its home paths", async () => {
    const { transport, launches } = scripted([{ answer: "/home/sam/.local/bin/agy" }]);
    await findComputerCli(ANTIGRAVITY_HARNESS, { transport, computer: SAMS });
    expect(launches).toEqual([
      {
        command: COMPUTER_CLI_SHELL,
        args: ["-c", COMPUTER_CLI_SCRIPT, "sh", "agy", ".local/bin/agy"],
        env: {},
        cwd: "/",
      },
    ]);
  });

  it("looks once per computer and reuses the path found", async () => {
    const { transport, launches } = scripted([{ answer: "/home/sam/.local/bin/agy" }, { answer: "/usr/bin/agy" }]);
    const where = { transport, computer: SAMS };
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, where)).toBe("/home/sam/.local/bin/agy");
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, where)).toBe("/home/sam/.local/bin/agy");
    expect(launches).toHaveLength(1);
    // Another computer has its own.
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, { transport, computer: { nodeId: "node-2", name: "b" } })).toBe(
      "/usr/bin/agy",
    );
    expect(launches).toHaveLength(2);
  });

  it("keeps no failed look: the next start looks again", async () => {
    const { transport, launches } = scripted([{ answer: "", code: 3 }, { answer: "/home/sam/.local/bin/agy" }]);
    const where = { transport, computer: SAMS };
    await expect(findComputerCli(ANTIGRAVITY_HARNESS, where)).rejects.toThrow(/is not installed/u);
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, where)).toBe("/home/sam/.local/bin/agy");
    expect(launches).toHaveLength(2);
  });

  it("refuses an answer that is not an absolute path to the binary", async () => {
    for (const answer of ["agy", "/usr/bin/evil", "/home/sam/.local/bin/agy\n/tmp/agy", ""]) {
      const { transport } = scripted([{ answer }]);
      await expect(findComputerCli(ANTIGRAVITY_HARNESS, { transport, computer: SAMS })).rejects.toThrow(
        /could not find Antigravity CLI on sams-server/u,
      );
      resetComputerCliForTests();
    }
  });

  it("leaves the name to the computer when it has no POSIX shell to look with", async () => {
    const { transport } = scripted([spawnFailed()]);
    expect(await findComputerCli(ANTIGRAVITY_HARNESS, { transport, computer: SAMS })).toBe("agy");
  });

  it("looks again once when the path found no longer starts, and uses what it finds then", async () => {
    const { transport, launches } = scripted([{ answer: "/home/sam/.local/bin/agy" }, { answer: "/opt/agy/agy" }]);
    const used: string[] = [];
    const result = await withComputerCli(ANTIGRAVITY_HARNESS, { transport, computer: SAMS }, async (command) => {
      used.push(command);
      if (used.length === 1) {
        throw spawnFailed();
      }
      return "ran";
    });
    expect(result).toBe("ran");
    expect(used).toEqual(["/home/sam/.local/bin/agy", "/opt/agy/agy"]);
    expect(launches).toHaveLength(2);
  });

  it("looks again only once, and not at all for a failure that is not a failed start", async () => {
    const twice = scripted([{ answer: "/a/agy" }, { answer: "/b/agy" }]);
    await expect(
      withComputerCli(ANTIGRAVITY_HARNESS, { transport: twice.transport, computer: SAMS }, async () => {
        throw spawnFailed();
      }),
    ).rejects.toThrow(/did not start/u);
    expect(twice.launches).toHaveLength(2);

    resetComputerCliForTests();
    const other = scripted([{ answer: "/a/agy" }]);
    await expect(
      withComputerCli(ANTIGRAVITY_HARNESS, { transport: other.transport, computer: SAMS }, async () => {
        throw new Error("the adapter exited");
      }),
    ).rejects.toThrow("the adapter exited");
    expect(other.launches).toHaveLength(1);
  });
});

describe("launching by the path found", () => {
  it("starts Antigravity CLI's adapter on the computer by the absolute path, with its own arguments", () => {
    const launch = harnessAdapterLaunch({
      definition: ANTIGRAVITY_HARNESS,
      cwd: "/home/sam/.player-one/agents/agy",
      onComputer: true,
      computerCli: "/home/sam/.local/bin/agy",
    });
    expect(launch.command).toBe("/home/sam/.local/bin/agy");
    expect(launch.args).toEqual(["acp", "--disable-telemetry"]);
  });

  it("is Antigravity CLI's alone: every other harness launches as before", () => {
    expect(HARNESS_IDS.filter((id) => harnessCliIsFoundOnComputer(HARNESSES[id]))).toEqual(["antigravity"]);
    for (const id of HARNESS_IDS.filter((entry) => entry !== "antigravity")) {
      const definition = HARNESSES[id];
      const before = harnessAdapterLaunch({ definition, cwd: "/w", onComputer: true });
      expect(before.command, id).toBe(harnessAdapterCommand(definition).command);
    }
  });
});
