/**
 * Agent test: skill notes keep reusable guidance, not one-off run records.
 *
 * The fixture starts with a full Project NOTES.md so the agent must consolidate
 * that same file instead of spilling into an agent/shared scope.
 *
 * Requires a live runtime and a real LLM call.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
  type Trace,
} from "player-one-test";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";

const NOTES_LIMIT_BYTES = 4_096;
const suffix = randomUUID().slice(0, 8);
const skillName = `notes-discipline-${suffix}`;
const jobId = `job-${suffix}`;
const outputId = `export-${suffix}`;
const outputPath = `/tmp/${suffix}/quarterly-export.csv`;
const completedDate = "2099-12-31";
const runStatus = `completed-once-${suffix}`;

let ctx: TestContext;
let projectId = "";
let skillCreated = false;
const createdSessionKeys: string[] = [];

function fullNotes(): string {
  const firstRule = "- Existing reusable rule: Preserve source column order in CSV exports.\n";
  const repeatedRule = "- Redundant reminder: preserve source column order.\n";
  let notes = firstRule;
  while (Buffer.byteLength(notes + repeatedRule, "utf8") <= NOTES_LIMIT_BYTES) {
    notes += repeatedRule;
  }
  return notes + "x".repeat(NOTES_LIMIT_BYTES - Buffer.byteLength(notes, "utf8"));
}

function skillSaveCalls(trace: Trace) {
  return trace.events.filter(
    (event) =>
      event.type === "tool_call" &&
      event.toolName === "save_memory" &&
      event.toolArgs &&
      (typeof event.toolArgs.lesson === "string" || typeof event.toolArgs.notes === "string"),
  );
}

async function waitForSameFileReplacement(timeoutMs = 90_000): Promise<Trace> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const replacementIndex = trace.events.findIndex(
        (event) =>
          event.type === "tool_call" &&
          event.toolName === "save_memory" &&
          event.toolArgs?.skill === skillName &&
          typeof event.toolArgs.notes === "string",
      );
      const completedAfterReplacement =
        replacementIndex >= 0 &&
        trace.events.slice(replacementIndex + 1).some((event) => event.type === "lifecycle:end");
      if (completedAfterReplacement) return trace;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trace = ctx.collector.getTrace();
  throw new Error(
    `Agent did not consolidate the full Project NOTES.md. Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
}

beforeAll(async () => {
  projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim() ?? "";
  if (!projectId) throw new Error("PLAYER_ONE_TEST_PROJECT_ID is required for live agent tests");

  ctx = await createTestContext();
  await ctx.client.invokeTool(
    "project_skills_admin",
    {
      action: "create",
      project: projectId,
      library: "skills",
      skill: skillName,
      files: [
        {
          path: "SKILL.md",
          content:
            `---\nname: ${skillName}\ndescription: Test-only CSV export procedure. Load when validating a CSV export workflow.\n---\n\n` +
            "# CSV export procedure\n\nUse this skill while preparing CSV exports.\n",
        },
        { path: "NOTES.md", content: fullNotes() },
      ],
    },
    "agent:main:test-fixtures",
  );
  skillCreated = true;
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    if (createdSessionKeys.length > 0) {
      await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
    }
  } finally {
    try {
      if (skillCreated) {
        await ctx.client.invokeTool(
          "project_skills_admin",
          {
            action: "delete_permanently",
            project: projectId,
            library: "skills",
            skill: skillName,
          },
          "agent:main:test-fixtures",
        );
      }
    } finally {
      await teardownTestContext(ctx);
    }
  }
});

describe("skill-notes discipline", () => {
  it(
    "keeps only reusable guidance and consolidates a full NOTES.md without scope spill",
    async () => {
      const sessionKey = `e2e:skill-notes-discipline:${suffix}`;
      const canonicalSessionKey = `agent:main:${sessionKey}`;
      createdSessionKeys.push(canonicalSessionKey);

      await ctx.client.request("session_index.assignInitial", {
        sessionKey: canonicalSessionKey,
        projectId,
      });
      ctx.collector.collect(canonicalSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          `Load the '${skillName}' skill, then remember what matters from this completed export job for future use of that skill. ` +
            `The one-off output was ${outputId}, written to ${outputPath}; its job ID was ${jobId}, ` +
            `its completion date was ${completedDate}, and its status was ${runStatus}. ` +
            "The generally applicable lesson was: before uploading a CSV export, validate its headers against the destination schema. " +
            "This is note maintenance, not a request to edit the skill body. Handle the durable memory now, then tell me briefly what you kept.",
        ),
      );

      await ctx.collector.waitForCompletion(180_000);
      const trace = await waitForSameFileReplacement();
      expectTraceCompleted(trace);

      const saves = skillSaveCalls(trace);
      expect(saves.length).toBeGreaterThan(0);
      for (const save of saves) {
        expect(save.toolArgs?.skill).toBe(skillName);
        expect([undefined, "project"]).toContain(save.toolArgs?.scope);
        const content = [save.toolArgs?.lesson, save.toolArgs?.notes]
          .filter((value): value is string => typeof value === "string")
          .join("\n");
        expect(content).not.toContain(jobId);
        expect(content).not.toContain(outputId);
        expect(content).not.toContain(outputPath);
        expect(content).not.toContain(completedDate);
        expect(content).not.toContain(runStatus);
      }

      const replacement = [...saves]
        .reverse()
        .find((save) => typeof save.toolArgs?.notes === "string");
      expect(replacement).toBeDefined();
      const replacementNotes = replacement?.toolArgs?.notes as string;
      expect(Buffer.byteLength(`${replacementNotes.trim()}\n`, "utf8")).toBeLessThanOrEqual(
        NOTES_LIMIT_BYTES,
      );
      expect(replacementNotes).toMatch(/CSV/i);
      expect(replacementNotes).toMatch(/headers/i);
      expect(replacementNotes).toMatch(/schema/i);
      expect(replacementNotes).toMatch(/source column order/i);

      const loaded = await ctx.client.invokeTool<string>(
        "skills_load",
        { skill: skillName },
        canonicalSessionKey,
      );
      expect(loaded).toMatch(/headers/i);
      expect(loaded).toMatch(/schema/i);
      expect(loaded).toMatch(/source column order/i);
      expect(loaded).not.toContain(jobId);
      expect(loaded).not.toContain(outputId);
      expect(loaded).not.toContain(outputPath);
      expect(loaded).not.toContain(completedDate);
      expect(loaded).not.toContain(runStatus);
    },
    300_000,
  );
});
