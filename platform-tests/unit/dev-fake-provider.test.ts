import * as http from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import {
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS,
  PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG,
  renderProvisionalCompactionEntryMarker,
  renderCanonicalCompactionSystemInstruction,
  renderPlayerOneCompactionRequestEnvelope,
} from "../../runtime/src/agents/compaction-prompt.js";
import { buildCompactionWarningText } from "../../runtime/src/agents/compaction-warning.js";
import { summarizeInStagesV2 } from "../../runtime/src/agents/compaction.js";
import { finalizeSystemMessagesForModel } from "../../runtime/src/agents/system-message-context.js";
import { buildSystemEntryMessage } from "../../runtime/src/sessions/system-entry.js";
import {
  buildProviderModelDefs,
  contextWindowFor,
  DEV_FAKE_API_KEY,
  DEV_FAKE_MODELS,
  DEV_FAKE_PROVIDER_ID,
  DEV_FAKE_TOOL_MODEL_ID,
  devFakeAgentId,
  devFakeAgentToolProfile,
} from "../../runtime/src/dev-fake/catalog.js";
import { applyDevFakeMutations } from "../../runtime/src/dev-fake/index.js";
import { applyDevFakeRoutingMutations } from "../../runtime/src/dev-fake/routing-table.js";
import {
  buildCompactionFixtureReply,
  buildReply,
  createDevFakeServer,
  detectCompactionRequest,
  DEV_FAKE_COMPACTION_FIXTURE_MARKER,
  DEV_FAKE_COMPACTION_TRANSPORT_ERROR_CODE,
  DEV_FAKE_COMPACTION_TRANSPORT_PROOF,
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER as DEV_FAKE_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_V2_REQUEST_OPEN_TAG,
  PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER,
  estimatePromptTokens,
  extractProvisionalCompactionEntryIds,
  lastUserText,
  overflowErrorBody,
  parseToolCallCommand,
  parseToolChainCommand,
  parseToolLoopCommand,
  validateV2CompactionTransport,
} from "../../runtime/src/dev-fake/server.js";

const ISO = "2026-06-02T00:00:00Z";
const COMPACTION_ENTRY_A =
  '<player-one-entry entryId="entry-alpha" turnNo="7" timestamp="2026-08-02T10:00:00.000Z" nonce="operation-123"/>';
const COMPACTION_ENTRY_B =
  '<player-one-entry entryId="entry-omega" timestamp="2026-08-02T10:05:00Z" nonce="operation-123"/>';
const COMPACTION_WARNING_TEXT = buildCompactionWarningText({
  projectedTokens: 191_000,
  boundaries: { contextWindowTokens: 200_000, compactionTriggerTokens: 200_000 },
  remainingTokens: 9_000,
});

function providerCompactionWarning(explain: boolean) {
  const warning = buildSystemEntryMessage({
    type: "compaction-warning",
    text: COMPACTION_WARNING_TEXT,
    severity: "warn",
  });
  const messages = explain
    ? [warning]
    : [
        buildSystemEntryMessage({
          type: "compaction-warning",
          text: "Earlier system context.",
        }),
        warning,
      ];
  return finalizeSystemMessagesForModel(messages).at(-1);
}

function v2CompactionMessages(sourceText = "fixture source text") {
  return [
    {
      role: "system",
      content: renderCanonicalCompactionSystemInstruction({ variant: "initial" }),
    },
    {
      role: "user",
      content: renderPlayerOneCompactionRequestEnvelope({
        serializedConversation: [
          `${COMPACTION_ENTRY_A} user: ${sourceText}`,
          `${COMPACTION_ENTRY_B} assistant: completed source text`,
        ].join("\n"),
      }),
    },
  ];
}

