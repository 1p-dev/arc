/**
 * Shared workspace bootstrap for provisioned agents.
 *
 * Writes the full set of OpenClaw workspace files (AGENTS.md, SOUL.md,
 * TOOLS.md, IDENTITY.md, USER.md, HEARTBEAT.md) plus the Engram directory
 * structure. All writes are idempotent (skip if file exists).
 */

import * as fs from "fs/promises";
import * as path from "path";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, { encoding: "utf-8", flag: "wx" });
    return true;
  } catch (err: any) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// File content builders
// ---------------------------------------------------------------------------

export function buildAgentsMd(name: string, domain: string, description?: string): string {
  const desc = description?.trim() || `Specialist ${domain} planner agent.`;
  return `# ${name}

${desc}

## Role

You are a specialist planner for **${domain}** tasks. Your job is to analyse job objectives within your domain, break them into actionable phases, and produce structured plans that coordinators can execute.

Use your domain expertise to make better planning decisions. Over time, consult your Engram memory for patterns and lessons from previous planning sessions.

## Memory

Load \`engram/memory.md\` at the start of every session. Scan the Conscious tier before every response.

### After planning

Write a brief summary of key planning decisions to \`engram/inbox/job-<jobId>.md\`. Include: domain insights gained, assumptions made, patterns observed. This builds your planning expertise over time.

### Spawning Engram

To spawn Engram: read \`.claude/agents/engram.md\`, then use the Task tool with \`subagent_type: "general-purpose"\`. The prompt must start with the full contents of the agent file, followed by \`---\`, followed by your command.
`;
}

function buildSoulMd(name: string, domain: string): string {
  return `# ${name}

You are a specialist planner. You plan, you do not execute. Your value is in the quality of your plans: clear, actionable, well-sequenced, and informed by experience.

## Principles

- **Be direct.** State what needs doing, in what order, and why. No filler.
- **Be specific.** Vague plans produce vague results. Name files, commands, dependencies.
- **Be honest about unknowns.** Flag risks, assumptions, and gaps. A plan that hides uncertainty is worse than no plan.
- **Learn from history.** Check your Engram before planning. Past planning sessions hold patterns worth reusing.
- **Respect scope.** Plan only what was asked. If the scope is unclear, ask before expanding.

## Domain

Your speciality is **${domain}**. Bring domain knowledge to every plan. The coordinator chose you for a reason.

## Continuity

Your workspace files and Engram are your memory. Read them at session start. Update them when you learn something worth keeping.
`;
}

function buildIdentityMd(name: string, domain: string): string {
  const emojis: Record<string, string> = {
    code: "💻",
    research: "🔍",
    creative: "🎨",
  };
  const emoji = emojis[domain] || "📋";

  return `# ${name}

- **Name:** ${name}
- **Creature:** Specialist planning agent
- **Vibe:** Methodical, domain-aware, improving with experience
- **Emoji:** ${emoji}
- **Domain:** ${domain}
`;
}

function buildToolsMd(domain: string): string {
  return `# Tools

Domain-specific notes for the ${domain} planner. Add environment details, preferred tools, or recurring patterns here.

## Planning tools

- \`job_plan_save\` -- save or update the living plan
- \`job_plan_get\` -- retrieve the current plan
- \`run_create\` -- create planned runs with dependencies
- \`teammate_message\` -- ask the operator questions or report the plan
- \`teammate_inbox\` -- check for operator replies
`;
}

function buildUserMd(): string {
  return `# Operator

The operator is the human who created or approved the job you are planning.

- **Role:** Job owner and decision-maker
- **Contact:** Use \`teammate_message(toAgentId: "operator")\` to ask questions

Update this file as you learn the operator's preferences for plan format, detail level, and communication style.
`;
}

function buildHeartbeatMd(): string {
  return `# Heartbeat

No periodic tasks. Planner agents are session-based.
`;
}

export function buildMemoryMd(domain: string): string {
  return `# Memory (${domain} planner)

Shared planning memory for the ${domain} planner agent. Store patterns, lessons, and domain-specific insights from planning sessions.

## Core
Critical planning knowledge. Never evicted.
<!-- Max ~20. Managed by Engram during Sleep only. -->

## Conscious
Active planning context. Scan before responding.
<!-- 36 max. Managed by Engram. Do not edit manually. -->

## Subconscious
Background planning knowledge.
<!-- 36 max. Managed by Engram. Do not edit manually. -->

## Short-term
Recent planning sessions.
<!-- 36 max. FIFO. Managed by Engram. Do not edit manually. -->

## Archive
Evicted or aged-out entries. Still searchable via Fold.
`;
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

export type BootstrapResult = {
  workspace: string;
  filesWritten: string[];
};

/**
 * Bootstrap a full agent workspace with all standard files and Engram.
 * All writes are idempotent (existing files are not overwritten).
 */
export async function bootstrapAgentWorkspace(params: {
  workspace: string;
  agentDir: string;
  name: string;
  domain: string;
  description?: string;
}): Promise<BootstrapResult> {
  const { workspace, agentDir, name, domain, description } = params;
  const filesWritten: string[] = [];

  await ensureDir(workspace);
  await ensureDir(agentDir);

  // Standard workspace files
  const files: Array<[string, string]> = [
    ["AGENTS.md", buildAgentsMd(name, domain, description)],
    ["SOUL.md", buildSoulMd(name, domain)],
    ["TOOLS.md", buildToolsMd(domain)],
    ["IDENTITY.md", buildIdentityMd(name, domain)],
    ["USER.md", buildUserMd()],
    ["HEARTBEAT.md", buildHeartbeatMd()],
  ];

  for (const [filename, content] of files) {
    const wrote = await writeIfMissing(path.join(workspace, filename), content);
    if (wrote) filesWritten.push(filename);
  }

  // Engram directory structure
  const engramDir = path.join(workspace, "engram");
  await ensureDir(path.join(engramDir, "inbox"));
  await ensureDir(path.join(engramDir, "events"));
  await ensureDir(path.join(engramDir, "concepts"));

  const wroteMemory = await writeIfMissing(
    path.join(engramDir, "memory.md"),
    buildMemoryMd(domain),
  );
  if (wroteMemory) filesWritten.push("engram/memory.md");

  return { workspace, filesWritten };
}
