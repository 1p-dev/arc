import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { projectScopeOf } from "../../gateway/method-project-scope.js";
import { APP_ANSWER_METHODS } from "./index.js";

/**
 * The Live arc app's whole surface, read from its source (D-1127): every gateway method it calls is either
 * project-scoped or an answer to the operator's inbox, the only two kinds an app in a pretend project may reach
 * (`pretend-fence.ts`), and the list is pinned. A new call in the app, a new write button among them, fails here until
 * someone has read it, classified it and said so below, so no button added later reaches the real arc from a
 * pretend project unseen.
 */

const APP_DIR = fileURLToPath(new URL("../../../assets/apps/arc-live/", import.meta.url));

function sourceFiles(): Array<{ name: string; text: string }> {
  return fs
    .readdirSync(APP_DIR)
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({ name, text: fs.readFileSync(`${APP_DIR}${name}`, "utf-8") }));
}

/** Every method the app names in a request, and every request call whose method is not a plain string. */
function calledMethods(): { methods: string[]; unreadable: string[] } {
  const methods = new Set<string>();
  const unreadable: string[] = [];
  for (const { name, text } of sourceFiles()) {
    for (const found of text.matchAll(/\.request\(\s*(["'`])([^"'`]*)\1/gu)) {
      methods.add(found[2] ?? "");
    }
    for (const found of text.matchAll(/\.request\(\s*(?!["'`])([^\s,)]*)/gu)) {
      unreadable.push(`${name}: .request(${found[1] ?? ""}`);
    }
  }
  return { methods: [...methods].toSorted(), unreadable };
}

/**
 * Instance-wide reads Live arc uses ONLY when the host says `allProjects: true`.
 * Arc's own apps reach instance-wide reads as the operator does; pretend-project apps and downloaded apps are
 * refused them by `pretend-fence.ts` / `project-fence.ts`, and Live arc never calls them in a pretend project.
 */
const INSTANCE_WIDE_ALL_PROJECTS_READS: ReadonlySet<string> = new Set([
  // All-projects Inbox list & entry thread: pinned single-project twins are `operator.inboxList` / `inboxThread`.
  "operator.inboxListAll",
  "operator.inboxThreadAll",
  // All-projects Chats list: `session_index.list` is pinned to one project; `sessions.list` is instance-wide and paged.
  "sessions.list",
  // All-projects media URL signing for another project's entry (entry's own non-pretend projectId checked server-side).
  "workspace.files.signUrlAll",
]);

describe("the Live arc app's gateway methods", () => {
  it("are exactly these, so a new call is read before it ships", () => {
    expect(calledMethods().methods).toEqual([
      "arc.needs",
      "arc.records.list",
      "arc.tree",
      "arc.waiting",
      "chat.send",
      "journal.query",
      "operator.dismissRequest",
      "operator.explainRequest",
      "operator.inboxList",
      "operator.inboxListAll",
      "operator.inboxThread",
      "operator.inboxThreadAll",
      "operator.markNoticesRead",
      "operator.replyToRequest",
      "operator.respondToRequest",
      "operator.undoDismiss",
      "session_index.list",
      "session_index.search",
      "sessions.list",
      "workspace.files.signUrl",
      "workspace.files.signUrlAll",
    ]);
  });

  it("are all named in the source as plain strings, so none can be hidden from the list", () => {
    expect(calledMethods().unreadable).toEqual([]);
  });

  it("are each project-scoped, an inbox answer, or an explicit All-projects read (refused to pretend projects)", () => {
    for (const method of calledMethods().methods) {
      const projectScoped = projectScopeOf(method)?.scope === "project";
      expect(
        projectScoped || APP_ANSWER_METHODS.has(method) || INSTANCE_WIDE_ALL_PROJECTS_READS.has(method),
        method,
      ).toBe(true);
    }
  });

  it("write nowhere but a chat of the project and the inbox's answers", () => {
    // The app files no record and writes no journal entry: it reads records and the inbox, and its writes are a
    // message to a chat (held to the project) and inbox actions (held to the project's own asking chats).
    const writes = calledMethods().methods.filter(
      (method) =>
        !/^(arc\.|journal\.query|session_index\.(?:list|search)|sessions\.list|operator\.inbox(?:List|Thread)(?:All)?$|workspace\.files\.signUrl(?:All)?$)/u.test(
          method,
        ),
    );
    expect(writes).toEqual([
      "chat.send",
      "operator.dismissRequest",
      "operator.explainRequest",
      "operator.markNoticesRead",
      "operator.replyToRequest",
      "operator.respondToRequest",
      "operator.undoDismiss",
    ]);
  });
});
