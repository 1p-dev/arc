import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing, appendCompactionStatusToTranscript } from "./compaction-status.js";
import { finalizeSystemMessagesForModel, SYSTEM_MESSAGE_MODEL_PREFIX } from "./system-message-context.js";

const skipText = __testing.skippedCompactionStatusText;
const completedText = __testing.completedCompactionStatusText;

describe("compaction skip copy", () => {
  it("tells the operator what to DO when the newest turn cannot fit", () => {
    const text = skipText("newest_turn_exceeds_model_window");
    // The old wording described an internal rule ("the newest turn must remain
    // intact"), which left the operator with no move -- that is how a stuck
    // thread stayed stuck.
    expect(text).not.toContain("newest turn must remain intact");
    expect(text.toLowerCase()).toContain("start a new chat");
  });

  it("never tells anyone to reset the session or change model", () => {
    // Removed by operator decision: it put a platform failure on the operator,
    // throws away the conversation, and points away from the actual fix now
    // that compaction handles oversized threads.
    for (const reason of [
      "newest_turn_exceeds_model_window",
      "base_prompt_exceeds_model_window",
      "keep_recent_consumed_history",
      "no_real_history",
      undefined,
    ]) {
      const text = skipText(reason);
      expect(text).not.toContain("/reset");
      expect(text).not.toContain("larger-context model");
    }
  });
});

describe("the completed entry is what the model resumes from", () => {
  it("tells the model to continue where it left off", () => {
    // The instruction rides on the entry the model reads after the checkpoint,
    // not on a chat notice the person sees (operator ruling 2026-09-16). One
    // or two sentences, no schemas, nothing that depends on the language of
    // the conversation.
    const text = completedText();
    expect(text).toBe(
      "The conversation was compacted once, here: the summary and the messages between it and this notice come from before the compaction, so a step both show happened once; continue where you left off.",
    );
  });

  it("names the tools still loaded so the model need not load them again", () => {
    const text = completedText(["exec", " web_search ", "", "oc_cron"]);
    expect(text).toContain("continue where you left off.");
    expect(text).toContain("need not be loaded again: exec, web_search, oc_cron.");
    // Two sentences at most.
    expect(text.split(". ").length).toBeLessThanOrEqual(2);
  });

  it("carries no tool sentence when nothing is loaded", () => {
    expect(completedText([])).not.toContain("loaded");
    expect(completedText(["  "])).not.toContain("loaded");
  });
});

describe("the resumed run reads the completed entry", () => {
  let fixtureRoot: string;
  let transcriptPath: string;

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-status-"));
    transcriptPath = path.join(fixtureRoot, "session.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "00000000-0000-4000-8000-00000000c0de",
      timestamp: new Date(0).toISOString(),
      cwd: fixtureRoot,
    });
    const first = JSON.stringify({
      type: "message",
      id: "00000001",
      parentId: null,
      timestamp: new Date(1000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    });
    fs.writeFileSync(transcriptPath, `${header}\n${first}\n`);
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function messageText(message: AgentMessage): string {
    const content = (message as unknown as { content?: unknown }).content;
    if (typeof content === "string") {
      return content;
    }
    if (!Array.isArray(content)) {
      return "";
    }
    return content
      .filter((block): block is { type: "text"; text: string } =>
        Boolean(block && typeof block === "object" && (block as { type?: unknown }).type === "text"),
      )
      .map((block) => block.text)
      .join("\n");
  }

  it("reaches the model as a system message carrying the instruction and the tool names", () => {
    const written = appendCompactionStatusToTranscript({
      transcriptPath,
      operationId: "cmp-1",
      state: "completed",
      loadedTools: ["exec", "web_search"],
    });
    expect(written.ok).toBe(true);

    // What the next run does with the transcript: load it, build the context,
    // run the transcript-to-model adapter the runner applies.
    const messages = SessionManager.open(transcriptPath).buildSessionContext().messages;
    const modelVisible = finalizeSystemMessagesForModel(messages);
    const texts = modelVisible.map(messageText);
    const entry = texts.find((text) => text.includes("continue where you left off"));
    expect(entry).toBeDefined();
    expect(entry).toContain(SYSTEM_MESSAGE_MODEL_PREFIX);
    expect(entry).toContain("need not be loaded again: exec, web_search.");
    // The person's own turn is untouched, and the entry follows it.
    expect(texts[0]).toBe("hello");
    expect(texts.indexOf(entry ?? "")).toBeGreaterThan(0);
  });
});
