// Where a flow of the backup is here, built or not. The flow applier finds a
// flow by its build (`flowExistsLive`), so one that was only written counted as
// new, and the backup's files went over it.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, posix } from "node:path";
import { isSamePath } from "../canon/paths.js";
import { holdsAnythingAt, namesInFolder } from "./folder-here.js";

const FLOW_HEADER = /^#\s+Flow:\s+(.+)/m;
/** What the flow listing passes over too (`flowdown/list.ts`). */
const SKIPPED_FOLDERS = new Set(["scripts", "node_modules"]);

type WrittenFlow = { name: string; dir: string };

export type FlowHere = {
  /** Whether the import would find files of a flow here where it writes this one. */
  here: boolean;
  /** The folder of the flow of this name here, when it is another one than the backup's. */
  otherDir?: string;
  /** Different flows here that are in the folder the backup's flow uses. */
  inItsFolder: string[];
  /** A flow of this name is here, so it is this one, wherever its folder is. */
  byName?: true;
};

/**
 * Whether the backup's flow would go over files here. The workspace itself and
 * its flows folder hold more than one flow, so there only the flow's own file
 * counts.
 */
function holdsFlowFiles(root: string, flowDirRel: string): boolean {
  const folder = join(root, flowDirRel);
  if (!isSamePath(folder, root) && !isSamePath(folder, join(root, "flows"))) {
    return holdsAnythingAt(root, flowDirRel);
  }
  try {
    return namesInFolder(folder)?.includes("FLOW.md") ?? false;
  } catch {
    return true;
  }
}

/** The flows written under a folder of the workspace, built or not, each with its own folder. */
export function writtenFlows(root: string, dir: string): WrittenFlow[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry): WrittenFlow[] => {
      if (entry.isDirectory()) {
        const skipped = entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name);
        return skipped ? [] : writtenFlows(root, posix.join(dir, entry.name));
      }
      if (!entry.isFile() || entry.name !== "FLOW.md") {
        return [];
      }
      try {
        const name = FLOW_HEADER.exec(fs.readFileSync(join(root, dir, entry.name), "utf-8"))?.[1]?.trim();
        return name ? [{ name, dir }] : [];
      } catch {
        // Its folder still counts by its path, when the backup's flow has the same one.
        return [];
      }
    });
}

/** A folder of its own for a flow of the backup, when another flow has the one it uses. */
export function freeFlowDir(dir: string, flowName: string): string {
  return `${dir}-${createHash("sha256").update(flowName).digest("hex").slice(0, 6)}`;
}

/** Says where a flow is in a workspace: by its name, or by the folder the backup's uses. Reads each workspace once. */
export function flowHereCheck(): (flow: { root: string; flowName: string; flowDirRel?: string }) => FlowHere {
  const flowsByRoot = new Map<string, WrittenFlow[]>();
  return ({ root, flowName, flowDirRel }) => {
    const flows = flowsByRoot.get(root) ?? writtenFlows(root, "flows");
    flowsByRoot.set(root, flows);
    const dir = flowDirRel === undefined ? undefined : posix.normalize(flowDirRel.split("\\").join("/"));
    const sameName = flows.filter((flow) => flow.name === flowName);
    if (sameName.length > 0) {
      const inPlace = sameName.some((flow) => flow.dir === dir);
      return { here: true, byName: true, ...(inPlace ? {} : { otherDir: sameName[0].dir }), inItsFolder: [] };
    }
    const inItsFolder = flows.filter((flow) => flow.dir === dir).map((flow) => flow.name);
    return {
      here: dir !== undefined && holdsFlowFiles(root, dir),
      inItsFolder,
    };
  };
}
