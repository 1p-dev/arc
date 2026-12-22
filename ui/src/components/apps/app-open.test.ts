import { describe, expect, it, vi } from "vitest";
import { MAX_HREF_CHARS } from "@/components/ui-cards/components/link-policy";
import type { ResponseFrame } from "@/gateway/types";
import {
  APP_OPEN_DRAFT_MAX_CHARS,
  APP_OPEN_KEY_MAX_CHARS,
  APP_OPEN_MAX_SKILLS,
  APP_OPEN_PROMPT_MAX_CHARS,
  appOpenPath,
  createAppOpener,
  pageOpenCheck,
  readAppOpen,
  resolveNewChatAgentIdFromList,
  waitForFrameFocus,
  type AppOpenAsk,
  type AppOpenKind,
} from "./app-open";

/**
 * An app asking its page to open something (`app-open.ts`): the page reads the ask once, strictly, and opens only what
 * its own connection says the person may open, in the app's own project. Everything else is ignored, unanswered.
 */

const open = (kind: unknown, ref: unknown, extra: Record<string, unknown> = {}) => ({ t: "open", kind, ref, ...extra });
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe("an app's ask to open something, as the page reads it", () => {
  it.each([
    ["chat", "agent:main:main"],
    ["chat", "agent:main:subagent:a2a-996d3b00"],
    ["chat", "agent:ui-coder:aa:6f0c2e1a-9b7d-4a51-8f43-2a1c9e0b7d55"],
    ["chat", "agent:main:telegram:group:-1001234"],
    ["session", "agent:main:main"],
    ["session", "agent:arc-coder:aa:task.v2@1+x"],
    ["agent", "main"],
    ["agent", "arc-coder"],
    ["agent", "ui_coder2"],
    ["job", "job_7f3a"],
    ["job", "9b7d-4a51"],
  ] as Array<[AppOpenKind, string]>)("takes a %s it can name plainly: %s", (kind, ref) => {
    expect(readAppOpen(open(kind, ref))).toEqual({ kind, ref });
  });

  it.each([
    ["a request, not an ask", { t: "req", kind: "chat", ref: "agent:main:main" }],
    ["another kind of message", { type: "player-one-app:open", kind: "chat", ref: "agent:main:main" }],
    ["the old shape, a chat alone", { t: "open", chat: "agent:main:main" }],
    ["the old shape with a kind added", { t: "open", kind: "chat", chat: "agent:main:main" }],
    ["an extra field riding along", open("chat", "agent:main:main", { path: "/admin" })],
    ["a method riding along", open("agent", "main", { method: "sessions.delete" })],
    ["an unknown kind", open("page", "/admin")],
    ["a kind in another case", open("Chat", "agent:main:main")],
    ["a kind that is not a string", open(["chat"], "agent:main:main")],
    ["no kind", { t: "open", ref: "agent:main:main" }],
    ["no ref", { t: "open", kind: "chat" }],
    ["a ref that is not a string", open("job", 42)],
    ["a ref that is an object", open("chat", { toString: () => "agent:main:main" })],
    ["an array", ["open", "chat", "agent:main:main"]],
    ["nothing", null],
    ["a string", "agent:main:main"],
  ])("ignores a forged message: %s", (_why, data) => {
    expect(readAppOpen(data)).toBeNull();
  });

  const hostileKeys: Array<[string, string]> = [
    ["a blank chat's route", "agent:main"],
    ["an agent alone", "agent"],
    ["not an agent's session", "cron:main:job"],
    ["an absolute path", "/admin"],
    ["a page's path", "/apps/arc/arc-live"],
    ["a full address", "https://evil.example.com/x"],
    ["a script address", "javascript:alert(1)"],
    ["a scheme in a segment", "agent:main:javascript:alert(1)"],
    ["a parent segment", "agent:main:.."],
    ["a dot segment", "agent:.:main"],
    ["traversal in a segment", "agent:main:../../admin"],
    ["a slash in a segment", "agent:main:a/b"],
    ["a backslash in a segment", "agent:main:a\\b"],
    ["a percent-encoded parent", "agent:main:%2e%2e"],
    ["a percent-encoded slash", "agent:main:a%2Fb"],
    ["a double-encoded slash", "agent:main:a%252Fb"],
    ["a query", "agent:main:main?tab=settings"],
    ["a fragment", "agent:main:main#x"],
    ["an empty segment", "agent::main"],
    ["a trailing colon", "agent:main:main:"],
    ["a line break", "agent:main:main\n"],
    ["a null character", "agent:main:ma\u0000in"],
    ["a right-to-left override", "agent:main:ma‮in"],
    ["a space", "agent:main:main x"],
    ["a different case of the marker", "Agent:main:main"],
    ["a key past the limit", `agent:main:${"a".repeat(APP_OPEN_KEY_MAX_CHARS)}`],
  ];

  it.each(hostileKeys)("never reads a chat that is not a plain session key: %s", (_why, ref) => {
    expect(readAppOpen(open("chat", ref))).toBeNull();
  });

  it.each(hostileKeys)("never reads a session that is not a plain session key: %s", (_why, ref) => {
    expect(readAppOpen(open("session", ref))).toBeNull();
  });

  it("takes a key at the limit, and not one character past it (control)", () => {
    const atLimit = `agent:main:${"a".repeat(APP_OPEN_KEY_MAX_CHARS - "agent:main:".length)}`;
    expect(readAppOpen(open("chat", atLimit))).toEqual({ kind: "chat", ref: atLimit });
    expect(readAppOpen(open("chat", `${atLimit}a`))).toBeNull();
  });

  const hostileIds: Array<[string, string]> = [
    ["empty", ""],
    ["traversal", "../admin"],
    ["a parent alone", ".."],
    ["a slash", "a/b"],
    ["a backslash", "a\\b"],
    ["percent-encoding", "a%2Fb"],
    ["a scheme", "https:evil"],
    ["a query", "main?x=1"],
    ["a fragment", "main#x"],
    ["a session key", "agent:main:main"],
    ["a space", "arc coder"],
    ["a line break", "main\n"],
    ["a control character", "ma\u0007in"],
    ["a right-to-left override", "ma‮in"],
    ["a leading dash", "-main"],
    ["a leading underscore", "_main"],
    ["a dot", "arc.coder"],
  ];

  it.each(hostileIds)("never reads an agent id that is not plain: %s", (_why, ref) => {
    expect(readAppOpen(open("agent", ref))).toBeNull();
  });

  it.each(hostileIds)("never reads a job id that is not plain: %s", (_why, ref) => {
    expect(readAppOpen(open("job", ref))).toBeNull();
  });

  it("holds an agent id to 64 characters and a job id to 128", () => {
    expect(readAppOpen(open("agent", "a".repeat(64)))).not.toBeNull();
    expect(readAppOpen(open("agent", "a".repeat(65)))).toBeNull();
    expect(readAppOpen(open("job", "j".repeat(128)))).not.toBeNull();
    expect(readAppOpen(open("job", "j".repeat(129)))).toBeNull();
  });
});

