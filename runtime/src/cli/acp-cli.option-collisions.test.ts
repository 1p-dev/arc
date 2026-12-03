import type { PromptRequest } from "@agentclientprotocol/sdk";
import { Command } from "commander";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemorySessionStore } from "../acp/session.js";
import { AcpGatewayAgent } from "../acp/translator.js";
import { createAcpConnection, createAcpGateway } from "../acp/translator.test-helpers.js";
import type { AcpServerOptions } from "../acp/types.js";
import type { GatewayClient } from "../gateway/client.js";
import { runRegisteredCli } from "../test-utils/command-runner.js";
import { withTempSecretFiles } from "../test-utils/secret-file-fixture.js";

const runAcpClientInteractive = vi.fn(async (_opts: unknown) => {});
const serveAcpGateway = vi.fn(async (_opts: unknown) => {});

const defaultRuntime = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  writeStdout: vi.fn(),
  writeJson: vi.fn(),
  exit: vi.fn(),
}));

const passwordKey = () => ["pass", "word"].join("");

vi.mock("../acp/client.js", () => ({
  runAcpClientInteractive: (opts: unknown) => runAcpClientInteractive(opts),
}));

vi.mock("../acp/server.js", () => ({
  serveAcpGateway: (opts: unknown) => serveAcpGateway(opts),
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime,
}));

describe("acp cli option collisions", () => {
  let registerAcpCli: typeof import("./acp-cli.js").registerAcpCli;

  function createAcpProgram() {
    const program = new Command();
    registerAcpCli(program);
    return program;
  }

  async function parseAcp(args: string[]) {
    const program = createAcpProgram();
    await program.parseAsync(["acp", ...args], { from: "user" });
  }

  function expectCliError(pattern: RegExp) {
    expect(serveAcpGateway).not.toHaveBeenCalled();
    expect(defaultRuntime.error).toHaveBeenCalledWith(expect.stringMatching(pattern));
    expect(defaultRuntime.exit).toHaveBeenCalledWith(1);
  }

  beforeAll(async () => {
    ({ registerAcpCli } = await import("./acp-cli.js"));
  });

  beforeEach(() => {
    runAcpClientInteractive.mockClear();
    serveAcpGateway.mockClear();
    defaultRuntime.log.mockClear();
    defaultRuntime.error.mockClear();
    defaultRuntime.writeStdout.mockClear();
    defaultRuntime.writeJson.mockClear();
    defaultRuntime.exit.mockClear();
  });

  it("forwards --verbose to `acp client` when parent and child option names collide", async () => {
    await runRegisteredCli({
      register: registerAcpCli as (program: Command) => void,
      argv: ["acp", "client", "--verbose"],
    });

    expect(runAcpClientInteractive).toHaveBeenCalledWith(
      expect.objectContaining({
        verbose: true,
      }),
    );
  });

  it("loads gateway token/password from files", async () => {
    await withTempSecretFiles(
      "player-one-acp-cli-",
      { token: "tok_file\n", [passwordKey()]: "pw_file\n" },
      async (files) => {
        // pragma: allowlist secret
        await parseAcp(["--token-file", files.tokenFile ?? "", "--password-file", files.passwordFile ?? ""]);
      },
    );

    expect(serveAcpGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayToken: "tok_file",
        gatewayPassword: "pw_file", // pragma: allowlist secret
      }),
    );
  });

  it.each([
    {
      name: "rejects mixed secret flags and file flags",
      files: { token: "tok_file\n" },
      args: (tokenFile: string) => ["--token", "tok_inline", "--token-file", tokenFile],
      expected: /Use either --token or --token-file/,
    },
    {
      name: "rejects mixed password flags and file flags",
      files: { password: "pw_file\n" }, // pragma: allowlist secret
      args: (_tokenFile: string, passwordFile: string) => ["--password", "pw_inline", "--password-file", passwordFile],
      expected: /Use either --password or --password-file/,
    },
  ])("$name", async ({ files, args, expected }) => {
    await withTempSecretFiles("player-one-acp-cli-", files, async ({ tokenFile, passwordFile }) => {
      await parseAcp(args(tokenFile ?? "", passwordFile ?? ""));
    });

    expectCliError(expected);
  });

  it("warns when inline secret flags are used", async () => {
    await parseAcp(["--token", "tok_inline", "--password", "pw_inline"]);

    expect(defaultRuntime.error).toHaveBeenCalledWith(
      expect.stringMatching(/--token can be exposed via process listings/),
    );
    expect(defaultRuntime.error).toHaveBeenCalledWith(
      expect.stringMatching(/--password can be exposed via process listings/),
    );
  });

  it("trims token file path before reading", async () => {
    await withTempSecretFiles("player-one-acp-cli-", { token: "tok_file\n" }, async (files) => {
      await parseAcp(["--token-file", `  ${files.tokenFile ?? ""}  `]);
    });

    expect(serveAcpGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayToken: "tok_file",
      }),
    );
  });

  /**
   * The chat.send message the real bridge builds from the options this command
   * line hands `serveAcpGateway`.
   */
  async function promptSentWith(args: string[]): Promise<string | undefined> {
    await parseAcp(args);
    expect(defaultRuntime.exit).not.toHaveBeenCalled();
    const [opts] = serveAcpGateway.mock.calls[0] as [AcpServerOptions];
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId: "session-1", sessionKey: "agent:main:main", cwd: "/work/project" });
    const request = vi.fn(async (method: string) => {
      if (method === "chat.send") {
        throw new Error("stop-after-send");
      }
      return {};
    });
    const bridge = new AcpGatewayAgent(
      createAcpConnection(),
      createAcpGateway(request as unknown as GatewayClient["request"]),
      { ...opts, sessionStore },
    );
    const prompt = { sessionId: "session-1", prompt: [{ type: "text", text: "hello" }] } as unknown as PromptRequest;
    await expect(bridge.prompt(prompt)).rejects.toThrow("stop-after-send");
    const sent = request.mock.calls.find(([method]) => method === "chat.send") as unknown[] | undefined;
    return (sent?.[1] as { message?: string } | undefined)?.message;
  }

  it("--no-prefix-cwd turns off the working-directory prefix on the prompt the bridge sends", async () => {
    // Commander stores the flag as `prefixCwd: false`; reading `noPrefixCwd`
    // found nothing and left the prefix on.
    expect(await promptSentWith(["--no-prefix-cwd"])).toBe("hello");
  });

  it("keeps the working-directory prefix on when the flag is not given", async () => {
    expect(await promptSentWith([])).toBe("[Working directory: /work/project]\n\nhello");
  });

  it("reports missing token-file read errors", async () => {
    await parseAcp(["--token-file", "/tmp/player-one-acp-missing-token.txt"]);
    expectCliError(/Failed to (inspect|read) Gateway token file/);
  });
});
