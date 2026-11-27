import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where a path a shell command writes really lands, for the permission-file
 * guard (`exec-permission-files.ts`), and which folders the command may be
 * working in when it does.
 *
 * Reading a path as text is not enough to judge a write (T-94754ee8a15f, 27 Nov
 * 2026; the review of #461): `link/1p.json`, where `link` points at the state
 * folder, writes the config, and so does `sub/../1p.json` where `sub` is a link
 * into it, because the kernel follows the link before it takes `..`. A
 * lexical `path.resolve` collapses `..` first and lands somewhere harmless. And
 * `cd <state folder> && echo x > 1p.json` writes the config too, which a guard
 * that ignores `cd` resolves against the wrong folder.
 */

const MAX_LINK_HOPS = 40;

/**
 * Links the command line itself makes before a later write goes through them
 * (`ln -s ~/.1p lnk && echo x > lnk/1p.json`, the review of #520): where each
 * will be, as the kernel resolves its folder, and what it will point at (as
 * written, taken from the link's folder), or null when that is hidden (`$x`).
 */
export type PendingLinks = Map<string, string | null>;

/** Where a walk ends when it passes through a link the line makes to a place it can't read. */
export const THROUGH_UNKNOWN_LINK = "\u0000through-unknown-link";

/**
 * The path the kernel reaches for `target` (absolute, not yet normalised), the
 * way `open` walks it: one component at a time from the root, following every
 * link it meets (the last one too, since a write goes through it), and taking
 * `..` from where the link led, not from the text. A component that doesn't
 * exist is taken as written, and everything after it lexically.
 */
export function resolveAsKernel(target: string, links: PendingLinks = new Map()): string {
  const queue = target.split("/");
  let resolved = "/";
  let hops = 0;
  let missing = false;
  while (queue.length > 0) {
    const part = queue.shift() ?? "";
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const next = resolved === "/" ? `/${part}` : `${resolved}/${part}`;
    let link: string | null = null;
    if (links.has(next)) {
      // A link the line makes there replaces whatever is there now.
      link = links.get(next) ?? null;
      if (link === null) {
        return THROUGH_UNKNOWN_LINK;
      }
      missing = false;
    } else if (missing) {
      resolved = next;
      continue;
    } else {
      try {
        const stat = fs.lstatSync(next);
        link = stat.isSymbolicLink() ? fs.readlinkSync(next) : null;
      } catch {
        missing = true;
        resolved = next;
        continue;
      }
    }
    if (link === null) {
      resolved = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) {
      // The kernel gives up with ELOOP: nothing is written.
      return next;
    }
    queue.unshift(...link.split("/"));
    if (link.startsWith("/")) {
      resolved = "/";
    }
  }
  return resolved;
}

/** `~`, `$HOME` and `${HOME}` at the start of a word, by string, so `..` after them is kept for the kernel to take. */
export function expandHomeText(text: string): string {
  const home = os.homedir();
  if (text === "~" || text === "$HOME" || text === "${HOME}") {
    return home;
  }
  for (const prefix of ["~/", "$HOME/", "${HOME}/"]) {
    if (text.startsWith(prefix)) {
      return `${home}/${text.slice(prefix.length)}`;
    }
  }
  return text;
}

/**
 * The absolute paths a word may name from a working folder: as text (the
 * guard's long-standing reading) and as the kernel reaches it. A write to the
 * word lands on the second; the first is kept so nothing the guard refused
 * before is let through.
 */
export function candidatePaths(cwd: string, text: string, links: PendingLinks = new Map()): string[] {
  const expanded = expandHomeText(text);
  const joined = expanded.startsWith("/") ? expanded : `${cwd}/${expanded}`;
  const lexical = path.resolve(joined);
  const kernel = resolveAsKernel(joined, links);
  return lexical === kernel ? [lexical] : [lexical, kernel];
}

/**
 * The folders a command may be working in: every folder a `cd`, `pushd` or
 * `popd` on the line may have moved it to, and where it started, since a `cd`
 * in a subshell, a pipeline or an `||` branch moves nothing after it. Null when
 * one of them can't be known (`cd "$X"`, `cd -`, `popd`, a `CDPATH`), and then
 * a relative write target is judged by its name alone.
 */
export type WorkingFolders = string[] | null;

const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd", "chdir"]);

export function isDirectoryCommand(program: string | undefined): boolean {
  return program !== undefined && DIRECTORY_COMMANDS.has(program);
}

/**
 * The working folders after one `cd`, `pushd` or `popd` (`words` is the whole
 * simple command, the builtin first). `opaque` says which words hide their
 * value; `cdpath` whether a `CDPATH` may redirect a relative `cd`.
 */
export function afterDirectoryCommand(
  folders: WorkingFolders,
  words: Array<{ text: string; opaque: boolean; glob: boolean }>,
  cdpath: boolean,
  links: PendingLinks = new Map(),
): WorkingFolders {
  if (folders === null) {
    return null;
  }
  const [builtin, ...args] = words;
  if (!builtin || builtin.text === "popd") {
    return null;
  }
  const operands: typeof args = [];
  let ended = false;
  for (const arg of args) {
    if (!ended && arg.text === "--") {
      ended = true;
      continue;
    }
    if (!ended && /^-[LPe@]+$/u.test(arg.text)) {
      continue;
    }
    operands.push(arg);
  }
  if (operands.length === 0) {
    // `cd` alone goes home; `pushd` alone swaps the top two, which we don't track.
    return builtin.text === "pushd" ? null : [...new Set([...folders, os.homedir()])];
  }
  const target = operands[0];
  if (
    operands.length > 1 ||
    !target ||
    target.opaque ||
    target.glob ||
    target.text === "-" ||
    /^[+-]\d+$/u.test(target.text) ||
    /^~[^/]/u.test(target.text)
  ) {
    return null;
  }
  const expanded = expandHomeText(target.text);
  if (!expanded.startsWith("/") && cdpath && !/^\.\.?(?:\/|$)/u.test(expanded)) {
    return null;
  }
  const next = new Set(folders);
  for (const folder of folders) {
    // `cd` is logical by default (`..` from the text) and physical with `-P`;
    // either may be the one that ran.
    for (const candidate of candidatePaths(folder, expanded, links)) {
      if (candidate === THROUGH_UNKNOWN_LINK) {
        return null;
      }
      next.add(candidate);
    }
  }
  return [...next];
}

const MAX_EXPANSIONS = 256;

/**
 * The words a brace expansion makes (`{a,b}/x` is `a/x` and `b/x`); a sequence
 * (`{1..9}`) is left as a `*` for the glob step. Null past a few hundred.
 */
export function braceExpansions(text: string): string[] | null {
  const out: string[] = [];
  const pending = [text];
  while (pending.length > 0) {
    const current = pending.pop() ?? "";
    const group = firstBraceGroup(current);
    if (!group) {
      out.push(current);
    } else if (group.sequence) {
      pending.push(`${current.slice(0, group.start)}*${current.slice(group.end + 1)}`);
    } else {
      for (const choice of group.choices) {
        pending.push(`${current.slice(0, group.start)}${choice}${current.slice(group.end + 1)}`);
      }
    }
    if (out.length + pending.length > MAX_EXPANSIONS) {
      return null;
    }
  }
  return out;
}

function firstBraceGroup(text: string): { start: number; end: number; choices: string[]; sequence: boolean } | null {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    const commas: number[] = [];
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const body = text.slice(start + 1, i);
          if (commas.length > 0) {
            const bounds = [start, ...commas, i];
            const choices = bounds.slice(0, -1).map((at, index) => text.slice(at + 1, bounds[index + 1]));
            return { start, end: i, choices, sequence: false };
          }
          if (/^[^{}]*\.\.[^{}]*$/u.test(body)) {
            return { start, end: i, choices: [], sequence: true };
          }
          break;
        }
      } else if (ch === "," && depth === 1) {
        commas.push(i);
      }
    }
  }
  return null;
}

/**
 * The existing paths a glob (`*`, `?`, `[...]`) matches, component by
 * component, as the shell expands it before the kernel walks the result:
 * `sub*\/../1p.json` is `sublink/../1p.json`. Dot files match too, which only
 * errs toward refusing. A component that matches nothing is kept as written
 * (bash passes an unmatched glob on as text). Null past a few hundred.
 */
export function globExpansions(absolute: string, componentPattern: (part: string) => RegExp): string[] | null {
  let paths = ["/"];
  for (const part of absolute.split("/")) {
    if (part === "") {
      continue;
    }
    if (!/[*?[]/u.test(part)) {
      paths = paths.map((at) => (at === "/" ? `/${part}` : `${at}/${part}`));
      continue;
    }
    const pattern = componentPattern(part);
    const next: string[] = [];
    for (const at of paths) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(at);
      } catch {
        names = [];
      }
      const matched = names.filter((name) => pattern.test(name));
      for (const name of matched.length > 0 ? matched : [part]) {
        next.push(at === "/" ? `/${name}` : `${at}/${name}`);
      }
    }
    if (next.length > MAX_EXPANSIONS) {
      return null;
    }
    paths = next;
  }
  return paths;
}