describe("an outside page an app asks to open (link)", () => {
  it("takes an https address, as the browser will read it", () => {
    expect(readAppOpen(open("link", "https://example.com/a?b=1#c"))).toEqual({ kind: "link", ref: "https://example.com/a?b=1#c" });
    expect(readAppOpen(open("link", "  https://example.com/a  "))).toEqual({ kind: "link", ref: "https://example.com/a" });
    expect(readAppOpen(open("link", "HTTPS://Example.COM/A"))).toEqual({ kind: "link", ref: "https://example.com/A" });
    expect(readAppOpen(open("link", "https://example.com"))).toEqual({ kind: "link", ref: "https://example.com/" });
  });

  it.each([
    ["http", "http://example.com/x"],
    ["a script address", "javascript:alert(1)"],
    ["a script address in capitals", "JavaScript:alert(1)"],
    ["a data address", "data:text/html,<script>alert(1)</script>"],
    ["a mail address, which the cards take", "mailto:sam@example.com"],
    ["a phone number, which the cards take", "tel:+441234567890"],
    ["a blob", "blob:https://example.com/0b3f6c1e-2d4a-4b8e-9f1a-7c5d3e2b1a09"],
    ["a file", "file:///etc/passwd"],
    ["an ftp address", "ftp://example.com/x"],
    ["about:blank", "about:blank"],
    ["one of Arc's own paths, which the cards take", "/chat/agent/main/main"],
    ["a relative path", "chat/agent/main/main"],
    ["a query alone", "?tab=settings"],
    ["a fragment alone", "#x"],
    ["a protocol-relative address", "//evil.example.com/x"],
    ["a protocol-relative address with backslashes", "\\\\evil.example.com\\x"],
    ["a bare scheme", "https:"],
    ["a scheme with no host", "https://"],
    ["a port past the range", "https://example.com:99999/"],
    ["a user name", "https://sam@example.com/"], // secret-scan-ok
    ["a password", "https://:x@example.com/"], // secret-scan-ok
    ["a user name and password", "https://sam:x@example.com/"], // secret-scan-ok
    ["a space inside", "https://example.com/a b"],
    ["a tab inside, which the URL parser would drop", "https://exa\tmple.com/"],
    ["a line break inside, which the URL parser would drop", "https://example.com/a\nb"],
    ["a carriage return inside", "https://example.com/a\rb"],
    ["a null character", "https://example.com/a\u0000"],
    ["DEL", "https://example.com/a\u007f"],
    ["a C1 control", "https://example.com/a\u0085b"],
    ["a no-break space inside", "https://example.com/a\u00a0b"],
    ["a zero-width space", "https://example.com/a\u200bb"],
    ["a right-to-left mark", "https://example.com/a\u200fb"],
    ["a right-to-left override", "https://example.com/a\u202eb"],
    ["a first-strong isolate", "https://example.com/a\u2068b"],
    ["a byte order mark inside", "https://exa\ufeffmple.com/"],
    ["empty", ""],
    ["white space alone", "   "],
  ])("refuses %s", (_why, ref) => {
    expect(readAppOpen(open("link", ref))).toBeNull();
  });

  it("takes an address at the cards' cap of 2048 characters, and not one character past it", () => {
    const atCap = `https://example.com/${"a".repeat(MAX_HREF_CHARS - "https://example.com/".length)}`;
    expect(atCap).toHaveLength(2048);
    expect(readAppOpen(open("link", atCap))).toEqual({ kind: "link", ref: atCap });
    expect(readAppOpen(open("link", `${atCap}a`))).toBeNull();
  });

  it("refuses an address the browser would spell past the cap, though it is written within it", () => {
    // Each é is six characters once encoded: 20 + 6 x 400 is past 2048, though the address as written is 420.
    expect(readAppOpen(open("link", `https://example.com/${"é".repeat(400)}`))).toBeNull();
  });

  it("refuses a draft, or any other field, with a link", () => {
    expect(readAppOpen(open("link", "https://example.com/", { draft: "yes" }))).toBeNull();
    expect(readAppOpen(open("link", "https://example.com/", { target: "_self" }))).toBeNull();
    expect(readAppOpen(open("link", "https://example.com/", { features: "opener" }))).toBeNull();
  });

  it("refuses an address that is not a string", () => {
    expect(readAppOpen(open("link", new URL("https://example.com/")))).toBeNull();
    expect(readAppOpen(open("link", { toString: () => "https://example.com/" }))).toBeNull();
  });
});

