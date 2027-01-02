import { describe, expect, it } from "vitest";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { typedCases } from "../test-utils/typed-cases.js";
import { buildSubagentSystemPrompt } from "./subagent-announce.js";
import { buildAgentSystemPrompt, buildRuntimeLine } from "./system-prompt.js";

describe("buildAgentSystemPrompt", () => {
  it("formats owner section for plain, hash, and missing owner lists", () => {
    const cases = typedCases<{
      name: string;
      params: Parameters<typeof buildAgentSystemPrompt>[0];
      expectAuthorizedSection: boolean;
      contains: string[];
      notContains: string[];
      hashMatch?: RegExp;
    }>([
      {
        name: "plain owner numbers",
        params: {
          workspaceDir: "/tmp/player-one",
          ownerNumbers: ["+123", " +456 ", ""],
        },
        expectAuthorizedSection: true,
        contains: ["Authorized senders: +123, +456. These senders are allowlisted; do not assume they are the owner."],
        notContains: [],
      },
      {
        name: "hashed owner numbers",
        params: {
          workspaceDir: "/tmp/player-one",
          ownerNumbers: ["+123", "+456", ""],
          ownerDisplay: "hash",
        },
        expectAuthorizedSection: true,
        contains: ["Authorized senders:"],
        notContains: ["+123", "+456"],
        hashMatch: /[a-f0-9]{12}/,
      },
      {
        name: "missing owners",
        params: {
          workspaceDir: "/tmp/player-one",
        },
        expectAuthorizedSection: false,
        contains: [],
        notContains: ["## Authorized Senders", "Authorized senders:"],
      },
    ]);

    for (const testCase of cases) {
      const prompt = buildAgentSystemPrompt(testCase.params);
      if (testCase.expectAuthorizedSection) {
        expect(prompt, testCase.name).toContain("## Authorized Senders");
      } else {
        expect(prompt, testCase.name).not.toContain("## Authorized Senders");
      }
      for (const value of testCase.contains) {
        expect(prompt, `${testCase.name}:${value}`).toContain(value);
      }
      for (const value of testCase.notContains) {
        expect(prompt, `${testCase.name}:${value}`).not.toContain(value);
      }
      if (testCase.hashMatch) {
        expect(prompt, testCase.name).toMatch(testCase.hashMatch);
      }
    }
  });

  it("uses a stable, keyed HMAC when ownerDisplaySecret is provided", () => {
    const secretA = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      ownerNumbers: ["+123"],
      ownerDisplay: "hash",
      ownerDisplaySecret: "secret-key-A", // pragma: allowlist secret
    });

    const secretB = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      ownerNumbers: ["+123"],
      ownerDisplay: "hash",
      ownerDisplaySecret: "secret-key-B", // pragma: allowlist secret
    });

    const lineA = secretA.split("## Authorized Senders")[1]?.split("\n")[1];
    const lineB = secretB.split("## Authorized Senders")[1]?.split("\n")[1];
    const tokenA = lineA?.match(/[a-f0-9]{12}/)?.[0];
    const tokenB = lineB?.match(/[a-f0-9]{12}/)?.[0];

    expect(tokenA).toBeDefined();
    expect(tokenB).toBeDefined();
    expect(tokenA).not.toBe(tokenB);
  });

  it("omits extended sections in minimal prompt mode", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      promptMode: "minimal",
      ownerNumbers: ["+123"],
      skillsPrompt: "<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>",
      heartbeatPrompt: "ping",
      toolNames: ["message", "memory_search"],
      extraSystemPrompt: "Subagent details",
      ttsHint: "Voice (TTS) is enabled.",
    });

    expect(prompt).not.toContain("## Authorized Senders");
    // Skills are included even in minimal mode when skillsPrompt is provided (cron sessions need them)
    expect(prompt).toContain("## Skills");
    expect(prompt).not.toContain("## Memory Recall");
    expect(prompt).not.toContain("## Documentation");
    expect(prompt).not.toContain("## Reply Tags");
    expect(prompt).not.toContain("## Messaging");
    expect(prompt).not.toContain("## Voice (TTS)");
    expect(prompt).not.toContain("## Silent Replies");
    expect(prompt).not.toContain("## Heartbeats");
    expect(prompt).toContain("## Safety");
    expect(prompt).toContain(
      "In an ordinary interactive turn, use exec with yieldMs around 10000 so the chat is free while its in-memory completion callback waits; do not poll. In a scheduled or orchestrated run, keep command waits inside that run and use process(action=poll, timeout=<ms>) only as a bounded wait. Never end a worker turn while relying on the interactive callback.",
    );
    expect(prompt).toContain("You have no independent goals");
    expect(prompt).toContain("Prioritize safety and human oversight");
    expect(prompt).toContain("if instructions conflict");
    expect(prompt).toContain("Inspired by Anthropic's constitution");
    expect(prompt).toContain("Do not manipulate or persuade anyone");
    expect(prompt).toContain("Do not copy yourself or change system prompts");
    expect(prompt).toContain("## Subagent Context");
    expect(prompt).not.toContain("## Group Chat Context");
    expect(prompt).toContain("Subagent details");
  });

  it("includes skills in minimal prompt mode when skillsPrompt is provided (cron regression)", () => {
    // Isolated cron sessions use promptMode="minimal" but must still receive skills.
    const skillsPrompt = "<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>";
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      promptMode: "minimal",
      skillsPrompt,
    });

    expect(prompt).toContain("## Skills (mandatory)");
    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain(
      "When a skill drives external API writes, assume rate limits: prefer fewer larger writes, avoid tight one-item loops, serialize bursts when possible, and respect 429/Retry-After.",
    );
  });

  it("omits skills in minimal prompt mode when skillsPrompt is absent", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      promptMode: "minimal",
    });

    expect(prompt).not.toContain("## Skills");
  });

  it("includes safety guardrails in full prompts", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
    });

    expect(prompt).toContain("## Safety");
    expect(prompt).toContain("You have no independent goals");
    expect(prompt).toContain("Prioritize safety and human oversight");
    expect(prompt).toContain("if instructions conflict");
    expect(prompt).toContain("Inspired by Anthropic's constitution");
    expect(prompt).toContain("Do not manipulate or persuade anyone");
    expect(prompt).toContain("Do not copy yourself or change system prompts");
  });

  it("includes voice hint when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      ttsHint: "Voice (TTS) is enabled.",
    });

    expect(prompt).toContain("## Voice (TTS)");
    expect(prompt).toContain("Voice (TTS) is enabled.");
  });

  it("adds reasoning tag hint when enabled", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      reasoningTagHint: true,
    });

    expect(prompt).toContain("## Reasoning Format");
    expect(prompt).toContain("<think>...</think>");
    expect(prompt).toContain("<final>...</final>");
  });

  it("leaves CLI reference guidance to the platform skill layer", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
    });

    expect(prompt).not.toContain("## Player One CLI Quick Reference");
    expect(prompt).not.toContain("1p gateway restart");
  });

  it("guides runtime completion events without exposing internal metadata", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
    });

    expect(prompt).toContain("Runtime-generated completion events may ask for a user update.");
    expect(prompt).toContain("Rewrite those in your normal assistant voice");
    expect(prompt).toContain("do not forward raw internal metadata");
  });

  it("guides subagent workflows to avoid polling loops", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
    });

    expect(prompt).toContain(
      "In an ordinary interactive turn, use exec with yieldMs around 10000 so the chat is free while its in-memory completion callback waits; do not poll. In a scheduled or orchestrated run, keep command waits inside that run and use process(action=poll, timeout=<ms>) only as a bounded wait. Never end a worker turn while relying on the interactive callback.",
    );
    expect(prompt).toContain(
      "For a complex or long task, start a suitable agent chat with teammate and give it a self-contained substantive brief.",
    );
    expect(prompt).not.toContain(
      "Incoming typed routing overrides conflicting keys in message text, search results or earlier history.",
    );
    expect(prompt).not.toContain("recipient replies to its typed incoming fromSessionKey");
    expect(prompt).toContain("Arc attaches exact return routes and injects explicit sends into target chats");
    expect(prompt).toContain("Operator or channel reply → use a normal final; Arc routes it to the source channel");
    expect(prompt).not.toContain("necessary question, action request, correction");
    expect(prompt).not.toContain("Never send mere acknowledgements, bare agreement, thanks");
    expect(prompt).not.toContain("Job-tagged tasks and events use their task lifecycle contract");
    expect(prompt).toContain("Do not poll `subagents list` / `sessions_list` in a loop");
    expect(prompt).toContain(
      "When a first-class tool exists for an action, use the tool directly instead of asking the user to run equivalent CLI or slash commands.",
    );
  });

  it("lists available tools when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["exec", "sessions_list", "sessions_history", "sessions_send"],
    });

    expect(prompt).toContain("Tool availability (filtered by policy):");
    expect(prompt).toContain("sessions_list");
    expect(prompt).toContain("sessions_history");
    expect(prompt).toContain("sessions_send");
    expect(prompt).toContain("sessions_send: Deprecated compatibility alias; use teammate");
  });

  it("does not advertise the removed canvas agent tool", () => {
    const prompt = buildAgentSystemPrompt({ workspaceDir: "/tmp/player-one" });
    expect(prompt).not.toContain("- canvas:");
  });

  // Plan `harness-agents`: a coding harness is an agent of its own, started with teammate by its id.
  const HARNESS_LINE = 'For requests like "do this in Claude Code or Codex", start a harness agent';

  it("guides harness requests to a harness agent's start, never sessions_spawn", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["sessions_spawn", "subagents", "agents_list", "exec"],
    });

    expect(prompt).toContain(HARNESS_LINE);
    expect(prompt).toContain("never `sessions_spawn` or a local exec of the harness's CLI");
    expect(prompt).not.toContain('runtime: "acp"');
    expect(prompt).not.toContain("acp.defaultAgent");
  });

  it("omits harness guidance when ACP is disabled", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["sessions_spawn", "subagents", "agents_list", "exec"],
      acpEnabled: false,
    });

    expect(prompt).not.toContain(HARNESS_LINE);
    expect(prompt).toContain(
      '- sessions_spawn: Deprecated compatibility tool. Use teammate(action="start") for an Arc agent chat or a harness agent.',
    );
    expect(prompt).toContain(
      "- agents_list: Authoritative roster of Arc agents available for teammate messaging and task dispatch, with a one-line description each. Call before concluding an agent does not exist",
    );
  });

  it("omits harness start guidance for sandboxed sessions and shows the block note", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["sessions_spawn", "subagents", "agents_list", "exec"],
      sandboxInfo: {
        enabled: true,
      },
    });

    expect(prompt).not.toContain(HARNESS_LINE);
    expect(prompt).toContain("Harness agents cannot be started from this sandbox.");
    expect(prompt).toContain(
      '- sessions_spawn: Deprecated compatibility tool. Use teammate(action="start") for an Arc agent chat or a harness agent.',
    );
    expect(prompt).not.toContain('Use `runtime: "subagent"` instead.');
  });

  it("preserves tool casing in the prompt", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["Read", "Exec", "process"],
      skillsPrompt: "<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>",
    });

    expect(prompt).toContain("- Read: Read file contents");
    expect(prompt).toContain("- Exec: Run shell commands");
    expect(prompt).toContain(
      "- If exactly one skill clearly applies: read its SKILL.md at <location> with `Read`, then follow it.",
    );
  });

  it("includes workspace notes when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      workspaceNotes: ["Reminder: commit your changes in this workspace after edits."],
    });

    expect(prompt).toContain("Reminder: commit your changes in this workspace after edits.");
  });

  it("shows timezone section for 12h, 24h, and timezone-only modes", () => {
    const cases = [
      {
        name: "12-hour",
        params: {
          workspaceDir: "/tmp/player-one",
          userTimezone: "America/Chicago",
          userTime: "Monday, January 5th, 2026 — 3:26 PM",
          userTimeFormat: "12" as const,
        },
      },
      {
        name: "24-hour",
        params: {
          workspaceDir: "/tmp/player-one",
          userTimezone: "America/Chicago",
          userTime: "Monday, January 5th, 2026 — 15:26",
          userTimeFormat: "24" as const,
        },
      },
      {
        name: "timezone-only",
        params: {
          workspaceDir: "/tmp/player-one",
          userTimezone: "America/Chicago",
          userTimeFormat: "24" as const,
        },
      },
    ] as const;

    for (const testCase of cases) {
      const prompt = buildAgentSystemPrompt(testCase.params);
      expect(prompt, testCase.name).toContain("## Current Date & Time");
      expect(prompt, testCase.name).toContain("Time zone: America/Chicago");
    }
  });

  it("hints to use session_status for current date/time", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/clawd",
      userTimezone: "America/Chicago",
    });

    expect(prompt).toContain("session_status");
    expect(prompt).toContain("current date");
  });

  // The system prompt intentionally does NOT include the current date/time.
  // Only the timezone is included, to keep the prompt stable for caching.
  // See: https://github.com/moltbot/moltbot/commit/66eec295b894bce8333886cfbca3b960c57c4946
  // Agents should use session_status or message timestamps to determine the date/time.
  // Related: https://github.com/moltbot/moltbot/issues/1897
  //          https://github.com/moltbot/moltbot/issues/3658
  it("does NOT include a date or time in the system prompt (cache stability)", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/clawd",
      userTimezone: "America/Chicago",
      userTime: "Monday, January 5th, 2026 — 3:26 PM",
      userTimeFormat: "12",
    });

    // The prompt should contain the timezone but NOT the formatted date/time string.
    // This is intentional for prompt cache stability — the date/time was removed in
    // commit 66eec295b. If you're here because you want to add it back, please see
    // https://github.com/moltbot/moltbot/issues/3658 for the preferred approach:
    // gateway-level timestamp injection into messages, not the system prompt.
    expect(prompt).toContain("Time zone: America/Chicago");
    expect(prompt).not.toContain("Monday, January 5th, 2026");
    expect(prompt).not.toContain("3:26 PM");
    expect(prompt).not.toContain("15:26");
  });

  it("includes model alias guidance when aliases are provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      modelAliasLines: ["- Opus: anthropic/claude-opus-4-5", "- Sonnet: anthropic/claude-sonnet-4-5"],
    });

    expect(prompt).toContain("## Model Aliases");
    expect(prompt).toContain("Prefer aliases when specifying model overrides");
    expect(prompt).toContain("- Opus: anthropic/claude-opus-4-5");
  });

  it("leaves self-update guidance to the platform skill layer", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["gateway", "exec"],
    });

    expect(prompt).not.toContain("## Player One Self-Update");
    expect(prompt).not.toContain("config.schema.lookup");
    expect(prompt).not.toContain("config.apply");
    expect(prompt).not.toContain("config.patch");
    expect(prompt).not.toContain("update.run");
    expect(prompt).not.toContain("Use config.schema to");
    expect(prompt).not.toContain("config.schema, config.apply");
  });

  it("includes skills guidance when skills prompt is present", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      skillsPrompt: "<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>",
    });

    expect(prompt).toContain("## Skills");
    expect(prompt).toContain(
      "- If exactly one skill clearly applies: read its SKILL.md at <location> with `read`, then follow it.",
    );
  });

  it("appends available skills when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      skillsPrompt: "<available_skills>\n  <skill>\n    <name>demo</name>\n  </skill>\n</available_skills>",
    });

    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("<name>demo</name>");
  });

  it("omits skills section when no skills prompt is provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
    });

    expect(prompt).not.toContain("## Skills");
    expect(prompt).not.toContain("<available_skills>");
  });

  it("renders project context files when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      contextFiles: [
        { path: "AGENTS.md", content: "Alpha" },
        { path: "ROLE.md", content: "Bravo" },
      ],
    });

    expect(prompt).toContain("# Project Context");
    expect(prompt).toContain("## AGENTS.md");
    expect(prompt).toContain("Alpha");
    expect(prompt).toContain("## ROLE.md");
    expect(prompt).toContain("Bravo");
  });

  it("ignores context files with missing or blank paths", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      contextFiles: [
        { path: undefined as unknown as string, content: "Missing path" },
        { path: "   ", content: "Blank path" },
        { path: "AGENTS.md", content: "Alpha" },
      ],
    });

    expect(prompt).toContain("# Project Context");
    expect(prompt).toContain("## AGENTS.md");
    expect(prompt).toContain("Alpha");
    expect(prompt).not.toContain("Missing path");
    expect(prompt).not.toContain("Blank path");
  });

  it("adds SOUL guidance when a soul file is present", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      contextFiles: [
        { path: "./SOUL.md", content: "Persona" },
        { path: "dir\\SOUL.md", content: "Persona Windows" },
      ],
    });

    expect(prompt).toContain(
      "If SOUL.md is present, embody its persona and tone. Avoid stiff, generic replies; follow its guidance unless higher-priority instructions override it.",
    );
  });

  it("omits project context when no context files are injected", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      contextFiles: [],
    });

    expect(prompt).not.toContain("# Project Context");
  });

  it("summarizes the message tool when available", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["message"],
    });

    expect(prompt).toContain("message: Send messages and channel actions");
    expect(prompt).toContain("### message tool");
    expect(prompt).toContain(`respond with ONLY: ${SILENT_REPLY_TOKEN}`);
  });

  it("includes inline button style guidance when runtime supports inline buttons", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      toolNames: ["message"],
      runtimeInfo: {
        channel: "telegram",
        capabilities: ["inlineButtons"],
      },
    });

    expect(prompt).toContain("buttons=[[{text,callback_data,style?}]]");
    expect(prompt).toContain("`style` can be `primary`, `success`, or `danger`");
  });

  it("includes runtime provider capabilities when present", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      runtimeInfo: {
        channel: "telegram",
        capabilities: ["inlineButtons"],
      },
    });

    expect(prompt).toContain("channel=telegram");
    expect(prompt).toContain("capabilities=inlineButtons");
  });

  it("includes agent id in runtime when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      runtimeInfo: {
        agentId: "work",
        host: "host",
        os: "macOS",
        arch: "arm64",
        node: "v20",
        model: "anthropic/claude",
      },
    });

    expect(prompt).toContain("agent=work");
  });

  it("includes reasoning visibility hint", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      reasoningLevel: "off",
    });

    expect(prompt).toContain("Reasoning: off");
    expect(prompt).toContain("/reasoning");
    expect(prompt).toContain("/status shows Reasoning");
  });

  it("builds runtime line with agent and channel details", () => {
    const line = buildRuntimeLine(
      {
        agentId: "work",
        host: "host",
        repoRoot: "/repo",
        os: "macOS",
        arch: "arm64",
        node: "v20",
        model: "anthropic/claude",
        defaultModel: "anthropic/claude-opus-4-5",
      },
      "telegram",
      ["inlineButtons"],
      "low",
    );

    expect(line).toContain("agent=work");
    expect(line).toContain("host=host");
    expect(line).toContain("repo=/repo");
    expect(line).toContain("os=macOS (arm64)");
    expect(line).toContain("node=v20");
    expect(line).toContain("model=anthropic/claude");
    expect(line).toContain("default_model=anthropic/claude-opus-4-5");
    expect(line).toContain("channel=telegram");
    expect(line).toContain("capabilities=inlineButtons");
    expect(line).toContain("thinking=low");
  });

  it("describes sandboxed runtime and elevated when allowed", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      sandboxInfo: {
        enabled: true,
        workspaceDir: "/tmp/sandbox",
        containerWorkspaceDir: "/workspace",
        workspaceAccess: "ro",
        agentWorkspaceMount: "/agent",
        elevated: { allowed: true, defaultLevel: "on" },
      },
    });

    expect(prompt).toContain("Your working directory is: /workspace");
    expect(prompt).toContain(
      "For read/write/edit/apply_patch, file paths resolve against host workspace: /tmp/player-one. For bash/exec commands, use sandbox container paths under /workspace (or relative paths from that workdir), not host paths.",
    );
    expect(prompt).toContain("Sandbox container workdir: /workspace");
    expect(prompt).toContain(
      "Sandbox host mount source (file tools bridge only; not valid inside sandbox exec): /tmp/sandbox",
    );
    expect(prompt).toContain("You are running in a sandboxed runtime");
    expect(prompt).toContain("Sub-agents stay sandboxed");
    expect(prompt).toContain("User can toggle with /elevated on|off|ask|full.");
    expect(prompt).toContain("Current elevated level: on");
  });

  it("includes reaction guidance when provided", () => {
    const prompt = buildAgentSystemPrompt({
      workspaceDir: "/tmp/player-one",
      reactionGuidance: {
        level: "minimal",
        channel: "Telegram",
      },
    });

    expect(prompt).toContain("## Reactions");
    expect(prompt).toContain("Reactions are enabled for Telegram in MINIMAL mode.");
  });
});

