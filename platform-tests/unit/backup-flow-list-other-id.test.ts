/**
 * A flow names a contact list by its id. When an import finds the backup's list
 * here under another id, the imported flow reaches nobody, which is what the
 * plan's warning says; set to the list that's here and built again, it reaches
 * that list's contacts, which is the way out the warning names.
 *
 * Real export, import, build acceptance and flow runs. The flow's files are
 * ready-made: that an agent changes and builds a flow when asked isn't shown.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { DEFAULT_PROJECT_ID, linkEntity } from "player-one/plugin-sdk/projects";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startExport } from "../../runtime/src/backup/export.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../../runtime/src/backup/import.js";
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { createContact, createContactList } from "../../runtime/src/flowdown/runtime/contacts.js";
import { getRun } from "../../runtime/src/flowdown/store/runs.js";
import {
  createFlowdownCompilerBuildAdmission,
  registerFlowRuntimeGateway,
  runFlowBuild,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { registerContactsVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/contactsVerbs.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

const WORKSPACE = "ws-invites";
const FLOW = "send-invites";

let tmpDir: string;
let artifactRoot: string;
let flowDir: string;
let call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The flow's code: finds everyone in the list `bindings.json` names, and saves whom it found. */
const ARTIFACT = `
import { readFileSync } from "node:fs";
const { guestsListId } = JSON.parse(readFileSync(new URL("./bindings.json", import.meta.url), "utf8"));
async function call(method, params) {
  const res = await fetch(process.env.FLOWDOWN_RUNTIME_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowdown-grant": process.env.FLOWDOWN_CAPABILITY_GRANT },
    body: JSON.stringify({ method, params: { runId: process.env.PLAYER_ONE_RUN_ID, ...params } }),
  });
  const body = await res.json();
  if (!res.ok || !body.ok) throw new Error(body?.error?.message ?? "failed");
  return body.payload;
}
const { contacts } = await call("flow.runtime.contacts.find", { listId: guestsListId, all: true });
const people = contacts.map((contact) => contact.displayName).sort();
await call("flow.runtime.saveResult", { result: { ok: true, code: "done", people } });
`;

function writeFlow(guestsListId: string): void {
  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.writeFileSync(
    nodePath.join(flowDir, "FLOW.md"),
    `# Flow: ${FLOW}\n\n> Finds the guests.\n\n## Shape\nllm-stepped\n\n## Steps\n\n### Find\nFind everyone in the list.\n`,
  );
  nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), ARTIFACT);
  nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), JSON.stringify({ guestsListId }));
}

async function build(): Promise<void> {
  const accepted = await runFlowBuild(
    {
      workspaceId: WORKSPACE,
      flowName: FLOW,
      flowPath: nodePath.join(flowDir, "FLOW.md"),
      executionProjectId: DEFAULT_PROJECT_ID,
      shape: "llm-stepped",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
      smokeRuns: [{ name: "find the guests", input: {}, tape: [] }],
    },
    createFlowdownCompilerBuildAdmission({ origin: "operator", passedOn: false }),
  );
  expect(accepted.acceptance?.status).toBe("passed");
}

/** Runs the flow's accepted build and answers whom it found. */
async function peopleFound(): Promise<unknown> {
  const { run } = await call("flow.runs.start", { workspaceId: WORKSPACE, flowName: FLOW });
  const { id } = run as { id: string };
  await expect
    .poll(() => getRun(id)?.status, { timeout: 15_000 })
    .toMatch(/^(completed|failed)$/);
  expect(getRun(id)?.status).toBe("completed");
  return (getRun(id)?.output as { people?: unknown } | undefined)?.people;
}

function addList(id: string, people: string[]): void {
  createContactList({ id, name: "Event guests" });
  for (const displayName of people) {
    createContact({ listId: id, displayName, kind: "external" });
  }
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-list-other-id-"));
  artifactRoot = nodePath.join(tmpDir, "builds");
  const workspaceDir = nodePath.join(tmpDir, "workspace");
  flowDir = nodePath.join(workspaceDir, "flows", FLOW);
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setFlowBuildArtifactRootForTests(artifactRoot);
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "data", "orchestration.db"));
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, isDefault, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
    )
    .run(WORKSPACE, WORKSPACE, "Invites", workspaceDir, now, now);
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());

  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<void> | void>();
  const api = {
    registerGatewayMethod: (name: string, handler: (args: Record<string, unknown>) => Promise<void> | void) => {
      handlers.set(name, handler);
    },
    on() {},
    logger: { info() {}, warn() {} },
    runtime: {},
  };
  registerFlowRuntimeGateway(api as never);
  registerContactsVerbs(api as never);
  call = async (method, params) => {
    let answer: { ok: boolean; payload?: unknown } | undefined;
    await handlers.get(method)!({
      params,
      respond: (ok: boolean, payload?: unknown) => {
        answer = { ok, payload };
      },
    });
    expect(answer?.ok, JSON.stringify(answer?.payload)).toBe(true);
    return answer!.payload as Record<string, unknown>;
  };
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  setFlowBuildArtifactRootForTests(null);
  removeFlowBuildArtifactDirectory(artifactRoot);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

it("finds nobody after the import, and the contacts of the list that's here once it is set to it and built again", async () => {
  // The other installation: its own list, and a built flow that names it.
  addList("clist_theirs", ["Cleo"]);
  writeFlow("clist_theirs");
  await build();
  expect(await peopleFound()).toEqual(["Cleo"]);
  linkEntity("workspace", WORKSPACE, DEFAULT_PROJECT_ID);
  linkEntity("flow", `${WORKSPACE}::${FLOW}`, DEFAULT_PROJECT_ID);
  linkEntity("contact_list", "clist_theirs", DEFAULT_PROJECT_ID);
  const record = await new Promise<ExportRecord>((resolve, reject) => {
    startExport({
      selection: { flows: [`${WORKSPACE}::${FLOW}`], contactLists: ["clist_theirs"] },
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      actor: "tester",
      platformVersion: "test",
      onComplete: (done) => (done.status === "ready" ? resolve(done) : reject(new Error(done.error ?? "export failed"))),
    });
  });

  // This installation: a list of the same name under an id of its own, and no such flow.
  const db = getOrchestrationDb();
  for (const table of ["contact_channels", "contacts", "flow_trigger_state", "flow_builds"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM contact_lists WHERE id = 'clist_theirs'").run();
  nodeFs.rmSync(flowDir, { recursive: true, force: true });
  addList("clist_ours", ["Ana", "Ben"]);

  const { id: importId } = createImportRecord("tester");
  const exported = nodePath.join(orchestrationDataDir(), "backups", "exports", record.id);
  for (const part of nodeFs.readdirSync(exported).filter((name) => name.startsWith("export-") && name.endsWith(".zip"))) {
    const staged = nodePath.join(importStagingDir(importId), part);
    nodeFs.copyFileSync(nodePath.join(exported, part), staged);
    await onPartUploaded(importId, staged, part);
  }
  await previewImport(importId);
  const resolution = { perEntity: {}, missingDeps: "abort" as const };
  const plan = planImport(importId, resolution)!;
  expect(plan.warnings).toMatchObject([{ code: "contact_list_other_id", sourceName: "Event guests", targetId: "clist_ours" }]);
  await applyImport(importId, { ...resolution, expectedPlan: plan });

  expect(await peopleFound()).toEqual([]);

  writeFlow("clist_ours");
  await build();
  expect(await peopleFound()).toEqual(["Ana", "Ben"]);
}, 60_000);