describe("a draft an app offers with a chat", () => {
  it("takes plain text for a chat, line breaks and tabs included, up to the limit", () => {
    const draft = "Answer to the logo question:\n\tthe second one.";
    expect(readAppOpen(open("chat", "agent:main:main", { draft }))).toEqual({ kind: "chat", ref: "agent:main:main", draft });
    const longest = "d".repeat(APP_OPEN_DRAFT_MAX_CHARS);
    expect(readAppOpen(open("chat", "agent:main:main", { draft: longest }))).toEqual({ kind: "chat", ref: "agent:main:main", draft: longest });
  });

  it.each([
    ["one character past the limit", "d".repeat(APP_OPEN_DRAFT_MAX_CHARS + 1)],
    ["empty", ""],
    ["a null character", "yes\u0000"],
    ["a bell", "yes\u0007"],
    ["a carriage return", "yes\rno"],
    ["an escape sequence", "\u001b[2Jyes"],
    ["DEL", "yes\u007f"],
    ["a right-to-left override", "Approve ‮gnirts"],
    ["a left-to-right embedding", "Approve ‪x"],
    ["a first-strong isolate", "Approve ⁨x⁩"],
    ["a number", 42],
    ["an object", { text: "yes" }],
    ["null", null],
  ])("refuses the whole ask for a draft that is %s", (_why, draft) => {
    expect(readAppOpen(open("chat", "agent:main:main", { draft }))).toBeNull();
  });

  it("refuses a draft key that carries nothing", () => {
    expect(readAppOpen(open("chat", "agent:main:main", { draft: undefined }))).toBeNull();
  });

  it.each([
    ["session", "agent:main:main"],
    ["agent", "main"],
    ["job", "job_1"],
  ] as Array<[AppOpenKind, string]>)("refuses a draft with a %s: only a chat has a composer to fill", (kind, ref) => {
    expect(readAppOpen(open(kind, ref, { draft: "yes" }))).toBeNull();
  });

  it("refuses a draft beside another extra field", () => {
    expect(readAppOpen(open("chat", "agent:main:main", { draft: "yes", send: true }))).toBeNull();
  });
});

