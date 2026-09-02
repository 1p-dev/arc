import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush, getSlackTestState, resetSlackTestState } from "../monitor.test-helpers.js";

let monitorSlackProvider: typeof import("./provider.js").monitorSlackProvider;

const slackTestState = getSlackTestState();

function slackConfig(mode: "socket" | "http" = "socket") {
  return {
    channels: {
      slack: {
        accounts: {
          work: {
            mode,
            botToken: "xoxb-test-token", // secret-scan-ok: dummy test credential
            appToken: "xapp-1-APPID-test-token", // secret-scan-ok: dummy test credential
            signingSecret: "test-signing-secret", // secret-scan-ok: dummy test credential
            dm: { enabled: true, policy: "open", allowFrom: ["*"] },
            groupPolicy: "open",
          },
        },
      },
    },
  };
}

function monitorOptions(params?: {
  abortSignal?: AbortSignal;
  setStatus?: (next: Record<string, unknown>) => void;
  runtime?: Record<string, unknown>;
  mode?: "socket" | "http";
}) {
  return {
    accountId: "work",
    botToken: "xoxb-test-token", // secret-scan-ok: dummy test credential
    appToken: "xapp-1-APPID-test-token", // secret-scan-ok: dummy test credential
    config: slackConfig(params?.mode),
    abortSignal: params?.abortSignal,
    setStatus: params?.setStatus,
    runtime: params?.runtime,
  } as Parameters<typeof monitorSlackProvider>[0];
}

beforeEach(async () => {
  vi.resetModules();
  resetSlackTestState(slackConfig());
  ({ monitorSlackProvider } = await import("./provider.js"));
});

describe("Slack provider authentication containment", () => {
  it("does not construct Bolt when the pre-flight probe rejects the token", async () => {
    slackTestState.probeMock.mockResolvedValueOnce({
      ok: false,
      status: 200,
      error: "invalid_auth",
    });
    const setStatus = vi.fn();
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

    await expect(monitorSlackProvider(monitorOptions({ setStatus, runtime }))).rejects.toThrow(
      'Slack authentication failed for account "work": invalid_auth',
    );

    expect(slackTestState.appConstructorMock).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        healthState: "logged-out",
        lastError: 'Slack authentication failed for account "work": invalid_auth',
      }),
    );
    expect(runtime.error).toHaveBeenCalledWith(
      '[work] Slack authentication failed for account "work": invalid_auth',
    );
  });

  it("uses the probe identity without letting the Bolt constructor verify the token again", async () => {
    const controller = new AbortController();
    const run = monitorSlackProvider(monitorOptions({ abortSignal: controller.signal }));

    await flush();

    expect(slackTestState.appConstructorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot-id",
        botUserId: "bot-user",
        tokenVerificationEnabled: false,
      }),
    );
    controller.abort();
    await expect(run).resolves.toBeUndefined();
  });

  it.each(["socket", "http"] as const)(
    "turns a mid-run %s auth rejection into a terminal failure for that account",
    async (mode) => {
      const controller = new AbortController();
      const setStatus = vi.fn();
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const run = monitorSlackProvider(
        monitorOptions({ abortSignal: controller.signal, setStatus, runtime, mode }),
      );

      await flush();
      const appErrorHandler = slackTestState.appErrorHandler;
      expect(appErrorHandler).not.toBeNull();
      await appErrorHandler?.(new Error("An API error occurred: token_revoked"));

      await expect(run).rejects.toThrow(
        'Slack authentication failed for account "work": An API error occurred: token_revoked',
      );
      expect(setStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          connected: false,
          healthState: "logged-out",
          lastError:
            'Slack authentication failed for account "work": An API error occurred: token_revoked',
        }),
      );
      expect(slackTestState.appStopMock).toHaveBeenCalled();
    },
  );
});
