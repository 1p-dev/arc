import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

function readSkill(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

describe("Flowdown compiler workflow skills", () => {
  it("uses one coding context for simple flows and one planner only for complex flows", () => {
    const coordinator = readSkill("runtime/assets/skills/flowdown-compile-coordinator/SKILL.md");

    expect(coordinator).toContain("Simple path: one coding worker");
    expect(coordinator).toContain("Complex path: reasoning planner, then coding worker");
    expect(coordinator).toContain('taskType:"research"');
    expect(coordinator).toContain('taskType:"coding"');
    expect(coordinator).toContain("One canonical job `plan.md`; never copy it beside `FLOW.md`");
    expect(coordinator).toContain("A missing verification record");
    expect(coordinator).toContain("must not become a job callback");
    expect(coordinator).toContain("Do not rerun `flowdown_check_capabilities` or prebuild readiness");
    expect(coordinator).toContain('"emergentEvidence"');
    expect(coordinator).toContain('task_log({jobId, taskId, message:');
    expect(coordinator).toContain('"activityId": "<task_log activityId>"');
    expect(coordinator).toContain("same coordinator session and a task in the current run after the sealed pre-flight");
    expect(coordinator).toContain("You may amend a planning error before compiler dispatch");
    expect(coordinator).toContain("Do not update either plan during worker close-out");
    // The agent-shape arm. The only written statement of it lived in
    // `flow_build`'s own tool description, so a compiler reading the skill saw
    // one path -- write an artifact -- and no sign that the other exists.
    expect(coordinator).toContain(
      "For an AGENT-shape flow (`shape: agent` in the `FLOW.md`) the compiler omits `artifact` from `flow_build`",
    );
    expect(coordinator).toContain("instantiates the shared concierge backbone");
    expect(coordinator).not.toContain('"whyAfterPreflight"');
    expect(coordinator).not.toContain('"kind": "runtime-discovery"');

    const genericCoordinator = readSkill("runtime/assets/skills/job-coordinator/SKILL.md");
    expect(genericCoordinator).toContain("Only its active coordinator may escalate");
    expect(genericCoordinator).toContain("returned `activityId` as `emergentEvidence`");
  });

  it("keeps planning compact and readiness evidence typed", () => {
    const plan = readSkill("runtime/assets/skill-data/flowdown-compile-plan/SKILL.md");
    const preflight = readSkill("runtime/assets/skill-data/flowdown-compiler-preflight/SKILL.md");
    const system = readSkill("runtime/assets/skills/flowdown-compiler-system/SKILL.md");

    expect(plan).toContain("Use exactly these five sections");
    expect(plan).toContain("Do not copy it into the flow directory");
    expect(plan).toContain("Do not load the Node compiler, artifact, config, logging and every provider skill");
    expect(plan).toContain("Do not add a second obligations table");
    expect(plan).toContain("every rejection or safety guard has a paired nearby pass case");
    expect(plan).toContain("there is no outcome, completion, test-result");
    expect(plan).toContain("do not update it during close-out");
    expect(preflight).toContain("flowdown_check_readiness");
    expect(preflight).toContain("read-only");
    expect(preflight).toContain("readyForActivation");
    expect(preflight).toContain("readyForLive");
    expect(preflight).toContain("every distinct outbound channel/account route");
    expect(preflight).toContain("the same `delivery` entries");
    expect(system).toContain("provider, ingress and declared delivery-account evidence");
    expect(system).toContain("never in activation");
  });

  it("requires independent acceptance cases and rejects the old coverage-table contract", () => {
    const node = readSkill("runtime/assets/skills/flowdown-compiler-node/SKILL.md");
    const artifact = readSkill("runtime/assets/skill-data/flowdown-compiler-artifact/SKILL.md");

    expect(node).toContain("separate `manifest.smokeRuns[]` entry");
    expect(node).toContain("Confirm every returned run passed");
    expect(node).toContain("Keep fixture IDs stable across retries");
    expect(node).toContain("The analyser does not traverse imports");
    expect(node).toContain("Do not repeat the plan, coverage rows, revision history");
    expect(artifact).toContain("executes cases independently and in order");
    expect(artifact).toContain("Never flatten branches into one tape");
    expect(artifact).toContain("one nearby valid case that must return its full successful result");
    expect(artifact).toContain("Use `x.result` for custom `ScenarioRunner` assertions");
    expect(artifact).not.toContain("Coverage Contract");
  });

  it("keeps the shared job plan at the supplied base path", () => {
    const planUpdate = readSkill("runtime/assets/skills/plan-update/SKILL.md");

    expect(planUpdate).toContain('workspace_read_file(workspaceId, basePath, "plan.md")');
    expect(planUpdate).toContain("never at the shared workspace root");
    expect(planUpdate).not.toContain("plan.md` is ALWAYS at the workspace root");
  });

  it("completes operator questions interactively before creating the job", () => {
    const entry = readSkill("runtime/assets/skills/flowdown-compile/SKILL.md");
    const buildChat = readSkill("runtime/assets/skill-data/flow-build-chat/SKILL.md");

    expect(entry).toContain("Complete the operator pre-flight");
    expect(entry).toContain("Do not create a compile job while a foreseeable operator question remains");
    expect(entry).toContain("readyForJobDispatch: true");
    expect(entry).toContain('"dispatchPermit"');
    expect(entry).toContain('"readiness"');
    expect(entry).toContain("not a task plan; the specialist coordinator owns the execution shape");
    expect(entry).toContain("This is a managed Flowdown compile; use flowdown-compile-coordinator");
    expect(entry).toContain("one entry per distinct channel/account route");
    expect(entry).toContain('A blank contact account means `accountId:"default"`');
    expect(entry).toContain("Send it once during this interactive pre-flight");
    expect(entry).toContain("Activation only reruns read-only readiness");
    expect(entry).toContain("delivery routes: <channel/account pairs or none");
    expect(entry).not.toContain("Classify simple versus complex deterministically");
    expect(buildChat).toContain("## Operator pre-flight");
    expect(buildChat).toContain("- Unresolved operator inputs: none");
    expect(buildChat).toContain("The job system is not an extension of this interview");
    expect(buildChat).toContain("use `todo` before the first pause");
    expect(buildChat).toContain("Await the accepted build");
    expect(buildChat).toContain("Coordinator and compiler progress remains in job tasks");

    const whatsapp = readSkill("runtime/assets/skills/whatsapp-connect/SKILL.md");
    expect(whatsapp).toContain("WhatsApp contact accounts are channel-specific");
    expect(whatsapp).toContain("never copy an account such as `main` from Telegram");
    expect(whatsapp).toContain("must use the stored WhatsApp address and the same `accountId`");
  });

  it("keeps trigger diagnostics neutral until bounded evidence identifies a mechanism", () => {
    const entry = readSkill("runtime/assets/skills/flowdown-compile/SKILL.md");
    const preflight = readSkill("runtime/assets/skill-data/flowdown-compiler-preflight/SKILL.md");

    expect(entry).toContain("recorded execution-process error: <stable code or none>; runtime diagnostics: pass | block | unknown");
    expect(entry).toContain("say it *might* be a platform issue");
    expect(preflight).toContain("Do not label ownership or add a free-form cause");
    expect(`${entry}\n${preflight}`).not.toContain("platform-side");
  });

  it("keeps reference channel triggers inside the sealed ingress contract", () => {
    const examples = [
      ["approval-request", "requester@example.com"],
      ["race-asks", "reporter@example.com"],
      ["message-triage", "notifications@example.com"],
      ["sub-flow-compose", "requester@example.com"],
    ] as const;

    for (const [name, sender] of examples) {
      const manifest = JSON.parse(readSkill(`runtime/assets/flowdown/runtime/js/lib/examples/${name}/manifest.json`));
      const subscription = manifest.triggerSubscriptions[0];
      expect(subscription).toMatchObject({
        eventType: "channel.message",
        channel: "email",
        filter: {
          source: "channel",
          channel: "email",
          accountId: "default",
          from: [sender],
          messageType: "text",
        },
      });
    }

    const slackManifest = JSON.parse(
      readSkill("runtime/assets/flowdown/runtime/js/lib/examples/cli-inspect/manifest.json"),
    );
    expect(slackManifest.triggerSubscriptions[0]).toMatchObject({
      eventType: "channel.message",
      channel: "slack",
      filter: {
        source: "channel",
        channel: "slack",
        accountId: "default",
        from: ["operator"],
        chatId: "ops-room",
        messageType: "text",
      },
    });
  });

  it("defaults reference reasoning to passthrough while retaining named-agent opt-in", () => {
    const examples = [
      "approval-request",
      "batch-report",
      "cli-inspect",
      "message-triage",
      "race-asks",
      "sub-flow-compose",
      "webhook-triggered",
    ];

    for (const name of examples) {
      const bindings = JSON.parse(
        readSkill(`runtime/assets/flowdown/runtime/js/lib/examples/${name}/bindings.json`),
      );
      const schema = JSON.parse(
        readSkill(`runtime/assets/flowdown/runtime/js/lib/examples/${name}/bindings.schema.json`),
      );
      expect(bindings.reasoningAgentId).toBe("");
      expect(schema.properties.reasoningAgentId.default).toBe("");
    }

    for (const name of examples.filter((name) => name !== "message-triage")) {
      const smokeBindings = JSON.parse(
        readSkill(`runtime/assets/flowdown/runtime/js/lib/examples/${name}/bindings.smoke.json`),
      );
      expect(smokeBindings.reasoningAgentId).toBe("");
    }

    const raceBindings = JSON.parse(
      readSkill("runtime/assets/flowdown/runtime/js/lib/examples/race-asks/bindings.json"),
    );
    expect(raceBindings.triageAgentId).toBe("");
  });
});