describe("starting a new chat from an app (new-chat)", () => {
  it("takes an empty ref (install default agent) or a plain agent id, with optional prompt and skills", () => {
    expect(readAppOpen(open("new-chat", ""))).toEqual({ kind: "new-chat", ref: "" });
    expect(readAppOpen(open("new-chat", "nova"))).toEqual({ kind: "new-chat", ref: "nova" });
    expect(readAppOpen(open("new-chat", "", { prompt: "Help me start an arc." }))).toEqual({
      kind: "new-chat",
      ref: "",
      prompt: "Help me start an arc.",
    });
    expect(readAppOpen(open("new-chat", "", { prompt: "Help me start an arc.", skills: ["arc-router"] }))).toEqual({
      kind: "new-chat",
      ref: "",
      prompt: "Help me start an arc.",
      skills: ["arc-router"],
    });
    expect(readAppOpen(open("new-chat", "nova", { prompt: "Help me start an arc.", skills: ["arc-router", "arc-router"] }))).toEqual({
      kind: "new-chat",
      ref: "nova",
      prompt: "Help me start an arc.",
      skills: ["arc-router"],
    });
  });

  it.each([
    ["a reserved agent id", open("new-chat", "all", { prompt: "Help me start an arc." })],
    ["a traversal ref", open("new-chat", "../admin", { prompt: "Help me start an arc." })],
    ["a draft on new-chat", open("new-chat", "", { draft: "not allowed" })],
    ["an empty prompt", open("new-chat", "", { prompt: "" })],
    ["a whitespace-only prompt", open("new-chat", "", { prompt: "   \n\t " })],
    ["a prompt past the cap", open("new-chat", "", { prompt: "p".repeat(APP_OPEN_PROMPT_MAX_CHARS + 1) })],
    ["a prompt with a NUL", open("new-chat", "", { prompt: "Help\u0000" })],
    ["a prompt with a bidi override", open("new-chat", "", { prompt: "Help ‮arc" })],
    ["a prompt that is not a string", open("new-chat", "", { prompt: 42 })],
    ["skills without a prompt", open("new-chat", "", { skills: ["arc-router"] })],
    ["an empty skills list", open("new-chat", "", { prompt: "Help", skills: [] })],
    ["too many skills", open("new-chat", "", { prompt: "Help", skills: Array.from({ length: APP_OPEN_MAX_SKILLS + 1 }, (_, i) => `skill-${i}`) })],
    ["skills that are not an array", open("new-chat", "", { prompt: "Help", skills: "arc-router" })],
    ["a path traversal skill", open("new-chat", "", { prompt: "Help", skills: ["../secrets"] })],
    ["a nested skill path", open("new-chat", "", { prompt: "Help", skills: ["a/b"] })],
    ["a backslash skill path", open("new-chat", "", { prompt: "Help", skills: ["a\\b"] })],
    ["a skill with a space", open("new-chat", "", { prompt: "Help", skills: ["arc router"] })],
    ["a skill with a NUL", open("new-chat", "", { prompt: "Help", skills: ["arc\u0000router"] })],
    ["a skill that is not a string", open("new-chat", "", { prompt: "Help", skills: [42] })],
    ["a prompt on an existing chat", open("chat", "agent:main:main", { prompt: "Help" })],
    ["skills on an agent ask", open("agent", "main", { prompt: "Help", skills: ["arc-router"] })],
    ["an extra field alongside prompt", open("new-chat", "", { prompt: "Help", hidden: true })],
  ])("refuses %s", (_why, message) => {
    expect(readAppOpen(message)).toBeNull();
  });

  it("validates new-chat against agents.list, resolving both a differently named default agent and listed named agents", async () => {
    const resolved: string[] = [];
    const uiRequest = vi.fn(async () =>
      ({ type: "res", id: "1", ok: true, payload: { defaultId: "nova", agents: [{ id: "nova", name: "Nova" }, { id: "arc-coder", name: "Coder" }] } }) as ResponseFrame,
    );
    const check = pageOpenCheck(uiRequest, "proj-a", { onResolvedAgent: (id) => resolved.push(id) });

    await expect(check({ kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] })).resolves.toBe(true);
    await expect(check({ kind: "new-chat", ref: "arc-coder", prompt: "Hi" })).resolves.toBe(true);
    await expect(check({ kind: "new-chat", ref: "missing-agent", prompt: "Hi" })).resolves.toBe(false);
    expect(resolved).toEqual(["nova", "arc-coder"]);
    expect(uiRequest).toHaveBeenCalledWith("agents.list", {});
    expect(resolveNewChatAgentIdFromList({ defaultId: "nova", agents: [{ id: "nova" }] }, "hidden-agent")).toBeNull();
    expect(resolveNewChatAgentIdFromList({ defaultId: "nova", agents: [{ id: "nova" }] }, "nova")).toBe("nova");
    expect(resolveNewChatAgentIdFromList({ defaultId: "nova", agents: [{ id: "nova" }] }, "")).toBe("nova");
  });

  it("refuses new-chat with an empty ref when agents.list has no valid default agent or refuses", async () => {
    const frame = (ok: boolean, payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok, payload });
    await expect(
      pageOpenCheck(async () => frame(false, { defaultId: "nova", agents: [{ id: "nova" }] }), "proj-a")({ kind: "new-chat", ref: "" }),
    ).resolves.toBe(false);
    await expect(
      pageOpenCheck(async () => frame(true, { defaultId: "ghost", agents: [{ id: "nova" }] }), "proj-a")({ kind: "new-chat", ref: "" }),
    ).resolves.toBe(false);
    await expect(
      pageOpenCheck(async () => frame(true, { agents: [] }), "proj-a")({ kind: "new-chat", ref: "" }),
    ).resolves.toBe(false);
  });
});

