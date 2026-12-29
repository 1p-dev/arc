import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
} from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamCodex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlayerOneCompactionScheduler } from "../compaction-scheduler.js";
import { PLAYED_SOUND_KEY, SOUND_NOT_ATTACHED_LINE } from "../played-sound.js";
import { sanitizeSessionHistory } from "./google.js";
import { wrapStreamFnOutputAllowanceGuard } from "./output-allowance-guard.js";
import { resetPlayedSoundFailuresForTest, wrapStreamFnPlayedSound } from "./played-sound-stream.js";
import { wrapStreamFnModelSwitchSeam } from "./run/model-switch-seam.js";

type Model = Parameters<StreamFn>[0];

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const signInModel = {
  id: "gpt-6.3-astra",
  name: "GPT-6.3 Astra",
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true,
  input: ["text", "image"],
  cost: usage.cost,
  contextWindow: 272_000,
  maxTokens: 128_000,
} as unknown as Model;
const keyModel = {
  ...signInModel,
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
} as Model;
const claudeModel = {
  ...signInModel,
  id: "claude-opus-4-6",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
} as Model;

/** A made-up sign-in token: pi-ai reads the account id out of it. */
const fakeToken = [
  "e30",
  Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url"),
  "x",
].join(".");

const realStreams: Array<[string, Model, StreamFn]> = [
  ["the ChatGPT sign-in", signInModel, streamCodex as unknown as StreamFn],
  ["the API key", keyModel, streamResponses as unknown as StreamFn],
];

let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-played-sound-")));
  resetPlayedSoundFailuresForTest();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function toolCall(id: string, name = "read"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: { path: "x" } }],
    api: signInModel.api,
    provider: signInModel.provider,
    model: signInModel.id,
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  };
}

function toolResult(id: string, content: unknown[], toolName = "read") {
  return { role: "toolResult", toolCallId: id, toolName, content, isError: false, timestamp: 1 };
}

async function sound(name: string, seconds = 60, size?: number) {
  const label = Buffer.from(`sound of ${name}`);
  const bytes = size && size > label.length ? Buffer.concat([label, Buffer.alloc(size - label.length)]) : label;
  const file = path.join(dir, name);
  await fs.writeFile(file, bytes);
  const reference = {
    path: file,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    mimeType: "audio/mpeg",
    seconds,
  };
  return {
    file,
    url: `data:audio/mpeg;base64,${bytes.toString("base64")}`,
    block: {
      type: "text",
      text: `Audio file [audio/mpeg]: ${name}\n${SOUND_NOT_ATTACHED_LINE}`,
      [PLAYED_SOUND_KEY]: reference,
    },
  };
}

function chat(...messages: unknown[]): Context {
  return {
    systemPrompt: "You are a test.",
    messages: [{ role: "user", content: "hi", timestamp: 1 }, ...messages],
  } as unknown as Context;
}

/** Builds the request with the real pi-ai and stops before it is sent. */
function capturing(base: StreamFn, bodies: string[]): StreamFn {
  return (model, context, options) =>
    base(model, context, {
      ...options,
      apiKey: fakeToken,
      onPayload: async (payload, payloadModel) => {
        await options?.onPayload?.(payload, payloadModel);
        bodies.push(JSON.stringify(payload));
        throw new Error("insufficient_quota: stopped by the test");
      },
    });
}

