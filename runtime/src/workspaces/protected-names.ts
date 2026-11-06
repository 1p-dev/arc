/**
 * The names a workspace protects and the names that carry secrets, as one leaf.
 *
 * Lifted out of `workspaces/files.ts` (the protection lists) and
 * `agents/tools/host-site.ts` (`namesSecretBearingFile`) for the sharing round,
 * so `sharing/paths.ts` can refuse a document named like an instruction file or
 * a secret without importing either hub (private-repo/1p/plans/shared-documents/details/lane-core.md,
 * finding 26). Both modules import these back; nothing restates them.
 */

/**
 * Structural entries EVERY Workspace has, whatever its kind, protected
 * including all children.
 *
 * These used to be listed only for agent workspaces, so a project default and a
 * named standalone were left with an empty protection list. The 0.3.198
 * shakedown of tenant-1a2b3c4e found that the hard way (finding N9): a boundary
 * probe overwrote the Testing workspace's real `AGENTS.md` with 40 bytes and
 * then deleted it, and the runtime logged nothing. `AGENTS.md` is loaded into
 * an agent's prompt on every turn, so rewriting it rewrites the standing orders
 * of every agent in that scope; `engram/` is the durable memory tree. Neither
 * is recoverable inside the instance, and neither is agent-workspace-specific.
 */
export const STRUCTURAL_PROTECTED_PATHS: readonly string[] = ["AGENTS.md", "engram"];

/** Paths protected including all children (recursive), agent workspaces only. */
export const AGENT_PROTECTED_PATHS: readonly string[] = [
  "ROLE.md",
  "USER.md",
  "SENTRY.md",
  "HEARTBEAT.md",
  "MEMORY.md",
  "ENGRAM.md",
  "AUDIO.md",
];

/**
 * Files a site folder can hold that are never part of the site: environment
 * files (`.env`, `.env.local`, `.env.production`, but not the `.env.example`
 * template a project ships on purpose), a Git repository, npm's credentials
 * file and SSH keys. A project published straight from its working folder
 * carries them, and the site address needs no session, so they answer as
 * missing. Every other dotfile is served as before: sites ship `.well-known/`,
 * `.nojekyll`, `.htaccess` and build folders like `.vite/` on purpose.
 */
export function namesSecretBearingFile(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .map((segment) => segment.toLowerCase())
    .some(
      (segment) =>
        segment === ".git" ||
        segment === ".ssh" ||
        segment === ".npmrc" ||
        ((segment === ".env" || segment.startsWith(".env.")) && segment !== ".env.example"),
    );
}
