import { programNameOf } from "../../canon/exec-permission-modes.js";
import { programPlaces } from "./program-places.js";

/**
 * An `rm` that is another program's subcommand (`docker image rm $id`, `git rm
 * $f`), not the `rm` program: it removes an image, a container or a tracked
 * file, and `rm`'s flags are not its flags. The loose scan counts a literal
 * `rm` anywhere in a command, so until December 2026 such a line was held as a
 * recursive delete when an expansion followed (mai, `docker image rm $(cat img)`).
 */

const CONTAINER_PROGRAMS = new Set(["docker", "docker-compose", "podman"]);
/** What `docker <noun> rm` removes. `run` and `exec` are not here: the `rm` after them is the program. */
const CONTAINER_NOUNS = new Set([
  "compose",
  "config",
  "container",
  "context",
  "image",
  "manifest",
  "network",
  "plugin",
  "pod",
  "secret",
  "service",
  "stack",
  "volume",
]);
const GIT_OPTION_WITH_VALUE = new Set(["-C", "-c"]);
const GIT_OPTION_ALONE = /^--(?:no-pager$|git-dir=|work-tree=)/u;

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

/** Whether only git's own options stand between `git` and its subcommand. */
function onlyGitOptions(words: readonly string[]): boolean {
  let at = 0;
  while (at < words.length) {
    const word = words[at] ?? "";
    if (GIT_OPTION_WITH_VALUE.has(word)) {
      at += 2;
    } else if (GIT_OPTION_ALONE.test(word)) {
      at += 1;
    } else {
      return false;
    }
  }
  return at === words.length;
}

/**
 * Whether the word at `index`, named `rm`, is a subcommand of the program the
 * simple command runs. The program must sit in a program's place, so a user or
 * a container that is named `git` is not taken for one (`sudo -u git rm`,
 * `docker exec git rm`). Any other word in between leaves it an `rm`.
 */
export function isRmSubcommand(words: readonly string[], index: number): boolean {
  return programPlaces(words).some((place) => {
    if (place < 0 || place >= index) {
      return false;
    }
    const program = programNameOf(bare(words[place] ?? ""));
    const between = words.slice(place + 1, index).map((word) => bare(word));
    if (program === "git") {
      return onlyGitOptions(between);
    }
    return (
      CONTAINER_PROGRAMS.has(program) &&
      (between.length === 0 || (between.length === 1 && CONTAINER_NOUNS.has(between[0] ?? "")))
    );
  });
}
