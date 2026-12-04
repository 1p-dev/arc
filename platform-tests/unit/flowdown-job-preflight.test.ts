import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { validateToolArguments } from "../../runtime/node_modules/@earendil-works/pi-ai/dist/utils/validation.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseFlow } from "../../runtime/src/flowdown/lib/parser.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { issueFlowdownJobDispatchPermit } from "../../runtime/src/flowdown/builds/dispatch-permit-registry.js";
import {
  completeFlowdownSemanticLint,
  startFlowdownSemanticLint,
} from "../../runtime/src/flowdown/builds/semantic-lint-registry.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import {
  getFlowdownCompileDispatch,
  reserveFlowdownCompileDispatch,
  verifyFlowdownCompileContext,
} from "../../runtime/src/flowdown/compile-dispatch-registry.js";
import {
  classifyFlowdownIngress,
  flowdownIngressContractCoversProfile,
} from "../../runtime/src/flowdown/ingress/classify.js";
import {
  digestFlowdownIngressContract,
  type FlowdownIngressExpectation,
} from "../../runtime/src/flowdown/ingress/contract.js";
import {
  classifyFlowdownCompileComplexity,
  inspectFlowdownOperatorPreflight,
} from "../../runtime/src/flowdown/builds/operator-preflight.js";
import {
  deriveIssuedFlowReadinessReportId,
  saveIssuedFlowReadinessReport,
} from "../../runtime/src/flowdown/builds/readiness-registry.js";
import { createProvisionedProject } from "../../runtime/src/projects/setup.js";
import { setSystemAgentIds } from "player-one/plugin-sdk/projects";
import { appendActivity, listActivities } from "../../runtime/src/jobs/store/activities.js";
import { getJob, listJobs, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { insertTask, listTasks, updateTaskFields } from "../../runtime/src/jobs/store/tasks.js";
import { JobCreateInput, JobRunInput } from "../../runtime/src/agents/tools/registry/tool-schemas.js";
import { createFlowdownCheckCapabilitiesTool } from "../../runtime/src/agents/tools/flowdown/flowdown-check-capabilities.js";
import { createFlowBuildTool } from "../../runtime/src/gateway/player-one-registrations/runtime/flowBuildTool.js";
import { createJobCreateTool } from "../../runtime/src/agents/tools/jobs/job-create.js";
import { setSessionProjectId } from "player-one/plugin-sdk/projects";
import { createJobRunTool } from "../../runtime/src/agents/tools/jobs/job-run.js";
import {
  createJobProvideInputTool,
  createJobRequestInputTool,
  JobProvideInputInput,
  JobRequestInputInput,
} from "../../runtime/src/agents/tools/jobs/job-operator-input.js";
import { createTaskLogTool } from "../../runtime/src/agents/tools/jobs/task-log.js";
import { createTaskClaimTool } from "../../runtime/src/agents/tools/jobs/task-claim.js";
import { createTaskLinkSessionTool } from "../../runtime/src/agents/tools/jobs/task-link-session.js";
import { createTaskRetryTool } from "../../runtime/src/agents/tools/jobs/task-retry.js";
import { createTaskSpawnWorkerTool } from "../../runtime/src/agents/tools/jobs/task-spawn-worker.js";
import {
  createWorkspaceEditFileTool,
  createWorkspaceWriteFileTool,
} from "../../runtime/src/workspaces/tools.js";
import { getWorkerRunBySession, markWorkerTerminal, recordWorkerSpawn, reviveCancelledWorkerRuns, resumeWorkerSessionForActiveClaim } from "../../runtime/src/jobs/store/worker-ledger.js";
import type { FlowdownCompileWorkflowRequest, FlowdownJobDispatchPermit, FlowdownOperatorPreflightPermit, FlowdownPrebuildReadinessRecord, Task } from "../../runtime/src/orchestration/types.js";

const CHANNEL_SOURCE = `# Flow: preflight-example

## Trigger

When a new email arrives.

## Requires

- \`channel:email\` - Receive the selected account's mail.

## Steps

### Process

Process the input.
`;

const MODERN_CHANNEL_SOURCE = `# Flow: preflight-example

## Trigger

When a new GitHub notification email arrives in the main inbox.

## What This Process Needs

- Access to read incoming GitHub notification emails delivered to the connected main inbox.

## Steps

### Process

Process the input.
`;

// Held as the channel arm, not the whole union: the cases below spread it and
// override `channel` or `senderIds`, which the webhook arm does not have.
const CHANNEL_INGRESS_ENTRY = {
  id: "github-mail",
  kind: "channel",
  channel: "email",
  accountId: "primary",
  senderIds: ["notifications@example.test"], // pii-ok: reserved synthetic test domain.
  messageType: "text",
} as const satisfies FlowdownIngressExpectation;
const CHANNEL_INGRESS: FlowdownIngressExpectation[] = [CHANNEL_INGRESS_ENTRY];

let directory: string;
let previousWorkspaceBase: string | undefined;
let setup: Awaited<ReturnType<typeof createProvisionedProject>>;

type Fixture = {
  flowPath: string;
  relativeFlowPath: string;
  permit: FlowdownOperatorPreflightPermit;
  readiness?: FlowdownPrebuildReadinessRecord;
  dispatchPermit: FlowdownJobDispatchPermit;
  ingress?: FlowdownIngressExpectation[];
  workflow: FlowdownCompileWorkflowRequest;
};

function resultJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, any> {
  const text = result.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as Record<string, any>;
}

function seedActiveChannelProvider(channel: string, accountId = "primary"): void {
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO flow_providers (
       id, workspaceId, name, description, path, kind, state, manifestHash,
       manifestJson, createdAt, updatedAt, approvedAt, approvedBy, managedBy
     ) VALUES (?, '*', ?, ?, ?, 'channel-message', 'active', ?, ?, ?, ?, ?, ?, 'channel-adapter')`,
  ).run(
    `channel-message-${channel}-${accountId}`,
    `${channel}-${accountId}-channel`,
    `Test ${channel} channel adapter.`,
    `(channel-adapter: ${channel}/${accountId})`,
    "channel-adapter",
    JSON.stringify({ channel, accountId, eventTypes: ["channel.message"] }),
    now,
    now,
    now,
    "channel-adapter",
  );
}

function createSignedFlow(options: {
  target?: Awaited<ReturnType<typeof createProvisionedProject>>;
  source?: string;
  issueReadiness?: boolean;
  semanticLint?: boolean;
  generatedAt?: string;
} = {}): Fixture {
  const target = options.target ?? setup;
  const source = options.source ?? CHANNEL_SOURCE;
  const relativeFlowPath = "flows/preflight-example/FLOW.md";
  const flowPath = join(target.defaultWorkspace.localPath, relativeFlowPath);
  const flowDir = join(target.defaultWorkspace.localPath, "flows", "preflight-example");
  const reviewPath = join(flowDir, "REVIEW.md");
  mkdirSync(flowDir, { recursive: true });
  const review = "# Review\n\nThe operator confirmed every compile input.\n";
  writeFileSync(flowPath, source, "utf8");
  writeFileSync(reviewPath, review, "utf8");

  const unsigned = inspectFlowdownOperatorPreflight(flowPath, source);
  writeFileSync(
    reviewPath,
    `${review.trimEnd()}\n\n## Operator pre-flight\n\n- Source SHA-256: \`${unsigned.sourceHash}\`\n- Review SHA-256: \`${unsigned.reviewHash}\`\n- Status: complete\n- Unresolved operator inputs: none\n`,
    "utf8",
  );
  const signed = inspectFlowdownOperatorPreflight(flowPath, source);
  if (!signed.token || signed.status !== "complete") {
    throw new Error("failed to create signed pre-flight fixture");
  }
  if (options.semanticLint !== false) {
    const semantic = startFlowdownSemanticLint({
      sourceHash: signed.sourceHash,
      reviewHash: signed.reviewHash,
      flowPath,
      workspaceId: target.defaultWorkspace.id,
    });
    completeFlowdownSemanticLint({
      id: semantic.id,
      status: "pass",
      results: [{ rule: "L13", status: "pass", message: "Business rules are consistent." }],
    });
  }

  const parsed = parseFlow(source, "FLOW.md");
  const profile = classifyFlowdownIngress(parsed);
  const ingress = profile.readinessRequired ? CHANNEL_INGRESS : undefined;
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const ingressContractDigest = ingress
    ? digestFlowdownIngressContract(ingress)
    : null;
  const readiness = ingressContractDigest
    ? {
        version: 1 as const,
        reportId: deriveIssuedFlowReadinessReportId({
          reportDigest: "d".repeat(64),
          sourceHash: signed.sourceHash,
          ingressContractDigest,
          flowPath,
          workspaceId: target.defaultWorkspace.id,
          generatedAt,
        }),
        sourceHash: signed.sourceHash,
        ingressContractDigest,
        readyForBuild: true,
        generatedAt,
      }
    : undefined;
  if (readiness && options.issueReadiness !== false) {
    saveIssuedFlowReadinessReport({
      ...readiness,
      phase: "prebuild",
      flowPath,
      workspaceId: target.defaultWorkspace.id,
    });
  }
  const permit: FlowdownOperatorPreflightPermit = {
    version: 1,
    sourceHash: signed.sourceHash,
    reviewHash: signed.reviewHash,
    token: signed.token, // secret-scan-ok: synthetic admission nonce in a unit-test fixture.
  };
  const dispatchPermit = issueFlowdownJobDispatchPermit({
    sourceHash: signed.sourceHash,
    reviewHash: signed.reviewHash,
    capabilityReportDigest: "c".repeat(64),
    externalIngress: profile.external,
    readinessReportId: profile.readinessRequired ? readiness?.reportId ?? null : null,
    flowPath,
    workspaceId: target.defaultWorkspace.id,
  });
  const workflow: FlowdownCompileWorkflowRequest = {
    kind: "flowdown-compile",
    flowPath: relativeFlowPath,
    workspaceId: target.defaultWorkspace.id,
    operatorPreflight: permit,
    readiness,
    dispatchPermit,
  };
  return {
    flowPath,
    relativeFlowPath,
    permit,
    readiness,
    dispatchPermit,
    ingress,
    workflow,
  };
}

/**
 * Put a caller session in the flow's Project before it creates a job.
 *
 * A compile job can only be requested from a chat that is ALREADY in the flow
 * workspace's Project, and that is not a convention -- it is enforced a step
 * earlier than job_create. `flowdown_check_capabilities` is the only source of
 * the `dispatchPermit` a workflow job requires, and it resolves the flow through
 * the caller's own Workspace access (`resolveAgentFlowPath`, same call
 * `verifyFlowdownWorkflowRequest` makes). Verified live on mai: the same flow,
 * same workspace id, asked from a chat inside its Project answers `ready: true`,
 * and asked from a chat in another Project answers
 * `workspace_in_another_project`. So a permit for a flow in Project B simply
 * cannot be obtained from a chat in Project A, and a job carrying one can only
 * come from a chat in B.
 *
 * This fixture used to leave its caller sessions unassigned -- resolving to
 * Default Project -- and steer the job with `job_create`'s `project_id`, which
 * has since been removed (#629). That combination (caller context claiming one
 * Project, session saying another) is a shape the runtime cannot produce
 * either: `PlayerOnePluginToolContext` carries no `projectId` at all, so
 * `workspaceCallerContext` always leaves it undefined and the session is the
 * only source. Assigning the session is the real shape.
 */
function callerIn(sessionKey: string): string {
  setSessionProjectId(sessionKey, setup.project.id);
  return sessionKey;
}

function jobTool(sessionKey: string) {
  callerIn(sessionKey);
  return createJobCreateTool(
    "main",
    sessionKey,
    2,
    sessionKey,
    undefined,
    setup.defaultWorkspace.localPath,
    { agentId: "main", sessionKey, projectId: setup.project.id },
  );
}

async function createFlowdownJob(
  workflow: FlowdownCompileWorkflowRequest,
): Promise<Record<string, any>> {
  const result = await jobTool("agent:main:aa:flowdown-preflight").execute("create-flowdown", {
    title: "Compile pre-flight example",
    description: "Compile the reviewed Flowdown source.",
    members: [{ agentId: "flowdown-compiler", role: "compiler" }],
    workflow,
    autoRun: false,
  });
  return resultJson(result);
}

async function createRunningFlowdownJob(
  workflow: FlowdownCompileWorkflowRequest,
  suffix: string,
): Promise<{
  jobId: string;
  runId: string;
  coordinatorSessionKey: string;
}> {
  const callerSessionKey = callerIn(`agent:main:aa:flowdown-${suffix}`);
  const result = await createJobCreateTool(
    "main",
    callerSessionKey,
    2,
    callerSessionKey,
    vi.fn(async (params: { sessionKey?: string }) => ({
      runId: `provider-${suffix}`,
      childSessionKey: params.sessionKey!,
    })),
    setup.defaultWorkspace.localPath,
    { agentId: "main", sessionKey: callerSessionKey, projectId: setup.project.id },
  ).execute(`create-${suffix}`, {
    title: `Compile ${suffix}`,
    description: "Compile the exact operator-reviewed Flowdown source.",
    members: [{ agentId: "flowdown-compiler", role: "compiler" }],
    workflow,
  });
  const details = (result as any).details as {
    status: string;
    jobId: string;
    runId: string;
    coordinatorSessionKey: string;
  };
  if (details?.status !== "accepted") {
    throw new Error(`failed to create running Flowdown job: ${JSON.stringify(result)}`);
  }
  return details;
}

