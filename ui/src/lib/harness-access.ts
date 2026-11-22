// Relative with its `.ts` extension, not `@/`: `platform-tests/unit/harness-access.parity.test.ts` imports this file,
// and its type-check (NodeNext) resolves neither the UI's alias nor an extensionless path; both configs allow `.ts`.
import type { HarnessAccess } from "./harness-agents.ts";

/**
 * What a harness agent may change, as the page says it: one choice in place of the two settings it is stored in
 * (`reach` and `readOnly`). The runtime owns the rule (`mayChange`, and who may set which value); the page names the
 * choices, says what each means where the agent runs, and sends only `mayChange`, never the columns.
 */

export const HARNESS_ACCESS_OPTIONS: ReadonlyArray<{ value: HarnessAccess; label: string }> = [
  { value: "nothing", label: "Nothing (read only)" },
  { value: "folder", label: "Its folder" },
  { value: "anything", label: "Anything" },
];

/**
 * The columns a choice is stored in, so a change can be weighed (`harness-tightens.ts`) before it is sent. Nothing is
 * read-only with the folder reach, its folder is write access with the folder reach, anything is write access with
 * the computer's own reach.
 */
export function accessColumns(access: HarnessAccess): { readOnly: boolean; reach: "folder" | "computer" } {
  return { readOnly: access === "nothing", reach: access === "anything" ? "computer" : "folder" };
}

/**
 * The sentence under the choice, from where the agent runs. On Arc's own computer there is no sandbox of the
 * harness's own to keep a session to its folder, so the container is the limit; on a paired computer the folder limit
 * holds. `machine` is the computer the draft would run on (null is Arc's own), so the sentence follows a move before
 * it is saved.
 */
export function harnessAccessLine(access: HarnessAccess, machine: string | null): string {
  switch (access) {
    case "nothing":
      return "It can read files and run nothing that changes them.";
    case "folder":
      return machine === null
        ? "Its sessions work in its folder, but on Arc's own computer the container is the limit, not the folder. The folder limit holds on a paired computer."
        : `Its sessions can change files in its folder and the extra folders it is given on ${machine}, and no others.`;
    case "anything":
      return machine === null
        ? "It can install tools and change any file the container holds, with the harness's sandbox off."
        : `It can install tools and change any file on ${machine}, with its sandbox off.`;
  }
}
