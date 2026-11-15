/**
 * What a read-only copy holds: the content rules of the Share dialog's "Share
 * a read-only copy". The operator's messages and the agent's replies; tool
 * steps by name only unless details are on; every text masked, tool details
 * and file names included; messages between agents as the chat's Show,
 * Compact or Hide says; and never reasoning, a system entry or a hidden turn.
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
  return { includeToolDetails: false, agentMessages: "show", agentName: "Mai", ...overrides };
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
  it("show by name only when tool details are off", () => {
    const { items } = buildReadonlyItems(agentTurn, options(), deps);
    expect(items).toHaveLength(2);
    const agent = items[1];
    expect(agent).toMatchObject({ kind: "agent" });
    expect(agent?.kind === "agent" && agent.parts).toEqual([
      { type: "text", text: "Running it now." },
      { type: "tool", name: "exec" },
      { type: "text", text: "Done. Your key [masked] worked." },
    ]);
  });

  it("carry their input and output, masked, when tool details are on", () => {
    const { items } = buildReadonlyItems(agentTurn, options({ includeToolDetails: true }), deps);
    const agent = items[1];
    const step = agent?.kind === "agent" ? agent.parts.find((part) => part.type === "tool") : undefined;
    expect(step).toMatchObject({ type: "tool", name: "exec" });
    expect(step && "input" in step ? step.input : "").toContain("[masked]");
    expect(step && "output" in step ? step.output : "").toBe("token=[masked]\nrows: 4"); // secret-scan-ok: the masked text
  });

  it("put tool details through the detail mask after the stored-secret mask", () => {
    const { items } = buildReadonlyItems(agentTurn, options({ includeToolDetails: true }), {
      ...deps,
      maskDetail: (text) => text.replace(/rows: \d+/, "rows: [redacted]"),
    });
    expect(texts(items)).toContain("rows: [redacted]");
  });

  it("mark a failed step", () => {
    const failed = [
      agentTurn[1],
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        isError: true,
        content: [{ type: "text", text: "no" }],
      },
    ];
    const { items } = buildReadonlyItems(failed, options(), deps);
    expect(texts(items)).toContain('"failed":true');
  });
});

describe("stored secrets", () => {
  it("never reach the snapshot, in any text, tool detail or file name", () => {
    const messages = [
      operator(`My key is ${SECRET}`, {
        content: [
          { type: "text", text: `My key is ${SECRET}` },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png", fileName: `${SECRET}.png` },
        ],
      }),
      ...agentTurn.slice(1),
    ];
    const built = buildReadonlyItems(messages, options({ includeToolDetails: true }), deps);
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

describe("a secret is masked before it is written as JSON or cut", () => {
  it("masks a multi-line secret in a tool's arguments", () => {
    const pem = '-----BEGIN KEY-----\nabc"def\n-----END KEY-----';
    const { items } = buildReadonlyItems(
      [{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "write", arguments: { body: pem } }] }],
      options({ includeToolDetails: true }),
      { ...deps, mask: (text) => text.split(pem).join("[masked]") },
    );
    expect(texts(items)).toContain("[masked]");
    expect(texts(items)).not.toContain("abc");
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
