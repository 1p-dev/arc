import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveManagedPlayerOneTmpDir } from "../infra/managed-temp.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LIMITS } from "./contract.js";
import { digest } from "./validation.js";
const locks = () =>
  resolveGlobalSingleton<Set<string>>(Symbol.for("player-one.instance-transfer.partials"), () => new Set());
export class Partials {
  readonly prefix: string;
  constructor(
    private readonly peerId: string,
    private readonly override?: string,
    /** A set's own root, when its consumer keeps its partials apart; the temp root otherwise. */
    private readonly rootOf?: (setId: string) => string | undefined,
  ) {
    this.prefix = `xfer-${digest(peerId)}-`;
  }
  /** The temp root, or the set's own root when it has one. Only the temp root is reaped. */
  root(setId?: string): string {
    const root =
      (setId === undefined ? undefined : this.rootOf?.(setId)) ?? this.override ?? resolveManagedPlayerOneTmpDir();
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) {
      throw new Error("unsafe_temp_root");
    }
    return fs.realpathSync(root);
  }
  path(setId: string, index: number): string {
    return path.join(this.root(setId), `${this.prefix}${setId}-${index}.part`);
  }
  claim(file: string): (() => void) | null {
    const active = locks();
    if (active.has(file)) {
      return null;
    }
    active.add(file);
    return () => {
      active.delete(file);
    };
  }
  async size(setId: string, index: number, ceiling: number): Promise<number> {
    const file = this.path(setId, index);
    const stat = await fsp.lstat(file).catch(() => null);
    if (!stat) {
      return 0;
    }
    if (!stat.isFile() || stat.size > ceiling) {
      await fsp.unlink(file);
      return 0;
    }
    return stat.size;
  }
  async remove(setId: string, index: number): Promise<void> {
    // A set's own root may be gone with its consumer's destination: nothing is left to remove.
    await Promise.resolve()
      .then(() => fsp.unlink(this.path(setId, index)))
      .catch(() => {});
  }
  async reap(now: number, pending: Set<string> | ((setId: string) => boolean)): Promise<void> {
    if (!Number.isFinite(now)) {
      return;
    }
    const root = this.root();
    for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
      const match = new RegExp(`^${this.prefix}([a-f0-9]{64})-[0-9]+\\.part$`).exec(entry.name);
      if (!match || !entry.isFile()) {
        continue;
      }
      const file = path.join(root, entry.name);
      if (locks().has(file)) {
        continue;
      }
      const stat = await fsp.lstat(file).catch(() => null);
      if (!stat?.isFile()) {
        continue;
      }
      const latest = Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs);
      if (Number.isFinite(latest) && now - latest > LIMITS.stalePartialMs) {
        if (typeof pending === "function" ? pending(match[1]) : pending.has(match[1])) {
          continue;
        }
        await fsp.unlink(file).catch(() => {});
      }
    }
  }
}
