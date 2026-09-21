import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LIMITS } from "./contract.js";
import type { TransferStatus } from "./index.js";
import { testPeer, PURPOSE } from "./transfer.test-helpers.js";

function message(child: ChildProcess, kind: string): Promise<{ status: TransferStatus }> {
  return new Promise((resolve, reject) => {
    const receive = (value: { type: string; status: TransferStatus }) => {
      if (value.type === kind) {
        child.off("message", receive);
        child.off("exit", exit);
        resolve(value);
      } else if (value.type === "failed") {
        reject(new Error("child_failed"));
      }
    };
    const exit = () => reject(new Error("child_exited_before_checkpoint"));
    child.on("message", receive);
    child.once("exit", exit);
  });
}
it("recovers a SIGKILL with a fetching row, reopens both databases and resumes on real sockets", async () => {
  const secret = randomBytes(32);
  const addresses = new Map<string, string>();
  const sender = await testPeer("alpha", secret, addresses);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "transfer-crash-test-"));
  const children: ChildProcess[] = [];
  const bytes = randomBytes(LIMITS.checkpointBytes * 3);
  try {
    await fsp.writeFile(path.join(sender.sources, "done"), "done");
    await fsp.writeFile(path.join(sender.sources, "large"), bytes);
    const offered = await sender.component.offer({
      toPeerId: "beta",
      purpose: PURPOSE,
      files: [
        { sourceRef: "done", relativePath: "done" },
        { sourceRef: "large", relativePath: "large" },
      ],
    });
    if (!offered.ok) {
      throw new Error(offered.reason);
    }
    const spawn = (pause: boolean) => {
      const child = fork(fileURLToPath(new URL("./restart-harness.test-helpers.ts", import.meta.url)), [], {
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      children.push(child);
      child.send({
        secret: secret.toString("base64"),
        origin: addresses.get("alpha"),
        root,
        offer: offered.offer,
        pause,
      });
      return child;
    };
    const first = spawn(true);
    const checkpoint = await message(first, "checkpoint");
    expect(checkpoint.status.state).toBe("fetching");
    expect(checkpoint.status.files[0].state).toBe("arrived");
    const dead = once(first, "exit");
    first.kill("SIGKILL");
    await dead;
    sender.restart();
    const second = spawn(false);
    const completed = await message(second, "done");
    expect(completed.status.state).toBe("arrived");
    expect(completed.status.receipt).toBe("confirmed");
    expect(sender.requests.filter((r) => r.path.endsWith("/f/0"))).toHaveLength(1);
    const resumed = sender.requests.filter((r) => r.path.endsWith("/f/1"));
    expect(resumed).toHaveLength(2);
    expect(resumed[1].range).not.toBe(resumed[0].range);
    expect((await fsp.readFile(path.join(root, "destination", "large"))).equals(bytes)).toBe(true);
    expect(sender.component.status(offered.offer.setId)?.state).toBe("arrived");
    const closed = once(second, "exit");
    second.send({ type: "close" });
    await closed;
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const dead = once(child, "exit");
        child.kill("SIGKILL");
        await dead;
      }
    }
    await sender.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
}, 60_000);
