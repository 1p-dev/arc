import { describe, expect, it } from "vitest";
import {
  buildProgressEntries,
  contextSearchHint,
  isAnswerStreaming,
  latestReasoningLine,
  progressLogEntries,
  splitProgressNotes,
  toolEntryLabel,
} from "./progress-entries";
import { friendlyToolName, humaniseName } from "./tool-names";

describe("splitProgressNotes", () => {
  it("leaves text without the marker untouched", () => {
    expect(splitProgressNotes("Plain answer.\n\nSecond paragraph.")).toEqual({
      text: "Plain answer.\n\nSecond paragraph.",
      notes: [],
      trailingNote: null,
    });
  });

  it("lifts complete note lines out of the prose in order", () => {
    const split = splitProgressNotes(
      "[*] Checking your calendar\nHere is what I found.\n[*] Comparing flights\n\nThe cheapest is Tuesday.\n",
    );
    expect(split.notes).toEqual(["Checking your calendar", "Comparing flights"]);
    expect(split.text).toBe("Here is what I found.\n\nThe cheapest is Tuesday.");
    expect(split.trailingNote).toBeNull();
  });

  it("reports a note on the last line separately, because it may still be arriving", () => {
    const split = splitProgressNotes("[*] Done.\n[*] Finding places to st");
    expect(split.notes).toEqual(["Done."]);
    expect(split.trailingNote).toBe("Finding places to st");
    expect(split.text).toBe("");
  });

  it("treats a bare marker on the last line as an empty trailing note", () => {
    expect(splitProgressNotes("[*]").trailingNote).toBe("");
    expect(splitProgressNotes("[*] ").trailingNote).toBe("");
  });

  it("treats the marker's first characters, still streaming, as a note and never prose", () => {
    expect(splitProgressNotes("[")).toEqual({ text: "", notes: [], trailingNote: "" });
    expect(splitProgressNotes("[*")).toEqual({ text: "", notes: [], trailingNote: "" });
    expect(splitProgressNotes("Done.\n[*")).toEqual({ text: "Done.", notes: [], trailingNote: "" });
    // A bracket with more after it is ordinary text.
    expect(splitProgressNotes("[link](x)").text).toBe("[link](x)");
  });

  it("does not create triple blank lines where a note was removed", () => {
    const split = splitProgressNotes("First.\n\n[*] step\n\nSecond.");
    expect(split.text).toBe("First.\n\nSecond.");
  });
});