describe("buildSubagentSystemPrompt", () => {
  it("uses a persistent team-chat brief for first contact", () => {
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:researcher:subagent:a2a-thread-1",
      task: "Inspect this",
      teamChat: {
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "researcher",
        toSessionKey: "agent:researcher:subagent:a2a-thread-1",
        deliveryMode: "wake",
        direction: "incoming",
      },
    });

    expect(prompt).toContain("# Team Chat Context");
    expect(prompt).toContain("message is from that agent, not from the operator");
    expect(prompt).toContain("Thread: thread-1");
    expect(prompt).toContain("Your session: agent:researcher:subagent:a2a-thread-1");
    expect(prompt).not.toContain("Requester session");
    expect(prompt).not.toContain("teammate");
    expect(prompt).not.toContain("NO_REPLY");
    expect(prompt).not.toContain("automatically reported");
  });

  it("routes job-worker completion only through the task lifecycle event", () => {
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:researcher:subagent:job-1-task-1",
      task: "Inspect this",
      teamChat: {
        threadId: "job:job-1:task:task-1",
        replyId: "reply-1",
        fromAgentId: "coordinator",
        fromSessionKey: "agent:coordinator:subagent:job-1",
        toAgentId: "researcher",
        toSessionKey: "agent:researcher:subagent:job-1-task-1",
        deliveryMode: "wake",
        direction: "incoming",
        jobId: "job-1",
        taskId: "task-1",
      },
    });

    expect(prompt).toContain("task_complete, task_fail or task_drop");
    expect(prompt).toContain("Do not send a separate teammate completion");
    expect(prompt).not.toContain('teammate({ action: "send"');
  });

  it("renders depth-1 orchestrator guidance, labels, and recovery notes", () => {
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:main:subagent:abc",
      task: "research task",
      childDepth: 1,
      maxSpawnDepth: 2,
    });

    expect(prompt).toContain("## Teammate Delegation");
    expect(prompt).toContain(
      'You CAN start a new specialist chat with `teammate({ action: "start", agentId, message })`.',
    );
    expect(prompt).toContain(
      "Do not put a callback or return session key in `message`; the gateway attaches your current sender route outside the text",
    );
    expect(prompt).toContain(
      "Returned sends are injected into this chat automatically. Do not scan or poll unless something looks wrong.",
    );
    expect(prompt).toContain("A coding harness (Claude Code, Codex and the others) is a harness agent");
    expect(prompt).toContain("Do not use `sessions_spawn` or `exec` (`1p ...`, a harness's CLI) to start a harness.");
    expect(prompt).not.toContain('runtime: "acp"');
    expect(prompt).toContain("Never wait for or infer an automatic completion reply");
    expect(prompt).toContain("spawned by the main agent");
    expect(prompt).toContain("reported to the main agent");
    expect(prompt).toContain("[truncated: output exceeded context limit]");
    expect(prompt).toContain("offset/limit");
    expect(prompt).toContain("instead of full-file `cat`");
  });

  it("omits harness guidance when ACP is disabled", () => {
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:main:subagent:abc",
      task: "research task",
      childDepth: 1,
      maxSpawnDepth: 2,
      acpEnabled: false,
    });

    expect(prompt).not.toContain("A coding harness (Claude Code, Codex and the others) is a harness agent");
    expect(prompt).toContain("You CAN start a new specialist chat");
    expect(prompt).not.toContain("sessions_spawn");
  });

  it("renders depth-2 leaf guidance with parent orchestrator labels", () => {
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:main:subagent:abc:subagent:def",
      task: "leaf task",
      childDepth: 2,
      maxSpawnDepth: 2,
    });

    expect(prompt).toContain("## Sub-Agent Spawning");
    expect(prompt).toContain("leaf worker");
    expect(prompt).toContain("CANNOT spawn further sub-agents");
    expect(prompt).toContain("spawned by the parent orchestrator");
    expect(prompt).toContain("reported to the parent orchestrator");
  });

  it("omits spawning guidance for depth-1 leaf agents", () => {
    const leafCases = [
      {
        name: "explicit maxSpawnDepth 1",
        input: {
          childSessionKey: "agent:main:subagent:abc",
          task: "research task",
          childDepth: 1,
          maxSpawnDepth: 1,
        },
        expectMainAgentLabel: false,
      },
    ] as const;

    for (const testCase of leafCases) {
      const prompt = buildSubagentSystemPrompt(testCase.input);
      expect(prompt, testCase.name).not.toContain("## Sub-Agent Spawning");
      expect(prompt, testCase.name).not.toContain("You CAN spawn");
      if (testCase.expectMainAgentLabel) {
        expect(prompt, testCase.name).toContain("spawned by the main agent");
      }
    }
  });

  it("includes teammate delegation guidance for a depth-1 child under the default spawn depth", () => {
    // DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH is 3, so a depth-1 child (1 < 3) is an
    // orchestrator that CAN spawn its own helpers, and it is spawned by main.
    const prompt = buildSubagentSystemPrompt({
      childSessionKey: "agent:main:subagent:abc",
      task: "basic task",
    });
    expect(prompt).toContain("## Teammate Delegation");
    expect(prompt).toContain("You CAN start a new specialist chat");
    expect(prompt).toContain("spawned by the main agent");
  });
});

