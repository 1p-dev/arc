/**
 * What a read-only copy holds: the content rules of the Share dialog's "Share
 * a read-only copy". The operator's messages and the agent's replies; no
 * tool step at all (Frank, 2026-11-16); every text masked, file names
 * included; messages between agents as the chat's Show, Compact or Hide says;
 * and never reasoning, a system entry or a hidden turn.
 */

import { describe, expect, it } from "vitest";
import { chatDisplayFacts } from "../../gateway/chat-display-facts.js";
import { buildReadonlyItems, readonlyAgentMessagesOf, type ReadonlyBuildOptions } from "./snapshot-build.js";
import type { ReadonlyItem } from "./types.js";

const SECRET = "sk-live-0123456789abcdefSECRET"; // secret-scan-ok: a made-up value the mask must catch

const deps = {
  mask: (text: string) => text.split(SECRET).join("[masked]"),
  agentNameOf: (id: string) => (id === "rae" ? "Rae" : id),
};

function options(overrides: Partial<ReadonlyBuildOptions> = {}): ReadonlyBuildOptions {
  return { agentMessages: "show", agentName: "Mai", ...overrides };
}

const operator = (text: string, extra: Record<string, unknown> = {}) => ({
  role: "user",
  content: text,
  timestamp: 1,
  ...extra,
});

const agentTurn = [
  operator("Run the report"),
  {
    role: "assistant",
    timestamp: 2,
    content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "Running it now." },
      { type: "toolCall", id: "call-1", name: "exec", arguments: { command: `curl -H "key: ${SECRET}" x` } },
    ],
  },
  {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "exec",
    content: [{ type: "text", text: `token=${SECRET}\nrows: 4` }], // secret-scan-ok: the made-up value above
  },
  { role: "assistant", timestamp: 3, content: [{ type: "text", text: `Done. Your key ${SECRET} worked.` }] },
];

function texts(items: ReadonlyItem[]): string {
  return JSON.stringify(items);
}

describe("tool steps", () => {
  it("are never in a copy, by name or in detail: the reply's text is one agent item around them", () => {
    const { items } = buildReadonlyItems(agentTurn, options(), deps);
    expect(items).toHaveLength(2);
    expect(items[1]?.kind === "agent" && items[1].parts).toEqual([
      { type: "text", text: "Running it now." },
      { type: "text", text: "Done. Your key [masked] worked." },
    ]);
    expect(texts(items)).not.toContain("exec");
    expect(texts(items)).not.toContain("rows: 4");
  });
});

describe("progress notes and reasoning", () => {
  const reply = (...blocks: unknown[]) => [
    operator("Look at the docs"),
    { role: "assistant", timestamp: 2, content: blocks },
  ];
  const parts = (items: ReadonlyItem[]) => items.flatMap((item) => (item.kind === "agent" ? item.parts : []));

  it("keep a mixed reply's text and drop its [*] lines", () => {
    const { items } = buildReadonlyItems(
      reply({
        type: "text",
        text: "[*] Looking at the Example Org docs folder\nThe plan is ready.\n\n[*] Writing it up\nSee below.",
      }),
      options(),
      deps,
    );
    expect(parts(items)).toEqual([{ type: "text", text: "The plan is ready.\n\nSee below." }]);
  });

  it("drop a reply made only of notes, with no empty message left", () => {
    const { items } = buildReadonlyItems(
      reply({ type: "text", text: "[*] Looking at the docs folder\n[*] Checking the plan" }),
      options(),
      deps,
    );
    expect(items.map((item) => item.kind)).toEqual(["operator"]);
  });

  it("drop thinking and reasoning blocks, whatever they hold", () => {
    const { items } = buildReadonlyItems(
      reply(
        { type: "thinking", thinking: "private reasoning" },
        { type: "reasoning", text: "more private reasoning" },
        { type: "redacted_thinking", data: "abc" },
        { type: "text", text: "Done." },
      ),
      options(),
      deps,
    );
    expect(parts(items)).toEqual([{ type: "text", text: "Done." }]);
    expect(texts(items)).not.toContain("reasoning");
  });

  it("leave other speakers' text as it is", () => {
    const teammate = {
      role: "user",
      content: "[*] from a teammate",
      teamChat: {
        threadId: "t",
        fromAgentId: "rae",
        fromSessionKey: "agent:rae:main",
        toAgentId: "mai",
        deliveryMode: "wake",
        direction: "incoming",
      },
    };
    const { items } = buildReadonlyItems([operator("[*] my own line"), teammate], options(), deps);
    expect(items).toMatchObject([
      { kind: "operator", text: "[*] my own line" },
      { kind: "other", text: "[*] from a teammate" },
    ]);
  });
});

describe("stored secrets", () => {
  it("never reach the snapshot, in any text or file name", () => {
    const messages = [
      operator(`My key is ${SECRET}`, {
        content: [
          { type: "text", text: `My key is ${SECRET}` },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png", fileName: `${SECRET}.png` },
        ],
      }),
      ...agentTurn.slice(1),
    ];
    const built = buildReadonlyItems(messages, options(), deps);
    expect(texts(built.items)).not.toContain(SECRET);
    expect(JSON.stringify(built.files.map((file) => file.name))).not.toContain(SECRET);
  });
});