describe("where an allowed ask goes", () => {
  it("sends a chat and a session to the chat page, each segment encoded", () => {
    expect(appOpenPath({ kind: "chat", ref: "agent:main:subagent:a2a-1" })).toBe("/chat/agent/main/subagent/a2a-1");
    expect(appOpenPath({ kind: "session", ref: "agent:main:a@b+c" })).toBe("/chat/agent/main/a%40b%2Bc");
  });

  it("sends an agent to its page and a job to its page, encoded", () => {
    expect(appOpenPath({ kind: "agent", ref: "arc-coder" })).toBe("/agents/arc-coder");
    expect(appOpenPath({ kind: "job", ref: "job_7f3a" })).toBe("/jobs/job_7f3a");
    // Never reached through readAppOpen, but the path is still built safely.
    expect(appOpenPath({ kind: "agent", ref: "../admin" })).toBe("/agents/..%2Fadmin");
    expect(appOpenPath({ kind: "job", ref: "a?b#c" })).toBe("/jobs/a%3Fb%23c");
  });
});

describe("the page's own word on an ask", () => {
  const frame = (ok: boolean, payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok, payload });
  const chat: AppOpenAsk = { kind: "chat", ref: "agent:main:main" };

  it.each(["chat", "session"] as const)("opens a %s that is the catalogue's row, out of the Trash, in the app's project", async (kind) => {
    const uiRequest = vi.fn(async (_method: string, params: Record<string, unknown>) => frame(true, { session: { sessionKey: params.sessionKey, trashed: false, projectId: "proj-a" } }));
    await expect(pageOpenCheck(uiRequest, "proj-a")({ kind, ref: "agent:main:main" })).resolves.toBe(true);
    expect(uiRequest.mock.calls).toEqual([["session_index.get", { sessionKey: "agent:main:main" }]]);
  });

  it.each([
    ["the chat is in another project", frame(true, { session: { sessionKey: "agent:main:main", trashed: false, projectId: "proj-b" } })],
    ["the row names no project", frame(true, { session: { sessionKey: "agent:main:main", trashed: false } })],
    ["the chat is in the Trash", frame(true, { session: { sessionKey: "agent:main:main", trashed: true, projectId: "proj-a" } })],
    ["the row is for another key", frame(true, { session: { sessionKey: "agent:main:other", projectId: "proj-a" } })],
    ["there is no row", frame(true, { session: null })],
    ["the row is not an object", frame(true, { session: "agent:main:main" })],
    ["the answer has no payload", frame(true, undefined)],
    ["the answer is a refusal", frame(false, { session: { sessionKey: "agent:main:main", projectId: "proj-a" } })],
  ])("refuses a chat when %s", async (_why, answer) => {
    await expect(pageOpenCheck(async () => answer, "proj-a")(chat)).resolves.toBe(false);
  });

  it("opens an agent on the person's agents list, and refuses one that is not", async () => {
    const uiRequest = vi.fn(async () => frame(true, { agents: [{ id: "main" }, null, { id: "arc-coder" }] }));
    const check = pageOpenCheck(uiRequest, "proj-a");
    await expect(check({ kind: "agent", ref: "arc-coder" })).resolves.toBe(true);
    await expect(check({ kind: "agent", ref: "someone-else" })).resolves.toBe(false);
    expect(uiRequest).toHaveBeenCalledWith("agents.list", {});
  });

  it.each([
    ["a refusal", frame(false, { agents: [{ id: "main" }] })],
    ["no list", frame(true, { agents: "main" })],
    ["no payload", frame(true, undefined)],
  ])("refuses an agent on %s", async (_why, answer) => {
    await expect(pageOpenCheck(async () => answer, "proj-a")({ kind: "agent", ref: "main" })).resolves.toBe(false);
  });

  it("allows a link without asking the page's connection anything: it is in no project", async () => {
    const uiRequest = vi.fn(async () => frame(false, undefined));
    await expect(pageOpenCheck(uiRequest, "proj-a")({ kind: "link", ref: "https://example.com/" })).resolves.toBe(true);
    expect(uiRequest).not.toHaveBeenCalled();
  });

  it("opens a job job.get finds in the app's project, and refuses one it does not or one for another id", async () => {
    const found = vi.fn(async (method: string, params: Record<string, unknown>) =>
      method === "job.get" ? frame(true, { job: { id: params.jobId } }) : frame(true, { links: [{ projectId: "proj-a", entityType: "job", entityId: "job_1" }] }),
    );
    await expect(pageOpenCheck(found, "proj-a")({ kind: "job", ref: "job_1" })).resolves.toBe(true);
    expect(found).toHaveBeenCalledWith("job.get", { jobId: "job_1" });
    await expect(pageOpenCheck(async () => frame(true, { job: null }), "proj-a")({ kind: "job", ref: "job_1" })).resolves.toBe(false);
    await expect(pageOpenCheck(async () => frame(false, { job: { id: "job_1" } }), "proj-a")({ kind: "job", ref: "job_1" })).resolves.toBe(false);
    await expect(pageOpenCheck(async () => frame(true, { job: { id: "job_2" } }), "proj-a")({ kind: "job", ref: "job_1" })).resolves.toBe(false);
  });

  describe("cross-project opens when the host holds allProjects (trust boundary)", () => {
    it("allows non-trashed chats, sessions and jobs in another project ONLY when allowAllProjects returns true", async () => {
      let allow = true;
      const uiRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session_index.get") return frame(true, { session: { sessionKey: params.sessionKey, projectId: "proj-b", trashed: false } });
        if (method === "job.get") return frame(true, { job: { id: params.jobId } });
        if (method === "project.links.list") return frame(true, { links: [] });
        return frame(false, undefined);
      });
      const check = pageOpenCheck(uiRequest, "proj-a", { allowAllProjects: () => allow });
      await expect(check({ kind: "chat", ref: "agent:main:b-chat" })).resolves.toBe(true);
      await expect(check({ kind: "session", ref: "agent:main:b-chat" })).resolves.toBe(true);
      await expect(check({ kind: "job", ref: "job_b" })).resolves.toBe(true);

      // The moment allowAllProjects flips false (concrete project, pinned project app, or pretend project), all three are refused.
      allow = false;
      await expect(check({ kind: "chat", ref: "agent:main:b-chat" })).resolves.toBe(false);
      await expect(check({ kind: "session", ref: "agent:main:b-chat" })).resolves.toBe(false);
      await expect(check({ kind: "job", ref: "job_b" })).resolves.toBe(false);
    });

    it("still refuses trashed chats, chats without a project, mismatched keys, missing jobs and other-project workspaces even with allowAllProjects", async () => {
      const uiRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session_index.get") {
          if (params.sessionKey === "agent:main:trashed") return frame(true, { session: { sessionKey: "agent:main:trashed", projectId: "proj-b", trashed: true } });
          if (params.sessionKey === "agent:main:noproj") return frame(true, { session: { sessionKey: "agent:main:noproj", trashed: false } });
          return frame(true, { session: { sessionKey: "agent:main:other", projectId: "proj-b", trashed: false } });
        }
        if (method === "job.get") return frame(true, { job: null });
        if (method === "workspace.get") return frame(true, { workspace: { id: "ws-b", isDefault: false } });
        if (method === "project.get") return frame(true, { project: { id: "proj-a", defaultWorkspaceId: "ws-a" } });
        if (method === "project.links.list") return frame(true, { links: [] });
        if (method === "workspace.list") return frame(true, []);
        return frame(false, undefined);
      });
      const check = pageOpenCheck(uiRequest, "proj-a", { allowAllProjects: () => true });
      await expect(check({ kind: "chat", ref: "agent:main:trashed" })).resolves.toBe(false);
      await expect(check({ kind: "chat", ref: "agent:main:noproj" })).resolves.toBe(false);
      await expect(check({ kind: "chat", ref: "agent:main:mismatch" })).resolves.toBe(false);
      await expect(check({ kind: "job", ref: "job_missing" })).resolves.toBe(false);
      await expect(check({ kind: "workspace", ref: "workspace://ws-b/notes.md" })).resolves.toBe(false);
    });
  });
});