describe("buildProgressEntries", () => {
  it("orders notes, tools and reasoning as the transcript has them", () => {
    const entries = buildProgressEntries(
      [
        { type: "reasoning", text: "The user wants a trip plan. I should check dates first." },
        { type: "text", text: "[*] Checking your calendar\n" },
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "read",
          args: { path: "/calendar/october.ics" },
          result: "ok",
        },
        { type: "text", text: "You are free those dates." },
      ],
      { isRunning: false },
    );
    expect(entries.map((entry) => [entry.kind, entry.label, entry.status])).toEqual([
      ["thinking", "I should check dates first.", "done"],
      ["note", "Checking your calendar", "done"],
      ["tool", "Reading file · october.ics", "done"],
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["thinking:0", "note:0", "tool:call-1"]);
  });

  it("marks a running tool and adds nothing transient while it runs", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "call-2", toolName: "web_search", args: { query: "flights Tokyo" } }],
      { isRunning: true },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "tool", status: "running", label: "Searching the web · flights Tokyo" });
  });

  it("says Thinking while a running message has nothing else to show", () => {
    const entries = buildProgressEntries([], { isRunning: true });
    expect(entries).toEqual([
      { id: "tail:thinking", kind: "thinking", label: "Thinking", status: "running", transient: true },
    ]);
    expect(progressLogEntries(entries)).toEqual([]);
  });

  it("says Thinking after a tool completes while the run continues", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "call-3", toolName: "read", args: { path: "a.md" }, result: "" }],
      { isRunning: true },
    );
    expect(entries.map((entry) => entry.label)).toEqual(["Reading file · a.md", "Thinking"]);
    expect(entries[0].status).toBe("done");
  });

  it("says Writing as soon as any prose streams after the steps", () => {
    const entries = buildProgressEntries(
      [
        { type: "tool-call", toolCallId: "call-4", toolName: "read", args: {}, result: "x" },
        { type: "text", text: "Here is the plan" },
      ],
      { isRunning: true },
    );
    expect(entries[entries.length - 1]).toMatchObject({ id: "tail:writing", label: "Writing", transient: true });
    expect(isAnswerStreaming(entries)).toBe(true);
    // A sentence of narration without the marker is prose too: it is the
    // model that is taught the marker, not the UI that guesses.
    const unmarked = buildProgressEntries(
      [
        { type: "tool-call", toolCallId: "call-4", toolName: "read", args: {}, result: "x" },
        { type: "text", text: "Repeating the text–tool–text test again." },
      ],
      { isRunning: true },
    );
    expect(isAnswerStreaming(unmarked)).toBe(true);
  });

  it("does not count a partial note, a running tool or the Thinking tail as the answer", () => {
    expect(isAnswerStreaming(buildProgressEntries([{ type: "text", text: "[*] Comparing fli" }], { isRunning: true }))).toBe(false);
    expect(isAnswerStreaming(buildProgressEntries([{ type: "tool-call", toolCallId: "t", toolName: "read" }], { isRunning: true }))).toBe(false);
    expect(isAnswerStreaming(buildProgressEntries([], { isRunning: true }))).toBe(false);
    expect(isAnswerStreaming(buildProgressEntries([{ type: "text", text: "Done." }], { isRunning: false }))).toBe(false);
  });

  it("keeps a trailing note as a partial running entry while streaming", () => {
    const entries = buildProgressEntries(
      [{ type: "text", text: "[*] Comparing fli" }],
      { isRunning: true },
    );
    expect(entries).toEqual([
      { id: "note:0", kind: "note", label: "Comparing fli", status: "running", partial: true },
    ]);
  });

  it("says Thinking, not an empty step, while a note's marker has no words yet", () => {
    for (const text of ["[", "[*", "[*]", "[*] "]) {
      const entries = buildProgressEntries([{ type: "text", text }], { isRunning: true });
      expect(entries.map((entry) => entry.label)).toEqual(["Thinking"]);
    }
  });

  it("keeps the same note id as the partial line completes", () => {
    const before = buildProgressEntries([{ type: "text", text: "[*] Comparing fli" }], { isRunning: true });
    const after = buildProgressEntries(
      [{ type: "text", text: "[*] Comparing flights\n" }, { type: "tool-call", toolCallId: "c", toolName: "web_search" }],
      { isRunning: true },
    );
    expect(after[0].id).toBe(before[0].id);
    expect(after[0]).toMatchObject({ label: "Comparing flights", status: "done" });
    expect(after[0].partial).toBeFalsy();
  });

  it("settles a trailing note once the run is over, and drops an empty marker", () => {
    expect(buildProgressEntries([{ type: "text", text: "[*] Last step" }], { isRunning: false })).toEqual([
      { id: "note:0", kind: "note", label: "Last step", status: "done", partial: false },
    ]);
    expect(buildProgressEntries([{ type: "text", text: "[*]" }], { isRunning: false })).toEqual([]);
  });

  it("marks a failed tool and treats an empty result as complete", () => {
    const entries = buildProgressEntries(
      [
        { type: "tool-call", toolCallId: "f", toolName: "exec", args: { command: "npm test" }, isError: true, result: "boom" },
        { type: "tool-call", toolCallId: "e", toolName: "exec", args: { command: "true" }, result: "" },
      ],
      { isRunning: true },
    );
    expect(entries.map((entry) => entry.status)).toEqual(["failed", "done", "running"]);
  });

  it("numbers a step that reads the same as an earlier one", () => {
    const image = (id: string) => ({ type: "tool-call", toolCallId: id, toolName: "image_generate", args: {}, result: "ok" });
    const entries = buildProgressEntries(
      [image("i1"), { type: "text", text: "[*] Checking\n" }, image("i2"), image("i3"), { type: "text", text: "[*] Checking\n" }],
      { isRunning: false },
    );
    expect(entries.map((entry) => entry.label)).toEqual([
      "Generating image",
      "Checking",
      "Generating image (#2)",
      "Generating image (#3)",
      "Checking (#2)",
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["tool:i1", "note:0", "tool:i2", "tool:i3", "note:1"]);
  });

  it("leaves user prompts and todo cards to the message body", () => {
    const entries = buildProgressEntries(
      [
        { type: "tool-call", toolCallId: "p", toolName: "user_prompt", args: {} },
        { type: "tool-call", toolCallId: "t", toolName: "todo", args: {}, result: {} },
      ],
      { isRunning: false },
    );
    expect(entries).toEqual([]);
  });

  it("expands a skills_load into one step per skill, detail on the last", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "s1", toolName: "skills_load", args: { names: ["player-one-workspaces", "nano-loop", "writing-style"] } }],
      { isRunning: true },
    );
    expect(entries.map((entry) => entry.label)).toEqual([
      "Using skill · Player One workspaces",
      "Using skill · Nano loop",
      "Using skill · Writing style",
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["tool:s1:0", "tool:s1:1", "tool:s1:2"]);
    expect(entries.every((entry) => entry.status === "running" && entry.expandedFrom === "tool:s1")).toBe(true);
    expect(entries.slice(0, 2).every((entry) => entry.tool === undefined)).toBe(true);
    expect(entries[2].tool?.toolName).toBe("skills_load");
  });

  it("keeps a single-item list as one step with the item in the label", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "t1", toolName: "tools_load", args: { toolsets: ["job-admin"] }, result: "" }],
      { isRunning: false },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: "tool:t1", label: "Grabbing tool · Job admin", status: "done" });
    expect(entries[0].tool?.toolName).toBe("tools_load");
  });

  it("drops the duplicate Loaded tool step when tools_load succeeds, for single tools, multiple tools and toolsets", () => {
    const single = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tl-1",
        toolName: "tools_load",
        args: { tools: ["job_create"] },
        result: { status: "ok", loaded: ["job_create"], toolsets: [] },
      }],
      { isRunning: false },
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({
      id: "tool:tl-1",
      label: "Grabbing tool · Create job",
      verb: "Grabbing tool",
      hint: { text: "Create job", kind: "tool" },
      status: "done",
    });
    expect(single[0].tool?.toolName).toBe("tools_load");

    const multi = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tl-2",
        toolName: "tools_load",
        args: { tools: ["job_create", "job_list"] },
        result: { status: "ok", loaded: ["job_create", "job_list"], toolsets: [] },
      }],
      { isRunning: false },
    );
    expect(multi.map((entry) => entry.label)).toEqual([
      "Grabbing tool · Create job",
      "Grabbing tool · List jobs",
    ]);
    expect(multi[0].tool).toBeUndefined();
    expect(multi[1].tool?.toolName).toBe("tools_load");

    const toolset = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tl-3",
        toolName: "tools_load",
        args: { toolsets: ["job-admin"] },
        result: { status: "ok", loaded: ["job_create", "job_list"], toolsets: ["job-admin"] },
      }],
      { isRunning: false },
    );
    expect(toolset).toHaveLength(1);
    expect(toolset[0]).toMatchObject({ id: "tool:tl-3", label: "Grabbing tool · Job admin", status: "done" });
  });

  it("still shows a failed or refused tools_load step", () => {
    const failed = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tl-fail",
        toolName: "tools_load",
        args: { tools: ["oc_cron"] },
        result: { status: "error", error: "owner_only", message: "Owner-only" },
        isError: true,
      }],
      { isRunning: false },
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      id: "tool:tl-fail",
      label: "Grabbing tool · Manage cron",
      status: "failed",
    });

    const refused = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tl-refused",
        toolName: "tools_load",
        args: { tools: ["oc_cron"] },
        result: { status: "error", error: "owner_only", message: "Owner-only" },
        isError: false,
      }],
      { isRunning: false },
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      id: "tool:tl-refused",
      label: "Grabbing tool · Manage cron",
      status: "failed",
    });
    expect(refused[0].tool?.result).toEqual({ status: "error", error: "owner_only", message: "Owner-only" });
  });

  it("flags a CLI console tool so the log does not repeat its panel", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "c", toolName: "cli_mirror", args: { command: "codex exec ..." }, result: "" }],
      { isRunning: false },
    );
    expect(entries[0].tool?.inlineDetail).toBe(true);
    expect(entries[0].label).toBe("Running CLI · codex exec ...");
  });

  it("keeps an exec call in the log, whatever command it runs", () => {
    const entries = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "e", toolName: "exec", args: { command: "codex exec --model x ..." }, result: "" }],
      { isRunning: false },
    );
    expect(entries[0].tool?.inlineDetail).toBe(false);
  });
});

