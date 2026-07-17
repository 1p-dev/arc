import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { executeFlowRuntimeCredentialRequest } from "../../plugin/src/flow-runtime-credential-executor";

function input(overrides: Record<string, unknown> = {}) {
  return {
    run: { id: "run-1" },
    bindingName: "billing",
    runtimeIdentity: "uid:22001",
    capability: "vault-session:synthetic-capability",
    sessionId: "session-1",
    request: {
      method: "POST",
      url: "https://billing.example.test/v1/invoices",
      headers: { Accept: "application/json" },
      body: { total: 42 },
    },
    ...overrides,
  } as any;
}

function successfulChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: Array<PassThrough>;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const capability = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, capability];
  child.kill = vi.fn();

  const seenBody: Buffer[] = [];
  const seenCapability: Buffer[] = [];
  child.stdin.on("data", (chunk) => seenBody.push(Buffer.from(chunk)));
  capability.on("data", (chunk) => seenCapability.push(Buffer.from(chunk)));
  let finished = 0;
  const respond = () => {
    finished += 1;
    if (finished !== 2) return;
    const response = Buffer.from('{"created":true}', "utf8");
    child.stdout.end(response);
    child.stderr.end(
      JSON.stringify({
        statusCode: 201,
        headers: [{ name: "Content-Type", value: "application/json" }],
        bodyBytes: response.byteLength,
      }),
      () => child.emit("close", 0, null),
    );
  };
  child.stdin.once("finish", respond);
  capability.once("finish", respond);
  return { child, seenBody, seenCapability };
}

describe("Flowdown isolated credential executor", () => {
  it("passes authority only on inherited fd 3 and returns only the upstream response", async () => {
    const fixture = successfulChild();
    const spawnProcess = vi.fn(() => fixture.child as any);

    const result = await executeFlowRuntimeCredentialRequest(input(), {
      spawnProcess: spawnProcess as any,
    });

    expect(result).toEqual({
      statusCode: 201,
      headers: [{ name: "Content-Type", value: "application/json" }],
      text: '{"created":true}',
    });
    expect(Buffer.concat(fixture.seenCapability).toString("utf8")).toBe(
      "vault-session:synthetic-capability",
    );
    expect(Buffer.concat(fixture.seenBody).toString("utf8")).toBe('{"total":42}');

    const [command, args, options] = spawnProcess.mock.calls[0];
    expect(command).toBe("/usr/bin/sudo");
    expect(args).toEqual(
      expect.arrayContaining([
        "-C",
        "4",
        "--uid",
        "22001",
        "--capability-fd",
        "3",
        "--body-fd",
        "0",
        "--header",
        "Content-Type: application/json",
      ]),
    );
    expect(options).toMatchObject({ shell: false, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    expect(JSON.stringify([command, args, options])).not.toContain(
      "vault-session:synthetic-capability",
    );
    expect(JSON.stringify(result)).not.toContain("capability");
  });

  it("rejects invalid identities and broker-owned headers before spawning", async () => {
    const spawnProcess = vi.fn();

    await expect(
      executeFlowRuntimeCredentialRequest(input({ runtimeIdentity: "gateway" }), {
        spawnProcess: spawnProcess as any,
      }),
    ).rejects.toThrow(/runtime identity is invalid/i);
    await expect(
      executeFlowRuntimeCredentialRequest(
        input({
          request: {
            url: "https://billing.example.test/v1/invoices",
            headers: { Authorization: "Bearer forbidden" },
          },
        }),
        { spawnProcess: spawnProcess as any },
      ),
    ).rejects.toThrow(/headers are invalid/i);
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});