describe("what never goes in a copy", () => {
  it("leaves out reasoning, typed system entries, dividers, hidden turns and silent replies", () => {
    const { items } = buildReadonlyItems(
      [
        operator("hello"),
        { role: "user", content: "[system] a rate limit", playerOneSystem: { type: "rate-limit" } },
        {
          role: "system",
          content: [{ type: "text", text: "Effort → high" }],
          __playerOne: { kind: "thinking_level_change", seq: 3 },
        },
        { role: "assistant", content: [{ type: "text", text: "internal" }], playerOneDisplay: { hidden: true } },
        { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret plan" },
            { type: "text", text: "Hi." },
          ],
        },
      ],
      options(),
      deps,
    );
    const all = texts(items);
    expect(all).not.toContain("rate limit");
    expect(all).not.toContain("Effort");
    expect(all).not.toContain("internal");
    expect(all).not.toContain("secret plan");
    expect(all).not.toContain("NO_REPLY");
    expect(items.map((item) => item.kind)).toEqual(["operator", "agent"]);
  });

  it("drops the attachment manifest and HTML comments from the operator's words, keeping the files", () => {
    const manifest = `<chat-attachments>${JSON.stringify([
      { workspaceId: "ws-1", path: "uploads/plan.pdf", fileName: "plan.pdf", mimeType: "application/pdf", size: 10 },
    ])}</chat-attachments>`;
    const built = buildReadonlyItems([operator(`See this <!-- clientId:abc -->\n\n${manifest}`)], options(), deps);
    expect(built.items).toEqual([{ kind: "operator", at: 1, text: "See this", files: [0] }]);
    expect(built.files).toEqual([
      expect.objectContaining({
        kind: "ref",
        name: "plan.pdf",
        ref: expect.objectContaining({ path: "uploads/plan.pdf" }),
      }),
    ]);
  });
});

describe("attachments", () => {
  it("are honored only where the operator's rows are the operator's: in a chat on a channel the markers are text", () => {
    const manifest = `<chat-attachments>${JSON.stringify([
      { workspaceId: "ws-1", path: "config/secrets.yaml", fileName: "a.png", mimeType: "image/png", size: 1 },
    ])}</chat-attachments>`;
    const built = buildReadonlyItems([operator(`hi\n\n${manifest}`)], options({ honorAttachments: false }), deps);
    expect(built.files).toEqual([]);
    expect(built.items).toEqual([{ kind: "operator", at: 1, text: "hi", files: [] }]);
  });
});

describe("messages between agents follow the chat's Show, Compact or Hide", () => {
  const exchange = [
    operator("Ask Rae"),
    {
      role: "user",
      content: "Here are the numbers.",
      teamChat: {
        threadId: "t",
        fromAgentId: "rae",
        fromSessionKey: "agent:rae:main",
        toAgentId: "mai",
        deliveryMode: "wake",
        direction: "incoming",
      },
    },
    {
      role: "user",
      content: "And the chart.",
      teamChat: {
        threadId: "t",
        fromAgentId: "rae",
        fromSessionKey: "agent:rae:main",
        toAgentId: "mai",
        deliveryMode: "wake",
        direction: "incoming",
      },
    },
    { role: "assistant", content: [{ type: "text", text: "Rae sent them." }] },
  ];

  it("Show draws each in full, named", () => {
    const { items } = buildReadonlyItems(exchange, options({ agentMessages: "show" }), deps);
    expect(items.map((item) => item.kind)).toEqual(["operator", "other", "other", "agent"]);
    expect(items[1]).toMatchObject({ kind: "other", from: "Rae", text: "Here are the numbers." });
  });

  it("Compact folds a run into one line with who and how many", () => {
    const { items } = buildReadonlyItems(exchange, options({ agentMessages: "compact" }), deps);
    expect(items.map((item) => item.kind)).toEqual(["operator", "others", "agent"]);
    expect(items[1]).toEqual({ kind: "others", at: null, from: ["Rae"], count: 2 });
    expect(texts(items)).not.toContain("Here are the numbers.");
  });

  it("Hide leaves them out", () => {
    const { items } = buildReadonlyItems(exchange, options({ agentMessages: "hide" }), deps);
    expect(items.map((item) => item.kind)).toEqual(["operator", "agent"]);
  });

  it("follows the chat's own choice first, then every chat's, and a harness's own chat always shows them", () => {
    const everyChat = () => "compact" as const;
    const of = (key: string, entry: Parameters<typeof chatDisplayFacts>[1]) =>
      readonlyAgentMessagesOf(chatDisplayFacts(key, entry), everyChat);
    expect(of("agent:main:aa:one", undefined)).toBe("compact");
    expect(of("agent:main:aa:one", { teamChatDisplay: "hide" })).toBe("hide");
    expect(of("agent:main:aa:one", { teamChatDisplay: "show" })).toBe("show");
    expect(of("agent:main:aa:one", { startedBy: "mcp:ak_laptop", teamChatDisplay: "hide" })).toBe("show");
    expect(of("agent:main:mcp:default:direct:ak_laptop", undefined)).toBe("show");
  });
});