describe("labels", () => {
  it("puts the one useful argument beside the verb", () => {
    expect(toolEntryLabel("skills_load", { names: ["my_custom_skill"] })).toBe("Using skill · My custom skill");
    expect(toolEntryLabel("exec", { command: "pnpm build\n&& echo done" })).toBe("Running command · pnpm build");
    expect(toolEntryLabel("web_fetch", { url: "https://www.example.com/a/" })).toBe("Fetching page · example.com/a");
    expect(toolEntryLabel("oc_sessions_history", { limit: 5 })).toBe("Reading session history");
    // An ACP harness step reads by its title, or its kind, never with the internal "harness" prefix.
    expect(toolEntryLabel("harness_read", { title: "Read src/app.ts", kind: "read" })).toBe("Read src/app.ts");
    expect(toolEntryLabel("harness_edit", {})).toBe("Edit");
    expect(toolEntryLabel("harness_tool", undefined)).toBe("Tool call");
    expect(toolEntryLabel("workspace_edit_file", { path: "/data/notes/todo.md" })).toBe("Editing file · todo.md");
    expect(toolEntryLabel("tools_load", { tools: ["job_create"] })).toBe("Grabbing tool · Create job");
    expect(toolEntryLabel("tools_load", { tools: ["oc_browser"] })).toBe("Grabbing tool · Browser");
    // Most save_memory calls read the memory guide rather than write, so the line says using (operator, 2026-10-08).
    expect(toolEntryLabel("save_memory", {})).toBe("Using memory");
    expect(friendlyToolName("save_memory")).toBe("Use Memory");
  });

  it("cleans an identifier into words, for skills people made themselves", () => {
    expect(humaniseName("player-one-workspaces")).toBe("Player One workspaces");
    expect(humaniseName("my_custom_skill")).toBe("My custom skill");
    expect(humaniseName("Deal-Desk_v2")).toBe("Deal Desk v2");
    expect(humaniseName("notes.md")).toBe("Notes");
  });

  it("reads an unknown tool name as plain words, never Title Case", () => {
    expect(toolEntryLabel("workspace_cloud_mkdir", {})).toBe("Workspace cloud mkdir");
    expect(toolEntryLabel("oc_flush_model_caches", {})).toBe("Flush model caches");
  });

  it("names a context search by its brief, else its query or keywords, and marks a raw one", () => {
    expect(toolEntryLabel("context_search", { brief: "Setting up Telegram voice notes", query: "telegram voice" })).toBe(
      "Searching memory · Setting up Telegram voice notes",
    );
    expect(contextSearchHint({ query: "telegram voice", keywords: "telegram" })).toBe("telegram voice");
    expect(contextSearchHint({ keywords: "telegram" })).toBe("telegram");
    expect(contextSearchHint({ brief: "   ", keywords: "telegram" })).toBe("telegram");
    expect(contextSearchHint({ keywords: "blog writer", raw: true, verbose: true })).toBe("blog writer (raw)");
    expect(contextSearchHint({ raw: true })).toBe("");
    const long = contextSearchHint({ brief: "b".repeat(300), query: "q", raw: true });
    expect(long.length).toBe(80);
    expect(long.endsWith("… (raw)")).toBe(true);
    expect(contextSearchHint({ brief: "line one\n\nline two" })).toBe("line one line two");
  });

  describe("leaves keys as they are in the thing a step names, only shortened to its row", () => {
    const key = ["ghp", "a1B2c3D4e5F6".repeat(3)].join("_");
    const long = "x ".repeat(30);
    const row = (text: string) => `${text.slice(0, 79)}…`;

    it.each([
      ["a command", "exec", { command: `deploy ${key} now` }, `Running command · deploy ${key} now`],
      ["a command longer than the row", "exec", { command: `deploy ${long}${key}` }, `Running command · ${row(`deploy ${long}${key}`)}`],
      ["a flag's value in a device's command", "nodes", { action: "run", command: ["deploy", "--token", "sample-value-1"] }, "--token sample-value-1"],
      ["a search", "web_search", { query: `${long}${key}` }, `Searching the web · ${row(`${long}${key}`)}`],
      ["a memory search", "context_search", { brief: `${long}${key}` }, `Searching memory · ${row(`${long}${key}`)}`],
      ["a page", "web_fetch", { url: `https://example.com/${key}` }, `Fetching page · example.com/${key}`],
      ["a file", "read", { path: `/srv/sample/${key}` }, `Reading file · ${key}`],
    ])("%s", (_what, tool, args, shown) => {
      expect(toolEntryLabel(tool, args)).toContain(shown);
    });

    // A thought is one plain line: its markdown marks go, `_` among them.
    const plainKey = "a1B2c3D4e5F6".repeat(3);
    it.each([
      ["a thought", `I'll use ${plainKey} next`, `I'll use ${plainKey} next`],
      ["a thought with the key in bold", `Use **${plainKey}** here`, `Use ${plainKey} here`],
      ["a thought longer than the line", `${"x ".repeat(60)}${plainKey}`, `${"x ".repeat(60)}${plainKey.slice(0, 19)}…`],
    ])("%s", (_what, text, shown) => {
      expect(latestReasoningLine(text)).toBe(shown);
    });

    it("a thought with a key over several lines", () => {
      const kind = ["PRIVATE", "KEY"].join(" ");
      const block = [`-----BEGIN ${kind}-----`, "aB3dE5gH7".repeat(7), "cD4fG6hJ8".repeat(7), `-----END ${kind}-----`].join("\n");
      expect(latestReasoningLine(`This is the one:\n${block}`)).toBe(`-----END ${kind}-----`);
    });

    it("the agent's own notes, finished and arriving, with every other word kept", () => {
      const labels = buildProgressEntries(
        [{ type: "text", text: `[*] Checking the shop's **opening hours**\n[*] Trying ${key} first\n[*] Now with ${key}` }],
        { isRunning: true },
      ).map((entry) => entry.label);
      expect(labels.slice(0, 3)).toEqual(["Checking the shop's **opening hours**", `Trying ${key} first`, `Now with ${key}`]);
    });

    it("and leaves the call itself as it was", () => {
      const args = { command: `deploy ${key} now` };
      const [entry] = buildProgressEntries([{ type: "tool-call", toolCallId: "t1", toolName: "exec", args, result: "ok" }], { isRunning: false });
      expect(entry.hint?.text).toBe(`deploy ${key} now`);
      expect(entry.tool?.args).toEqual(args);
    });
  });

  it("clips a long hint to one line", () => {
    const label = toolEntryLabel("web_search", { query: "x".repeat(200) });
    expect(label.length).toBeLessThanOrEqual(100);
    expect(label.endsWith("…")).toBe(true);
  });

  it("takes the latest sentence of a reasoning stream as one plain line", () => {
    expect(latestReasoningLine("**Plan**\n\nFirst I read the file. Then I check the dates")).toBe(
      "Then I check the dates",
    );
    expect(latestReasoningLine("")).toBe("");
    expect(latestReasoningLine("A thought.\n\n---\n**\n")).toBe("---");
    expect(latestReasoningLine("One thought.")).toBe("One thought.");
  });
});