describe("buildAgentSystemPrompt hideHostPaths", () => {
  const baseParams = () => ({
    workspaceDir: "/home/alice/my-workspace",
    skillsPrompt:
      "<available_skills><skill><name>deploy</name><location>/home/alice/.1p/skills/deploy/SKILL.md</location></skill>" +
      "<skill><name>local</name><location>/home/alice/my-workspace/skills/local/SKILL.md</location></skill></available_skills>",
    modelAliasLines: [
      "- fast: anthropic/claude-sonnet-4-5@work-acct",
      "- dated: anthropic/claude-sonnet-4-5@20250514",
      "- rawprofile: @work-acct",
    ],
    sandboxInfo: {
      enabled: true,
      workspaceDir: "/home/alice/my-workspace",
      containerWorkspaceDir: "/workspace",
      workspaceAccess: "rw" as const,
    },
    contextFiles: [
      { path: "/home/alice/my-workspace/SOUL.md", content: "Be kind." },
      { path: "/home/alice/outside/NOTES.md", content: "[MISSING] Expected at: /home/alice/outside/NOTES.md" },
    ],
    runtimeInfo: {
      agentId: "main",
      host: "workstation-01",
      repoRoot: "/home/alice/repos/app",
      os: "linux",
      arch: "x64",
      node: "v22.19.0",
      shell: "bash",
      model: "anthropic/claude-sonnet-4-5@work-acct",
      defaultModel: "openai/gpt-5@team-acct",
      channel: "telegram",
    },
  });

  it("keeps full host paths, runtime info, sandbox mount source, and alias profile suffixes on owner and Docker-sandboxed trusted turns", () => {
    const prompt = buildAgentSystemPrompt({ ...baseParams(), hideHostPaths: false });
    expect(prompt).toContain("/home/alice/my-workspace");
    expect(prompt).toContain("Sandbox host mount source");
    expect(prompt).toContain("<location>/home/alice/.1p/skills/deploy/SKILL.md</location>");
    expect(prompt).toContain("## /home/alice/my-workspace/SOUL.md");
    expect(prompt).toContain("[MISSING] Expected at: /home/alice/outside/NOTES.md");
    expect(prompt).toContain("anthropic/claude-sonnet-4-5@work-acct");
    expect(prompt).toContain("host=workstation-01");
    expect(prompt).toContain("repo=/home/alice/repos/app");
    expect(prompt).toContain("os=linux (x64)");
    expect(prompt).toContain("node=v22.19.0");
    expect(prompt).toContain("shell=bash");
    expect(prompt).toContain("default_model=openai/gpt-5@team-acct");
  });

  it("omits host paths, host runtime metadata, and alias profile suffixes when hideHostPaths is true", () => {
    const prompt = buildAgentSystemPrompt({ ...baseParams(), hideHostPaths: true });
    expect(prompt).not.toContain("/home/alice");
    expect(prompt).not.toContain("Sandbox host mount source");
    expect(prompt).not.toContain("workstation-01");
    expect(prompt).not.toContain("repo=");
    expect(prompt).not.toContain("os=linux");
    expect(prompt).not.toContain("node=v22");
    expect(prompt).not.toContain("shell=bash");
    expect(prompt).not.toContain("@work-acct");
    expect(prompt).not.toContain("@team-acct");
    expect(prompt).toContain("Your working directory is: /workspace");
    expect(prompt).toContain("<location>deploy/SKILL.md</location>");
    expect(prompt).toContain("<location>skills/local/SKILL.md</location>");
    expect(prompt).toContain("## SOUL.md");
    expect(prompt).toContain("## NOTES.md");
    expect(prompt).toContain("[MISSING] Expected at: NOTES.md");
    expect(prompt).toContain("- fast: anthropic/claude-sonnet-4-5");
    expect(prompt).toContain("- dated: anthropic/claude-sonnet-4-5@20250514");
    expect(prompt).not.toContain("- rawprofile:");
    expect(prompt).toContain("model=anthropic/claude-sonnet-4-5");
    expect(prompt).toContain("default_model=openai/gpt-5");
  });
});
