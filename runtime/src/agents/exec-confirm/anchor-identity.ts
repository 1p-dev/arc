import fs from "node:fs/promises";
import path from "node:path";
import type { HardStopAnchor } from "./hard-stops.js";

/**
 * The hard stops read by what a folder is, not only by how its path is
 * spelled (security review, 2026-10-20). The path checks compare text, so a
 * bind mount of a home at another path, or `/USERS/nova` on a case-insensitive
 * volume, would read as some other folder. Every anchor and every folder that
 * holds one is recorded by device and inode, and a target with one of those
 * identities is stopped like the anchor it is or holds.
 */

export type AnchorIdentity = { anchor: HardStopAnchor; path: string; self: boolean };

type StatIdentity = (target: string) => Promise<string | null>;

async function statIdentity(target: string): Promise<string | null> {
  const stat = await fs.stat(target).catch(() => null);
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

/** Each anchor's identity, and its parents' as holders; an anchor itself wins over a holder. */
export async function resolveAnchorIdentities(
  anchors: readonly HardStopAnchor[],
  identityOf: StatIdentity = statIdentity,
): Promise<Map<string, AnchorIdentity>> {
  const identities = new Map<string, AnchorIdentity>();
  for (const anchor of anchors) {
    let current = anchor.real ?? anchor.path;
    let self = true;
    for (;;) {
      const identity = await identityOf(current);
      const known = identities.get(identity ?? "");
      if (identity && (!known || (self && !known.self))) {
        identities.set(identity, { anchor, path: current, self });
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
      self = false;
    }
  }
  return identities;
}

/** The anchor a target is, or holds, by identity: `device:inode` of what the delete removes. */
export function anchorByIdentity(
  identity: string,
  identities: ReadonlyMap<string, AnchorIdentity>,
): AnchorIdentity | null {
  return identities.get(identity) ?? null;
}
