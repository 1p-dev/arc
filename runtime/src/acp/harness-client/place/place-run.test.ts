import path from "node:path";
import { describe, expect, it } from "vitest";
import type { HarnessComputerFacts } from "../../../agents/harness-permissions/index.js";
import { ensureRemoteAgentHome } from "../remote-home.js";
import type { AcpLaunch, AcpTransport } from "../transport.js";
import { GatewayPlace } from "./gateway-place.js";
import { POSIX_PATHS } from "./posix.js";
import { SidekickPosixPlace } from "./sidekick-posix-place.js";
import type { PlaceHelperHost } from "./types.js";

/** A computer that answers each process with the next of `answers`, and records what it was asked to start. */
function fakeComputer(answers: string[]) {
  const launches: AcpLaunch[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      const answer = answers.shift() ?? "";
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

function placeOn(answers: string[], facts: () => HarnessComputerFacts = () => ({ connected: true })) {
  const computer = fakeComputer(answers);
  const place = new SidekickPosixPlace(
    { name: "sams-server", nodeId: "node-7" },
    { transport: () => computer.transport, facts },
  );
  return { place, launches: computer.launches };
}

describe("a POSIX place's run", () => {
  it("runs a script with the place's Node in / when no folder is named, as before", async () => {
    const { place, launches } = placeOn(["ok"]);
    expect(await place.run({ script: "1", args: ["a"] }, { maxAnswerBytes: 64 })).toEqual({ code: 0, answer: "ok" });
    expect(launches).toEqual([{ command: "node", args: ["-e", "1", "a"], env: {}, cwd: "/" }]);
  });

  it("runs in the folder it is given, and an argv as it is", async () => {
    const { place, launches } = placeOn(["ok"]);
    await place.run({ argv: ["/bin/sh", "-c", "true"] }, { cwd: "/home/sam", maxAnswerBytes: 64 });
    expect(launches).toEqual([{ command: "/bin/sh", args: ["-c", "true"], env: {}, cwd: "/home/sam" }]);
  });

  it("makes every \\r\\n of the answer \\n, and leaves the rest as it is", async () => {
    const { place } = placeOn(["one\r\ntwo\r\n", "a\rb\nc"]);
    expect((await place.run({ script: "1", args: [] }, { maxAnswerBytes: 64 })).answer).toBe("one\ntwo\n");
    expect((await place.run({ script: "1", args: [] }, { maxAnswerBytes: 64 })).answer).toBe("a\rb\nc");
  });

  it("names the Node on the account's path there, and the gateway its own", async () => {
    expect(await placeOn([]).place.findNode()).toBe("node");
    expect(await new GatewayPlace().findNode()).toBe(process.execPath);
  });
});

describe("a POSIX place's paths", () => {
  it("are POSIX paths, its endpoint homes under the root it is given", () => {
    expect(POSIX_PATHS.sep).toBe("/");
    expect(POSIX_PATHS.isAbsolute("/home/sam")).toBe(true);
    expect(POSIX_PATHS.isAbsolute("home/sam")).toBe(false);
    expect(POSIX_PATHS.join("/home/sam/.player-one/agents/robin", "..", "..")).toBe("/home/sam/.player-one");
    expect(POSIX_PATHS.endpointHome("codex", "/home/sam/.player-one/harnesses")).toBe(
      "/home/sam/.player-one/harnesses/codex/arc-endpoint",
    );
  });

  it("are what a helper checks its answer with", async () => {
    // A place whose paths are not POSIX: the agent's folder is checked by its separator, not by a leading `/`.
    const answer = "C:\\Users\\sam\\.player-one\\agents\\robin";
    const host: PlaceHelperHost = {
      paths: { ...POSIX_PATHS, sep: "\\", join: path.win32.join, isAbsolute: path.win32.isAbsolute },
      run: async () => ({ code: 0, answer }),
    };
    const unused = fakeComputer([]);
    expect(await ensureRemoteAgentHome({ transport: unused.transport, place: host, agentId: "robin" })).toBe(answer);
    expect(unused.launches).toEqual([]);
  });
});

describe("a POSIX place's home", () => {
  it("is asked for once, then known, until the computer's Sidekick connects again", async () => {
    let connection = "conn-1";
    const { place, launches } = placeOn(["/home/sam\n", "/home/sam2"], () => ({ connected: true, connection }));
    expect(place.facts.home).toBeUndefined();
    expect(await place.home()).toBe("/home/sam");
    expect(await place.home()).toBe("/home/sam");
    expect(place.facts.home).toBe("/home/sam");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ command: "node", cwd: "/" });

    connection = "conn-2";
    expect(place.facts.home).toBeUndefined();
    expect(await place.home()).toBe("/home/sam2");
    expect(launches).toHaveLength(2);
  });

  it("is not told while the computer is not connected", async () => {
    let connected = true;
    const { place } = placeOn(["/home/sam"], () => ({ connected }));
    await place.home();
    connected = false;
    expect(place.facts.home).toBeUndefined();
  });

  it("refuses an answer that is no absolute path", async () => {
    const { place } = placeOn(["relative/home"]);
    await expect(place.home()).rejects.toThrow(/could not be read/u);
  });
});