describe("a gateway interruption", () => {
  const runningTool = {
    type: "tool-call" as const,
    toolCallId: "tool-1",
    toolName: "context_search",
    args: { query: "status" },
  };

  it("says Gateway interrupted over whatever the run was showing", () => {
    const entries = buildProgressEntries([runningTool], { isRunning: true, interrupted: true });
    expect(entries.map((entry) => entry.id)).toEqual(["tool:tool-1", "tail:interrupted"]);
    expect(entries[entries.length - 1]).toMatchObject({
      label: "Gateway interrupted",
      status: "failed",
      transient: true,
    });
  });

  it("reopens the line when the answer was streaming, and closes it again once the connection is back", () => {
    const parts = [
      { ...runningTool, result: { ok: true } },
      { type: "text" as const, text: "Here is the answer, already on its way." },
    ];
    const interrupted = buildProgressEntries(parts, { isRunning: true, interrupted: true });
    expect(isAnswerStreaming(interrupted)).toBe(false);
    expect(interrupted[interrupted.length - 1]?.id).toBe("tail:interrupted");
    const restored = buildProgressEntries(parts, { isRunning: true, interrupted: false });
    expect(isAnswerStreaming(restored)).toBe(true);
  });

  it("is nothing once the run is over", () => {
    const entries = buildProgressEntries([{ ...runningTool, result: { ok: true } }], {
      isRunning: false,
      interrupted: true,
    });
    expect(entries.map((entry) => entry.id)).toEqual(["tool:tool-1"]);
  });
});

