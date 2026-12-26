/** A change that sets up a model which runs as a program here is confirmed once, by each tool that can make one. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./record.js", () => ({ recordConfirmedCall: vi.fn(async () => {}) }));
vi.mock("../tools/gateway.js", () => ({ callGatewayTool: gateway.call, readGatewayCallOptions: () => ({}) }));

import { captureEnv } from "../../test-utils/env.js";
import { createCronTool } from "../tools/cron-tool.js";
import { createGatewayTool } from "../tools/gateway-tool.js";
import { createSiteAdminTool } from "../tools/site-admin.js";
import { programModelConfigChanges, programModelJobChanges } from "./program-model.js";
import { recordConfirmedCall } from "./record.js";

const SESSION = "agent:main:aa:1";
const RUN = "run-1";
const PROGRAMS = { "my-cli": { command: "my-cli" } };
const configWith = (defaults: Record<string, unknown>, main: Record<string, unknown> = {}) => ({
  agents: { defaults, list: [{ id: "main", default: true, ...main }] },
});

type Answer = Record<string, unknown> & { error?: string; message?: string };
type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> };

async function call(tool: unknown, params: Record<string, unknown>): Promise<Answer> {
  const result = (await (tool as Tool).execute("call", params)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0]?.text ?? "{}") as Answer;
}

/** The first call is asked to confirm, and the same call with the token and a reason goes ahead. */
async function confirmed(tool: unknown, params: Record<string, unknown>, written: () => boolean): Promise<Answer> {
  const asked = await call(tool, params);
  expect(asked.error).toBe("confirm_required");
  expect(written()).toBe(false);
  expect(recordConfirmedCall).not.toHaveBeenCalled();
  const token = /confirm: "(confirm-[\w-]+)"/u.exec(asked.message ?? "")?.[1];
  const answer = await call(tool, { ...params, confirm: token, reason: "the owner asked for it" });
  expect(answer.error).toBeUndefined();
  expect(written()).toBe(true);
  expect(recordConfirmedCall).toHaveBeenCalledOnce();
  return asked;
}

let env: ReturnType<typeof captureEnv>;
let root: string;
let configPath: string;
const save = (config: unknown) => fs.writeFileSync(configPath, JSON.stringify(config));
const saved = () => fs.readFileSync(configPath, "utf8");

beforeEach(() => {
  env = captureEnv(["HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"]);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "program-model-"));
  configPath = path.join(root, "1p.json");
  process.env.HOME = root;
  process.env.PLAYER_ONE_HOME = root;
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  save(configWith({}));
  gateway.call.mockReset();
  vi.mocked(recordConfirmedCall).mockClear();
});

afterEach(() => {
  env.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("what a config write sets up", () => {
  it("names a new or changed program and a setting that uses one, never a program's values", () => {
    const after = configWith({ cliBackends: { "my-cli": { command: "/opt/x", env: { A: "value-1" } } } });
    expect(programModelConfigChanges(configWith({}), after)).toEqual([
      "add the program my-cli (agents.defaults.cliBackends)",
    ]);
    expect(programModelConfigChanges(configWith({ cliBackends: PROGRAMS }), after)).toEqual([
      "change the program my-cli (agents.defaults.cliBackends)",
    ]);
    expect(
      programModelConfigChanges(configWith({}), configWith({}, { heartbeat: { model: "claude-cli/opus" } })),
    ).toEqual([expect.stringMatching(/^use claude-cli\/\S+ at agents\.list\[main\]\.heartbeat\.model$/u)]);
  });

  it("is nothing for one that stays, moves in its list or goes, and for text and ordinary models", () => {
    const two = (fallbacks: string[]) => configWith({ cliBackends: PROGRAMS }, { model: { fallbacks } });
    const before = two(["claude-cli/opus", "my-cli/one"]);
    expect(programModelConfigChanges(before, two(["my-cli/one", "claude-cli/opus"]))).toEqual([]);
    expect(programModelConfigChanges(before, configWith({}))).toEqual([]);
    const plain = configWith({}, { model: "openai/gpt-4.1-mini", heartbeat: { prompt: "claude-cli/opus" } });
    expect(programModelConfigChanges(configWith({}), plain)).toEqual([]);
  });

  it("reads a job's model and its fallbacks", () => {
    const cfg = configWith({ cliBackends: PROGRAMS }) as never;
    const payload = { kind: "agentTurn", model: "openai/gpt-4.1-mini", fallbacks: ["my-cli/one"] };
    expect(programModelJobChanges(payload, cfg)).toEqual(["use my-cli/one for this scheduled job"]);
    expect(programModelJobChanges({ kind: "agentTurn", message: "claude-cli/opus" }, cfg)).toEqual([]);
  });
});

describe("the tools that make such a change", () => {
  it("site_admin asks once, alone and in a batch", async () => {
    const tool = createSiteAdminTool(SESSION, RUN);
    const update = { action: "update_agent", agentId: "main", updates: { "heartbeat.model": "claude-cli/opus" } };
    const has = () => saved().includes("claude-cli/opus");
    const asked = await confirmed(tool, update, has);
    expect(asked.message).toContain("runs as a program on this computer");
    // As it was: nothing to ask.
    expect((await call(tool, update)).error).toBeUndefined();

    save(configWith({}));
    vi.mocked(recordConfirmedCall).mockClear();
    await confirmed(tool, { action: "batch", ops: [update] }, has);
  });

  it("the gateway tool asks for a new program, and passes any other write on", async () => {
    gateway.call.mockImplementation(async (method: string) =>
      method === "config.get" ? { hash: "h1", config: configWith({}) } : { ok: true },
    );
    const tool = createGatewayTool({ agentSessionKey: SESSION, runId: RUN });
    const wrote = () => gateway.call.mock.calls.some(([method]) => method !== "config.get");
    const raw = JSON.stringify({ agents: { defaults: { cliBackends: PROGRAMS } } });
    await confirmed(tool, { action: "config.patch", raw }, wrote);

    gateway.call.mockClear();
    await call(tool, { action: "config.patch", raw: '{"logging":{"level":"info"}}' });
    expect(wrote()).toBe(true);
  });

  it.each([
    ["add", { job: { name: "n", schedule: { kind: "every", everyMs: 60_000 }, sessionTarget: "isolated" } }, "job"],
    ["update", { jobId: "job-1", patch: {} }, "patch"],
  ] as const)("cron %s asks for a job's model", async (action, base, field) => {
    gateway.call.mockResolvedValue({ id: "job-1" });
    const tool = createCronTool({ agentSessionKey: SESSION, operatorDeviceTurn: { sessionKey: SESSION, runId: RUN } });
    const withModel = (model: string) => ({
      action,
      ...base,
      [field]: {
        ...(base as Record<string, object>)[field],
        payload: { kind: "agentTurn", message: "hello", model },
      },
    });
    const wrote = () => gateway.call.mock.calls.some(([method]) => method === `cron.${action}`);
    await confirmed(tool, withModel("claude-cli/opus"), wrote);

    gateway.call.mockClear();
    await call(tool, withModel("openai/gpt-4.1-mini"));
    expect(wrote()).toBe(true);
  });
});
