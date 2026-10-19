import { beforeEach, describe, expect, it, vi } from "vitest";

const authTestMock = vi.hoisted(() => vi.fn());
const createSlackWebClientMock = vi.hoisted(() => vi.fn());
const withTimeoutMock = vi.hoisted(() => vi.fn());

vi.mock("./client.js", () => ({
  createSlackWebClient: createSlackWebClientMock,
}));

vi.mock("player-one/plugin-sdk/text-runtime", () => ({
  withTimeout: withTimeoutMock,
}));

let probeSlack: typeof import("./probe.js").probeSlack;

describe("probeSlack", () => {
  beforeEach(async () => {
    vi.resetModules();
    authTestMock.mockReset();
    createSlackWebClientMock.mockReset();
    withTimeoutMock.mockReset();

    createSlackWebClientMock.mockReturnValue({
      auth: {
        test: authTestMock,
      },
    });
    withTimeoutMock.mockImplementation(
      async (work: (signal: AbortSignal) => Promise<unknown>) => await work(new AbortController().signal),
    );
    ({ probeSlack } = await import("./probe.js"));
  });

  it("maps Slack auth metadata on success", async () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(100).mockReturnValueOnce(145);
    authTestMock.mockResolvedValue({
      ok: true,
      user_id: "U123",
      bot_id: "B123",
      user: "player-one-bot",
      team_id: "T123",
      team: "Player One",
      api_app_id: "A123",
    });

    await expect(probeSlack("xoxb-test", 2500)).resolves.toEqual({
      ok: true,
      status: 200,
      elapsedMs: 45,
      bot: { id: "U123", botId: "B123", name: "player-one-bot" },
      team: { id: "T123", name: "Player One" },
      apiAppId: "A123",
    });
    expect(createSlackWebClientMock).toHaveBeenCalledWith("xoxb-test");
    expect(withTimeoutMock).toHaveBeenCalledWith(expect.any(Function), { timeoutMs: 2500, label: "Slack auth.test" });
  });

  it("keeps optional auth metadata fields undefined when Slack omits them", async () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(200).mockReturnValueOnce(235);
    authTestMock.mockResolvedValue({ ok: true });

    const result = await probeSlack("xoxb-test");

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.elapsedMs).toBe(35);
    expect(result.bot).toStrictEqual({ id: undefined, botId: undefined, name: undefined });
    expect(result.team).toStrictEqual({ id: undefined, name: undefined });
    expect(result.apiAppId).toBeUndefined();
  });
});