describe("a finished answer under a run that goes on", () => {
  const doneTool = {
    type: "tool-call" as const,
    toolCallId: "tool-1",
    toolName: "context_search",
    args: { query: "status" },
    result: { ok: true },
  };
  const answer = { type: "text" as const, text: "Triage complete on 20 of 49 unread." };

  it("says In progress once the answer's text is all durable and the run has not ended", () => {
    const entries = buildProgressEntries([doneTool, answer], { isRunning: true, answerComplete: true });
    expect(entries[entries.length - 1]).toMatchObject({
      id: "tail:in-progress",
      label: "In progress",
      transient: true,
    });
    expect(isAnswerStreaming(entries)).toBe(false);
  });

  it("still says Writing while the text is the live overlay's", () => {
    const entries = buildProgressEntries([doneTool, answer], { isRunning: true, answerComplete: false });
    expect(entries[entries.length - 1]?.id).toBe("tail:writing");
    expect(isAnswerStreaming(entries)).toBe(true);
  });

  it("is nothing once the run is over, and gives way to a running tool", () => {
    expect(buildProgressEntries([doneTool, answer], { isRunning: false, answerComplete: true }).map((e) => e.id)).toEqual([
      "tool:tool-1",
    ]);
    const running = { ...doneTool, toolCallId: "tool-2", result: undefined };
    const entries = buildProgressEntries([answer, running], { isRunning: true, answerComplete: true });
    expect(entries[entries.length - 1]?.id).toBe("tool:tool-2");
  });
});

describe("the thing a step names, typed", () => {
  it("types a file, a query, a skill and a loaded tool, and keeps the verb apart", () => {
    const [file] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "t1", toolName: "workspace_read_file", args: { path: "docs/notes.md" }, result: "x" }],
      { isRunning: false },
    );
    expect(file).toMatchObject({ label: "Reading file · notes.md", verb: "Reading file", hint: { text: "notes.md", kind: "file" } });
    const [query] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "t2", toolName: "context_search", args: { query: "status" }, result: "x" }],
      { isRunning: false },
    );
    expect(query?.hint).toEqual({ text: "status", kind: "query" });
    const skills = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "t3", toolName: "skills_load", args: { names: ["writing-style", "dev-docs"] }, result: "x" }],
      { isRunning: false },
    );
    expect(skills.map((entry) => entry.hint)).toEqual([
      { text: "Writing style", kind: "skill" },
      { text: "Dev docs", kind: "skill" },
    ]);
    expect(skills[0]?.verb).toBe("Using skill");
  });

  it("keeps the hint whole when a repeat is numbered", () => {
    const entries = buildProgressEntries(
      [
        { type: "tool-call", toolCallId: "t1", toolName: "context_search", args: { query: "status" }, result: "x" },
        { type: "tool-call", toolCallId: "t2", toolName: "context_search", args: { query: "status" }, result: "x" },
      ],
      { isRunning: false },
    );
    expect(entries[1]).toMatchObject({ label: "Searching memory · status (#2)", hint: { text: "status", kind: "query" } });
  });

  it("names nothing for a tool without a thing to name", () => {
    const [entry] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "t1", toolName: "image_generate", args: { prompt: "a cat" }, result: "x" }],
      { isRunning: false },
    );
    expect(entry?.hint).toBeUndefined();
    expect(entry?.verb).toBeUndefined();
  });
});