/** A person's hand on the page, one second apart for each ask: what the opener needs to take an ask at all. */
function hand() {
  let at = 0;
  return { active: () => true, inFrame: () => true, now: () => (at += 1000) };
}

describe("opening what an app asks for", () => {
  it("opens an ask the check allows", async () => {
    const open = vi.fn();
    const check = vi.fn(async () => true);
    createAppOpener({ check, open, ...hand() })({ kind: "agent", ref: "main" });
    await flush();
    expect(check.mock.calls).toEqual([[{ kind: "agent", ref: "main" }]]);
    expect(open.mock.calls).toEqual([[{ kind: "agent", ref: "main" }]]);
  });

  it.each([
    ["the check refuses", async () => false],
    ["the page's own connection gave no answer", async () => Promise.reject(new Error("not connected"))],
  ])("opens nothing when %s, and takes the next ask after", async (_why, first) => {
    const open = vi.fn();
    const check = vi.fn(first);
    const opener = createAppOpener({ check, open, ...hand() });
    opener({ kind: "chat", ref: "agent:main:main" });
    await flush();
    expect(open).not.toHaveBeenCalled();
    check.mockImplementation(async () => true);
    opener({ kind: "job", ref: "job_1" });
    await flush();
    expect(open.mock.calls).toEqual([[{ kind: "job", ref: "job_1" }]]);
  });

  it("takes one ask at a time: a flood of a hundred while the first is checked is one check and one open", async () => {
    const open = vi.fn();
    let answer: (allowed: boolean) => void = () => {};
    const check = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const opener = createAppOpener({ check, open, ...hand() });
    opener({ kind: "chat", ref: "agent:main:first" });
    for (let i = 0; i < 100; i += 1) opener({ kind: "chat", ref: `agent:main:flood-${i}` });
    answer(true);
    await flush();
    expect(check.mock.calls).toEqual([[{ kind: "chat", ref: "agent:main:first" }]]);
    expect(open.mock.calls).toEqual([[{ kind: "chat", ref: "agent:main:first" }]]);
  });

  it("opens when user activation is present and iframe focus settles within the short bound (OOPIF race)", async () => {
    vi.useFakeTimers();
    try {
      let focused = false;
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const opener = createAppOpener({
        check,
        open,
        active: () => true,
        inFrame: () => focused,
        waitForFrame: () => waitForFrameFocus(() => focused, 100),
      });
      opener({ kind: "chat", ref: "agent:main:main" });
      expect(check).not.toHaveBeenCalled();

      // Simulate browser focus IPC arriving after port.onmessage (parent window blurs into the iframe).
      focused = true;
      window.dispatchEvent(new Event("blur"));
      await flush();

      expect(check).toHaveBeenCalledWith({ kind: "chat", ref: "agent:main:main" });
      expect(open).toHaveBeenCalledWith({ kind: "chat", ref: "agent:main:main" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a message sent with no click (no user activation), even if focus later enters the frame", async () => {
    vi.useFakeTimers();
    try {
      let focused = false;
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const waitForFrame = vi.fn(() => waitForFrameFocus(() => focused, 100));
      const opener = createAppOpener({
        check,
        open,
        active: () => false,
        inFrame: () => focused,
        waitForFrame,
      });
      opener({ kind: "chat", ref: "agent:main:main" });
      focused = true;
      window.dispatchEvent(new Event("blur"));
      vi.advanceTimersByTime(150);
      await flush();

      expect(waitForFrame).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an open when focus stays outside the frame past the bound or settles only after the bound", async () => {
    vi.useFakeTimers();
    try {
      let focused = false;
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const opener = createAppOpener({
        check,
        open,
        active: () => true,
        inFrame: () => focused,
        waitForFrame: () => waitForFrameFocus(() => focused, 100),
      });
      opener({ kind: "chat", ref: "agent:main:main" });
      vi.advanceTimersByTime(110);
      await flush();
      focused = true;
      window.dispatchEvent(new Event("blur"));
      await flush();

      expect(check).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an open if user activation lapses before focus settles", async () => {
    vi.useFakeTimers();
    try {
      let active = true;
      let focused = false;
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const opener = createAppOpener({
        check,
        open,
        active: () => active,
        inFrame: () => focused,
        waitForFrame: () => waitForFrameFocus(() => focused, 100),
      });
      opener({ kind: "chat", ref: "agent:main:main" });
      active = false;
      focused = true;
      window.dispatchEvent(new Event("blur"));
      await flush();

      expect(check).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops concurrent asks during the focus wait window and still enforces the 1-second gap after settling", async () => {
    vi.useFakeTimers();
    try {
      let focused = false;
      let now = 10_000;
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const opener = createAppOpener({
        check,
        open,
        active: () => true,
        inFrame: () => focused,
        now: () => now,
        waitForFrame: () => waitForFrameFocus(() => focused, 100),
      });

      opener({ kind: "chat", ref: "agent:main:first" });
      for (let i = 0; i < 20; i += 1) opener({ kind: "chat", ref: `agent:main:flood-${i}` });

      focused = true;
      window.dispatchEvent(new Event("blur"));
      await flush();

      expect(check.mock.calls).toEqual([[{ kind: "chat", ref: "agent:main:first" }]]);
      expect(open.mock.calls).toEqual([[{ kind: "chat", ref: "agent:main:first" }]]);

      // Rate limit still blocks another ask before 1000 ms has elapsed, and allows one at 1000 ms.
      now += 999;
      opener({ kind: "chat", ref: "agent:main:too-soon" });
      await flush();
      expect(open).toHaveBeenCalledTimes(1);

      now += 1;
      opener({ kind: "chat", ref: "agent:main:allowed-later" });
      await flush();
      expect(open.mock.calls).toEqual([
        [{ kind: "chat", ref: "agent:main:first" }],
        [{ kind: "chat", ref: "agent:main:allowed-later" }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up blur listener and timers when waitForFrameFocus is aborted, and never opens afterward", async () => {
    vi.useFakeTimers();
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    try {
      // An already-aborted signal resolves false even if focus is already inside the frame.
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(waitForFrameFocus(() => true, 100, preAborted.signal)).resolves.toBe(false);

      let focused = false;
      const controller = new AbortController();
      const open = vi.fn();
      const check = vi.fn(async () => true);
      const opener = createAppOpener({
        check,
        open,
        active: () => true,
        inFrame: () => focused,
        waitForFrame: () => waitForFrameFocus(() => focused, 100, controller.signal),
      });

      opener({ kind: "chat", ref: "agent:main:main" });
      const blurAdds = addSpy.mock.calls.filter(([type]) => type === "blur");
      expect(blurAdds).toHaveLength(1);

      controller.abort();
      await flush();

      const blurRemoves = removeSpy.mock.calls.filter(([type]) => type === "blur");
      expect(blurRemoves).toHaveLength(1);
      expect(blurRemoves[0]?.[1]).toBe(blurAdds[0]?.[1]);

      // Focus entering after abort must not open.
      focused = true;
      window.dispatchEvent(new Event("blur"));
      vi.advanceTimersByTime(150);
      await flush();

      expect(check).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refuses to open if focus leaves the frame while check(ask) is in flight after waitForFrame settled", async () => {
    vi.useFakeTimers();
    try {
      let focused = false;
      let resolveCheck: (allowed: boolean) => void = () => {};
      const open = vi.fn();
      const check = vi.fn(() => new Promise<boolean>((resolve) => (resolveCheck = resolve)));
      const opener = createAppOpener({
        check,
        open,
        active: () => true,
        inFrame: () => focused,
        waitForFrame: () => waitForFrameFocus(() => focused, 100),
      });

      opener({ kind: "chat", ref: "agent:main:main" });
      focused = true;
      window.dispatchEvent(new Event("blur"));
      await flush();
      expect(check).toHaveBeenCalledTimes(1);

      // Focus leaves the iframe before check resolves -> must still refuse.
      focused = false;
      resolveCheck(true);
      await flush();

      expect(open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