async function drain(streamFn: StreamFn, model: Model, context: Context, options?: Parameters<StreamFn>[2]) {
  const events: AssistantMessageEvent[] = [];
  const stream = await streamFn(model, context, options);
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

/** The bodies the real pi-ai builds under the wrapper. The wrapper sits outside the capture, as in a real turn. */
async function wrappedBodies(base: StreamFn, model: Model, context: Context, authProfileId?: string) {
  const bodies: string[] = [];
  await drain(
    wrapStreamFnPlayedSound(capturing(base, bodies), {
      sessionId: "s1",
      ...(authProfileId ? { authProfileId } : {}),
    }),
    model,
    context,
  );
  return bodies;
}

type BodyItem = { type?: string; call_id?: string; output?: unknown };
const inputOf = (body: string | undefined) => (JSON.parse(body ?? "{}") as { input: BodyItem[] }).input;
const outputsOf = (body: string | undefined) =>
  inputOf(body)
    .filter((item) => item.type === "function_call_output")
    .map((item) => item.output);

const picture = { type: "image", data: "aGk=", mimeType: "image/png" };

describe.each(realStreams)("a request on %s", (_name, model, base) => {
  it("is byte for byte what it was without the wrapper when the chat has no sound", async () => {
    const chats = [
      chat(),
      chat(toolCall("c1|fc_1"), toolResult("c1|fc_1", [{ type: "text", text: "one\ntwo" }])),
      chat({ role: "user", content: [{ type: "text", text: "look" }, picture], timestamp: 2 }),
      chat(
        toolCall("c1|fc_1"),
        toolResult("c1|fc_1", [{ type: "text", text: "Read image file [image/png]" }, picture]),
        { role: "user", content: SOUND_NOT_ATTACHED_LINE, timestamp: 2 },
      ),
    ];
    for (const context of chats) {
      const bare: string[] = [];
      await drain(capturing(base, bare), model, context);
      expect(bare).toHaveLength(1);
      expect(await wrappedBodies(base, model, context)).toEqual(bare);
    }
  });

  it("hands the transport the very same arguments when the chat has no sound", () => {
    const inner = vi.fn(() => createAssistantMessageEventStream());
    const context = chat();
    const options = { sessionId: "s1" };
    void wrapStreamFnPlayedSound(inner, { sessionId: "s1" })(model, context, options);
    expect(inner).toHaveBeenCalledWith(model, context, options);
    expect((inner.mock.calls[0] as unknown[])[2]).toBe(options);
  });

  it("carries the sound in the read's own result, and changes nothing else", async () => {
    const clip = await sound("clip.mp3");
    const context = chat(
      toolCall("c1|fc_1"),
      toolResult("c1|fc_1", [{ type: "text", text: "a repository line" }, clip.block]),
      toolCall("c2|fc_2"),
      toolResult("c2|fc_2", [{ type: "text", text: `Audio file [audio/mpeg]: clip.mp3\n${SOUND_NOT_ATTACHED_LINE}` }]),
    );
    const bare: string[] = [];
    await drain(capturing(base, bare), model, context);
    const [body] = await wrappedBodies(base, model, context);
    expect(outputsOf(body)).toEqual([
      [
        { type: "input_text", text: "a repository line\nAudio file [audio/mpeg]: clip.mp3\n[The sound follows.]" },
        { type: "input_audio", audio_url: clip.url },
      ],
      `Audio file [audio/mpeg]: clip.mp3\n${SOUND_NOT_ATTACHED_LINE}`,
    ]);
    const withoutOutputs = (text: string | undefined) =>
      (JSON.parse(text ?? "{}") as { input: BodyItem[] }).input.map((item) => ({ ...item, output: undefined }));
    expect(withoutOutputs(body)).toEqual(withoutOutputs(bare[0]));
    expect(body).not.toContain(PLAYED_SOUND_KEY);
  });

  it("finds the read when its call id came from another provider", async () => {
    const clip = await sound("clip.mp3");
    const id = "toolu_01:odd/id_";
    const foreign = { ...toolCall(id), provider: "anthropic", api: "anthropic-messages", model: "claude-opus-4-6" };
    const [body] = await wrappedBodies(base, model, chat(foreign, toolResult(id, [clip.block])));
    expect(body).toContain(clip.url);
  });
});

describe("a chat that holds a sound read", () => {
  const read = (id: string, block: unknown, toolName = "read") => [
    toolCall(id, toolName),
    toolResult(id, [block], toolName),
  ];

  it("moves to a model that can't hear as plain text that claims nothing", async () => {
    const clip = await sound("clip.mp3");
    const context = chat(...read("c1|fc_1", clip.block));
    const bodies = [
      ...(await wrappedBodies(streamAnthropic as unknown as StreamFn, claudeModel, context)),
      ...(await wrappedBodies(streamCodex as unknown as StreamFn, { ...signInModel, id: "gpt-6.2-astra" }, context)),
      ...(await wrappedBodies(
        streamCodex as unknown as StreamFn,
        signInModel,
        context,
        "openai-codex:via:cliproxy:a1",
      )),
    ];
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body).toContain("so you are not hearing it");
      expect(body).not.toContain("input_audio");
      expect(body).not.toContain(PLAYED_SOUND_KEY);
      expect(body).not.toContain("sha256");
    }
  });

  it("keeps the reference through a saved and reloaded chat", async () => {
    const clip = await sound("clip.mp3");
    const manager = SessionManager.inMemory(dir);
    for (const message of chat(...read("c1|fc_1", clip.block)).messages) {
      manager.appendMessage(message);
    }
    const saved = JSON.parse(JSON.stringify(manager.buildSessionContext().messages)) as AgentMessage[];
    expect(JSON.stringify(saved)).not.toContain(clip.url);
    const messages = await sanitizeSessionHistory({
      messages: saved,
      modelApi: signInModel.api,
      provider: signInModel.provider,
      modelId: signInModel.id,
      sessionManager: manager,
      sessionId: "s1",
    });
    const [body] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, {
      ...chat(),
      messages: messages as Context["messages"],
    });
    expect(body).toContain(clip.url);
  });

  it("keeps the earlier request byte for byte the same in at least four of five reads at the limit", async () => {
    const initial = await Promise.all([
      sound("init-0.mp3", 60),
      sound("init-1.mp3", 60),
      sound("init-2.mp3", 60),
      sound("init-3.mp3", 60),
      sound("init-4.mp3", 60),
    ]);
    const history: unknown[] = initial.flatMap((clip, index) => read(`init_${index}|fc_init_${index}`, clip.block));
    const [firstBody] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, chat(...history));
    expect(initial.map((clip) => firstBody?.includes(clip.url))).toEqual([true, true, true, true, true]);
    let previousInput = inputOf(firstBody);

    let unchangedPrefixes = 0;
    for (let step = 0; step < 5; step += 1) {
      const clip = await sound(`short-${step}.mp3`, 20);
      history.push(...read(`short_${step}|fc_short_${step}`, clip.block));
      const [body] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, chat(...history));
      expect(body).toContain(clip.url);
      const nextInput = inputOf(body);
      if (JSON.stringify(nextInput.slice(0, previousInput.length)) === JSON.stringify(previousInput)) {
        unchangedPrefixes += 1;
      }
      previousInput = nextInput;
    }
    expect(unchangedPrefixes).toBeGreaterThanOrEqual(4);
  });

  it("carries up to five minutes, and trims older reads down to about half once over the limit", async () => {
    const a = await sound("a.mp3", 30);
    const b = await sound("b.mp3", 150);
    const c = await sound("c.mp3", 150);
    const [atLimit] = await wrappedBodies(
      streamCodex as unknown as StreamFn,
      signInModel,
      chat(...read("p0|fc_p0", b.block), ...read("p1|fc_p1", c.block)),
    );
    expect([b, c].map((clip) => atLimit?.includes(clip.url))).toEqual([true, true]);

    resetPlayedSoundFailuresForTest();
    const clips = [a, b, c];
    const context = chat(...clips.flatMap((clip, index) => read(`c${index}|fc_${index}`, clip.block)));
    const [body] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, context);
    expect(clips.map((clip) => body?.includes(clip.url))).toEqual([false, false, true]);
    const [oldest, middle] = outputsOf(body);
    expect(oldest).toContain("Audio file [audio/mpeg]: a.mp3");
    expect(oldest).toContain("Read it again to hear it.");
    expect(middle).toContain("Audio file [audio/mpeg]: b.mp3");
    expect(middle).toContain("Read it again to hear it.");
  });

  it("trims down to about half of the byte limit too, keeping later reads on the same prefix", async () => {
    const mib = 1024 * 1024;
    const a = await sound("a.wav", 10, 11 * mib);
    const b = await sound("b.wav", 10, 11 * mib);
    const c = await sound("c.wav", 10, 11 * mib);
    const d = await sound("d.wav", 10, 1 * mib);

    const history: unknown[] = [...read("b0|fc_b0", a.block), ...read("b1|fc_b1", b.block)];
    const [first] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, chat(...history));
    expect([a, b].map((clip) => first?.includes(clip.url))).toEqual([true, true]);

    history.push(...read("b2|fc_b2", c.block));
    const [trimmed] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, chat(...history));
    expect([a, b, c].map((clip) => trimmed?.includes(clip.url))).toEqual([false, false, true]);
    const trimmedInput = inputOf(trimmed);

    history.push(...read("b3|fc_b3", d.block));
    const [after] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, chat(...history));
    expect([a, b, c, d].map((clip) => after?.includes(clip.url))).toEqual([false, false, true, true]);
    expect(JSON.stringify(inputOf(after).slice(0, trimmedInput.length))).toBe(JSON.stringify(trimmedInput));
  });

  it("remembers dropped older reads so they never return, while reading the file again plays it", async () => {
    const a = await sound("a.mp3", 100);
    const b = await sound("b.mp3", 100);
    const c = await sound("c.mp3", 100);
    const d = await sound("d.mp3", 30);
    const e = await sound("e.mp3", 30);

    const history: unknown[] = [
      ...read("c0|fc_0", a.block),
      ...read("c1|fc_1", b.block),
      ...read("c2|fc_2", c.block),
      ...read("c3|fc_3", d.block),
    ];
    const bodies: string[] = [];
    let failOnce = true;
    const base: StreamFn = (model, context, options) =>
      (streamCodex as unknown as StreamFn)(model, context, {
        ...options,
        apiKey: fakeToken,
        onPayload: async (payload, payloadModel) => {
          await options?.onPayload?.(payload, payloadModel);
          bodies.push(JSON.stringify(payload));
          if (failOnce) {
            failOnce = false;
            throw new Error("audio_too_large");
          }
          throw new Error("insufficient_quota: stopped by the test");
        },
      });
    const wrapped = wrapStreamFnPlayedSound(base, { sessionId: "s1" });
    await drain(wrapped, signInModel, chat(...history));
    expect([a, b, c, d].map((clip) => bodies[0]?.includes(clip.url))).toEqual([false, false, true, true]);
    expect([a, b, c, d].map((clip) => bodies[1]?.includes(clip.url))).toEqual([false, false, false, false]);
    expect(outputsOf(bodies[1])[0]).toContain("Read it again to hear it.");
    expect(outputsOf(bodies[1])[2]).toContain("You are not hearing this file, and must not say that you did.");

    history.push(...read("c4|fc_4", e.block));
    await drain(wrapped, signInModel, chat(...history));
    expect([a, b, c, d, e].map((clip) => bodies[2]?.includes(clip.url))).toEqual([false, false, false, false, true]);
    expect(outputsOf(bodies[2])[0]).toContain("Read it again to hear it.");

    const trimmedInput = inputOf(bodies[2]);
    history.push(...read("c5|fc_5", a.block));
    await drain(wrapped, signInModel, chat(...history));
    const finalOutputs = outputsOf(bodies[3]);
    expect(finalOutputs[0]).toContain("Read it again to hear it.");
    expect(JSON.stringify(finalOutputs[5])).toContain(a.url);
    expect(JSON.stringify(inputOf(bodies[3]).slice(0, trimmedInput.length))).toBe(JSON.stringify(trimmedInput));
  });

  it("still plays a large clip or parallel batch over half the limit while trimming older sounds", async () => {
    const old1 = await sound("old1.mp3", 80);
    const old2 = await sound("old2.mp3", 80);
    const big = await sound("big.mp3", 250);
    const [singleBody] = await wrappedBodies(
      streamCodex as unknown as StreamFn,
      signInModel,
      chat(...read("c0|fc_0", old1.block), ...read("c1|fc_1", old2.block), ...read("c2|fc_2", big.block)),
    );
    expect([old1, old2, big].map((clip) => singleBody?.includes(clip.url))).toEqual([false, false, true]);

    resetPlayedSoundFailuresForTest();
    const par1 = await sound("par1.mp3", 120);
    const par2 = await sound("par2.mp3", 120);
    const parallelCall: AssistantMessage = {
      ...toolCall("p1|fc_p1"),
      content: [
        { type: "toolCall", id: "p1|fc_p1", name: "read", arguments: { path: "par1.mp3" } },
        { type: "toolCall", id: "p2|fc_p2", name: "read", arguments: { path: "par2.mp3" } },
      ],
    };
    const [batchBody] = await wrappedBodies(
      streamCodex as unknown as StreamFn,
      signInModel,
      chat(
        ...read("c0|fc_0", old1.block),
        ...read("c1|fc_1", old2.block),
        parallelCall,
        toolResult("p1|fc_p1", [par1.block]),
        toolResult("p2|fc_p2", [par2.block]),
      ),
    );
    expect([old1, old2, par1, par2].map((clip) => batchBody?.includes(clip.url))).toEqual([false, false, true, true]);
  });

  it("sends only what the read opened: not a changed file, a link put in its place, or a gone one", async () => {
    const secret = path.join(dir, "secret.txt");
    await fs.writeFile(secret, "sound of clip.mpX");
    for (const change of [
      (file: string) => fs.writeFile(file, "sound of clip.mpX"),
      async (file: string) => {
        await fs.rm(file);
        await fs.symlink(secret, file);
      },
      (file: string) => fs.rm(file),
    ]) {
      const clip = await sound("clip.mp3");
      await change(clip.file);
      const [body] = await wrappedBodies(
        streamCodex as unknown as StreamFn,
        signInModel,
        chat(...read("c1|fc_1", clip.block)),
      );
      expect(body).not.toContain("input_audio");
      expect(outputsOf(body)[0]).toContain("the file has changed or gone");
      await fs.rm(clip.file, { force: true });
    }
  });

  it("keeps the API key off the WebSocket transport while the chat holds sound, refused sound included", async () => {
    const clip = await sound("clip.mp3");
    const transports: unknown[] = [];
    const inner: StreamFn = (_model, _context, options) => {
      transports.push(options?.transport);
      throw new Error("audio_too_large");
    };
    const wrapped = wrapStreamFnPlayedSound(inner, { sessionId: "s1" });
    await drain(wrapped, keyModel, chat(...read("c1|fc_1", clip.block)));
    await drain(wrapped, keyModel, chat(...read("c1|fc_1", clip.block)));
    expect(transports).toEqual(["sse", "sse", "sse"]);
    transports.length = 0;
    await drain(wrapped, signInModel, chat(...read("c2|fc_2", clip.block)), { transport: "auto" });
    expect(transports).toEqual(["auto", "auto"]);
  });

  it("plays a first read, which runs inside the tools_load that brought the tool", async () => {
    const clip = await sound("clip.mp3");
    const loaded = (name: string) => {
      const call = toolCall("c1|fc_1", "tools_load");
      Object.assign(call.content[0] ?? {}, { arguments: { tools: [name], call: { path: "clip.mp3" } } });
      const note = { type: "text", text: "read is loaded." };
      return chat(call, toolResult("c1|fc_1", [clip.block, note], "tools_load"));
    };
    const [body] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, loaded("read"));
    expect(outputsOf(body)).toEqual([
      [
        { type: "input_text", text: "Audio file [audio/mpeg]: clip.mp3\n[The sound follows.]\nread is loaded." },
        { type: "input_audio", audio_url: clip.url },
      ],
    ]);
    const [other] = await wrappedBodies(streamCodex as unknown as StreamFn, signInModel, loaded("web_fetch"));
    expect(other).not.toContain("input_audio");
  });

  it("ignores a reference on another tool's result", async () => {
    const clip = await sound("clip.mp3");
    const [body] = await wrappedBodies(
      streamCodex as unknown as StreamFn,
      signInModel,
      chat(...read("c1|fc_1", clip.block, "web_fetch")),
    );
    expect(body).not.toContain("input_audio");
  });

  describe("when the request fails", () => {
    function message(overrides: Partial<AssistantMessage>): AssistantMessage {
      return { ...toolCall("x"), content: [], stopReason: "stop", ...overrides };
    }

    /** Answers each request in turn with "ok", "aborted", "stopped late", "late failure" or an error text, and records what it carried. */
    function provider(outcomes: string[]) {
      const carried: boolean[] = [];
      const lines: unknown[] = [];
      const fn: StreamFn = async (model, context, options) => {
        const payload = {
          input: context.messages
            .filter((entry) => entry.role === "toolResult")
            .map((entry) => ({
              type: "function_call_output",
              call_id: entry.toolCallId.split("|")[0],
              output: entry.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
            })),
        };
        await options?.onPayload?.(payload, model);
        carried.push(JSON.stringify(payload).includes("input_audio"));
        lines.push(payload.input[0]?.output);
        const outcome = outcomes.shift() ?? "ok";
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message({}) });
        if (outcome === "ok" || outcome === "late failure" || outcome === "stopped late") {
          const partial = message({ content: [{ type: "text", text: "heard" }] });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "heard", partial });
          if (outcome === "ok") {
            stream.push({ type: "done", reason: "stop", message: partial });
          } else {
            const reason = outcome === "late failure" ? ("error" as const) : ("aborted" as const);
            const error = { ...partial, stopReason: reason, errorMessage: "input_audio refused" };
            stream.push({ type: "error", reason, error });
          }
        } else {
          const reason = outcome === "aborted" ? ("aborted" as const) : ("error" as const);
          stream.push({ type: "error", reason, error: message({ stopReason: reason, errorMessage: outcome }) });
        }
        stream.end();
        return stream;
      };
      return { fn, carried, lines };
    }

    async function turns(outcomes: string[], count = 1, sessionId = "s1") {
      const clip = await sound("clip.mp3");
      const context = chat(...read("c1|fc_1", clip.block));
      const upstream = provider(outcomes);
      const wrapped = wrapStreamFnPlayedSound(upstream.fn, { sessionId });
      const ends: string[] = [];
      const starts: number[] = [];
      for (let turn = 0; turn < count; turn++) {
        const events = await drain(wrapped, signInModel, context);
        ends.push(events.at(-1)?.type ?? "nothing");
        starts.push(events.filter((event) => event.type === "start").length);
      }
      return { ...upstream, ends, starts };
    }

    it.each([
      "Audio input is not supported by this model",
      "400 Invalid value: 'input_audio'. Supported values are: 'input_text', 'input_image', and 'input_file'.",
      "audio_too_large",
      "413 Request Entity Too Large",
      "Something went wrong with your request",
    ])("goes again without the sound, tells the agent, and does not try it next turn: %s", async (refusal) => {
      const { carried, lines, ends, starts } = await turns([refusal], 2);
      expect(carried).toEqual([true, false, false]);
      expect(lines[1]).toContain("You are not hearing this file, and must not say that you did.");
      expect(lines[2]).toBe(lines[1]);
      expect(ends).toEqual(["done", "done"]);
      expect(starts).toEqual([1, 1]);
    });

    it("tries the sound again when the file is read again", async () => {
      const clip = await sound("clip.mp3");
      const upstream = provider(["audio_too_large"]);
      const wrapped = wrapStreamFnPlayedSound(upstream.fn, { sessionId: "s1" });
      await drain(wrapped, signInModel, chat(...read("c1|fc_1", clip.block)));
      await drain(wrapped, signInModel, chat(...read("c1|fc_1", clip.block), ...read("c2|fc_2", clip.block)));
      expect(upstream.carried).toEqual([true, false, true]);
    });

    it("puts no older sound in the freed room when it goes again", async () => {
      const older = await sound("older.mp3", 200);
      const newer = await sound("newer.mp3", 200);
      const upstream = provider(["audio_too_large", "audio_too_large"]);
      const events = await drain(
        wrapStreamFnPlayedSound(upstream.fn, { sessionId: "s1" }),
        signInModel,
        chat(...read("c1|fc_1", older.block), ...read("c2|fc_2", newer.block)),
      );
      expect(upstream.carried).toEqual([true, false]);
      expect(events.at(-1)?.type).toBe("error");
    });

    it("drops the sound at the second server fault or timeout in a row, not the first", async () => {
      const faults = await turns(["503 Service Unavailable", "503 Service Unavailable"], 2);
      expect(faults.carried).toEqual([true, true, false]);
      expect(faults.ends).toEqual(["error", "done"]);
      resetPlayedSoundFailuresForTest();
      const recovered = await turns(["503 Service Unavailable", "ok", "503 Service Unavailable"], 3);
      expect(recovered.carried).toEqual([true, true, true]);
      resetPlayedSoundFailuresForTest();
      const stopped = await turns(["aborted", "aborted"], 3);
      expect(stopped.carried).toEqual([true, true, false]);
      expect(stopped.ends).toEqual(["error", "error", "done"]);
    });

    it("leaves an account's limits to the account walk, however often they come", async () => {
      for (const refusal of ["429 Too Many Requests", "You have hit your usage limit"]) {
        const { carried, ends } = await turns([refusal, refusal, refusal], 3);
        expect(carried).toEqual([true, true, true]);
        expect(ends).toEqual(["error", "error", "error"]);
      }
    });

    it.each(["401 Unauthorized", "403 Forbidden", "Not Found"])(
      "drops the sound at the second bare refusal of the sign-in or model in a row: %s",
      async (refusal) => {
        const { carried, ends } = await turns([refusal, refusal], 2);
        expect(carried).toEqual([true, true, false]);
        expect(ends).toEqual(["error", "done"]);
      },
    );

    it("never sends again once the answer has begun, and drops the sound at the second such failure", async () => {
      const { carried, ends } = await turns(["late failure", "late failure"], 3);
      expect(carried).toEqual([true, true, false]);
      expect(ends).toEqual(["error", "error", "done"]);
      resetPlayedSoundFailuresForTest();
      const recovered = await turns(["late failure", "ok", "late failure"], 4);
      expect(recovered.carried).toEqual([true, true, true, true]);
    });

    it("keeps the sound when the person stops the answer, however often", async () => {
      const { carried } = await turns(["stopped late", "stopped late", "stopped late"], 4);
      expect(carried).toEqual([true, true, true, true]);
    });

    it("keeps the sound over a model switch or a compaction that stops the call before it is sent", async () => {
      const clip = await sound("clip.mp3");
      const context = chat(...read("c1|fc_1", clip.block));
      const small = { ...signInModel, contextWindow: 8_000, maxTokens: 2_048 } as Model;
      const boundaries = {
        contextWindowTokens: small.contextWindow, // secret-scan-ok -- token count
        warningBoundaryTokens: 7_000,
        compactionTriggerTokens: small.contextWindow, // secret-scan-ok -- token count
        reasons: [],
      };
      const scheduler = createPlayerOneCompactionScheduler({ boundaries });
      const upstream = provider([]);
      let switching = true;
      const switchSeam = wrapStreamFnModelSwitchSeam(upstream.fn, {
        pending: () => (switching ? { provider: "openai-codex", model: small.id } : undefined),
        onPause: () => {},
      });
      const allowanceSeam = wrapStreamFnOutputAllowanceGuard(upstream.fn, {
        getScheduler: () => scheduler,
        getBoundaries: () => boundaries,
      });
      const full = { ...context, systemPrompt: "x".repeat(32_000) };
      for (const [seam, paused] of [
        [switchSeam, context],
        [allowanceSeam, full],
      ] as const) {
        let thrown: unknown;
        try {
          await seam(small, paused, {});
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        const wrapped = wrapStreamFnPlayedSound(seam, { sessionId: "s1" });
        for (let call = 0; call < 2; call++) {
          const [event, ...rest] = await drain(wrapped, small, paused);
          expect(rest).toEqual([]);
          expect(event?.type === "error" && event.error.errorMessage).toBe((thrown as Error).message);
        }
        expect(upstream.carried).toEqual([]);
      }
      switching = false;
      await drain(wrapStreamFnPlayedSound(switchSeam, { sessionId: "s1" }), small, context);
      expect(upstream.carried).toEqual([true]);
    });

    it("reports a transport that throws as an error, after one try without the sound", async () => {
      const clip = await sound("clip.mp3");
      const thrower = vi.fn(() => {
        throw new Error("audio_too_large");
      });
      const events = await drain(
        wrapStreamFnPlayedSound(thrower, { sessionId: "s1" }),
        signInModel,
        chat(...read("c1|fc_1", clip.block)),
      );
      expect(thrower).toHaveBeenCalledTimes(2);
      expect(events.map((event) => event.type)).toEqual(["error"]);
    });
  });
});