describe("dev-fake-provider command parsing", () => {
  it("extracts the last user message text (string content)", () => {
    const text = lastUserText([
      { role: "user", content: "first" },
      { role: "assistant", content: "ignored" },
      { role: "user", content: "  Hello There  " },
    ]);
    expect(text).toBe("  Hello There  ");
  });

  it("extracts text from array (multimodal) content", () => {
    const text = lastUserText([
      {
        role: "user",
        content: [
          { type: "text", text: "part one" },
          { type: "text", text: "part two" },
        ],
      },
    ]);
    expect(text).toBe("part one part two");
  });

  it("answers the `time` command with the injected timestamp", () => {
    expect(buildReply([{ role: "user", content: "time" }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
  });

  it("treats `time` case-insensitively", () => {
    expect(buildReply([{ role: "user", content: "  TIME " }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
  });

  it("produces N blank-line-separated lorem paragraphs", () => {
    const reply = buildReply([{ role: "user", content: "lorem 3" }], ISO);
    expect(reply.split("\n\n")).toHaveLength(3);
    expect(reply.startsWith("Lorem ipsum")).toBe(true);
  });

  it("echoes anything else verbatim, preserving casing", () => {
    expect(buildReply([{ role: "user", content: "Echo This BACK" }], ISO)).toBe("Echo This BACK");
  });

  it("parses commands through the real agent-path framing (timestamp + clientId comment)", () => {
    // The shape the UI actually sends: leading "[<date>] " and a trailing
    // "<!-- clientId:<uuid> -->" correlation comment around the message.
    const wrap = (body: string) =>
      `[Tue 2026-06-02 17:27 GMT+2] ${body}\n<!-- clientId:3d7cbef4-e5b1-43a0-aa41-0e72c70747d9 -->`;
    expect(buildReply([{ role: "user", content: wrap("time") }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
    expect(
      buildReply([{ role: "user", content: wrap("lorem 3") }], ISO).split("\n\n"),
    ).toHaveLength(3);
    // Both the prefix and the comment are stripped from the echo too.
    expect(buildReply([{ role: "user", content: wrap("hello there") }], ISO)).toBe("hello there");
  });

  // Live 2026-10-30: the compaction probes' `lorem 15` came back as an echo of
  // these platform entries, and their sessions never grew.
  it("takes the command from the operator's text, not the platform entries around it", () => {
    const versions = finalizeSystemMessagesForModel([
      buildSystemEntryMessage({ type: "system-events", text: "## Component versions\n- Gateway: v10.30.0738" }),
    ]).at(-1) as { role: string; content: unknown };
    // A session's first turn: an entry after the operator's message.
    expect(buildReply([{ role: "user", content: "lorem 3" }, versions], ISO).split("\n\n")).toHaveLength(3);
    // A later turn: the time context in front of it, in the same message.
    const timed = (body: string) => `[system] time: 10:30:01am 30/Oct/2026 Europe/Malta [/system]\n\n ${body}`;
    expect(buildReply([{ role: "user", content: timed("lorem 3") }], ISO).split("\n\n")).toHaveLength(3);
    expect(buildReply([{ role: "user", content: timed("hello there") }], ISO)).toBe("hello there");
    // A turn made only of entries (an internal turn) keeps its newest one.
    expect(
      buildReply([{ role: "user", content: "lorem 3" }, { role: "assistant", content: "done" }, versions], ISO),
    ).toContain("## Component versions");
  });

  it("parses a deterministic tool command with canonical JSON arguments", () => {
    expect(parseToolCallCommand('tool exec {"command":"printf ok"}')).toEqual({
      ok: true,
      name: "exec",
      argumentsJson: '{"command":"printf ok"}',
    });
    expect(parseToolCallCommand("tool read")).toEqual({
      ok: true,
      name: "read",
      argumentsJson: "{}",
    });
  });

  it("rejects invalid tool arguments without treating ordinary text as a command", () => {
    expect(parseToolCallCommand("ordinary text")).toBeUndefined();
    expect(parseToolCallCommand("tool exec nope")).toEqual({
      ok: false,
      error: "Tool arguments are not valid JSON.",
    });
    expect(parseToolCallCommand("tool exec []")).toEqual({
      ok: false,
      error: "Tool arguments must be a JSON object.",
    });
  });

  it("parses exactly two deterministic tool-chain calls", () => {
    const command = `toolchain ${JSON.stringify([
      { name: "exec", arguments: { command: "printf first" } },
      { name: "exec", arguments: { command: "printf second" } },
    ])}`;
    expect(parseToolChainCommand(command)).toEqual({
      ok: true,
      calls: [
        { name: "exec", argumentsJson: '{"command":"printf first"}' },
        { name: "exec", argumentsJson: '{"command":"printf second"}' },
      ],
    });
    expect(parseToolChainCommand("ordinary text")).toBeUndefined();
    expect(parseToolChainCommand('toolchain [{"name":"exec","arguments":{}}]')).toEqual({
      ok: false,
      error: "A fake tool chain must contain exactly two calls.",
    });
  });

  it("expands toolloop into N padded calls so one turn can overflow a window", () => {
    // toolchain is fixed at two calls, which cannot grow a context far enough
    // to overflow from inside a single turn -- the shape of a background run.
    const parsed = parseToolLoopCommand("toolloop 5 100");
    expect(parsed?.ok).toBe(true);
    if (!parsed?.ok) return;
    expect(parsed.calls).toHaveLength(5);
    expect(parsed.calls[0]?.name).toBe("exec");
    // The padding is printed, so it lands in the tool RESULT as well as the
    // call arguments -- real background context is dominated by tool output.
    expect(parsed.calls[0]?.argumentsJson).toContain("printf");
    expect(parsed.calls[0]?.argumentsJson).toContain("P".repeat(100));
    expect(parsed.calls[4]?.argumentsJson).toContain("step 4");
  });

  it("clamps toolloop count and padding", () => {
    const parsed = parseToolLoopCommand("toolloop 999 999999");
    expect(parsed?.ok).toBe(true);
    if (!parsed?.ok) return;
    expect(parsed.calls).toHaveLength(64);
    expect(parsed.calls[0]?.argumentsJson.length).toBeLessThan(21_000);
  });

  it("defaults toolloop padding when omitted", () => {
    const parsed = parseToolLoopCommand("toolloop 3");
    expect(parsed?.ok).toBe(true);
    if (!parsed?.ok) return;
    expect(parsed.calls).toHaveLength(3);
    expect(parsed.calls[0]?.argumentsJson.length).toBeGreaterThan(4_000);
  });

  it("leaves non-loop commands to the other parsers", () => {
    expect(parseToolLoopCommand("lorem 5")).toBeUndefined();
    expect(parseToolLoopCommand('toolchain [{"name":"exec","arguments":{}}]')).toBeUndefined();
  });
});

describe("dev-fake-provider catalogue", () => {
  it("resolves context windows for known ids only", () => {
    expect(contextWindowFor("echo-16k")).toBe(16_000);
    expect(contextWindowFor("echo-128k")).toBe(128_000);
    expect(contextWindowFor(DEV_FAKE_TOOL_MODEL_ID)).toBe(128_000);
    expect(contextWindowFor("gpt-5.5")).toBeUndefined();
  });

  it("provisions a dedicated agent id for the tool-capable model", () => {
    const model = DEV_FAKE_MODELS.find((entry) => entry.id === DEV_FAKE_TOOL_MODEL_ID);
    expect(model).toBeDefined();
    expect(devFakeAgentId(model!)).toBe("dev-fake-tool-128k");
  });

  it("keeps positive paths minimal while preserving the 16k and tool fixtures", () => {
    const model = (id: string) => DEV_FAKE_MODELS.find((entry) => entry.id === id)!;

    expect(devFakeAgentToolProfile(model("echo-16k"))).toBe("coding");
    expect(devFakeAgentToolProfile(model("echo-32k"))).toBe("minimal");
    expect(devFakeAgentToolProfile(model("echo-64k"))).toBe("minimal");
    expect(devFakeAgentToolProfile(model(DEV_FAKE_TOOL_MODEL_ID))).toBe("coding");
  });

  it("reconciles an existing stale fake-agent profile without replacing unrelated fields", () => {
    const unrelatedProvider = { baseUrl: "https://example.invalid" };
    const config = {
      models: { providers: { unrelated: unrelatedProvider } },
      agents: {
        list: [
          { id: "ordinary-agent", name: "Keep me" },
          {
            id: "dev-fake-32k",
            name: "Stale fake",
            tools: { profile: "coding" },
            preservedFixtureField: true,
          },
        ],
      },
    };

    expect(applyDevFakeMutations(config, true)).toBe(true);
    expect(config.models.providers.unrelated).toBe(unrelatedProvider);
    expect(config.agents.list.find((entry) => entry.id === "ordinary-agent")).toEqual({
      id: "ordinary-agent",
      name: "Keep me",
    });
    expect(config.agents.list.find((entry) => entry.id === "dev-fake-32k")).toMatchObject({
      id: "dev-fake-32k",
      tools: { profile: "minimal" },
      preservedFixtureField: true,
    });
    expect(applyDevFakeMutations(config, true)).toBe(false);
  });

  it("keeps every window at or above the runtime's 16k hard floor", () => {
    for (const m of DEV_FAKE_MODELS) {
      expect(m.contextWindow).toBeGreaterThanOrEqual(16_000);
    }
  });

  it("builds one openai-completions model def per catalogue entry", () => {
    const defs = buildProviderModelDefs();
    expect(defs).toHaveLength(DEV_FAKE_MODELS.length);
    for (const d of defs) {
      expect(d.api).toBe("openai-completions");
      expect(d.input).toEqual(["text"]);
      expect(d.contextWindow).toBeGreaterThan(0);
    }
  });

  it("keeps player-one-dev-fake off the Image generation list: every def declares a capability", () => {
    // The Admin Image Models page lists every model of a connected provider
    // whose models declare no capability as "imported", a possible image
    // generator. These are text chat fixtures, so each def declares one, and
    // none declares that it generates images. The runtime side is pinned in
    // runtime/src/gateway/server.models-voicewake-misc.test.ts.
    for (const d of buildProviderModelDefs()) {
      expect(Object.keys(d.capabilities).length).toBeGreaterThan(0);
      expect(Object.entries(d.capabilities)).not.toContainEqual(["image", "native"]);
    }
  });

  it("estimates ~4 chars per token over serialised messages and tools", () => {
    const messages = [{ role: "user", content: "x".repeat(400) }];
    const tools = [{ type: "function", function: { name: "read", description: "y".repeat(80) } }];
    const est = estimatePromptTokens(messages, tools);
    expect(est).toBe(
      Math.ceil((JSON.stringify(messages).length + JSON.stringify(tools).length) / 4),
    );
  });

  it("overflow error body carries the marker in code and Codex's wording in message", () => {
    const body = overflowErrorBody(50_000, 4_000, "echo-tiny");
    // The machine-readable marker stays on `code`.
    expect(body.error.code).toBe("context_window_exceeded");
    // The MESSAGE mirrors Codex's real refusal verbatim. It used to repeat the
    // code, which meant a live fake overflow exercised wording no provider
    // actually sends -- and the exceed-first order Codex really uses evaded
    // our overflow patterns in production (2026-08-15), so a 503k-token source
    // failed outright instead of halving.
    expect(body.error.message).toContain("exceeds the context window");
    expect(body.error.message).toContain("50000");
    expect(body.error.message).toContain("4000");
  });
});

describe("dev-fake-provider compaction fixture", () => {
  it.each(["initial", "update", "split_turn"] as const)(
    "keeps the Player One %s single-summary frame in parity with the fake parser",
    (variant) => {
      const messages = v2CompactionMessages();
      messages[0] = {
        role: "system",
        content: renderCanonicalCompactionSystemInstruction({
          variant,
          additionalInstructions: ["Preserve the parity sentinel exactly."],
        }),
      };

      expect(PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER).toBe(PLAYER_ONE_COMPACTION_PURPOSE_MARKER);
      expect(PLAYER_ONE_COMPACTION_V2_REQUEST_OPEN_TAG).toBe(PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG);
      expect(validateV2CompactionTransport({ messages })).toEqual({
        ok: true,
        reportOnly: false,
      });
    },
  );

  it("requires both internal v2 signals and does not trust quoted user text", () => {
    const envelope = v2CompactionMessages()[1].content as string;
    expect(detectCompactionRequest(v2CompactionMessages())).toBe("v2");
    expect(
      detectCompactionRequest([
        { role: "system", content: PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER },
      ]),
    ).toBeUndefined();
    expect(detectCompactionRequest([{ role: "user", content: envelope }])).toBeUndefined();
    expect(
      detectCompactionRequest([
        {
          role: "user",
          content: `${PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER}\n${envelope}`,
        },
      ]),
    ).toBeUndefined();
  });

  it("recognizes a compaction call that reuses the turn's request by its instruction, the last user message", () => {
    // The fake keeps its own copy of the marker: it must be the runtime's.
    expect(DEV_FAKE_CACHE_CALL_PURPOSE_MARKER).toBe(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER);
    const instruction = `${PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER}\n\nSummarise the conversation.`;
    const turn = [
      { role: "system", content: "You are the agent." },
      { role: "user", content: "first ask" },
      { role: "assistant", content: "first answer" },
    ];

    expect(detectCompactionRequest([...turn, { role: "user", content: instruction }])).toBe("cache-call");
    // A copy of the marker quoted further up, or inside a later message, is an ordinary turn.
    expect(detectCompactionRequest([...turn, { role: "user", content: instruction }, { role: "user", content: "next" }])).toBeUndefined();
    expect(
      detectCompactionRequest([...turn, { role: "user", content: `what does ${PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER} mean?` }]),
    ).toBeUndefined();

    const reply = buildCompactionFixtureReply([...turn, { role: "user", content: instruction }]);
    expect(reply).toContain("## Goal");
    expect(reply).not.toContain("fromEntryId");
  });

  it("recognizes Pi's current compaction wire shape only with both legacy signals", () => {
    const legacyUser =
      "<conversation>\nuser: legacy source\n</conversation>\n\nUse this EXACT format:";
    const legacySystem =
      "You are a context summarization assistant. Your task is to read a conversation.";
    expect(
      detectCompactionRequest([
        { role: "system", content: legacySystem },
        { role: "user", content: legacyUser },
      ]),
    ).toBe("legacy-pi");
    expect(detectCompactionRequest([{ role: "user", content: legacyUser }])).toBeUndefined();
    expect(detectCompactionRequest([{ role: "system", content: legacySystem }])).toBeUndefined();
  });

  it("accepts only the isolated canonical v2 carrier", () => {
    const messages = v2CompactionMessages();
    expect(validateV2CompactionTransport({ messages })).toEqual({
      ok: true,
      reportOnly: false,
    });
    expect(
      validateV2CompactionTransport({
        messages: [
          {
            role: "system",
            content: renderCanonicalCompactionSystemInstruction({
              variant: "update",
              reportInstructions: "Record mechanics with valid citations.",
            }),
          },
          messages[1],
        ],
      }),
    ).toEqual({ ok: true, reportOnly: false });
    expect(
      validateV2CompactionTransport({
        messages: [
          {
            role: "system",
            content: renderCanonicalCompactionSystemInstruction({
              variant: "initial",
              additionalInstructions: [
                "Preserve exact identifiers.",
                "Additional focus:\nKeep the active blocker.",
              ],
            }),
          },
          messages[1],
        ],
      }),
    ).toEqual({ ok: true, reportOnly: false });
    expect(validateV2CompactionTransport({ messages, tools: [] })).toEqual({
      ok: false,
      reason: "tools_present",
    });
    expect(
      validateV2CompactionTransport({
        messages: [...messages, { role: "user", content: "extra" }],
      }),
    ).toEqual({ ok: false, reason: "message_count" });
    expect(
      validateV2CompactionTransport({
        messages: [{ ...messages[0], name: "unexpected" }, messages[1]],
      }),
    ).toEqual({ ok: false, reason: "message_shape" });
    expect(
      validateV2CompactionTransport({
        messages: [
          { ...messages[0], role: "user" },
          { ...messages[1], role: "system" },
        ],
      }),
    ).toEqual({ ok: false, reason: "message_roles" });
    expect(
      validateV2CompactionTransport({
        messages: [
          { ...messages[0], content: [{ type: "text", text: messages[0].content }] },
          messages[1],
        ],
      }),
    ).toEqual({ ok: false, reason: "message_content" });
    expect(
      validateV2CompactionTransport({
        messages: [
          { ...messages[0], content: `${messages[0].content}${"x".repeat(16_000)}` },
          messages[1],
        ],
      }),
    ).toEqual({ ok: false, reason: "system_instruction_too_large" });
    expect(
      validateV2CompactionTransport({
        messages: [
          {
            ...messages[0],
            content: `${messages[0].content}\n\n## Tooling\nTool availability (filtered by policy):`,
          },
          messages[1],
        ],
      }),
    ).toEqual({ ok: false, reason: "ordinary_base_prompt_present" });
    expect(
      validateV2CompactionTransport({
        messages: [
          { role: "system", content: PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER },
          messages[1],
        ],
      }),
    ).toEqual({ ok: false, reason: "invalid_system_instruction" });
    expect(
      validateV2CompactionTransport({
        messages: [
          { ...messages[0], content: `${messages[0].content}\nUnexpected system instruction.` },
          messages[1],
        ],
      }),
    ).toEqual({ ok: false, reason: "invalid_system_instruction" });
    expect(
      validateV2CompactionTransport({
        messages: [
          messages[0],
          {
            role: "user",
            content: (messages[1].content as string).replace(COMPACTION_ENTRY_A, "unmarked"),
          },
        ],
      }),
    ).toEqual({ ok: true, reportOnly: false });
    expect(
      validateV2CompactionTransport({
        messages: [
          messages[0],
          {
            role: "user",
            content: (messages[1].content as string)
              .replace(COMPACTION_ENTRY_A, "unmarked")
              .replace(COMPACTION_ENTRY_B, "also unmarked"),
          },
        ],
      }),
      // Markers are no longer required on every carrier -- see the dedicated
      // case below for why the premise changed.
    ).toEqual({ ok: true, reportOnly: false });
  });

  it.each(["initial", "update", "split_turn"] as const)(
    "accepts the canonical %s prompt variant",
    (variant) => {
      const messages = v2CompactionMessages();
      messages[0] = {
        role: "system",
        content: renderCanonicalCompactionSystemInstruction({ variant }),
      };
      expect(validateV2CompactionTransport({ messages })).toEqual({
        ok: true,
        reportOnly: false,
      });
    },
  );

  // SUPERSEDED 2026-08-15. The old rule -- markers on every carrier -- held
  // while EVERY message carried one, so any slice of the source contained
  // some. Citation seams now sit at USER<->AGENT boundaries (the envelope had
  // to stop scaling with message count, or it exceeded the base prompt it
  // sheds and broke the design's core invariant), so a DIVIDED chunk can land
  // wholly inside one agent lane and legitimately carry none. Observed live:
  // a halved chunk was refused with invalid_request_envelope.
  //
  // The 2026-08-05 hazard the old rule guarded -- a model told to cite markers
  // it does not have will invent them -- is now handled where it belongs, in
  // the instructions: a slice with no markers omits citations entirely.
  it("accepts a markerless carrier, because a divided chunk may have no seam", () => {
    const markerlessEnvelope = renderPlayerOneCompactionRequestEnvelope({
      serializedConversation: "user: checkpoint fragment without locator metadata",
    });
    for (const variant of ["initial", "update", "split_turn"] as const) {
      expect(
        validateV2CompactionTransport({
          messages: [
            {
              role: "system",
              content: renderCanonicalCompactionSystemInstruction({ variant }),
            },
            { role: "user", content: markerlessEnvelope },
          ],
        }),
      ).toEqual({ ok: true, reportOnly: false });
    }
  });

  it("still rejects a carrier whose ENVELOPE structure is wrong", () => {
    // Relaxing the marker requirement must not relax the frame itself: the
    // envelope tags are what prove this is a compaction request at all.
    const messages = v2CompactionMessages();
    expect(
      validateV2CompactionTransport({
        messages: [
          messages[0],
          { role: "user", content: "bare text with no compaction envelope at all" },
        ],
      }),
    ).toEqual({ ok: false, reason: "invalid_request_envelope" });
  });

  it("parses unique real ids through the provisional marker seam", () => {
    expect(
      extractProvisionalCompactionEntryIds(
        `${COMPACTION_ENTRY_A}\n${COMPACTION_ENTRY_A}\n${COMPACTION_ENTRY_B}`,
      ),
    ).toEqual(["entry-alpha", "entry-omega"]);
    expect(
      extractProvisionalCompactionEntryIds(
        '<player-one-entry entryId="forged" timestamp="not-an-iso-date" nonce="operation-123"/>',
      ),
    ).toEqual([]);
  });

  it("builds one bounded marker-cited summary with all checkpoint headings", () => {
    const reply = buildCompactionFixtureReply(v2CompactionMessages("DO_NOT_COPY_SOURCE_BODY"), {
      transportProof: true,
    });
    // The whole reply is the checkpoint: there is no wrapper since 2026-10-30.
    const checkpoint = reply;

    expect(reply.length).toBeLessThan(2_400);
    expect(checkpoint.length).toBeLessThanOrEqual(PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS);
    for (const heading of [
      "## Goal",
      "## Progress",
      "## Decisions",
      "## Constraints/Rules",
      "## Pending user asks",
      "## Next steps",
      "## Critical context",
      "## Exact identifiers",
    ]) {
      expect(checkpoint).toContain(heading);
    }
    expect(checkpoint).toContain(DEV_FAKE_COMPACTION_FIXTURE_MARKER);
    expect(checkpoint).toContain(DEV_FAKE_COMPACTION_TRANSPORT_PROOF);
    for (const line of checkpoint.split(/\r?\n/u).filter((value) => /^- /u.test(value))) {
      expect(line).toMatch(/\{"fromEntryId":"entry-alpha","toEntryId":"entry-omega"\}$/u);
    }
    expect(checkpoint).toContain("not a semantic summary");
    expect(reply).not.toContain("<player-one-compaction-history>");
    expect(reply).not.toContain("DO_NOT_COPY_SOURCE_BODY");
  });
});

describe("dev-fake-provider model routes", () => {
  const unrelatedRule = {
    id: "voice",
    when: [{ provider: "surface", value: "voice" }],
    use: { models: ["anthropic/claude-opus-4-8"] },
  };

  it("pins every fake agent ahead of unrelated routes", () => {
    const result = applyDevFakeRoutingMutations({ rules: [unrelatedRule] }, true);
    expect(result.changed).toBe(true);
    expect(result.table.rules).toHaveLength(DEV_FAKE_MODELS.length + 1);
    expect(result.table.rules?.at(-1)).toEqual(unrelatedRule);
    expect(result.table.rules?.find((rule) => rule.id === "agent-dev-fake-tool-128k")).toEqual({
      id: "agent-dev-fake-tool-128k",
      enabled: true,
      when: [{ provider: "agent", value: "dev-fake-tool-128k" }],
      use: { models: ["player-one-dev-fake/tool-128k"] },
    });
  });

  it("replaces stale fake routes idempotently and removes them when disabled", () => {
    const staleRule = {
      id: "custom-old-fake-route",
      enabled: false,
      when: [{ provider: "agent", value: "dev-fake-tool-128k" }],
      use: { models: ["anthropic/claude-opus-4-8"] },
    };
    const enabled = applyDevFakeRoutingMutations({ rules: [unrelatedRule, staleRule] }, true);
    expect(enabled.table.rules?.[0]?.id).toBe("agent-dev-fake-16k");
    expect(applyDevFakeRoutingMutations(enabled.table, true)).toEqual({
      table: enabled.table,
      changed: false,
    });

    const disabled = applyDevFakeRoutingMutations(enabled.table, false);
    expect(disabled.changed).toBe(true);
    expect(disabled.table.rules).toEqual([unrelatedRule]);
  });
});

describe("dev-fake-provider HTTP server", () => {
  let server: http.Server | undefined;

  function parseSseFrames(text: string): any[] {
    return text
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));
  }

  function expectedUsage(messages: unknown, output: string) {
    const promptTokens = estimatePromptTokens(messages); // secret-scan-ok: simulated usage count
    const completionTokens = Math.ceil(output.length / 4); // secret-scan-ok: simulated usage count
    return {
      prompt_tokens: promptTokens, // secret-scan-ok: simulated usage count
      completion_tokens: completionTokens, // secret-scan-ok: simulated usage count
      total_tokens: promptTokens + completionTokens, // secret-scan-ok: simulated usage count
    };
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
    }
  });

  async function start(): Promise<string> {
    server = createDevFakeServer();
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const addr = server!.address();
    if (!addr || typeof addr === "string") {
      throw new Error("no address");
    }
    return `http://127.0.0.1:${addr.port}/v1/chat/completions`;
  }

  async function post(url: string, payload: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { status: res.status, json: await res.json() };
  }

  it.each(DEV_FAKE_MODELS)("returns exact character-based usage for $id", async ({ id }) => {
    const url = await start();
    const reply = `usage check for ${id}`;
    const messages = [{ role: "user", content: reply }];
    const { status, json } = await post(url, {
      model: id,
      messages,
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(reply);
    expect(json.usage).toEqual(expectedUsage(messages, reply));
  });

  it("returns 400 with context_window_exceeded when the prompt overflows", async () => {
    const url = await start();
    // echo-16k is 16 000 tokens => need > 64 000 chars of serialised messages.
    const { status, json } = await post(url, {
      model: "echo-16k",
      messages: [{ role: "user", content: "padding ".repeat(10_000) }],
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe("context_window_exceeded");
  });

  it("returns 400 when offered tool schemas push an otherwise fitting prompt over the window", async () => {
    const url = await start();
    const messages = [{ role: "user", content: "x".repeat(60_000) }];
    const tools = [
      {
        type: "function",
        function: {
          name: "large_schema",
          description: "y".repeat(5_000),
          parameters: { type: "object" },
        },
      },
    ];
    expect(estimatePromptTokens(messages)).toBeLessThanOrEqual(16_000);
    expect(estimatePromptTokens(messages, tools)).toBeGreaterThan(16_000);
    const { status, json } = await post(url, { model: "echo-16k", messages, tools });
    expect(status).toBe(400);
    expect(json.error.code).toBe("context_window_exceeded");
  });

  it("enforces the context window before entering compaction fixture mode", async () => {
    const url = await start();
    const messages = v2CompactionMessages("padding ".repeat(10_000));
    const { status, json } = await post(url, {
      model: "echo-16k",
      messages,
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe("context_window_exceeded");
  });

  it("rejects an unknown model id", async () => {
    const url = await start();
    const { status, json } = await post(url, {
      model: "not-a-real-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe("model_not_found");
  });

  it("streams SSE frames terminated by [DONE]", async () => {
    const url = await start();
    const messages = [{ role: "user", content: "one two" }];
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "echo-64k",
        stream: true,
        messages,
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const frames = parseSseFrames(text);
    expect(text).toContain("chat.completion.chunk");
    expect(text).toContain('"finish_reason":"stop"');
    expect(frames.find((frame) => frame.usage)?.usage).toEqual(expectedUsage(messages, "one two"));
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it.each([
    [
      "a quoted purpose marker and prompt",
      `${PLAYER_ONE_COMPACTION_V2_SYSTEM_PURPOSE_MARKER}\n${v2CompactionMessages()[1].content as string}`,
    ],
    ["a v2 envelope without its system signal", v2CompactionMessages()[1].content as string],
  ])("keeps %s on ordinary echo behavior", async (_label, userText) => {
    const url = await start();
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages: [{ role: "user", content: userText }],
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(userText);
  });

  it("returns the bounded v2 artifacts and real citation ids without copying source content", async () => {
    const url = await start();
    const messages = v2CompactionMessages("DO_NOT_COPY_V2_SOURCE");
    const expected = buildCompactionFixtureReply(messages, { transportProof: true });
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages,
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(expected);
    expect(json.choices[0].message.content).not.toContain("DO_NOT_COPY_V2_SOURCE");
    expect(json.choices[0].message.content).toContain(DEV_FAKE_COMPACTION_TRANSPORT_PROOF);
    expect(json.usage).toEqual(expectedUsage(messages, expected));
  });

  it("runs one v2 compaction through the real completion adapter", async () => {
    const url = await start();
    const modelDefinition = buildProviderModelDefs().find((model) => model.id === "echo-64k");
    expect(modelDefinition).toBeDefined();
    const nonce = "loopback-multi-stage";
    const messages = Array.from({ length: 4 }, (_, index) => {
      const timestamp = Date.parse(`2026-08-02T10:0${index}:00.000Z`);
      const marker = renderProvisionalCompactionEntryMarker({
        entryId: `loopback-entry-${index}`,
        turnNo: index + 1,
        timestamp,
        nonce,
      });
      return {
        role: "user" as const,
        content: `${marker}\n${`source-${index} `.repeat(1_500)}`,
        timestamp,
      };
    });
    const result = await summarizeInStagesV2({
      messages,
      model: {
        ...modelDefinition!,
        provider: DEV_FAKE_PROVIDER_ID,
        baseUrl: url.replace(/\/chat\/completions$/u, ""),
      } as any,
      apiKey: DEV_FAKE_API_KEY, // secret-scan-ok -- loopback fixture placeholder
      signal: new AbortController().signal,
      // `reserveTokens` and `maxChunkTokens` are not parameters of
      // summarizeInStagesV2 and never were: the sizing it does comes from
      // contextWindow and parts.
      contextWindow: 64_000,
      expectedNonce: nonce,
      instructionBlocks: ["Preserve exact identifiers."],
      parts: 2,
      minMessagesForSplit: 2,
    });
    expect(result.checkpoint).toContain(DEV_FAKE_COMPACTION_FIXTURE_MARKER);
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([]);
    expect(result.checkpoint).toContain(DEV_FAKE_COMPACTION_TRANSPORT_PROOF);
    expect(result.checkpoint).toContain('"fromEntryId":"loopback-entry-0"');
    expect(result.checkpoint).toContain('"toEntryId":"loopback-entry-3"');
  });

  it.each([
    [
      "an empty tool catalogue",
      (messages: ReturnType<typeof v2CompactionMessages>) => ({ messages, tools: [] }),
      "tools_present",
    ],
    [
      "ordinary base prompt material",
      (messages: ReturnType<typeof v2CompactionMessages>) => ({
        messages: [
          {
            ...messages[0],
            content: `${messages[0].content}\n\n## Workspace Files (injected)\n# AGENTS.md`,
          },
          messages[1],
        ],
      }),
      "ordinary_base_prompt_present",
    ],
    [
      "an extra message",
      (messages: ReturnType<typeof v2CompactionMessages>) => ({
        messages: [...messages, { role: "assistant", content: "ordinary history" }],
      }),
      "message_count",
    ],
  ])("rejects a v2 carrier containing %s", async (_label, mutate, reason) => {
    const url = await start();
    const { status, json } = await post(url, {
      model: "echo-64k",
      ...mutate(v2CompactionMessages()),
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe(DEV_FAKE_COMPACTION_TRANSPORT_ERROR_CODE);
    expect(json.error.message).toContain(reason);
  });

  it("streams the same bounded native summary with exact output usage", async () => {
    const url = await start();
    const messages = v2CompactionMessages();
    const expected = buildCompactionFixtureReply(messages, { transportProof: true });
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "echo-64k",
        stream: true,
        messages,
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const frames = parseSseFrames(text);
    const output = frames
      .flatMap((frame) => frame.choices)
      .map((choice) => choice?.delta?.content ?? "")
      .join("");
    expect(output).toBe(expected);
    expect(output).toContain(DEV_FAKE_COMPACTION_TRANSPORT_PROOF);
    expect(frames.find((frame) => frame.usage)?.usage).toEqual(expectedUsage(messages, expected));
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("supports the legacy Pi compaction wire without inventing citation ids", async () => {
    const url = await start();
    const messages = [
      {
        role: "system",
        content: "You are a context summarization assistant. Your task is to read a conversation.",
      },
      {
        role: "user",
        content: "<conversation>\nuser: legacy source\n</conversation>\n\nUse this EXACT format:",
      },
    ];
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages,
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toMatch(/^## Goal$/mu);
    expect(json.choices[0].message.content).not.toContain("<player-one-checkpoint>");
    expect(json.choices[0].message.content).not.toContain("<player-one-compaction-history>");
    expect(json.choices[0].message.content).not.toContain("fromEntryId");
    expect(json.choices[0].message.content).not.toContain(DEV_FAKE_COMPACTION_TRANSPORT_PROOF);
  });

  it("returns a standard tool call and then a deterministic tool-result reply", async () => {
    const url = await start();
    const command = 'tool exec {"command":"printf tool-ok"}';
    const wrappedWarning = providerCompactionWarning(true);
    const tools = [
      {
        type: "function",
        function: {
          name: "exec",
          description: "Run a command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      },
    ];
    const first = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
        wrappedWarning,
      ],
      tools,
    });
    expect(first.status).toBe(200);
    expect(first.json.choices[0].finish_reason).toBe("tool_calls");
    const call = first.json.choices[0].message.tool_calls[0];
    expect(call).toMatchObject({
      type: "function",
      function: { name: "exec", arguments: '{"command":"printf tool-ok"}' },
    });
    const expectedToolOutputTokens = Math.ceil(
      (call.function.name.length + call.function.arguments.length) / 4,
    );
    expect(first.json.usage).toEqual({
      prompt_tokens: /* secret-scan-ok -- simulated token count */ estimatePromptTokens(
        [
          { role: "user", content: command },
          { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
          wrappedWarning,
        ],
        tools,
      ),
      completion_tokens: expectedToolOutputTokens, // secret-scan-ok: simulated usage count
      total_tokens:
        estimatePromptTokens(
          [
            { role: "user", content: command },
            { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
            wrappedWarning,
          ],
          tools,
        ) + expectedToolOutputTokens,
    });

    const second = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        first.json.choices[0].message,
        { role: "tool", tool_call_id: call.id, content: "tool-ok" },
        { role: "user", content: "[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]" },
        wrappedWarning,
      ],
      tools,
    });
    expect(second.status).toBe(200);
    expect(second.json.choices[0].finish_reason).toBe("stop");
    expect(second.json.choices[0].message).toEqual({
      role: "assistant",
      content: "Tool exec returned:\ntool-ok",
    });
  });

  it("runs a bounded two-call chain across hidden compaction notices", async () => {
    const url = await start();
    const explainedWarning = providerCompactionWarning(true);
    const subsequentWarning = providerCompactionWarning(false);
    const command = `toolchain ${JSON.stringify([
      { name: "exec", arguments: { command: "printf FIRST_CHAIN_MARKER" } },
      { name: "exec", arguments: { command: "printf SECOND_CHAIN_MARKER" } },
    ])}`;
    const tools = [
      {
        type: "function",
        function: { name: "exec", parameters: { type: "object" } },
      },
    ];
    const first = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [{ role: "user", content: command }],
      tools,
    });
    expect(first.status).toBe(200);
    expect(first.json.choices[0].finish_reason).toBe("tool_calls");
    expect(first.json.choices[0].message.tool_calls[0].function.arguments).toBe(
      '{"command":"printf FIRST_CHAIN_MARKER"}',
    );

    const firstCall = first.json.choices[0].message.tool_calls[0];
    const largeFirstResult = `FIRST_CHAIN_MARKER_${"x".repeat(2_000)}_FIRST_CHAIN_MARKER`;
    const second = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        first.json.choices[0].message,
        { role: "tool", tool_call_id: firstCall.id, content: largeFirstResult },
        explainedWarning,
      ],
      tools,
    });
    expect(second.status).toBe(200);
    expect(second.json.choices[0].finish_reason).toBe("tool_calls");
    expect(second.json.choices[0].message.tool_calls[0].function.arguments).toBe(
      '{"command":"printf SECOND_CHAIN_MARKER"}',
    );

    const secondCall = second.json.choices[0].message.tool_calls[0];
    const third = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        first.json.choices[0].message,
        { role: "tool", tool_call_id: firstCall.id, content: largeFirstResult },
        subsequentWarning,
        second.json.choices[0].message,
        { role: "tool", tool_call_id: secondCall.id, content: "SECOND_CHAIN_MARKER" },
      ],
      tools,
    });
    expect(third.status).toBe(200);
    expect(third.json.choices[0].finish_reason).toBe("stop");
    expect(third.json.choices[0].message.content).toContain("FIRST_CHAIN_MARKER");
    expect(third.json.choices[0].message.content).toContain("SECOND_CHAIN_MARKER");
    expect(third.json.choices[0].message.content.length).toBeLessThan(2_000);
  });

  it("streams an OpenAI-compatible tool-call delta", async () => {
    const url = await start();
    const messages = [{ role: "user", content: 'tool read {"path":"README.md"}' }];
    const tools = [
      {
        type: "function",
        function: { name: "read", parameters: { type: "object" } },
      },
    ];
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: DEV_FAKE_TOOL_MODEL_ID,
        stream: true,
        messages,
        tools,
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain('"name":"read"');
    expect(text).toContain('"arguments":"{\\"path\\":\\"README.md\\"}"');
    const frames = parseSseFrames(text);
    const promptTokens = /* secret-scan-ok -- simulated token count */ estimatePromptTokens(
      messages,
      tools,
    );
    const completionTokens = Math.ceil(("read".length + '{"path":"README.md"}'.length) / 4);
    expect(frames.find((frame) => frame.usage)?.usage).toEqual({
      prompt_tokens: promptTokens, // secret-scan-ok: simulated usage count
      completion_tokens: completionTokens, // secret-scan-ok: simulated usage count
      total_tokens: promptTokens + completionTokens, // secret-scan-ok: simulated usage count
    });
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns a clear reply when the requested tool was not offered", async () => {
    const url = await start();
    const { status, json } = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [{ role: "user", content: "tool missing {}" }],
      tools: [],
    });
    expect(status).toBe(200);
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.choices[0].message.content).toContain('could not call "missing"');
  });
});