describe("the nodes tool", () => {
  it("names the action in the verb, with the command a run ran", () => {
    const [run] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "n1", toolName: "nodes", args: { action: "run", node: "WORKSTATION-1", command: ["pwsh", "-Command", "Get-Date"] }, result: "x" }],
      { isRunning: false },
    );
    expect(run).toMatchObject({ label: "Running command · pwsh -Command Get-Date", verb: "Running command", hint: { text: "pwsh -Command Get-Date", kind: "action" } });
    const [snap] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "n2", toolName: "oc_nodes", args: { action: "camera_snap", node: "phone" }, result: "x" }],
      { isRunning: false },
    );
    expect(snap).toMatchObject({ label: "Taking photo" });
    expect(snap?.hint).toBeUndefined();
  });

  it("names the vault's action and the item it concerns the same way", () => {
    const [read] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "v1", toolName: "oc_vault", args: { action: "read", name: "OPENAI_API_KEY" }, result: "x" }],
      { isRunning: false },
    );
    expect(read).toMatchObject({ label: "Reading a secret · OPENAI_API_KEY", hint: { text: "OPENAI_API_KEY", kind: "action" } });
    const [search] = buildProgressEntries(
      [{ type: "tool-call", toolCallId: "v2", toolName: "oc_vault", args: { action: "access_request", query: "brevo" }, result: "x" }],
      { isRunning: false },
    );
    expect(search).toMatchObject({ label: "Requesting access · brevo", hint: { text: "brevo", kind: "action" } });
  });

  it("keeps the action as words for an action with no verb of its own", () => {
    expect(toolEntryLabel("oc_vault", { action: "rotate_everything", name: "X" })).toBe("Using the vault · rotate everything: X");
    expect(toolEntryLabel("nodes", { action: "teleport", node: "phone" })).toBe("Using a device · teleport");
  });
});

describe("models: the step says what the call did", () => {
  it("reads a switch as a switch, with the model it names", () => {
    expect(toolEntryLabel("models", { action: "switch", model: "openai/gpt-6-astra", thinkingLevel: "high" })).toBe(
      "Switching model · openai/gpt-6-astra (high)",
    );
  });

  it("reads a thinking-only switch as an effort change", () => {
    expect(toolEntryLabel("models", { action: "switch", thinkingLevel: "high" })).toBe("Changing effort · effort high");
  });

  it("keeps the listing as a check", () => {
    expect(toolEntryLabel("models", { action: "list", provider: "openai" })).toBe("Checking models");
    expect(toolEntryLabel("models", {})).toBe("Checking models");
  });
});

describe("tools that take an action: the step names the action", () => {
  it("gives each listed action its own verb", () => {
    expect(toolEntryLabel("cron", { action: "remove", jobId: "j1" })).toBe("Removing scheduled job");
    expect(toolEntryLabel("oc_cron", { action: "list" })).toBe("Listing scheduled jobs");
    expect(toolEntryLabel("timer", { action: "cancel", timer_id: "t1" })).toBe("Cancelling timer");
    expect(toolEntryLabel("process", { action: "kill", sessionId: "s1" })).toBe("Stopping process");
    expect(toolEntryLabel("panels", { action: "close", id: "tab-1" })).toBe("Closing tab");
    expect(toolEntryLabel("oc_message", { action: "react", emoji: "+1" })).toBe("Reacting");
    expect(toolEntryLabel("gateway", { action: "config.patch" })).toBe("Changing settings");
    expect(toolEntryLabel("oc_vault_manage", { action: "audit" })).toBe("Reading the audit log");
  });

  it("keeps the browser's page beside the action's verb", () => {
    expect(toolEntryLabel("browser", { action: "navigate", url: "https://www.example.com/a" })).toBe("Opening page · example.com/a");
    expect(toolEntryLabel("browser", { action: "screenshot" })).toBe("Taking screenshot");
  });

  it("falls back to the tool's own verb for an action not worth its own", () => {
    expect(toolEntryLabel("cron", { action: "add", job: {} })).toBe("Scheduling");
    expect(toolEntryLabel("oc_message", { action: "send", message: "hi" })).toBe("Sending message");
    expect(toolEntryLabel("timer", { system_message: "ping" })).toBe("Setting a timer");
    expect(toolEntryLabel("browser", { action: "act", kind: "click" })).toBe("Using the page");
  });

  it("falls back to the table's default where the tool has no other verb", () => {
    expect(toolEntryLabel("teammate", { action: "send", message: "hi" })).toBe("Messaging teammate");
    expect(toolEntryLabel("teammate", {})).toBe("Talking to a teammate");
    expect(toolEntryLabel("providers", { action: "list" })).toBe("Checking providers");
    expect(toolEntryLabel("providers", { action: "connect", provider: "xai" })).toBe("Connecting provider");
    expect(toolEntryLabel("providers", { action: "use_reset", resetId: "r1" })).toBe("Asking to use a limit reset");
  });

  it("says a use switch turned on waits for the operator's card, and names turning one off", () => {
    for (const action of ["account_use", "agent_use"]) {
      expect(toolEntryLabel("providers", { action, profileId: "anthropic:default", allowed: true })).toBe(
        "Waiting for your answer on the card",
      );
      expect(toolEntryLabel("oc_providers", { action, profileId: "anthropic:default", allowed: false })).toBe(
        "Turning an account off",
      );
      expect(toolEntryLabel("providers", { action, profileId: "anthropic:default" })).toBe("Checking providers");
    }
  });

  it("does not read an inherited property as an action", () => {
    expect(toolEntryLabel("cron", { action: "toString" })).toBe("Scheduling");
  });
});

