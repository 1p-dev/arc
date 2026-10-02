// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Flows and the providers they dispatch through. A flow's id is composite,
// so the id helpers live here with the packer that mints them.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { getOrchestrationDb as getDb, sqlParams } from "../easy-db/orchestration-store.js";
import { assertFlowBuildArtifactIntegrity } from "../flowdown/builds/artifacts.js";
import { getLatestSuccessfulFlowBuild } from "../flowdown/builds/registry.js";
import { listFlows, type FlowSummary } from "../flowdown/list.js";
import { getFlowProvider, listFlowProviders } from "../flowdown/store/provider-registry.js";
import type { FlowTriggerRuntimeState } from "../flowdown/store/trigger-registry.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { depId } from "./manifest.js";
import { loadWorkspace } from "./pack-entities.js";
import { isSecretPath, leftOutAsSecret, walkFilesAsync } from "./pack-files.js";
import type { EntityPacker } from "./pack-types.js";
import { countFromAll, listPageFromAll } from "./paging.js";
import { redactSecrets } from "./redact.js";
import { sha256Buffer } from "./zip-stream.js";

// ---------------------------------------------------------------------------
// Flow packer: authored flow source dir (FLOW.md + siblings + vendored runtime)
// + the latest successful build row. Run history is intentionally excluded.
// ---------------------------------------------------------------------------

// A flow's id is `<workspaceId>::<flowName>` — flowName is only unique per
// workspace. parseDepId splits on the FIRST ":", so `flow:ws::name` parses back
// to type="flow", id="ws::name" correctly.
export const FLOW_ID_SEP = "::";

export function makeFlowId(workspaceId: string, flowName: string): string {
  return `${workspaceId}${FLOW_ID_SEP}${flowName}`;
}

export function splitFlowId(id: string): { workspaceId: string; flowName: string } {
  const i = id.indexOf(FLOW_ID_SEP);
  if (i < 0) {
    return { workspaceId: "", flowName: id };
  }
  return {
    workspaceId: id.slice(0, i),
    flowName: id.slice(i + FLOW_ID_SEP.length),
  };
}

/**
 * A flow id (`<workspaceId>::<flowName>`) is NOT a safe path segment — flowName
 * can contain spaces and ":" (illegal in Windows filenames). Map it to a single
 * filesystem-safe segment, suffixed with a hash of the full id so distinct ids
 * never collide. pack and apply both call this, so the path always matches.
 */
