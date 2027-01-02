import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { executeFlowRuntimeCredentialRequest } from "../../runtime/src/gateway/player-one-registrations/flow-runtime-credential-executor.js";

function input(overrides: Record<string, unknown> = {}) {
  return {
    run: { id: "run-1" },
    bindingName: "billing",
    runtimeIdentity: "uid:22001",
    capability: "vault-session:synthetic-capability",
    sessionId: "session-1",
    maxConcurrentRequests: 1,
    request: {
      method: "POST",
      url: "https://billing.example.test/v1/invoices",
      headers: { Accept: "application/json" },
      body: { total: 42 },
    },
    ...overrides,
  } as any;
}

function successfulChild(beforeRespond: Promise<void> = Promise.resolve()) {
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
  const respond = async () => {
    finished += 1;
    if (finished !== 2) return;
    await beforeRespond;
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

function controlledSuccessfulChild() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ...successfulChild(released), release };
}

function failedChild(message: string) {
  const fixture = successfulChild();
  fixture.child.stderr.removeAllListeners("finish");
  let finished = 0;
  const fail = () => {
    finished += 1;
    if (finished !== 2) return;
    fixture.child.stdout.end();
    fixture.child.stderr.end(message, () => fixture.child.emit("close", 1, null));
  };
  fixture.child.stdin.removeAllListeners("finish");
  fixture.child.stdio[3].removeAllListeners("finish");
  fixture.child.stdin.once("finish", fail);
  fixture.child.stdio[3].once("finish", fail);
  return fixture.child;
}

/** The gateway's own uid, which every session is registered for. */
const GATEWAY_UID = 22001;
const currentUid = () => GATEWAY_UID;

describe("Flowdown credential executor", () => {
  it("passes authority only on inherited fd 3 and returns only the upstream response", async () => {
    const fixture = successfulChild();
    // Declared with the three arguments the executor passes, so `mock.calls[0]`
    // is that tuple rather than the empty one a zero-arity mock records.
    const spawnProcess = vi.fn(
      (_command: string, _args: readonly string[], _options: Record<string, unknown>) =>
        fixture.child as any,
    );

    const result = await executeFlowRuntimeCredentialRequest(input(), {
      spawnProcess: spawnProcess as any,
      currentUid,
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

    // The helper is spawned by the gateway as itself: no sudo, no setpriv hop.
    const [command, args, options] = spawnProcess.mock.calls[0];
    expect(command).toBe("/usr/local/bin/player-one-vault");
    expect(args.slice(0, 2)).toEqual(["helper", "request"]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--data-socket",
        "/run/player-one-vault/data.sock",
        "--capability-fd",
        "3",
        "--body-fd",
        "0",
        "--header",
        "Content-Type: application/json",
      ]),
    );
    expect(args).not.toContain("--uid");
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
        currentUid,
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
        { spawnProcess: spawnProcess as any, currentUid },
      ),
    ).rejects.toThrow(/headers are invalid/i);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("rejects a session registered for any uid but the gateway's own", async () => {
    const spawnProcess = vi.fn();

    // The broker serves the data socket only to a peer whose uid matches the
    // registration, and the helper runs as the gateway: a request naming
    // another uid could never be served, so it is refused before the spawn.
    await expect(
      executeFlowRuntimeCredentialRequest(input({ runtimeIdentity: "uid:22002" }), {
        spawnProcess: spawnProcess as any,
        currentUid,
      }),
    ).rejects.toThrow(/runtime identity is invalid/i);
    await expect(
      executeFlowRuntimeCredentialRequest(input({ runtimeIdentity: "uid:0" }), {
        spawnProcess: spawnProcess as any,
        currentUid: () => 0,
      }),
    ).rejects.toThrow(/runtime identity is invalid/i);
    await expect(
      executeFlowRuntimeCredentialRequest(input(), {
        spawnProcess: spawnProcess as any,
        currentUid: () => undefined,
      }),
    ).rejects.toThrow(/runtime identity is invalid/i);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("queues parallel requests for the same approved session", async () => {
    const firstFixture = controlledSuccessfulChild();
    const secondFixture = controlledSuccessfulChild();
    const spawnProcess = vi
      .fn()
      .mockReturnValueOnce(firstFixture.child as any)
      .mockReturnValueOnce(secondFixture.child as any);

    const first = executeFlowRuntimeCredentialRequest(input(), {
      spawnProcess: spawnProcess as any,
      currentUid,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const second = executeFlowRuntimeCredentialRequest(input(), {
      spawnProcess: spawnProcess as any,
      currentUid,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(spawnProcess).toHaveBeenCalledTimes(1);
    firstFixture.release();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    secondFixture.release();
    await second;
  });

  it("admits parallel requests when the approved binding width is greater than one", async () => {
    const firstFixture = controlledSuccessfulChild();
    const secondFixture = controlledSuccessfulChild();
    const spawnProcess = vi
      .fn()
      .mockReturnValueOnce(firstFixture.child as any)
      .mockReturnValueOnce(secondFixture.child as any);

    const first = executeFlowRuntimeCredentialRequest(input({ maxConcurrentRequests: 2 }), {
      spawnProcess: spawnProcess as any,
      currentUid,
    });
    const second = executeFlowRuntimeCredentialRequest(input({ maxConcurrentRequests: 2 }), {
      spawnProcess: spawnProcess as any,
      currentUid,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(spawnProcess).toHaveBeenCalledTimes(2);
    firstFixture.release();
    secondFixture.release();
    await Promise.all([first, second]);
  });

  it("preserves a safe Vault limit error", async () => {
    await expect(
      executeFlowRuntimeCredentialRequest(input(), {
        spawnProcess: vi.fn(() => failedChild("vault use session limit has been reached\n")) as any,
        currentUid,
      }),
    ).rejects.toThrow(/approved Vault request or rate limit/iu);
  });

  it("preserves a safe Vault session expiry error", async () => {
    for (const stderr of ["the vault use session has expired\n", "vault use session has expired\n"]) {
      await expect(
        executeFlowRuntimeCredentialRequest(input(), {
          spawnProcess: vi.fn(() => failedChild(stderr)) as any,
          currentUid,
        }),
      ).rejects.toThrow(/Flowdown credential session has expired/iu);
    }
  });
});