describe("an Inbox entry's reply waiting its turn (waitingLabel)", () => {
  // The shapes a chat's running reply takes, each with the entries main gives it (the tests above pin each one).
  const chatShapes: Array<{ name: string; parts: Parameters<typeof buildProgressEntries>[0]; options: { isRunning: boolean; interrupted?: boolean; answerComplete?: boolean } }> = [
    { name: "empty, running", parts: [], options: { isRunning: true } },
    { name: "a tool running", parts: [{ type: "tool-call", toolCallId: "c1", toolName: "web_search", args: { query: "flights" } }], options: { isRunning: true } },
    { name: "a tool done, run going on", parts: [{ type: "tool-call", toolCallId: "c2", toolName: "read", args: { path: "a.md" }, result: "" }], options: { isRunning: true } },
    { name: "prose streaming", parts: [{ type: "text", text: "Here is the plan" }], options: { isRunning: true } },
    { name: "prose durable, run going on", parts: [{ type: "text", text: "Here is the plan." }], options: { isRunning: true, answerComplete: true } },
    { name: "interrupted", parts: [], options: { isRunning: true, interrupted: true } },
    { name: "done", parts: [{ type: "text", text: "Done." }], options: { isRunning: false } },
  ];

  it("leaves a chat's line exactly as it was: no label and a null label give the same entries", () => {
    for (const shape of chatShapes) {
      const before = buildProgressEntries(shape.parts, shape.options);
      expect(buildProgressEntries(shape.parts, { ...shape.options, waitingLabel: null }), shape.name).toEqual(before);
    }
    expect(buildProgressEntries([], { isRunning: true })).toEqual([
      { id: "tail:thinking", kind: "thinking", label: "Thinking", status: "running", transient: true },
    ]);
  });

  it("says the waiting words while the reply has nothing else to show, and nothing in the log", () => {
    const entries = buildProgressEntries([], { isRunning: true, waitingLabel: "Waiting its turn" });
    expect(entries).toEqual([
      { id: "tail:waiting", kind: "thinking", label: "Waiting its turn", status: "running", transient: true },
    ]);
    expect(progressLogEntries(entries)).toEqual([]);
    expect(isAnswerStreaming(entries)).toBe(false);
  });

  it("never covers a step, the answer streaming, a gateway interruption or a finished reply", () => {
    const label = { waitingLabel: "Waiting its turn" };
    expect(buildProgressEntries(chatShapes[1].parts, { isRunning: true, ...label }).map((e) => e.label)).toEqual(["Searching the web · flights"]);
    expect(buildProgressEntries(chatShapes[2].parts, { isRunning: true, ...label }).map((e) => e.label)).toEqual(["Reading file · a.md", "Thinking"]);
    expect(isAnswerStreaming(buildProgressEntries(chatShapes[3].parts, { isRunning: true, ...label }))).toBe(true);
    expect(buildProgressEntries([], { isRunning: true, interrupted: true, ...label }).map((e) => e.id)).toEqual(["tail:interrupted"]);
    expect(buildProgressEntries(chatShapes[6].parts, { isRunning: false, ...label })).toEqual(buildProgressEntries(chatShapes[6].parts, { isRunning: false }));
  });
});