export function flowArchiveSegment(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safe}.${sha256Buffer(id).slice(0, 8)}`;
}

export function assertPortableFlowSourceRoot(flowDir: string, workspaceDir: string): void {
  if (lstatSync(flowDir).isSymbolicLink()) {
    throw new Error(`flow source root must not be a symbolic link: ${flowDir}`);
  }
  const canonicalWorkspaceDir = realpathSync(workspaceDir);
  const canonicalFlowDir = realpathSync(flowDir);
  const canonicalFlowRelative = relative(canonicalWorkspaceDir, canonicalFlowDir);
  if (
    canonicalFlowRelative === ".." ||
    canonicalFlowRelative.startsWith(`..${sep}`) ||
    isAbsolute(canonicalFlowRelative)
  ) {
    throw new Error(`flow source root escapes its workspace: ${flowDir}`);
  }
}

export interface PortableFlowTriggerState {
  subscriptionIndex: number;
  triggerType: string;
  state: FlowTriggerRuntimeState;
  fireCount: number;
  lastFiredAt: number | null;
  registeredAt: number;
}

/** One backup run's listing of the flows, taken the first time the run asks (`withFlowListing`). */
const runListing = new AsyncLocalStorage<{ flows: Promise<FlowSummary[]> | null }>();

/**
 * Runs one export or estimate with one listing of the flows: the first time
 * anything in `run` asks for the flows it lists them, and everything after in
 * the same run is answered from that. Listing the flows reads every
 * Workspace's flows folder and parses every flow, and the packer asks for one
 * flow at a time: listing them afresh for each one held the gateway for
 * seconds at a time on an instance with 95 flows among 306 Workspaces
 * (2026-10-02, mai). The next run lists them again.
 */
export async function withFlowListing<T>(run: () => Promise<T>): Promise<T> {
  return await runListing.run({ flows: null }, run);
}

export async function allFlows(): Promise<FlowSummary[]> {
  // Backup needs tombstoned declarations as well as operator-visible triggers,
  // otherwise an unregistered row has no portable target identity.
  // Never kept from one run to the next: exports can run back-to-back after a
  // create, rebuild, disable or unregister, and stale discovery can omit a new
  // flow or revive old lifecycle state on restore. Within one run
  // (`withFlowListing`) the flows are listed once.
  const listing = runListing.getStore();
  if (!listing) {
    return await listFlows({ includeUnregisteredTriggers: true });
  }
  listing.flows ??= listFlows({ includeUnregisteredTriggers: true });
  return await listing.flows;
}

export async function findFlow(id: string): Promise<FlowSummary | null> {
  const { workspaceId, flowName } = splitFlowId(id);
  const flows = await allFlows();
  return flows.find((f) => f.workspaceId === workspaceId && f.name === flowName) ?? null;
}

export const flowPacker: EntityPacker = {
  type: "flow",
  async list(selection) {
    // Named ids are named from the id itself: listing every flow for them is
    // what made a backup's resolve list all the flows once per flow.
    if (selection !== "all") {
      return selection.map((id) => ({ id, name: splitFlowId(id).flowName }));
    }
    const flows = await allFlows();
    return flows.map((f) => ({
      id: makeFlowId(f.workspaceId, f.name),
      name: f.name,
    }));
  },
  listPage: (request, context) => listPageFromAll(flowPacker, request, context),
  count: (context) => countFromAll(flowPacker, context),
  async deps(id) {
    const flow = await findFlow(id);
    if (!flow) {
      return [];
    }
    const { workspaceId } = splitFlowId(id);
    const deps = new Set<string>();
    deps.add(depId("workspace", workspaceId));
    for (const step of flow.steps) {
      // Skills are exported via the Shared skills tab (and bundled system skills
      // are never exported), so flows don't pull skill deps.
      for (const sub of step.runFlows) {
        if (sub) {
          deps.add(depId("flow", makeFlowId(workspaceId, sub)));
        }
      }
    }
    // Trigger providers this flow references (by name, same workspace).
    const providerNames = new Set<string>();
    for (const trig of flow.triggers) {
      // Preserve the previous dependency behaviour: an unregistered trigger
      // does not pull its provider into the export closure.
      if (trig.state === "unregistered") {
        continue;
      }
      const p = (trig.declaration as Record<string, unknown> | undefined)?.provider;
      if (typeof p === "string" && p.trim()) {
        providerNames.add(p.trim());
      }
    }
    if (providerNames.size > 0) {
      for (const prov of listFlowProviders({ workspaceId })) {
        // Channel-adapter / workspace-agnostic ("*") providers are reconciled
        // from openclaw.json on the target — not portable, and their
        // "workspace:*" dep is unpackable (would fail the whole export). Skip.
        if (prov.managedBy === "channel-adapter" || prov.workspaceId === "*") {
          continue;
        }
        if (providerNames.has(prov.name)) {
          deps.add(depId("flowProvider", prov.id));
        }
      }
    }
    return [...deps];
  },
  async pack(id, ctx) {
    const flow = await findFlow(id);
    if (!flow) {
      throw new Error(`flow not found: ${id}`);
    }
    const { workspaceId, flowName } = splitFlowId(id);
    const ws = loadWorkspace(workspaceId);
    if (!ws?.localPath) {
      throw new Error(`flow workspace has no localPath: ${workspaceId}`);
    }
    const flowDir = dirname(flow.path);
    assertPortableFlowSourceRoot(flowDir, ws.localPath);
    const toPosix = (p: string) => p.split("\\").join("/");
    const flowPathRel = toPosix(relative(ws.localPath, flow.path));
    const flowDirRel = toPosix(relative(ws.localPath, flowDir));
    const base = `flows/${flowArchiveSegment(id)}`;
    const build = getLatestSuccessfulFlowBuild({ workspaceId, flowName });

    // 1. Editable source tree byte-exact. This may contain unaccepted work, so
    //    the accepted executable snapshot is packed separately below.
    for await (const f of walkFilesAsync(flowDir)) {
      if (/^\.bindings\.patch-[a-f0-9-]+\.json$/i.test(f.relPath.split("/").pop() ?? "")) {
        continue;
      }
      if (leftOutAsSecret(ctx, f.relPath, `${base}/source/${f.relPath}`)) {
        continue;
      }
      await ctx.writer.appendFile(f.absPath, `${base}/source/${f.relPath}`);
    }

    let artifactOmittedForSecrets = false;
    if (build?.artifactAvailable) {
      const artifactDir = build.artifact.cwd?.trim();
      if (!artifactDir || !existsSync(artifactDir) || !statSync(artifactDir).isDirectory()) {
        throw new Error(`accepted flow build ${build.id} is marked available but its artifact snapshot is missing`);
      }
      assertFlowBuildArtifactIntegrity(build.artifact);
      const artifactFiles: Array<{ absPath: string; relPath: string }> = [];
      for await (const f of walkFilesAsync(artifactDir)) {
        artifactFiles.push(f);
      }
      artifactOmittedForSecrets =
        !ctx.includeSecrets && // secret-scan-ok: boolean policy result, not a credential.
        artifactFiles.some((file) => isSecretPath(file.relPath));
      if (!artifactOmittedForSecrets) {
        for (const file of artifactFiles) {
          await ctx.writer.appendFile(file.absPath, `${base}/artifact/${file.relPath}`);
        }
      }
    }

    // 2. Latest successful build row (raw, re-pathed on import). artifact.env is
    //    stripped unless secrets were requested.
    const db = getDb();
    if (build) {
      const rawBuild = db.prepare(`SELECT * FROM flow_builds WHERE id = ?`).get(...sqlParams(build.id)) as
        | Record<string, unknown>
        | undefined;
      if (rawBuild) {
        if (artifactOmittedForSecrets) {
          // Removing individual files would invalidate the accepted snapshot's
          // content seal. Export the build as unavailable instead, so a
          // no-secrets archive never carries credentials or claims altered
          // executable bytes are accepted.
          rawBuild.artifactAvailable = 0;
          rawBuild.cleanedAt = new Date().toISOString();
        }
        if (!ctx.includeSecrets && typeof rawBuild.artifact === "string") {
          try {
            const art = JSON.parse(rawBuild.artifact) as Record<string, unknown>;
            delete art.env;
            rawBuild.artifact = JSON.stringify(art);
          } catch {
            // leave artifact as-is if it doesn't parse
          }
        }
        await ctx.writer.append(`${base}/build.json`, Buffer.from(JSON.stringify(rawBuild, null, 2), "utf-8"));
      }
    }

    // Trigger ids include the source workspace and absolute flow path, so they
    // cannot be copied verbatim to another instance. The declaration order is
    // stable because the source and accepted build travel byte-exact. Store an
    // exact snapshot of every hydrated declaration, including active defaults
    // with no row yet, and rebuild target ids during import. lastRunId is not
    // portable, and lastError can contain provider data, so neither is exported.
    const triggerStates: PortableFlowTriggerState[] = flow.triggers.map((trigger, subscriptionIndex) => ({
      subscriptionIndex,
      triggerType: trigger.type,
      state: trigger.state,
      fireCount: trigger.fireCount,
      lastFiredAt: trigger.lastFiredAt ?? null,
      registeredAt: trigger.registeredAt,
    }));

    // 3. Primary meta file (the manifest-indexed entry).
    const meta = {
      workspaceId,
      flowName,
      flowPathRel,
      flowDirRel,
      description: flow.description,
      shape: flow.shape,
      triggerStates,
    };
    const buf = Buffer.from(JSON.stringify(meta, null, 2), "utf-8");
    const path = `${base}/flow.json`;
    await ctx.writer.append(path, buf);

    return {
      type: "flow",
      id,
      name: flowName,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Flow-provider packer: dump the flow_providers row. Imported as draft so the
// operator re-approves on the target (see apply.ts). Run history excluded.
// ---------------------------------------------------------------------------

export const flowProviderPacker: EntityPacker = {
  type: "flowProvider",
  list(selection) {
    if (selection === "all") {
      return listFlowProviders({}).map((p) => ({ id: p.id, name: p.name }));
    }
    return selection.map((id) => {
      const p = getFlowProvider(id);
      return { id, name: p?.name ?? id };
    });
  },
  listPage: (request, context) => listPageFromAll(flowProviderPacker, request, context),
  count: (context) => countFromAll(flowProviderPacker, context),
  deps(id) {
    const p = getFlowProvider(id);
    // No "workspace:*" dep for workspace-agnostic channel-adapter providers —
    // there is no such workspace row to pack.
    return p && p.workspaceId !== "*" ? [depId("workspace", p.workspaceId)] : [];
  },
  async pack(id, ctx) {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM flow_providers WHERE id = ?`).get(...sqlParams(id)) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new Error(`flow provider not found: ${id}`);
    }
    if (!ctx.includeSecrets) {
      for (const col of ["manifestJson", "artifactJson"]) {
        const v = row[col];
        if (typeof v === "string" && v) {
          try {
            row[col] = JSON.stringify(redactSecrets(JSON.parse(v)));
          } catch {
            // leave column as-is if it doesn't parse
          }
        }
      }
    }
    const buf = Buffer.from(JSON.stringify(row, null, 2), "utf-8");
    const path = `flowProviders/${id}.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "flowProvider",
      id,
      name: textFromUnknown(row.name ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};