async function addFlowdownTask(input: {
  jobId: string;
  runId: string;
  id: string;
  title: string;
  dependsOn?: string[];
}): Promise<void> {
  const task: Task = {
    id: input.id,
    jobId: input.jobId,
    runId: input.runId,
    title: input.title,
    description: input.title,
    status: "pending",
    dependsOn: input.dependsOn ?? [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    workspaceIndexes: [0],
    artifacts: [],
    recoveryAttempts: 0,
  };
  await insertTask(input.jobId, task);
}

async function writeReadyCompilePlan(
  jobId: string,
  sourceHash: string,
): Promise<{ basePath: string; planPath: string }> {
  const job = await getJob(jobId);
  const workspace = job?.workspaces.find((candidate) =>
    candidate.provider === "local" && Boolean(candidate.uri));
  if (!workspace?.uri) throw new Error("missing Flowdown job workspace");
  const basePath = workspace.path ?? "";
  const planDirectory = join(workspace.uri, basePath);
  const planPath = join(planDirectory, "plan.md");
  mkdirSync(planDirectory, { recursive: true });
  writeFileSync(planPath, `---
sourceHash: ${sourceHash}
status: ready
---

### 1. Source and intent

Compile the sealed flow.

### 2. Resolved dependencies and ingress

All dependencies are resolved.

### 3. Non-default design and safety decisions

Use the selected reference without extra architecture.

### 4. Acceptance cases

Main branch: default input -> processed.

### 5. Build constraints

No deviations from the selected reference.
`, "utf8");
  return { basePath, planPath };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-job-preflight-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds(["flowdown-compiler"]);
  setup = await createProvisionedProject({ name: "Flowdown pre-flight" });
  seedActiveChannelProvider("email");
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("Flowdown job pre-flight permit", () => {
  it("keeps ordinary multi-branch channel delivery in one compiler context", () => {
    const flow = parseFlow(`# Flow: message-routing

## Trigger

When an email notification arrives.

## Steps

### Route

IF it is a relevant notification, send the summary.
ELSE send a short ignored result.
ON ERROR send the required fallback report.
`, "FLOW.md");

    expect(classifyFlowdownCompileComplexity(flow)).toEqual({
      version: 1,
      mode: "simple",
      reason: null,
      signals: [],
    });
  });

  it("keeps a linear cross-channel delivery in one compiler context", () => {
    const flow = parseFlow(`# Flow: telegram-email-note

## Trigger

A Telegram message arrives from the operator.

## Requires

- \`channel:telegram\` — receives the note
- \`channel:email\` — sends the note

## Steps

### Deliver

If the message contains a note, send it by email.
`, "FLOW.md");

    expect(classifyFlowdownCompileComplexity(flow)).toEqual({
      version: 1,
      mode: "simple",
      reason: null,
      signals: [],
    });
  });

  it("uses a planner when irreversible effects need explicit ordering", () => {
    const flow = parseFlow(`# Flow: ordered-effects

## Trigger

Manual run.

## Steps

### Apply

Create the external record.
Only after that succeeds, send the confirmation.
`, "FLOW.md");

    expect(classifyFlowdownCompileComplexity(flow)).toMatchObject({
      mode: "complex",
      reason: "irreversible_effect_ordering_or_compensation",
    });
  });

  it("classifies a readable email trigger as channel ingress", () => {
    const profile = classifyFlowdownIngress(parseFlow(MODERN_CHANNEL_SOURCE, "FLOW.md"));

    expect(profile).toMatchObject({
      external: true,
      readinessRequired: true,
      supportedKinds: ["channel"],
      requirements: [{ kind: "channel", channel: "email" }],
      unsupportedTypes: [],
    });
    expect(flowdownIngressContractCoversProfile(profile, CHANNEL_INGRESS)).toBe(true);
  });

  it("classifies an inbound website POST as webhook ingress", () => {
    const profile = classifyFlowdownIngress(parseFlow(`# Flow: website-form

## Trigger

An RSVP is submitted through the event website. The website posts each submission to this flow as it happens, one run per submission.

## Entry Point

Run directly with an RSVP submission.

## Steps

### Process

Process the submission.
`, "FLOW.md"));

    expect(profile).toEqual({
      external: true,
      readinessRequired: true,
      supportedKinds: ["webhook"],
      requirements: [{ kind: "webhook" }],
      unsupportedTypes: [],
    });
    expect(flowdownIngressContractCoversProfile(profile, CHANNEL_INGRESS)).toBe(false);
    expect(flowdownIngressContractCoversProfile(profile, [{
      id: "website-rsvp",
      kind: "webhook",
      name: "event-rsvp",
      expectedEventTypes: ["*"],
      requireAuth: "hmac",
    }])).toBe(true);
  });

  it.each([
    ["Gmail", "When a new Gmail message arrives.", "email"],
    ["Outlook", "When a new Outlook message arrives.", "email"],
    ["Signal", "When a new Signal message arrives.", "signal"],
    ["LINE", "When a new LINE message arrives.", "line"],
    ["IRC", "When a new IRC message arrives.", "irc"],
    ["Teams", "When a new Teams message arrives.", "msteams"],
  ])("requires readiness for readable %s ingress", (_name, trigger, channel) => {
    const profile = classifyFlowdownIngress(parseFlow(
      `# Flow: prose-channel\n\n## Trigger\n\n${trigger}\n\n## Steps\n\n### Process\n\nDo it.\n`,
      "FLOW.md",
    ));

    expect(profile).toMatchObject({
      external: true,
      readinessRequired: true,
      supportedKinds: ["channel"],
      requirements: [{ kind: "channel", channel }],
      unsupportedTypes: [],
    });
  });

  it.each([
    "When an email arrives, post it to Slack.",
    "Post to Slack when an email arrives.",
    "Send a new Slack message whenever an email is received.",
    "Create a new Slack message after an email is received.",
    "Post to Slack on receipt of an email.",
    "Send a Slack alert upon receipt of an email.",
    "Post to Slack upon an email arriving.",
    "Post to Slack after an email has arrived.",
  ])("keeps outbound channel wording out of the ingress requirement: %s", (trigger) => {
    const profile = classifyFlowdownIngress(parseFlow(
      `# Flow: one-inbound\n\n## Trigger\n\n${trigger}\n\n## Steps\n\n### Process\n\nDo it.\n`,
      "FLOW.md",
    ));

    expect(profile.requirements).toEqual([{ kind: "channel", channel: "email" }]);
  });

  it.each(["Mattermost", "mattermost"])(
    "requires exact readiness for the unrecognised %s channel",
    (channelName) => {
      const profile = classifyFlowdownIngress(parseFlow(
        `# Flow: future-channel\n\n## Trigger\n\nWhen a new ${channelName} message arrives.\n\n## Steps\n\n### Process\n\nDo it.\n`,
        "FLOW.md",
      ));

      expect(profile).toMatchObject({
        readinessRequired: true,
        requirements: [{ kind: "channel", channel: "mattermost" }],
        unsupportedTypes: [],
      });
      expect(flowdownIngressContractCoversProfile(profile, CHANNEL_INGRESS)).toBe(false);
      expect(flowdownIngressContractCoversProfile(profile, [{
        ...CHANNEL_INGRESS_ENTRY,
        channel: "mattermost",
      }])).toBe(true);
    },
  );

  it.each([
    "When I message the customer and a reply arrives.",
    "When a customer service message arrives.",
    "When a high priority message arrives.",
  ])("fails closed without inventing a channel id: %s", (trigger) => {
    const profile = classifyFlowdownIngress(parseFlow(
      `# Flow: ordinary-message\n\n## Trigger\n\n${trigger}\n\n## Steps\n\n### Process\n\nDo it.\n`,
      "FLOW.md",
    ));

    expect(profile).toMatchObject({
      readinessRequired: true,
      requirements: [{ kind: "channel" }],
    });
    expect(flowdownIngressContractCoversProfile(profile, CHANNEL_INGRESS)).toBe(false);
  });

  it("covers explicit and wildcard trigger senders under a wildcard contract entry", () => {
    const wildcardTriggerFlow = parseFlow(`# Flow: any-sender

## Trigger

\`\`\`json
[{"type":"event","eventType":"channel.message","channel":"email","filter":{"accountId":"primary","from":["*"],"messageType":"text"}}]
\`\`\`

## Steps

### Process

Do it.
`, "FLOW.md");
    const profile = classifyFlowdownIngress(wildcardTriggerFlow);
    const wildcardEntry: FlowdownIngressExpectation[] = [{
      ...CHANNEL_INGRESS_ENTRY,
      senderIds: ["*"],
    }];

    // A wildcard entry covers a wildcard trigger and an explicit-sender flow.
    expect(flowdownIngressContractCoversProfile(profile, wildcardEntry)).toBe(true);
    expect(flowdownIngressContractCoversProfile(
      classifyFlowdownIngress(parseFlow(MODERN_CHANNEL_SOURCE, "FLOW.md")),
      wildcardEntry,
    )).toBe(true);
    // An explicit-sender entry never covers a wildcard trigger.
    expect(flowdownIngressContractCoversProfile(profile, CHANNEL_INGRESS)).toBe(false);
  });

  it("binds structured channel and webhook scope to the readiness contract", () => {
    const channelFlow = parseFlow(`# Flow: scoped-channel

## Trigger

\`\`\`json
[{"type":"event","eventType":"channel.message","channel":"email","filter":{"accountId":"support","messageType":"text"}}]
\`\`\`

## Steps

### Process

Do it.
`, "FLOW.md");
    const channelProfile = classifyFlowdownIngress(channelFlow);
    expect(channelProfile.requirements).toContainEqual(expect.objectContaining({
      kind: "channel",
      channel: "email",
      accountId: "support",
      messageType: "text",
    }));
    expect(flowdownIngressContractCoversProfile(channelProfile, [{
      id: "wrong-account",
      kind: "channel",
      channel: "email",
      accountId: "primary",
      senderIds: ["sender@example.test"], // pii-ok: reserved synthetic test domain.
      messageType: "text",
    }])).toBe(false);

    const webhookFlow = parseFlow(`# Flow: scoped-webhook

## Trigger

\`\`\`json
[{"type":"event","eventType":"webhook.fired","name":"orders","providerId":"github-events","events":["push"]}]
\`\`\`

## Steps

### Process

Do it.
`, "FLOW.md");
    const webhookProfile = classifyFlowdownIngress(webhookFlow);
    expect(flowdownIngressContractCoversProfile(webhookProfile, [{
      id: "wrong-webhook",
      kind: "webhook",
      name: "issues",
      providerId: "github-events",
      expectedEventTypes: ["push"],
    }])).toBe(false);
    expect(flowdownIngressContractCoversProfile(webhookProfile, [{
      id: "orders-webhook",
      kind: "webhook",
      name: "orders",
      providerId: "github-events",
      expectedEventTypes: ["push"],
    }])).toBe(true);
  });

  it("exposes the structured permits in the job_create schema", () => {
    expect(JobCreateInput.properties.workflow).toMatchObject({
      required: ["kind", "flowPath", "operatorPreflight", "dispatchPermit"],
      properties: {
        kind: { enum: ["flowdown-compile"] },
        operation: { enum: ["compile"] },
        operatorPreflight: {
          required: ["version", "sourceHash", "reviewHash", "token"],
        },
        readiness: {
          required: [
            "version",
            "reportId",
            "sourceHash",
            "ingressContractDigest",
            "readyForBuild",
            "generatedAt",
          ],
        },
        dispatchPermit: {
          required: expect.arrayContaining(["capabilityReportDigest", "token"]),
          properties: {
            readinessReportId: {
              anyOf: [{ type: "null" }, { type: "string" }],
            },
          },
        },
      },
    });
    expect(JobRunInput.properties.workflow).toMatchObject({
      required: expect.arrayContaining(["operation"]),
      properties: {
        kind: { enum: ["flowdown-compile"] },
        operation: { enum: ["compile", "revise"] },
      },
    });
    expect(JobProvideInputInput.properties.workflow).toMatchObject({
      properties: {
        kind: { enum: ["flowdown-compile"] },
        operation: { enum: ["compile"] },
      },
    });
  });

  it("rejects a compiler member before writing a job when pre-flight is missing", async () => {
    const result = await jobTool("agent:main:aa:missing-flowdown-preflight").execute("missing", {
      title: "Compile without pre-flight",
      description: "This must stop before job creation.",
      members: [{ agentId: "flowdown-compiler", role: "compiler" }],
      autoRun: false,
    });

    expect(resultJson(result)).toMatchObject({ error: "flowdown_preflight_required" });
    expect(await listJobs()).toEqual([]);
  });

  it("routes accepted-build corrections back to the existing job instead of creating another", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });

    expect(await createFlowdownJob({
      ...fixture.workflow,
      operation: "revise",
      baseBuildId: "flow_build_existing",
    })).toMatchObject({
      error: "flowdown_revision_requires_resume",
      message: expect.stringContaining("job_run"),
    });
    expect(await listJobs()).toEqual([]);
  });

  it("refuses a fresh-compile disguise when an accepted build has a completed job", async () => {
    const originalSource = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n";
    const original = createSignedFlow({ source: originalSource });
    const running = await createRunningFlowdownJob(original.workflow, "accepted-revision-target");
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    const completedJob = await getJob(running.jobId);
    if (!completedJob) throw new Error("missing completed Flowdown job");
    completedJob.status = "completed";
    await saveJob(completedJob);
    const baseBuild = createFlowBuild({
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      executionProjectId: setup.project.id,
      sourceHash: original.permit.sourceHash,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        cwd: dirname(original.flowPath),
      },
      status: "built",
    });

    const revised = createSignedFlow({
      source: originalSource.replace("Process the input.", "Process the corrected input."),
    });
    expect(await createFlowdownJob(revised.workflow)).toMatchObject({
      error: "flowdown_revision_requires_resume",
      jobId: running.jobId,
      resumeRunId: running.runId,
      baseBuildId: baseBuild.id,
      nextTool: "job_run",
      message: expect.stringContaining("No new job was created"),
    });
    expect((await listJobs()).map((job) => job.id)).toEqual([running.jobId]);
  });

  it("rejects a permit made stale by a FLOW.md change", async () => {
    const fixture = createSignedFlow();
    appendFileSync(fixture.flowPath, "\nA new unresolved branch.\n", "utf8");

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_preflight_stale",
    });
    expect(await listJobs()).toEqual([]);
  });

  it("requires an issued source-and-ingress-bound readiness result for channel flows", async () => {
    const fixture = createSignedFlow();
    const result = await createFlowdownJob({
      ...fixture.workflow,
      readiness: undefined,
    } as unknown as FlowdownCompileWorkflowRequest);

    expect(result).toMatchObject({ error: "flowdown_readiness_required" });
    expect(await listJobs()).toEqual([]);
  });

  it("rejects a fabricated readiness report id", async () => {
    const fixture = createSignedFlow({ issueReadiness: false });

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_readiness_not_issued",
    });
  });

  it("rejects a readiness result that is not ready for build", async () => {
    const fixture = createSignedFlow();
    const workflow = {
      ...fixture.workflow,
      readiness: { ...fixture.readiness!, readyForBuild: false },
    };

    expect(await createFlowdownJob(workflow)).toMatchObject({
      error: "flowdown_readiness_not_ready",
    });
  });

  it("rejects a readiness result for another source or ingress contract", async () => {
    const fixture = createSignedFlow();
    for (const readiness of [
      { ...fixture.readiness!, sourceHash: "b".repeat(64) },
      { ...fixture.readiness!, ingressContractDigest: "e".repeat(64) },
    ]) {
      expect(await createFlowdownJob({ ...fixture.workflow, readiness })).toMatchObject({
        error: "flowdown_readiness_stale",
      });
    }
  });

  it("rejects a fabricated dispatch permit even when all public fields are plausible", async () => {
    const fixture = createSignedFlow();
    const fabricated = {
      ...fixture.dispatchPermit,
      token: "f".repeat(64),
    };

    expect(await createFlowdownJob({
      ...fixture.workflow,
      dispatchPermit: fabricated,
    })).toMatchObject({ error: "flowdown_dispatch_permit_not_issued" });
  });

  it("does not accept the operator marker token without the final capability permit", async () => {
    const fixture = createSignedFlow();

    expect(await createFlowdownJob({
      ...fixture.workflow,
      dispatchPermit: undefined,
    } as unknown as FlowdownCompileWorkflowRequest)).toMatchObject({
      error: "flowdown_dispatch_permit_required",
    });
  });

  it("rejects a readiness report after the job-creation freshness window", async () => {
    const fixture = createSignedFlow();
    getDb().prepare("UPDATE flow_readiness_reports SET issuedAt = 0 WHERE reportId = ?")
      .run(fixture.readiness!.reportId);

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_readiness_expired",
    });
  });

  it("rejects an expired final capability permit", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nDo it.\n",
    });
    getDb().prepare("UPDATE flow_dispatch_permits SET issuedAt = 0 WHERE token = ?")
      .run(fixture.dispatchPermit.token);

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_dispatch_permit_expired",
    });
  });

  it("consumes a final capability permit after one job creation", async () => {
    const fixture = createSignedFlow();
    const first = await createFlowdownJob(fixture.workflow);
    expect(first.id).toEqual(expect.any(String));

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_dispatch_permit_consumed",
    });
  });

  it("rolls back permit consumption when durable job persistence fails", async () => {
    const fixture = createSignedFlow();
    getDb().exec(`
      CREATE TRIGGER fail_flowdown_job_persistence
      BEFORE INSERT ON jobs
      BEGIN
        SELECT RAISE(ABORT, 'forced job persistence failure');
      END;
    `);

    expect(await createFlowdownJob(fixture.workflow)).toMatchObject({
      error: "flowdown_job_persistence_failed",
    });
    expect(await listJobs()).toEqual([]);
    expect(getDb().prepare(
      "SELECT consumedAt, consumedByJobId FROM flow_dispatch_permits WHERE token = ?",
    ).get(fixture.dispatchPermit.token)).toMatchObject({
      consumedAt: null,
      consumedByJobId: null,
    });

    getDb().exec("DROP TRIGGER fail_flowdown_job_persistence");
    const retried = await createFlowdownJob(fixture.workflow);
    expect(retried.id).toEqual(expect.any(String));
  });

  it("keeps identical reports from two Workspaces independently valid", async () => {
    const generatedAt = new Date().toISOString();
    const first = createSignedFlow({ generatedAt });
    const other = await createProvisionedProject({ name: "Other Flowdown project" });
    const second = createSignedFlow({ target: other, generatedAt });

    expect(first.readiness?.reportId).not.toBe(second.readiness?.reportId);
    const created = await createFlowdownJob(first.workflow);
    expect(created.id).toEqual(expect.any(String));
  });

  it("does not accept a dispatch permit issued for another Workspace", async () => {
    const manualSource = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nDo it.\n";
    const first = createSignedFlow({ source: manualSource });
    const other = await createProvisionedProject({ name: "Other dispatch project" });
    const second = createSignedFlow({ target: other, source: manualSource });

    expect(await createFlowdownJob({
      ...first.workflow,
      dispatchPermit: second.dispatchPermit,
    })).toMatchObject({ error: "flowdown_dispatch_permit_stale" });
  });

  /**
   * End to end through a tool's catch site, which is the shape a model actually
   * reads. Deploy 54's verifier saw `workspace_access_failed` answered with
   * `workspace_owned_by_another_agent: 'Wanda' is agent wanda's private
   * workspace`; the code now travels in its own field and the message is the
   * sentence alone.
   */
  it("answers a bad workspaceId with a code field and a sentence, not a bare code", async () => {
    const fixture = createSignedFlow();
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const refused = resultJson(await tool.execute("no-such-workspace", {
      path: fixture.relativeFlowPath,
      workspaceId: "ws_does_not_exist",
      available: ["channel:email"],
      readiness: fixture.readiness,
      ingress: fixture.ingress,
    }));

    expect(refused.error).toBe("workspace_access_failed");
    expect(refused.code).toBe("workspace_not_found_or_inaccessible");
    expect(refused.message).toContain('No Workspace called "ws_does_not_exist" is visible');
    expect(refused.message).toContain("workspace_list");
    expect(refused.message.startsWith("workspace_not_found_or_inaccessible")).toBe(false);
  });

  it("does not issue a dispatch permit before semantic lint passes", async () => {
    const fixture = createSignedFlow({ semanticLint: false });
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const checked = resultJson(await tool.execute("semantic-missing", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
      readiness: fixture.readiness,
      ingress: fixture.ingress,
    }));

    expect(checked).toMatchObject({
      ready: true,
      semanticLintForJobDispatch: { status: "missing", ready: false },
      readyForJobDispatch: false,
      dispatchPermit: null,
    });
  });

  it("requires the capability check to use the exact issued ingress contract", async () => {
    const fixture = createSignedFlow();
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const wrong = resultJson(await tool.execute("wrong-ingress", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
      readiness: fixture.readiness,
      ingress: [{
        ...CHANNEL_INGRESS[0],
        senderIds: ["another-sender@example.test"], // pii-ok: reserved synthetic test domain.
      }],
    }));

    expect(wrong).toMatchObject({
      ready: true,
      readyForJobDispatch: false,
      readinessForJobDispatch: {
        ready: false,
        reason: "readiness_stale",
        // The code is for branching; the sentence is what the agent reads. It
        // is the registry's own wording, not one composed at this render site.
        reasonMessage:
          "The issued readiness report does not match this source, ingress contract, path or Workspace.",
      },
      dispatchPermit: null,
    });
    const correct = resultJson(await tool.execute("correct-ingress", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
      readiness: fixture.readiness,
      ingress: fixture.ingress,
    }));
    expect(correct).toMatchObject({
      ready: true,
      readyForJobDispatch: true,
      references: {
        recommendedExampleName: "message-triage",
        recommendedExamplePath: expect.stringContaining("message-triage"),
      },
      readinessForJobDispatch: { ready: true },
      dispatchPermit: { token: expect.stringMatching(/^[a-f0-9]{64}$/) }, // secret-scan-ok: validates nonce shape only.
    });
  });

  it("recommends the direct-callable reference for an entry-point-only flow", async () => {
    const source = `# Flow: preflight-example

## Trigger

Run only when called directly.

## Entry Point

- \`quantity\` (number, required) - Quantity to calculate.

## Steps

### Calculate

Return the calculated result.
`;
    const fixture = createSignedFlow({ source });
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const checked = resultJson(await tool.execute("direct-reference", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: [],
    }));

    expect(checked.references).toMatchObject({
      recommendedExampleName: "sub-flow-compose-child",
      recommendedExamplePath: expect.stringContaining("sub-flow-compose-child"),
    });
  });

  it("binds readable email readiness into the permit accepted by job creation", async () => {
    const fixture = createSignedFlow({ source: MODERN_CHANNEL_SOURCE });
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const checked = resultJson(await tool.execute("readable-email", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
      readiness: fixture.readiness,
      ingress: fixture.ingress,
    }));

    expect(checked).toMatchObject({
      ready: true,
      readyForJobDispatch: true,
      readinessForJobDispatch: {
        required: true,
        ready: true,
      },
      dispatchPermit: {
        readinessReportId: fixture.readiness?.reportId,
        token: expect.stringMatching(/^[a-f0-9]{64}$/), // secret-scan-ok: validates nonce shape only.
      },
    });
    const created = await createFlowdownJob({
      ...fixture.workflow,
      dispatchPermit: checked.dispatchPermit as FlowdownJobDispatchPermit,
    });
    expect(created.id).toEqual(expect.any(String));
  });

  it("does not let a ready Telegram report authorise an email-trigger source", async () => {
    const fixture = createSignedFlow();
    const telegramIngress: FlowdownIngressExpectation[] = [{
      id: "telegram-message",
      kind: "channel",
      channel: "telegram",
      accountId: "primary",
      senderIds: ["telegram-user"],
      messageType: "text",
    }];
    const generatedAt = new Date().toISOString();
    const ingressContractDigest = digestFlowdownIngressContract(telegramIngress);
    const telegramReadiness: FlowdownPrebuildReadinessRecord = {
      version: 1,
      reportId: deriveIssuedFlowReadinessReportId({
        reportDigest: "a".repeat(64),
        sourceHash: fixture.permit.sourceHash,
        ingressContractDigest,
        flowPath: fixture.flowPath,
        workspaceId: setup.defaultWorkspace.id,
        generatedAt,
      }),
      sourceHash: fixture.permit.sourceHash,
      ingressContractDigest,
      readyForBuild: true,
      generatedAt,
    };
    saveIssuedFlowReadinessReport({
      ...telegramReadiness,
      phase: "prebuild",
      flowPath: fixture.flowPath,
      workspaceId: setup.defaultWorkspace.id,
    });
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const result = resultJson(await tool.execute("wrong-channel", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
      readiness: telegramReadiness,
      ingress: telegramIngress,
    }));

    expect(result).toMatchObject({
      ready: true,
      readyForJobDispatch: false,
      readinessForJobDispatch: {
        ready: false,
        reason: "ingress_contract_mismatch",
        // This branch is the tool's own verdict, so the tool owns its sentence.
        reasonMessage: expect.stringContaining("flowdown_check_readiness"),
        sourceRequirements: expect.arrayContaining([
          expect.objectContaining({ kind: "channel", channel: "email" }),
        ]),
      },
      dispatchPermit: null,
    });
  });

  /**
   * #654. A caller that supplies NO ingress contract is not the same situation
   * as one whose sealed contract does not cover the source, and reporting both
   * as `ingress_contract_mismatch` sent a compile coordinator to the wrong
   * remedy: its sealed job was fine, but the sentence told it the issued
   * readiness report was broken, so it returned `preflight_incomplete` before
   * dispatching any worker. Refuse by name, and say what to pass.
   */
  it("names an absent ingress contract instead of blaming the issued readiness report", async () => {
    const fixture = createSignedFlow();
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const result = resultJson(await tool.execute("no-ingress-contract", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: ["channel:email"],
    }));

    expect(result).toMatchObject({
      readyForJobDispatch: false,
      readinessForJobDispatch: {
        required: true,
        ready: false,
        ingressContractDigest: null,
        reason: "ingress_contract_required",
      },
      dispatchPermit: null,
    });
    const message = String((result.readinessForJobDispatch as Record<string, unknown>).reasonMessage);
    expect(message).toContain("ingress");
    expect(message).not.toContain("does not cover");
    // Control: the reference paths a coordinator re-runs this tool FOR still
    // come back, so an absent contract never costs it those.
    expect(result.references).toMatchObject({ runtimeRoot: expect.any(String) });
  });

  it("cannot mint a dispatch permit from caller-invented capabilities", async () => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example

## Trigger

Manual run.

## Requires

- \`skill:invented-preflight-skill\` - Does not exist.
- \`tool:invented-preflight-tool\` - Is not registered.
- \`channel:invented-preflight-channel\` - Has no active adapter.

## Steps

### Process

Do it.
`,
    });
    const before = getDb().prepare("SELECT COUNT(*) AS count FROM flow_dispatch_permits")
      .get() as { count: number };
    const tool = createFlowdownCheckCapabilitiesTool(
      setup.defaultWorkspace.localPath,
      { agentId: "main", projectId: setup.project.id },
    );
    const result = resultJson(await tool.execute("invented-capabilities", {
      path: fixture.relativeFlowPath,
      workspaceId: setup.defaultWorkspace.id,
      available: [
        "skill:invented-preflight-skill",
        "tool:invented-preflight-tool",
        "channel:invented-preflight-channel",
      ],
    }));
    const after = getDb().prepare("SELECT COUNT(*) AS count FROM flow_dispatch_permits")
      .get() as { count: number };

    expect(result).toMatchObject({
      ready: false,
      missing: 3,
      readyForJobDispatch: false,
      dispatchPermit: null,
    });
    expect([...result.declared, ...result.implicit]).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "skill:invented-preflight-skill", available: false }),
      expect.objectContaining({ id: "tool:invented-preflight-tool", available: false }),
      expect.objectContaining({ id: "channel:invented-preflight-channel", available: false }),
    ]));
    expect(after.count).toBe(before.count);
  });

  it.each([
    ["manual", "## Trigger\n\nManual run."],
    ["schedule", "## Trigger\n\nRun every weekday at 09:00."],
  ])("does not require readiness for %s-only flows", async (_kind, trigger) => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example\n\n${trigger}\n\n## Steps\n\n### Process\n\nDo it.\n`,
    });

    expect(fixture.readiness).toBeUndefined();
    const created = await createFlowdownJob(fixture.workflow);
    expect(created.id).toEqual(expect.any(String));
  });

  it.each([
    ["poller", "Poll the remote feed every five minutes."],
    ["generic event", "When a customer record is updated."],
  ])("does not use unrelated channel readiness for unsupported %s ingress", async (_kind, trigger) => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example\n\n## Trigger\n\n${trigger}\n\n## Requires\n\n- \`channel:email\` - Send the result after the unrelated ingress fires.\n\n## Steps\n\n### Process\n\nDo it.\n`,
    });

    expect(fixture.readiness).toBeUndefined();
    expect(fixture.dispatchPermit).toMatchObject({
      externalIngress: true,
      readinessReportId: null,
    });
    const created = await createFlowdownJob(fixture.workflow);
    expect(created.id).toEqual(expect.any(String));
  });

  it("preserves a null readiness id across Pi validation before job creation", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nWhen a customer record is updated.\n\n## Steps\n\n### Process\n\nDo it.\n",
    });
    const rawArguments = {
      title: "Compile validated generic event",
      description: "Compile the reviewed generic event source.",
      members: [{ agentId: "flowdown-compiler", role: "compiler" }],
      workflow: fixture.workflow,
      autoRun: false,
    };
    const converted = validateToolArguments(
      {
        name: "job_create",
        description: "",
        parameters: JobCreateInput as never,
      },
      {
        type: "toolCall",
        id: "null-readiness-permit",
        name: "job_create",
        arguments: rawArguments,
      },
    ) as typeof rawArguments;

    expect(converted.workflow.dispatchPermit.readinessReportId).toBeNull();
    const created = resultJson(await jobTool(
      "agent:main:aa:validated-null-readiness",
    ).execute("validated-null-readiness", converted));
    expect(created.id).toEqual(expect.any(String));
  });

  it("verifies a full job_run revise workflow through Pi validation without duplicating permit sub-schemas", async () => {
    for (const schema of [JobRunInput.properties.workflow, JobProvideInputInput.properties.workflow]) {
      expect(schema.description).toContain("job_create.workflow");
      expect(schema.description).toContain("flowdown_check_capabilities");
      for (const field of ["credentials", "operatorPreflight", "readiness", "dispatchPermit"]) {
        expect(schema.properties).not.toHaveProperty(field);
      }
    }

    const originalSource = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n";
    const original = createSignedFlow({ source: originalSource });
    const running = await createRunningFlowdownJob(original.workflow, "validated-job-run-revise");
    const baseBuild = createFlowBuild({
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      executionProjectId: setup.project.id,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        cwd: dirname(original.flowPath),
      },
      status: "built",
    });
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    const completedJob = await getJob(running.jobId);
    if (!completedJob) throw new Error("missing completed Flowdown job");
    completedJob.status = "completed";
    await saveJob(completedJob);

    const revised = createSignedFlow({
      source: originalSource.replace("Process the input.", "Validate input before processing."),
    });
    const rawReviseArgs = {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the sealed validation revision and re-accept the build.",
      workflow: {
        ...revised.workflow,
        operation: "revise" as const,
        baseBuildId: baseBuild.id,
      },
    };
    const validatedReviseArgs = validateToolArguments(
      {
        name: "job_run",
        description: "",
        parameters: JobRunInput as never,
      },
      {
        type: "toolCall",
        id: "validated-job-run-revise",
        name: "job_run",
        arguments: rawReviseArgs,
      },
    ) as typeof rawReviseArgs;

    expect(validatedReviseArgs.workflow.dispatchPermit.readinessReportId).toBeNull();
    const runResult = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:validated-job-run-revise",
        projectId: setup.project.id,
      },
    ).execute("validated-job-run-revise", validatedReviseArgs);
    const runDetails = JSON.parse(String(runResult.content.at(-1)?.text));
    expect(runDetails).toMatchObject({
      runId: running.runId,
      sessionKey: running.coordinatorSessionKey,
      resumed: true,
    });
    const resumedJob = await getJob(running.jobId);
    expect(resumedJob?.team.config.workflow).toMatchObject({
      kind: "flowdown-compile",
      operation: "revise",
      baseBuildId: baseBuild.id,
      verification: {
        sourceHash: revised.permit.sourceHash,
        operation: "revise",
        baseBuildId: baseBuild.id,
      },
    });

    const rawProvideArgs = {
      jobId: running.jobId,
      answer: "Use the amended validation step.",
      workflow: {
        ...revised.workflow,
        operation: "compile" as const,
      },
    };
    const validatedProvideArgs = validateToolArguments(
      {
        name: "job_provide_input",
        description: "",
        parameters: JobProvideInputInput as never,
      },
      {
        type: "toolCall",
        id: "validated-job-provide-input",
        name: "job_provide_input",
        arguments: rawProvideArgs,
      },
    ) as typeof rawProvideArgs;
    expect(validatedProvideArgs.workflow.dispatchPermit.readinessReportId).toBeNull();
    expect(validatedProvideArgs.workflow.operatorPreflight.token).toBe(revised.permit.token);
  });

  it("stores only a server-created verification snapshot on an accepted job", async () => {
    const fixture = createSignedFlow();
    const created = await createFlowdownJob({
      ...fixture.workflow,
      verification: {
        version: 1,
        verifiedAt: "2000-01-01T00:00:00.000Z",
        sourceHash: "f".repeat(64),
      },
    } as unknown as FlowdownCompileWorkflowRequest);
    const job = await getJob(created.id as string);

    expect(job?.team.config.workflow).toMatchObject({
      kind: "flowdown-compile",
      flowPath: fixture.flowPath,
      workspaceId: setup.defaultWorkspace.id,
      operatorPreflight: fixture.permit,
      readiness: fixture.readiness,
      dispatchPermit: fixture.dispatchPermit,
      verification: {
        version: 1,
        sourceHash: fixture.permit.sourceHash,
        reviewHash: fixture.permit.reviewHash,
        capabilityReportDigest: fixture.dispatchPermit.capabilityReportDigest,
        readinessReportId: fixture.readiness?.reportId,
        ingressContractDigest: fixture.readiness?.ingressContractDigest,
        flowPath: fixture.flowPath,
        workspaceId: setup.defaultWorkspace.id,
      },
    });
    expect(job?.team.config.workflow?.verification.verifiedAt).toEqual(expect.any(String));
    expect(job?.team.config.workflow?.verification.verifiedAt).not.toBe("2000-01-01T00:00:00.000Z");
  });

  it("does not change ordinary job creation", async () => {
    const result = await jobTool("agent:main:aa:ordinary-job").execute("ordinary", {
      title: "Prepare ordinary report",
      description: "Prepare a report without Flowdown compilation.",
      autoRun: false,
    });
    const job = resultJson(result);

    expect(job.id).toEqual(expect.any(String));
    expect(job.team.config.workflow).toBeUndefined();
  });

  it("keeps ordinary corrections on the original run without Flowdown metadata", async () => {
    const callerSessionKey = callerIn("agent:main:aa:ordinary-correction");
    const created = await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "ordinary-coordinator-provider-run",
        childSessionKey: params.sessionKey!,
      })),
      setup.defaultWorkspace.localPath,
      { agentId: "main", sessionKey: callerSessionKey, projectId: setup.project.id },
    ).execute("create-ordinary-correction", {
      title: "Prepare ordinary correction",
      description: "Prepare a report, then accept a later correction.",
      project_id: setup.project.id,
    });
    const createdDetails = (created as any).details as {
      jobId: string;
      runId: string;
      coordinatorSessionKey: string;
    };
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(createdDetails.runId);
    const completedJob = await getJob(createdDetails.jobId);
    if (!completedJob) throw new Error("missing ordinary job");
    completedJob.status = "completed";
    await saveJob(completedJob);

    const resumed = await createJobRunTool(2).execute("resume-ordinary-correction", {
      jobId: createdDetails.jobId,
      resumeRunId: createdDetails.runId,
      task: "Correct one sentence in the report.",
    });
    expect(JSON.parse(String(resumed.content.at(-1)?.text))).toMatchObject({
      runId: createdDetails.runId,
      sessionKey: createdDetails.coordinatorSessionKey,
      resumed: true,
      nextAction: "send",
    });
    expect((await getJob(createdDetails.jobId))?.team.config.workflow).toBeUndefined();
  });

  it("resumes a rejected pre-acceptance compile on its original job and run", async () => {
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "preaccept-correction");
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId: "31000000-0000-4000-8000-000000000001",
      sourceHash: original.permit.sourceHash,
      planHash: "a".repeat(64),
    })).toMatchObject({ ok: true });
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    const completedJob = await getJob(running.jobId);
    if (!completedJob) throw new Error("missing pre-acceptance compile job");
    completedJob.status = "completed";
    await saveJob(completedJob);

    const amended = createSignedFlow({
      source: source.replace("first decision", "corrected decision"),
    });
    const result = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:preaccept-correction",
        projectId: setup.project.id,
      },
    ).execute("resume-preaccept-correction", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the re-sealed decision correction without rebuilding unaffected work.",
      workflow: { ...amended.workflow, operation: "compile" },
    });

    expect(JSON.parse(String(result.content.at(-1)?.text))).toMatchObject({
      runId: running.runId,
      sessionKey: running.coordinatorSessionKey,
      resumed: true,
      nextAction: "send",
    });
    expect((await getJob(running.jobId))?.team.config.workflow).toMatchObject({
      operation: "compile",
      verification: {
        sourceHash: amended.permit.sourceHash,
        reviewHash: amended.permit.reviewHash,
      },
    });
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toBeNull();
  });

  it("retires the stage it clears, so a re-sealed retry cannot strand its own compiler session", async () => {
    // #458: re-sealing a job cleared the compile-stage reservation while the
    // compiler task stayed claimed and its worker session stayed alive. That
    // session could then never accept a build -- the seal check had no stage to
    // match it against -- and it was told its session was not recognised, so the
    // customer's one authorised acceptance retry was spent on a refusal.
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "cleared-stage-retire");
    const taskId = "33000000-0000-4000-8000-000000000001";
    const workerSessionKey = "agent:flowdown-compiler:subagent:cleared-stage-worker";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the sealed source",
    });
    await updateTaskFields(running.jobId, taskId, {
      status: "claimed",
      assignedTo: "flowdown-compiler",
      sessionKey: workerSessionKey,
      claimedAt: new Date().toISOString(),
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: original.permit.sourceHash,
      planHash: "c".repeat(64),
    })).toMatchObject({ ok: true });
    recordWorkerSpawn({
      jobId: running.jobId,
      runId: running.runId,
      taskId,
      agentId: "flowdown-compiler",
      workerSessionKey,
      coordinatorSessionKey: running.coordinatorSessionKey,
    });
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);

    const amended = createSignedFlow({
      source: source.replace("first decision", "corrected decision"),
    });
    const resumed = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:cleared-stage-retire",
        projectId: setup.project.id,
      },
    ).execute("resume-cleared-stage", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Retry the sealed build after the acceptance failure.",
      workflow: { ...amended.workflow, operation: "compile" },
    });
    expect(JSON.parse(String(resumed.content.at(-1)?.text))).toMatchObject({ resumed: true });

    // The stage is gone, and so is everything that held it: no claimed task and
    // no live worker left pointing at a reservation that no longer exists.
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toBeNull();
    // `retired`, not `cancelled`: cancellation is an operator pause that
    // `job_resume` reverses by returning workers to `running`, and this session
    // must never come back that way -- its reservation is gone, so a revived row
    // could only ever be refused again.
    expect(getWorkerRunBySession(workerSessionKey)).toMatchObject({ status: "retired" });
    expect(reviveCancelledWorkerRuns({ jobId: running.jobId })).toMatchObject({ revived: 0 });
    expect(getWorkerRunBySession(workerSessionKey)).toMatchObject({ status: "retired" });
    expect((await listTasks(running.jobId)).find((task) => task.id === taskId)).toMatchObject({
      status: "pending",
      assignedTo: undefined,
      sessionKey: undefined,
    });

    // And the refusal now names the real cause, instead of telling a valid
    // worker that its own session was not recognised.
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("a cleared stage must never reach build acceptance");
    });
    expect(await createFlowBuildTool(
      workerSessionKey,
      "flowdown-compiler",
      runBuild,
    ).execute("cleared-stage-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: amended.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flowdown_build_stage_unreserved",
    });
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("names a stage reserved under another source revision as stale, not as a bad caller", async () => {
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const fixture = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(fixture.workflow, "stale-stage-revision");
    const taskId = "34000000-0000-4000-8000-000000000001";
    const workerSessionKey = "agent:flowdown-compiler:subagent:stale-stage-worker";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the sealed source",
    });
    // A stage held from an earlier revision of the same flow.
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: "d".repeat(64),
      planHash: "e".repeat(64),
    })).toMatchObject({ ok: true });
    recordWorkerSpawn({
      jobId: running.jobId,
      runId: running.runId,
      taskId,
      agentId: "flowdown-compiler",
      workerSessionKey,
      coordinatorSessionKey: running.coordinatorSessionKey,
    });

    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("a stale stage must never reach build acceptance");
    });
    expect(await createFlowBuildTool(
      workerSessionKey,
      "flowdown-compiler",
      runBuild,
    ).execute("stale-stage-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flowdown_build_stage_stale",
    });
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("refreshes an active Flowdown seal through job_provide_input", async () => {
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "active-seal-refresh");
    const taskId = "32000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the current decision",
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: original.permit.sourceHash,
      planHash: "b".repeat(64),
    })).toMatchObject({ ok: true });
    const coordinatorLog = resultJson(await createTaskLogTool(
      "coordinator",
      running.coordinatorSessionKey,
    ).execute("active-seal-evidence", {
      jobId: running.jobId,
      taskId,
      message: "Acceptance exposed an operator-only result contract decision.",
    }));
    expect(resultJson(await createJobRequestInputTool(undefined, {
      agentId: "coordinator",
      sessionKey: running.coordinatorSessionKey,
    }).execute("active-seal-request", {
      jobId: running.jobId,
      summary: "The result contract needs an operator decision.",
      questions: ["Which exact result envelope should callers receive?"],
      emergentEvidence: { activityId: coordinatorLog.activityId },
    }))).toMatchObject({ status: "ok", state: "pending-review" });

    const amended = createSignedFlow({
      source: source.replace("first decision", "operator-approved decision"),
    });
    const provided = resultJson(await createJobProvideInputTool(
      undefined,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:active-seal-refresh",
        projectId: setup.project.id,
      },
    ).execute("active-seal-answer", {
      jobId: running.jobId,
      answer: "Use the corrected result envelope.",
      workflow: { ...amended.workflow, operation: "compile" },
    }));

    expect(provided).toMatchObject({
      status: "ok",
      state: "resuming",
      workflowUpdated: true,
      sourceHash: amended.permit.sourceHash,
    });
    const stored = await getJob(running.jobId);
    expect(stored?.orchestrator?.pendingReview).toBeUndefined();
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toContain("Update the existing plan.md");
    expect(stored?.team.config.workflow?.verification).toMatchObject({
      sourceHash: amended.permit.sourceHash,
      reviewHash: amended.permit.reviewHash,
    });
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toMatchObject({
      taskId,
      sourceHash: amended.permit.sourceHash,
      planHash: null,
    });
  });

  it("requires coordinator-bound post-preflight task-log evidence before a Flowdown job can request input", async () => {
    expect(JobRequestInputInput.properties.emergentEvidence).toMatchObject({
      required: ["activityId"],
    });
    const fixture = createSignedFlow();
    const running = await createRunningFlowdownJob(fixture.workflow, "operator-evidence");
    const taskId = "30000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile and inspect runtime state",
    });
    const tool = createJobRequestInputTool(undefined, {
      agentId: "coordinator",
      sessionKey: running.coordinatorSessionKey,
    });
    const request = {
      jobId: running.jobId,
      summary: "A new runtime-only choice needs the operator.",
      questions: ["Keep the new remote state or replace it?"],
    };

    expect(resultJson(await tool.execute("missing-evidence", request))).toMatchObject({
      status: "error",
      error: "flowdown_emergent_evidence_required",
    });
    expect((await getJob(running.jobId))?.orchestrator?.pendingReview).toBeUndefined();

    await appendActivity(running.jobId, {
      id: "30000000-0000-4000-8000-000000000002",
      jobId: running.jobId,
      taskId,
      kind: "log",
      agent: "coordinator",
      message: "This was recorded before the sealed pre-flight.",
      timestamp: "2000-01-01T00:00:00.000Z",
      sessionKey: running.coordinatorSessionKey,
    });
    expect(resultJson(await tool.execute("old-evidence", {
      ...request,
      emergentEvidence: {
        activityId: "30000000-0000-4000-8000-000000000002",
      },
    }))).toMatchObject({
      status: "error",
      error: "flowdown_emergent_evidence_invalid",
    });

    const workerSessionKey = "agent:flowdown-compiler:subagent:operator-evidence-worker";
    await updateTaskFields(running.jobId, taskId, {
      status: "claimed",
      assignedTo: "flowdown-compiler",
      sessionKey: workerSessionKey,
    });
    const workerLog = resultJson(await createTaskLogTool(
      "flowdown-compiler",
      workerSessionKey,
    ).execute("worker-evidence", {
      jobId: running.jobId,
      taskId,
      message: "The worker observed an unexpected external state.",
    }));
    expect(workerLog).toMatchObject({
      logged: true,
      activityId: expect.any(String),
    });
    expect(resultJson(await tool.execute("worker-evidence", {
      ...request,
      emergentEvidence: { activityId: workerLog.activityId },
    }))).toMatchObject({
      status: "error",
      error: "flowdown_emergent_evidence_invalid",
    });

    const coordinatorLog = resultJson(await createTaskLogTool(
      "coordinator",
      running.coordinatorSessionKey,
    ).execute("coordinator-evidence", {
      jobId: running.jobId,
      taskId,
      message:
        "The remote system introduced conflicting state after the sealed readiness check.",
    }));
    expect(coordinatorLog).toMatchObject({
      logged: true,
      activityId: expect.any(String),
    });
    expect((await listActivities(running.jobId)).find(
      (activity) => activity.id === coordinatorLog.activityId,
    )).toMatchObject({
      kind: "log",
      sessionKey: running.coordinatorSessionKey,
    });

    expect(resultJson(await createJobRequestInputTool(undefined, {
      agentId: "coordinator",
      sessionKey: "agent:coordinator:subagent:another-run",
    }).execute("wrong-coordinator", {
      ...request,
      emergentEvidence: { activityId: coordinatorLog.activityId },
    }))).toMatchObject({
      status: "error",
      error: "flowdown_coordinator_required",
    });

    expect(resultJson(await tool.execute("emergent-evidence", {
      ...request,
      emergentEvidence: {
        activityId: coordinatorLog.activityId,
      },
    }))).toMatchObject({ status: "ok", state: "pending-review" });
    expect((await getJob(running.jobId))?.orchestrator?.pendingReview).toMatchObject({
      emergentEvidence: {
        activityId: coordinatorLog.activityId,
        runId: running.runId,
        taskId,
        recordedAt: expect.any(String),
      },
    });
  });

  // #602. The two doors #601 added were proven only by the live run on mai.
  // Both need a verified permit and a live run, which the fixtures above
  // already build, so the gap was the cases and not the scaffolding.
  it("refuses a workflow-less answer once the seal has drifted", async () => {
    // This is the door that stops the whole #601 cascade: without it an answer
    // alone resumes the coordinator against a stale seal and locks its plan.
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "seal-drift-refusal");
    const taskId = "34000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the sealed source",
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: original.permit.sourceHash,
      planHash: "d".repeat(64),
    })).toMatchObject({ ok: true });
    const coordinatorLog = resultJson(await createTaskLogTool(
      "coordinator",
      running.coordinatorSessionKey,
    ).execute("seal-drift-evidence", {
      jobId: running.jobId,
      taskId,
      message: "Acceptance exposed an operator-only decision.",
    }));
    expect(resultJson(await createJobRequestInputTool(undefined, {
      agentId: "coordinator",
      sessionKey: running.coordinatorSessionKey,
    }).execute("seal-drift-request", {
      jobId: running.jobId,
      summary: "The result contract needs an operator decision.",
      questions: ["Which exact result envelope should callers receive?"],
      emergentEvidence: { activityId: coordinatorLog.activityId },
    }))).toMatchObject({ status: "ok", state: "pending-review" });

    // REVIEW.md alone is enough: the door hashes both files on demand and
    // compares each against the seal independently, so a review-only edit
    // drifts without FLOW.md moving.
    const reviewPath = join(dirname(original.flowPath), "REVIEW.md");
    appendFileSync(reviewPath, "\n\nThe operator added a clarification after sealing.\n", "utf8");

    const refused = resultJson(await createJobProvideInputTool(
      undefined,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:seal-drift-refusal",
        projectId: setup.project.id,
      },
    ).execute("seal-drift-answer", {
      jobId: running.jobId,
      answer: "Use the corrected result envelope.",
    }));

    expect(refused).toMatchObject({ status: "error", error: "flowdown_seal_drifted" });
    // Both pairs, so the operator can see WHICH file moved rather than being
    // told only that something did. Here the source is unchanged and the
    // review is not.
    expect(refused.sealedSourceHash).toBe(original.permit.sourceHash);
    expect(refused.currentSourceHash).toBe(original.permit.sourceHash);
    expect(refused.sealedReviewHash).toBe(original.permit.reviewHash);
    expect(refused.currentReviewHash).not.toBe(original.permit.reviewHash);
    expect(refused.nextAction).toContain("workflow:");

    // Refused means refused: the review is still pending and the seal is intact.
    const stored = await getJob(running.jobId);
    expect(stored?.orchestrator?.pendingReview).toBeDefined();
    expect(stored?.team.config.workflow?.verification).toMatchObject({
      sourceHash: original.permit.sourceHash,
      reviewHash: original.permit.reviewHash,
    });
  });

  it("supersedes a live stage without stranding its worker", async () => {
    // The mirror of the cleared-stage case above. There the run was terminal
    // and everything holding the stage was retired; here the run is live, so
    // `refresh-active-stage` must keep the same worker and claim and only move
    // the reservation onto the new source hash.
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "supersede-active");
    const taskId = "35000000-0000-4000-8000-000000000001";
    const workerSessionKey = "agent:flowdown-compiler:subagent:supersede-active-worker";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the sealed source",
    });
    await updateTaskFields(running.jobId, taskId, {
      status: "claimed",
      assignedTo: "flowdown-compiler",
      sessionKey: workerSessionKey,
      claimedAt: new Date().toISOString(),
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: original.permit.sourceHash,
      planHash: "e".repeat(64),
    })).toMatchObject({ ok: true });
    recordWorkerSpawn({
      jobId: running.jobId,
      runId: running.runId,
      taskId,
      agentId: "flowdown-compiler",
      workerSessionKey,
      coordinatorSessionKey: running.coordinatorSessionKey,
    });
    // Deliberately NOT marking the run done: the whole point is a live run.

    const amended = createSignedFlow({
      source: source.replace("first decision", "superseded decision"),
    });
    const resumed = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:supersede-active",
        projectId: setup.project.id,
      },
    ).execute("resume-supersede-active", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the superseded decision to the in-flight stage.",
      workflow: { ...amended.workflow, operation: "compile" },
      supersedeActiveStage: true,
    });
    expect(JSON.parse(String(resumed.content.at(-1)?.text))).toMatchObject({ resumed: true });

    // The reservation survives, carrying the new hash.
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toMatchObject({
      taskId,
      sourceHash: amended.permit.sourceHash,
    });
    // The worker it belongs to is untouched: still the state recordWorkerSpawn
    // left it in, where the clear-stages path above would have made it
    // `retired`. Superseding a live stage must not retire its worker.
    expect(getWorkerRunBySession(workerSessionKey)).toMatchObject({ status: "spawning" });
    // And the task keeps its claim, so nothing has to re-claim to carry on.
    expect((await listTasks(running.jobId)).find((task) => task.id === taskId)).toMatchObject({
      status: "claimed",
      assignedTo: "flowdown-compiler",
      sessionKey: workerSessionKey,
    });
    expect((await getJob(running.jobId))?.team.config.workflow?.verification).toMatchObject({
      sourceHash: amended.permit.sourceHash,
      reviewHash: amended.permit.reviewHash,
    });
  });

  // #763. A job's compile stage stays reserved for the task it was dispatched
  // to, and the reservation outlives that task: once the task is done, the
  // stage has finished and can never accept another build. On the reporting
  // instance a revision re-sealed a LIVE run, which refreshed the finished
  // stage instead of clearing it. The coordinator was refused a fresh worker
  // ("resume that worker"), had the finished worker claim a new task instead,
  // and flow_build refused that with "the reserved compile task is done, not
  // claimed" and a task_retry remedy that acted on the task the worker held,
  // not the reserved one. Seven claim, refuse, fail and retry cycles followed.
  async function finishedCompileStageOnLiveRun(suffix: string) {
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, suffix);
    const baseBuild = createFlowBuild({
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      executionProjectId: setup.project.id,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        cwd: dirname(original.flowPath),
      },
      status: "built",
    });
    const finishedTaskId = "37000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: finishedTaskId,
      title: "Compile the sealed source",
    });
    const spawn = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: `${suffix}-first-worker`,
        childSessionKey: params.sessionKey!,
      })),
    ).execute(`spawn-${suffix}`, {
      jobId: running.jobId,
      taskId: finishedTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    }));
    const finishedWorkerSessionKey = spawn.workerSessionKey as string;
    // The build is accepted and the worker completes its task. The run is
    // deliberately left live: that is the case the terminal-run twin above
    // ("resumes the original coordinator for one plan-free correction") misses.
    await updateTaskFields(running.jobId, finishedTaskId, {
      status: "done",
      completedAt: new Date().toISOString(),
      result: "Build accepted.",
    });
    markWorkerTerminal({ workerSessionKey: finishedWorkerSessionKey, status: "done" });
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toMatchObject({ taskId: finishedTaskId });
    return { source, original, running, baseBuild, finishedTaskId, finishedWorkerSessionKey };
  }

  it("clears a finished compile stage when a revision re-seals a live run, so the revision gets a fresh worker (#763)", async () => {
    const { source, running, baseBuild } = await finishedCompileStageOnLiveRun("finished-stage-reseal");

    const revised = createSignedFlow({
      source: source.replace("first decision", "revised decision"),
    });
    const resumed = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:finished-stage-reseal",
        projectId: setup.project.id,
      },
    ).execute("resume-finished-stage", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the sealed correction and re-accept the build.",
      workflow: { ...revised.workflow, operation: "revise", baseBuildId: baseBuild.id },
      supersedeActiveStage: true,
    });
    expect(JSON.parse(String(resumed.content.at(-1)?.text))).toMatchObject({ resumed: true });

    // Nothing was in flight to keep, so the finished stage is cleared rather
    // than carried onto the new seal.
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toBeNull();

    // The door the correction move promises is open: one fresh coding worker
    // on a new task, accepted by flow_build.
    const correctionTaskId = "37000000-0000-4000-8000-000000000002";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: correctionTaskId,
      title: "Apply the sealed correction",
    });
    const correctionSpawn = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "finished-stage-reseal-correction-worker",
        childSessionKey: params.sessionKey!,
      })),
    ).execute("spawn-correction-after-finished-stage", {
      jobId: running.jobId,
      taskId: correctionTaskId,
      agentId: "flowdown-compiler",
      brief: "Load flowdown-revise, apply the sealed correction and re-accept.",
      taskType: "coding",
    }));
    expect(correctionSpawn).toMatchObject({ status: "ok", workerSessionKey: expect.any(String) });
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toMatchObject({
      taskId: correctionTaskId,
      sourceHash: revised.permit.sourceHash,
    });

    const runBuild = vi.fn(async (): Promise<any> => ({
      build: { id: "revised-build" },
      acceptance: null,
      triggers: { registered: 0, subscriptions: [] },
    }));
    expect(await createFlowBuildTool(
      correctionSpawn.workerSessionKey as string,
      "flowdown-compiler",
      runBuild,
    ).execute("accept-after-finished-stage", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: revised.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({ status: "ok", build: { id: "revised-build" } });
    expect(runBuild).toHaveBeenCalledOnce();
  });

  it("names a finished compile stage in its refusals instead of offering a resume that cannot work (#763)", async () => {
    const { original, running, finishedTaskId, finishedWorkerSessionKey } =
      await finishedCompileStageOnLiveRun("finished-stage-refusals");
    const newTaskId = "37000000-0000-4000-8000-000000000003";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: newTaskId,
      title: "Compile again",
    });

    // A second worker is still refused while the finished stage is reserved,
    // but the refusal must not send the coordinator back to the finished
    // worker: that worker has nothing left to resume.
    const spawnRefused = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async () => {
        throw new Error("a second compiler must not be spawned under a finished stage");
      }),
    ).execute("spawn-under-finished-stage", {
      jobId: running.jobId,
      taskId: newTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile the flow again.",
      taskType: "coding",
    }));
    expect(spawnRefused).toMatchObject({ status: "error", error: "flowdown_compiler_already_dispatched" });
    expect(spawnRefused.message).toContain(finishedTaskId);
    expect(spawnRefused.message).toContain("already done");
    expect(spawnRefused.message).toContain("job_run");
    expect(spawnRefused.message).not.toContain("Resume that worker");

    // What the coordinator did next on the reporting instance: the finished
    // worker session claims the new task itself. Its claim succeeds, and
    // flow_build refuses because the stage it checks is the finished one.
    expect(resultJson(await createTaskClaimTool(
      "flowdown-compiler",
      finishedWorkerSessionKey,
    ).execute("finished-worker-claims-new-task", {
      jobId: running.jobId,
      taskId: newTaskId,
      agentId: "flowdown-compiler",
    }))).toMatchObject({ task: { status: "claimed", sessionKey: finishedWorkerSessionKey } });

    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("a finished compile stage reached build acceptance");
    });
    const refused = await createFlowBuildTool(
      finishedWorkerSessionKey,
      "flowdown-compiler",
      runBuild,
    ).execute("build-under-finished-stage", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    }) as { status: string; error: string; message: string };
    expect(refused).toMatchObject({ status: "error", error: "flowdown_build_caller_inactive" });
    // It names the reserved task, which is not the one this session holds, and
    // says so; the old text read as "the task you just claimed is done".
    expect(refused.message).toContain(`${finishedTaskId} is done`);
    expect(refused.message).toContain(newTaskId);
    // task_retry cannot reopen a done task, and retrying the held task changes
    // nothing the gate reads, so the refusal must not offer it.
    expect(refused.message).not.toContain("task_retry");
    expect(refused.message).toContain("fresh compile stage");
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("still refuses to replace a live seal when the flag is absent", async () => {
    // The negative control for the case above. Without the flag the refusal
    // must stand AND name the exact call that would proceed, or an agent that
    // meant to supersede has to guess the parameter.
    const source = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nReturn the first decision.\n";
    const original = createSignedFlow({ source });
    const running = await createRunningFlowdownJob(original.workflow, "supersede-absent");
    const taskId = "36000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile the sealed source",
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId,
      sourceHash: original.permit.sourceHash,
      planHash: "f".repeat(64),
    })).toMatchObject({ ok: true });

    const amended = createSignedFlow({
      source: source.replace("first decision", "unflagged decision"),
    });
    const refused = resultJson(await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:supersede-absent",
        projectId: setup.project.id,
      },
    ).execute("resume-supersede-absent", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the decision without acknowledging the live stage.",
      workflow: { ...amended.workflow, operation: "compile" },
    }));

    expect(refused).toMatchObject({ error: "flowdown_correction_run_not_terminal" });
    expect(JSON.stringify(refused)).toContain("supersedeActiveStage: true");
    // The seal is untouched, so the refusal cost nothing.
    expect((await getJob(running.jobId))?.team.config.workflow?.verification).toMatchObject({
      sourceHash: original.permit.sourceHash,
    });
  });

  it("keeps ordinary job_request_input calls unchanged", async () => {
    const created = resultJson(await jobTool("agent:main:aa:ordinary-input").execute("ordinary-input", {
      title: "Prepare ordinary input request",
      description: "An ordinary job that may need an operator decision.",
      project_id: setup.project.id,
      autoRun: false,
    }));

    expect(resultJson(await createJobRequestInputTool().execute("ordinary-request", {
      jobId: created.id,
      summary: "The ordinary job needs an operator choice.",
      questions: ["Choose A or B?"],
    }))).toMatchObject({ status: "ok", state: "pending-review" });
  });

  it("routes an accepted Flowdown coordinator as reasoning work", async () => {
    const fixture = createSignedFlow();
    const sessionKey = callerIn("agent:main:aa:flowdown-coordinator-route");
    const startCoordinator = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: "coordinator-provider-run",
      childSessionKey: params.sessionKey!,
    }));
    const result = await createJobCreateTool(
      "main",
      sessionKey,
      2,
      sessionKey,
      startCoordinator,
      setup.defaultWorkspace.localPath,
      { agentId: "main", sessionKey, projectId: setup.project.id },
    ).execute("flowdown-route", {
      title: "Compile routed example",
      description: "Compile the reviewed Flowdown source.",
      members: [{ agentId: "flowdown-compiler", role: "compiler" }],
      workflow: fixture.workflow,
    });

    expect((result as any).details).toMatchObject({ status: "accepted" });
    expect(startCoordinator).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "coordinator",
      routeRole: "reasoning",
    }));
  });

  it("rejects a separate planner for a server-classified simple flow", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });
    const created = await createFlowdownJob(fixture.workflow);
    const job = await getJob(created.id as string);
    expect(job?.team.config.workflow?.verification.complexity).toMatchObject({
      mode: "simple",
      reason: null,
    });
    const spawn = vi.fn();

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:simple-flowdown-job",
      spawn,
    ).execute("spawn-unneeded-planner", {
      jobId: created.id,
      taskId: "plan-task",
      agentId: "flowdown-compiler",
      brief: "Plan the flow.",
      taskType: "research",
    });

    expect(resultJson(result)).toMatchObject({
      status: "error",
      error: "flowdown_planner_not_allowed",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("allows a reasoning planner gate for a server-classified complex flow", async () => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example

## Trigger

Manual run.

## Steps

### Pause

WAIT for one minute.
ON TIMEOUT: after one minute, STOP.
`,
    });
    const created = await createFlowdownJob(fixture.workflow);
    const job = await getJob(created.id as string);
    expect(job?.team.config.workflow?.verification.complexity).toMatchObject({
      mode: "complex",
      reason: "durable_wait_or_resume",
    });

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:complex-flowdown-job",
      vi.fn(),
    ).execute("spawn-planner", {
      jobId: created.id,
      taskId: "missing-plan-task",
      agentId: "flowdown-compiler",
      brief: "Plan the complex flow.",
      taskType: "research",
    });

    // Reaching ordinary task lookup proves the complexity gate allowed the planner.
    expect(resultJson(result)).toMatchObject({ status: "error", error: "not_found" });
  });

  it("allows exactly one coding worker for a simple flow", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "simple-cardinality");
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: "10000000-0000-4000-8000-000000000001",
      title: "Compile simple flow",
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: "10000000-0000-4000-8000-000000000002",
      title: "Duplicate simple compile",
    });
    let sequence = 0;
    const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: `simple-worker-${sequence += 1}`,
      childSessionKey: params.sessionKey!,
    }));
    const tool = createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      spawn,
    );

    const simpleSpawn = resultJson(await tool.execute("spawn-simple", {
      jobId: running.jobId,
      taskId: "10000000-0000-4000-8000-000000000001",
      agentId: "flowdown-compiler",
      brief: "Compile the simple flow.",
      taskType: "coding",
    }));
    expect(simpleSpawn).toMatchObject({ status: "ok", workerSessionKey: expect.any(String) });
    expect(resultJson(await tool.execute("spawn-simple-again", {
      jobId: running.jobId,
      taskId: "10000000-0000-4000-8000-000000000002",
      agentId: "flowdown-compiler",
      brief: "Compile it again.",
      taskType: "coding",
    }))).toMatchObject({
      status: "error",
      error: "flowdown_compiler_already_dispatched",
    });
    expect(spawn).toHaveBeenCalledTimes(1);

    const runBuild = vi.fn(async (): Promise<any> => ({
      build: { id: "simple-build" },
      acceptance: null,
      triggers: { registered: 0, subscriptions: [] },
    }));
    const buildTool = createFlowBuildTool(
      simpleSpawn.workerSessionKey as string,
      "flowdown-compiler",
      runBuild,
    );
    expect(await buildTool.execute("reject-legacy-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeInput: {},
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flow_build_failed",
      message: expect.stringContaining("modern smokeRuns"),
    });
    expect(runBuild).not.toHaveBeenCalled();
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")?.planHash).toBeNull();

    expect(await buildTool.execute("reject-missing-simple-plan", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flowdown_compile_context_stale",
      message: expect.stringContaining("canonical plan.md"),
    });
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")?.planHash).toBeNull();

    const compilePlan = await writeReadyCompilePlan(
      running.jobId,
      fixture.permit.sourceHash,
    );

    expect(await buildTool.execute("accept-simple-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({ status: "ok", build: { id: "simple-build" } });
    expect(runBuild).toHaveBeenCalledOnce();
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")?.planHash)
      .toMatch(/^[a-f0-9]{64}$/);

    const workerContext = {
      agentId: "flowdown-compiler",
      sessionKey: simpleSpawn.workerSessionKey as string,
      projectId: setup.project.id,
    };
    expect(resultJson(await createWorkspaceWriteFileTool(workerContext).execute("rewrite-bound-plan", {
      workspaceId: setup.defaultWorkspace.id,
      basePath: compilePlan.basePath,
      path: "plan.md",
      content: "changed after binding",
    }))).toMatchObject({
      error: "flowdown_compile_plan_locked",
      message: expect.stringContaining("bound context"),
    });
    expect(resultJson(await createWorkspaceEditFileTool(workerContext).execute("edit-bound-plan", {
      workspaceId: setup.defaultWorkspace.id,
      basePath: compilePlan.basePath,
      path: "plan.md",
      old_string: "Compile the sealed flow.",
      new_string: "Compile a different flow.",
    }))).toMatchObject({
      error: "flowdown_compile_plan_locked",
      message: expect.stringContaining("bound context"),
    });
  });

  it("resumes the original coordinator for one plan-free correction to a complex flow", async () => {
    const originalSource = `# Flow: preflight-example

## Trigger

Manual run.

## Steps

### Pause

WAIT for one minute.
ON TIMEOUT: after one minute, STOP.
`;
    const original = createSignedFlow({ source: originalSource });
    const running = await createRunningFlowdownJob(original.workflow, "focused-revision");
    const baseBuild = createFlowBuild({
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      executionProjectId: setup.project.id,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        cwd: dirname(original.flowPath),
      },
      status: "built",
    });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "planner",
      taskId: "30000000-0000-4000-8000-000000000001",
      sourceHash: original.permit.sourceHash,
    })).toMatchObject({ ok: true });
    expect(reserveFlowdownCompileDispatch({
      jobId: running.jobId,
      stage: "compiler",
      taskId: "30000000-0000-4000-8000-000000000002",
      sourceHash: original.permit.sourceHash,
    })).toMatchObject({ ok: true });

    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    const completedJob = await getJob(running.jobId);
    if (!completedJob) throw new Error("missing completed Flowdown job");
    completedJob.status = "completed";
    await saveJob(completedJob);

    const revised = createSignedFlow({
      source: originalSource.replace(
        "WAIT for one minute.",
        "Reject a blank attendee name.\nThen WAIT for one minute.",
      ),
    });
    const revisionWorkflow: FlowdownCompileWorkflowRequest = {
      ...revised.workflow,
      operation: "revise",
      baseBuildId: baseBuild.id,
    };
    const runResult = await createJobRunTool(
      2,
      setup.defaultWorkspace.localPath,
      {
        agentId: "main",
        sessionKey: "agent:main:aa:focused-revision",
        projectId: setup.project.id,
      },
    ).execute("resume-focused-revision", {
      jobId: running.jobId,
      resumeRunId: running.runId,
      task: "Apply the sealed attendee-name wording correction and re-accept the build.",
      workflow: revisionWorkflow,
    });
    const runDetails = JSON.parse(String(runResult.content.at(-1)?.text));
    expect(runDetails).toMatchObject({
      runId: running.runId,
      sessionKey: running.coordinatorSessionKey,
      resumed: true,
      nextAction: "send",
    });
    const resumedJob = await getJob(running.jobId);
    expect(resumedJob).toMatchObject({
      status: "active",
      team: {
        config: {
          workflow: {
            operation: "revise",
            baseBuildId: baseBuild.id,
            verification: {
              operation: "revise",
              baseBuildId: baseBuild.id,
            },
          },
        },
      },
    });
    expect(getFlowdownCompileDispatch(running.jobId, "planner")).toBeNull();
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")).toBeNull();
    expect((getDb().prepare("SELECT status FROM runs WHERE id = ?").get(running.runId) as { status: string }).status)
      .toBe("active");

    const plannerTaskId = "30000000-0000-4000-8000-000000000003";
    const correctionTaskId = "30000000-0000-4000-8000-000000000004";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: plannerTaskId,
      title: "Unnecessary revision planner",
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: correctionTaskId,
      title: "Apply focused correction",
    });
    const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: "focused-revision-worker",
      childSessionKey: params.sessionKey!,
    }));
    const workerTool = createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      spawn,
    );
    expect(resultJson(await workerTool.execute("reject-revision-planner", {
      jobId: running.jobId,
      taskId: plannerTaskId,
      agentId: "flowdown-compiler",
      brief: "Plan the wording correction.",
      taskType: "research",
    }))).toMatchObject({
      status: "error",
      error: "flowdown_revision_planner_not_allowed",
    });

    const compilerSpawn = resultJson(await workerTool.execute("spawn-revision-compiler", {
      jobId: running.jobId,
      taskId: correctionTaskId,
      agentId: "flowdown-compiler",
      brief: "Load flowdown-revise, apply the sealed correction and re-accept.",
      taskType: "coding",
    }));
    expect(compilerSpawn).toMatchObject({
      status: "ok",
      workerSessionKey: expect.any(String),
    });
    expect(spawn).toHaveBeenCalledOnce();

    const runBuild = vi.fn(async (): Promise<any> => ({
      build: { id: "revised-build" },
      acceptance: null,
      triggers: { registered: 0, subscriptions: [] },
    }));
    expect(await createFlowBuildTool(
      compilerSpawn.workerSessionKey as string,
      "flowdown-compiler",
      runBuild,
    ).execute("accept-focused-revision", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: revised.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "blank attendee", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({ status: "ok", build: { id: "revised-build" } });
    expect(runBuild).toHaveBeenCalledOnce();
    expect(getFlowdownCompileDispatch(running.jobId, "compiler")?.planHash).toBeNull();
  });

  it("rejects flow_build outside a verified Flowdown compiler job for every caller", async () => {
    const fixture = createSignedFlow();
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("unsealed caller reached build acceptance");
    });

    expect(await createFlowBuildTool(
      "agent:main:aa:ordinary-flow-build",
      "main",
      runBuild,
    ).execute("ordinary-cannot-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flowdown_preflight_required",
    });
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("redirects a direct flow_build attempt for an accepted flow to its original job", async () => {
    const originalSource = "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n";
    const original = createSignedFlow({ source: originalSource });
    const running = await createRunningFlowdownJob(original.workflow, "direct-build-revision-target");
    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    const completedJob = await getJob(running.jobId);
    if (!completedJob) throw new Error("missing completed Flowdown job");
    completedJob.status = "completed";
    await saveJob(completedJob);
    const baseBuild = createFlowBuild({
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: original.flowPath,
      executionProjectId: setup.project.id,
      sourceHash: original.permit.sourceHash,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        cwd: dirname(original.flowPath),
      },
      status: "built",
    });
    const revised = createSignedFlow({
      source: originalSource.replace("Process the input.", "Process the corrected input."),
    });
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("operator chat reached build acceptance");
    });

    expect(await createFlowBuildTool(
      "agent:main:aa:direct-build-revision-target",
      "main",
      runBuild,
    ).execute("redirect-direct-revision", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: revised.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "corrected branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    })).toMatchObject({
      status: "error",
      error: "flowdown_revision_requires_resume",
      jobId: running.jobId,
      resumeRunId: running.runId,
      baseBuildId: baseBuild.id,
      nextTool: "job_run",
    });
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("rejects a compiler admission when its persisted job lane is no longer active", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "stale-compiler-lane");
    const taskId = "11000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile stale-lane flow",
    });
    const spawn = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "stale-lane-worker",
        childSessionKey: params.sessionKey!,
      })),
    ).execute("spawn-stale-lane-compiler", {
      jobId: running.jobId,
      taskId,
      agentId: "flowdown-compiler",
      brief: "Compile the simple flow.",
      taskType: "coding",
    }));
    const workerSessionKey = spawn.workerSessionKey as string;
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("inactive compiler lane reached build acceptance");
    });
    const buildTool = createFlowBuildTool(workerSessionKey, "flowdown-compiler", runBuild);
    const buildParams = {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    };
    const expectInactive = async (callId: string) => {
      expect(await buildTool.execute(callId, buildParams)).toMatchObject({
        status: "error",
        error: "flowdown_build_caller_inactive",
      });
    };

    getDb().prepare("UPDATE runs SET status = 'done' WHERE id = ?").run(running.runId);
    await expectInactive("closed-run");
    getDb().prepare("UPDATE runs SET status = 'active' WHERE id = ?").run(running.runId);

    getDb().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(taskId);
    await expectInactive("completed-task");
    getDb().prepare("UPDATE tasks SET status = 'claimed' WHERE id = ?").run(taskId);

    getDb().prepare("UPDATE job_worker_runs SET status = 'done' WHERE workerSessionKey = ?").run(workerSessionKey);
    await expectInactive("ended-worker");
    getDb().prepare("UPDATE job_worker_runs SET status = 'running' WHERE workerSessionKey = ?").run(workerSessionKey);

    getDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(running.jobId);
    await expectInactive("completed-job");
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("restores the same compiler ledger after an automatic continuation or explicit retry", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "resumed-compiler-lane");
    const taskId = "12000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile resumed flow",
    });
    const spawn = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "resumed-compiler-worker",
        childSessionKey: params.sessionKey!,
      })),
    ).execute("spawn-resumed-compiler", {
      jobId: running.jobId,
      taskId,
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    }));
    const workerSessionKey = spawn.workerSessionKey as string;

    markWorkerTerminal({ workerSessionKey, status: "stale_unknown" });
    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey })).toMatchObject({
      status: "running",
      endedAt: undefined,
      error: undefined,
    });

    markWorkerTerminal({ workerSessionKey, status: "failed", error: "build turn ended" });
    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey })).toMatchObject({
      status: "failed",
    });
    await updateTaskFields(running.jobId, taskId, {
      status: "failed",
      completedAt: new Date().toISOString(),
      result: "build turn ended",
    });
    expect(resultJson(await createTaskRetryTool(
      "coordinator",
      running.coordinatorSessionKey,
    ).execute("retry-resumed-compiler", {
      jobId: running.jobId,
      taskId,
      reason: "Resume the same compiler session.",
    }))).toMatchObject({ retried: true, newStatus: "pending" });
    expect(resultJson(await createTaskClaimTool(
      "flowdown-compiler",
      workerSessionKey,
    ).execute("reclaim-resumed-compiler", {
      jobId: running.jobId,
      taskId,
      agentId: "flowdown-compiler",
    }))).toMatchObject({ task: { status: "claimed", sessionKey: workerSessionKey } });
    expect(getWorkerRunBySession(workerSessionKey)).toMatchObject({
      status: "running",
      endedAt: undefined,
      error: undefined,
    });
  });

  // D3. A worker whose FIRST turn fails ends `failed` in the ledger within a
  // second. Re-linking the same session with task_link_session reports success
  // and changes nothing (markWorkerLinked only promotes `spawning`), so
  // flow_build still refuses -- and it used to refuse with "job, run, task or
  // worker session is no longer active" over a job, run and task that were all
  // active, telling the coordinator to "retry and resume". This pins the
  // refusal naming the fact that is actually inactive and the one move that
  // revives a failed worker: task_retry, then a self-claim from this session.
  it("names the worker's terminal ledger row, not the whole lane, when only it is inactive", async () => {
    const fixture = createSignedFlow({
      source: "# Flow: preflight-example\n\n## Trigger\n\nManual run.\n\n## Steps\n\n### Process\n\nProcess the input.\n",
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "first-turn-failed-lane");
    const taskId = "13000000-0000-4000-8000-000000000001";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: taskId,
      title: "Compile after a failed first turn",
    });
    const spawn = resultJson(await createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "first-turn-failed-worker",
        childSessionKey: params.sessionKey!,
      })),
    ).execute("spawn-first-turn-failed", {
      jobId: running.jobId,
      taskId,
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    }));
    const workerSessionKey = spawn.workerSessionKey as string;
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("a failed worker reached build acceptance");
    });
    const buildTool = createFlowBuildTool(workerSessionKey, "flowdown-compiler", runBuild);
    const buildParams = {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    };

    // The first turn dies on its model call.
    markWorkerTerminal({ workerSessionKey, status: "failed", error: "All models failed (2)" });

    // The move a caller reaches for: re-link the same session. It succeeds and
    // revives nothing -- the control that this test is about the ledger row.
    expect(resultJson(await createTaskLinkSessionTool(
      "flowdown-compiler",
      workerSessionKey,
    ).execute("relink-failed-worker", { jobId: running.jobId, taskId }))).toMatchObject({
      linked: true,
    });
    expect(getWorkerRunBySession(workerSessionKey)).toMatchObject({ status: "failed" });

    const refused = await buildTool.execute("build-after-failed-turn", buildParams) as {
      status: string;
      error: string;
      message: string;
    };
    expect(refused).toMatchObject({ status: "error", error: "flowdown_build_caller_inactive" });
    expect(refused.message).toContain('ledger row is "failed"');
    expect(refused.message).toContain("the job, run and task are still active");
    expect(refused.message).toContain("task_retry");
    expect(refused.message).toContain("task_claim");
    // The move that the single-compiler invariant would refuse must not be
    // offered here (2026-07-31: the old text sent coordinators into it).
    expect(refused.message).not.toContain("fresh compile stage");
    expect(runBuild).not.toHaveBeenCalled();

    // The control on the other side of the same gate: when the JOB is the
    // inactive fact, the refusal says so instead, and the remedy changes.
    getDb().prepare("UPDATE job_worker_runs SET status = 'running' WHERE workerSessionKey = ?").run(workerSessionKey);
    getDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(running.jobId);
    const jobRefused = await buildTool.execute("build-after-job-closed", buildParams) as {
      error: string;
      message: string;
    };
    expect(jobRefused).toMatchObject({ error: "flowdown_build_caller_inactive" });
    expect(jobRefused.message).toContain("job is completed, not active");
    expect(jobRefused.message).not.toContain("ledger row");
    getDb().prepare("UPDATE jobs SET status = 'active' WHERE id = ?").run(running.jobId);
    expect(runBuild).not.toHaveBeenCalled();
  });

  it("enforces planner completion, compact context, build caller and one compiler for a complex flow", async () => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example

## Trigger

Manual run.

## Steps

### Pause

WAIT for one minute.
ON TIMEOUT: after one minute, STOP.
`,
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "complex-order");
    const plannerTaskId = "20000000-0000-4000-8000-000000000001";
    const secondPlannerTaskId = "20000000-0000-4000-8000-000000000002";
    const compilerTaskId = "20000000-0000-4000-8000-000000000003";
    const secondCompilerTaskId = "20000000-0000-4000-8000-000000000004";
    const unboundCompilerTaskId = "20000000-0000-4000-8000-000000000005";
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: plannerTaskId,
      title: "Plan complex flow",
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: secondPlannerTaskId,
      title: "Duplicate complex plan",
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: compilerTaskId,
      title: "Compile planned flow",
      dependsOn: [plannerTaskId],
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: secondCompilerTaskId,
      title: "Duplicate planned compile",
      dependsOn: [plannerTaskId],
    });
    await addFlowdownTask({
      jobId: running.jobId,
      runId: running.runId,
      id: unboundCompilerTaskId,
      title: "Compile without planner dependency",
    });
    let sequence = 0;
    const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: `complex-worker-${sequence += 1}`,
      childSessionKey: params.sessionKey!,
    }));
    const tool = createTaskSpawnWorkerTool(
      "coordinator",
      running.coordinatorSessionKey,
      spawn,
    );

    expect(resultJson(await tool.execute("compile-before-plan", {
      jobId: running.jobId,
      taskId: compilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile before planning.",
      taskType: "coding",
    }))).toMatchObject({ status: "error", error: "flowdown_planner_required" });

    const plannerSpawn = resultJson(await tool.execute("spawn-planner", {
      jobId: running.jobId,
      taskId: plannerTaskId,
      agentId: "flowdown-compiler",
      brief: "Write the compact compile context.",
      taskType: "research",
    }));
    expect(plannerSpawn).toMatchObject({ status: "ok", workerSessionKey: expect.any(String) });
    expect(resultJson(await tool.execute("spawn-second-planner", {
      jobId: running.jobId,
      taskId: secondPlannerTaskId,
      agentId: "flowdown-compiler",
      brief: "Plan it a second time.",
      taskType: "research",
    }))).toMatchObject({
      status: "error",
      error: "flowdown_planner_already_dispatched",
    });
    expect(resultJson(await tool.execute("compile-before-planner-complete", {
      jobId: running.jobId,
      taskId: compilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile while planning is active.",
      taskType: "coding",
    }))).toMatchObject({ status: "error", error: "flowdown_planner_incomplete" });

    await updateTaskFields(running.jobId, plannerTaskId, {
      status: "done",
      completedAt: new Date().toISOString(),
      result: "status=ready; compact plan persisted",
    });
    expect(resultJson(await tool.execute("compile-before-context", {
      jobId: running.jobId,
      taskId: compilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile without the persisted compact context.",
      taskType: "coding",
    }))).toMatchObject({ status: "error", error: "flowdown_compile_context_invalid" });

    const job = await getJob(running.jobId);
    const workflow = job?.team.config.workflow;
    const workspace = job?.workspaces[0];
    if (!job || !workflow || !workspace?.uri) throw new Error("missing complex Flowdown job context");
    const planDirectory = join(workspace.uri, workspace.path ?? "");
    const planPath = join(planDirectory, "plan.md");
    mkdirSync(planDirectory, { recursive: true });
    writeFileSync(planPath, `---
sourceHash: ${workflow.verification.sourceHash}
status: ready
---

### 1. Source and intent

The sealed source defines a resumable wait.

### 2. Resolved dependencies and ingress

All pre-flight dependencies are resolved.

### 3. Non-default design and safety decisions

Persist and resume the wait once.

### 4. Acceptance cases

Resume after the timer and stop.

### 5. Build constraints

Use the selected wait primitive.
`, "utf8");

    expect(resultJson(await createWorkspaceEditFileTool({
      agentId: "coordinator",
      sessionKey: running.coordinatorSessionKey,
      projectId: setup.project.id,
    }).execute("coordinator-amends-unbound-plan", {
      workspaceId: setup.defaultWorkspace.id,
      basePath: workspace.path,
      path: "plan.md",
      old_string: "Persist and resume the wait once.",
      new_string: "Persist and resume the wait exactly once.",
    }))).toMatchObject({
      replacements: 1,
    });

    expect(resultJson(await tool.execute("spawn-unbound-compiler", {
      jobId: running.jobId,
      taskId: unboundCompilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile without the planner dependency.",
      taskType: "coding",
    }))).toMatchObject({
      status: "error",
      error: "flowdown_compile_dependency_required",
    });

    const compilerSpawn = resultJson(await tool.execute("spawn-compiler", {
      jobId: running.jobId,
      taskId: compilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Read plan.md and compile the complex flow.",
      taskType: "coding",
    }));
    expect(compilerSpawn).toMatchObject({ status: "ok", workerSessionKey: expect.any(String) });
    expect(resultJson(await tool.execute("spawn-second-compiler", {
      jobId: running.jobId,
      taskId: secondCompilerTaskId,
      agentId: "flowdown-compiler",
      brief: "Compile it a second time.",
      taskType: "coding",
    }))).toMatchObject({
      status: "error",
      error: "flowdown_compiler_already_dispatched",
    });
    expect(spawn).toHaveBeenCalledTimes(2);

    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("unauthorised session or stale plan reached build acceptance");
    });
    const buildParams = {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "resume branch", input: {}, tape: [] }],
      project_id: setup.project.id,
    };
    expect(await createFlowBuildTool(
      plannerSpawn.workerSessionKey as string,
      "flowdown-compiler",
      runBuild,
    ).execute("planner-cannot-build", buildParams)).toMatchObject({
      status: "error",
      error: "flowdown_build_caller_invalid",
    });

    const beforeBuilds = (getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get() as { count: number }).count;
    const beforeTriggers = (getDb().prepare("SELECT COUNT(*) AS count FROM flow_trigger_state").get() as { count: number }).count;
    appendFileSync(planPath, "\nPlan changed after compiler dispatch.\n", "utf8");
    expect(await createFlowBuildTool(
      compilerSpawn.workerSessionKey as string,
      "flowdown-compiler",
      runBuild,
    ).execute("stale-plan-cannot-build", buildParams)).toMatchObject({
      status: "error",
      error: "flowdown_compile_context_stale",
    });
    expect(runBuild).not.toHaveBeenCalled();
    expect((getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get() as { count: number }).count)
      .toBe(beforeBuilds);
    expect((getDb().prepare("SELECT COUNT(*) AS count FROM flow_trigger_state").get() as { count: number }).count)
      .toBe(beforeTriggers);
  });

  it("accepts a valid plan above the former normal limit and keeps only an emergency size guard", async () => {
    const fixture = createSignedFlow({
      source: `# Flow: preflight-example

## Trigger

Manual run.

## Steps

### Pause

WAIT for one minute.
ON TIMEOUT: after one minute, STOP.
`,
    });
    const running = await createRunningFlowdownJob(fixture.workflow, "plan-safety-limit");
    const job = await getJob(running.jobId);
    const workspace = job?.workspaces[0];
    if (!job || !workspace?.uri) throw new Error("missing Flowdown job workspace");
    const planDirectory = join(workspace.uri, workspace.path ?? "");
    const planPath = join(planDirectory, "plan.md");
    mkdirSync(planDirectory, { recursive: true });

    const planWith = (detail: string) => `---
sourceHash: ${fixture.permit.sourceHash}
status: ready
---

### 1. Source and intent

Compile the sealed flow.

### 2. Resolved dependencies and ingress

All dependencies are resolved.

### 3. Non-default design and safety decisions

${detail}

### 4. Acceptance cases

Resume after the timer and stop.

### 5. Build constraints

Use the selected wait primitive.
`;

    const validPlan = planWith("Decision evidence. ".repeat(600));
    expect(Buffer.byteLength(validPlan, "utf8")).toBeGreaterThan(8 * 1024);
    writeFileSync(planPath, validPlan, "utf8");
    expect(verifyFlowdownCompileContext(job, fixture.permit.sourceHash)).toMatchObject({
      ok: true,
    });

    writeFileSync(planPath, planWith("Copied context. ".repeat(2_300)), "utf8");
    expect(verifyFlowdownCompileContext(job, fixture.permit.sourceHash)).toEqual({
      ok: false,
      reason: expect.stringContaining("32 KiB safety limit"),
    });
  });

  it("rechecks the source and review before task claim or worker spawn", async () => {
    const fixture = createSignedFlow();
    const created = await createFlowdownJob(fixture.workflow);
    appendFileSync(fixture.flowPath, "\nChanged after job creation.\n", "utf8");
    const spawn = vi.fn();

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:flowdown-job",
      spawn,
    ).execute("spawn-stale", {
      jobId: created.id,
      taskId: "compile-task",
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    });

    expect(resultJson(result)).toMatchObject({
      status: "error",
      error: "flowdown_preflight_stale",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects flow_build when the sealed source changes after worker spawn", async () => {
    const fixture = createSignedFlow();
    const callerSessionKey = callerIn("agent:main:aa:sealed-flowdown-build");
    const created = await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      vi.fn(async (params: { sessionKey?: string }) => ({
        runId: "coordinator-provider-run",
        childSessionKey: params.sessionKey!,
      })),
      setup.defaultWorkspace.localPath,
      { agentId: "main", sessionKey: callerSessionKey, projectId: setup.project.id },
    ).execute("create-sealed-flowdown", {
      title: "Compile sealed Flowdown source",
      description: "Compile the exact operator-reviewed source.",
      members: [{ agentId: "flowdown-compiler", role: "compiler" }],
      workflow: fixture.workflow,
    });
    const details = (created as any).details as {
      status: string;
      jobId: string;
      runId: string;
      coordinatorSessionKey: string;
    };
    expect(details.status).toBe("accepted");

    const workerSessionKey = "agent:flowdown-compiler:subagent:sealed-flowdown-worker";
    expect(reserveFlowdownCompileDispatch({
      jobId: details.jobId,
      stage: "compiler",
      taskId: "22222222-2222-4222-8222-222222222222",
      sourceHash: fixture.permit.sourceHash,
    })).toMatchObject({ ok: true });
    recordWorkerSpawn({
      jobId: details.jobId,
      runId: details.runId,
      taskId: "22222222-2222-4222-8222-222222222222",
      agentId: "flowdown-compiler",
      workerSessionKey,
      coordinatorSessionKey: details.coordinatorSessionKey,
    });
    appendFileSync(fixture.flowPath, "\nChanged after worker spawn.\n", "utf8");

    const beforeBuilds = (getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get() as { count: number }).count;
    const beforeTriggers = (getDb().prepare("SELECT COUNT(*) AS count FROM flow_trigger_state").get() as { count: number }).count;
    const runBuild = vi.fn(async (): Promise<never> => {
      throw new Error("stale source reached build acceptance");
    });
    const result = await createFlowBuildTool(
      workerSessionKey,
      "flowdown-compiler",
      runBuild,
    ).execute("accept-stale-build", {
      workspaceId: setup.defaultWorkspace.id,
      flowName: "preflight-example",
      flowPath: fixture.flowPath,
      artifact: { command: "node", args: ["artifact.mjs"] },
      smokeRuns: [{ name: "main branch", input: {}, tape: [] }],
    });

    expect(result).toMatchObject({
      status: "error",
      error: "flowdown_preflight_stale",
    });
    expect(runBuild).not.toHaveBeenCalled();
    expect((getDb().prepare("SELECT COUNT(*) AS count FROM flow_builds").get() as { count: number }).count)
      .toBe(beforeBuilds);
    expect((getDb().prepare("SELECT COUNT(*) AS count FROM flow_trigger_state").get() as { count: number }).count)
      .toBe(beforeTriggers);
  });

  it("rechecks the server-created readiness snapshot before worker spawn", async () => {
    const fixture = createSignedFlow();
    const created = await createFlowdownJob(fixture.workflow);
    const job = await getJob(created.id as string);
    if (!job?.team.config.workflow?.readiness) throw new Error("missing persisted Flowdown workflow");
    job.team.config.workflow.readiness = {
      ...job.team.config.workflow.readiness,
      sourceHash: "b".repeat(64),
    };
    await saveJob(job);
    const spawn = vi.fn();

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:readiness-job",
      spawn,
    ).execute("spawn-stale-readiness", {
      jobId: created.id,
      taskId: "compile-task",
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    });

    expect(resultJson(result)).toMatchObject({
      status: "error",
      error: "flowdown_readiness_stale",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not depend on ephemeral issuance rows after job creation", async () => {
    const fixture = createSignedFlow();
    const created = await createFlowdownJob(fixture.workflow);
    getDb().exec("DELETE FROM flow_readiness_reports; DELETE FROM flow_dispatch_permits;");

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:restored-flowdown-job",
      vi.fn(),
    ).execute("spawn-restored", {
      jobId: created.id,
      taskId: "missing-task",
      agentId: "flowdown-compiler",
      brief: "Compile the flow.",
      taskType: "coding",
    });

    expect(resultJson(result)).toMatchObject({ status: "error", error: "not_found" });
  });

  it("rejects direct compiler dispatch from an ordinary job", async () => {
    const created = resultJson(await jobTool("agent:main:aa:ordinary-dispatch").execute("ordinary", {
      title: "Prepare ordinary notes",
      description: "This job has no Flowdown pre-flight.",
      project_id: setup.project.id,
      autoRun: false,
    }));
    const spawn = vi.fn();

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      "agent:coordinator:subagent:ordinary-job",
      spawn,
    ).execute("spawn-compiler", {
      jobId: created.id,
      taskId: "compile-task",
      agentId: "flowdown-compiler",
      brief: "Compile a flow.",
      taskType: "coding",
    });

    expect(resultJson(result)).toMatchObject({
      status: "error",
      error: "flowdown_preflight_required",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});