describe("tool refusal and confirm-required reasons", () => {
  it("extracts confirm_required reason without model retry tail or token", () => {
    const entries = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "w-confirm",
        toolName: "workspace_write_file",
        args: { path: "release-checklist.md" },
        result: JSON.stringify({
          status: "error",
          error: "confirm_required",
          message:
            "'Launch docs' belongs to project Arc; this chat is in project Player One. If you mean to reach it, send the same workspace_write_file call again with confirm: \"confirm-sample-token-1\" and reason: one line on why. The token works once, for this exact call, for the next 2 minutes.",
        }),
        isError: true,
      }],
      { isRunning: false },
    );
    expect(entries[0]).toMatchObject({
      status: "failed",
      refusal: {
        kind: "confirm_required",
        reason: "'Launch docs' belongs to project Arc; this chat is in project Player One.",
      },
    });
  });

  it("extracts refused tool reasons and strips leading snake_case code prefixes", () => {
    const entries = buildProgressEntries(
      [
        {
          type: "tool-call",
          toolCallId: "w-private",
          toolName: "workspace_write_file",
          args: { path: "team-notes.md" },
          result: JSON.stringify({
            status: "error",
            error: "workspace_owned_by_another_agent",
            message: "workspace_owned_by_another_agent: 'Team notes' is another agent's private workspace.",
          }),
          isError: true,
        },
        {
          type: "tool-call",
          toolCallId: "tl-owner",
          toolName: "tools_load",
          args: { tools: ["oc_cron"] },
          result: JSON.stringify({
            status: "error",
            error: "owner_only",
            message: "Only your own chats can load Manage cron.",
          }),
          isError: false,
        },
      ],
      { isRunning: false },
    );
    expect(entries[0].refusal).toEqual({
      kind: "refused",
      reason: "'Team notes' is another agent's private workspace.",
    });
    expect(entries[1].refusal).toEqual({
      kind: "refused",
      reason: "Only your own chats can load Manage cron.",
    });
  });

  it("leaves plain failed calls without a refusal and never parses successful read output as a refusal", () => {
    const entries = buildProgressEntries(
      [
        {
          type: "tool-call",
          toolCallId: "exec-fail",
          toolName: "exec",
          args: { command: "false" },
          result: "exit code 1",
          isError: true,
        },
        {
          type: "tool-call",
          toolCallId: "read-json",
          toolName: "read",
          args: { path: "sample.json" },
          result: JSON.stringify({
            status: "error",
            error: "confirm_required",
            message: "Sensitive file body that looks like a refusal.",
          }),
          isError: false,
        },
      ],
      { isRunning: false },
    );
    expect(entries[0].status).toBe("failed");
    expect(entries[0].refusal).toBeUndefined();
    expect(entries[1].status).toBe("done");
    expect(entries[1].refusal).toBeUndefined();
  });

  describe("a command held for confirmation", () => {
    const command = "rm -rf build";
    const reason = "This is a recursive forced delete, so it did not run and nobody was asked.";
    const held = [
      `${reason} Check the facts below, then confirm it yourself or change the command.`,
      JSON.stringify(
        {
          status: "confirm-required",
          class: "recursive-force-delete",
          classLabel: "recursive forced delete",
          command,
          cwd: "/srv/sample",
          targets: [],
          confirm: { token: "confirm-sample", expiresInSeconds: 120 },
        },
        null,
        2,
      ),
    ].join("\n");
    const row = (args: Record<string, unknown>, result: unknown) =>
      buildProgressEntries(
        [{ type: "tool-call", toolCallId: "held", toolName: "exec", args, result, isError: false }],
        { isRunning: false },
      )[0];

    it.each([
      ["from history", held],
      ["while the reply runs", JSON.stringify({ content: [{ type: "text", text: held }], details: {} })],
    ])("needs confirmation, with the reason and without the token or the facts, %s", (_when, result) => {
      const entry = row({ command, confirm: "confirm-earlier" }, result);
      expect(entry.status).toBe("failed");
      expect(entry.refusal).toEqual({ kind: "confirm_required", reason });
      expect(JSON.stringify(entry)).not.toContain("confirm-sample");
      expect(JSON.stringify(entry)).not.toContain("confirm-earlier");
      expect(entry.tool?.args).toMatchObject({ command });
      expect(entry.tool?.result).toBeUndefined();
    });

    it("is done once it is confirmed and has run", () => {
      const entry = row({ command, confirm: "confirm-sample", reason: "old build" }, "(no output)");
      expect(entry.status).toBe("done");
      expect(entry.refusal).toBeUndefined();
      // The row opens to what was run and why, never to the token that was sent back.
      expect(entry.tool?.args).toEqual({ command, reason: "old build" });
    });

    it.each([
      ["prints such an answer about another command", "cat agent.log", held],
      ["prints it among other lines", command, `first line\n${held}`],
      ["prints more after it", command, `${held}\nlast line`],
      ["prints only the facts", command, held.slice(held.indexOf("\n") + 1)],
    ])("is done when an ordinary command %s", (_what, ran, output) => {
      const entry = row({ command: ran }, output);
      expect(entry.status).toBe("done");
      expect(entry.refusal).toBeUndefined();
      expect(entry.tool?.result).toBe(output);
    });
  });
});
