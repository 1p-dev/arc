/**
 * The one thing that decides what a peer may see. Nothing leaves without it.
 *
 * `docs/conversations.md` requires ONE runtime projection applied to live
 * output, retained task reads, subscriptions and monitoring alike, and this is
 * it. Four call sites, one allowlist, and the allowlist says what may cross
 * rather than what may not: a deny-list is a list somebody has to remember to
 * extend, and the thing it fails to name is by definition the thing nobody
 * thought about.
 *
 * WHAT MAY CROSS. An agent's intended reply, a string a local actor chose to
 * send, a file reference somebody deliberately shared, and a basic task state.
 * That is the whole of it.
 *
 * WHAT MAY NOT, and why each one is named rather than left to the default:
 * assistant reasoning, because it is in the same transcript rows as the reply;
 * raw tool calls and results, same; EVERY typed system entry, because they are
 * internal records and one of them, `team-chat-guidance`, is this instance's
 * private instructions to its own agent; inline directive markup, because it is
 * local framing a peer would read as content; `[*]` progress-note lines, for
 * the same reason (here they go to the chat's progress line, and over there
 * there is no such line, so a note would arrive as a stray sentence in the
 * middle of the answer; operator, 2026-09-21); and secret-shaped literals,
 * because content crossing out of an INSTANCE deserves at least the redaction
 * that content crossing out of a session already gets.
 *
 * The untrusted-sender envelope is deliberately NOT stripped here, and that is
 * not an omission: `stripEnvelopeFromMessage` acts on a USER row and only a user
 * row, and no user row crosses. Calling it on the one role that does cross would
 * be a no-op dressed as a safeguard, which is worse than not calling it, because
 * the next reader would believe the envelope had been handled.
 *
 * NO SYSTEM ENTRY TYPE IS MAPPED, deliberately, and the map is kept rather than
 * deleted so adding one is a visible decision. `public.test.ts` enumerates
 * `SYSTEM_ENTRY_TYPE_VALUES` and asserts every one of them projects to nothing,
 * so a type added next year is private without anyone touching this file.
 *
 * REUSE. The transcript arm is `extractAssistantText`
 * (`agents/tools/sessions-helpers.ts`), which is the runtime's own reader for
 * "what did the model actually say": it already strips thinking tags, downgraded
 * tool-call text, model special tokens and Minimax tool XML, and it already
 * answers undefined for anything that is not an assistant row. Reimplementing
 * that would be a second sanitiser to keep in step with the first.
 */

import { extractAssistantText } from "../../agents/tools/sessions-helpers.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { A2A_CONTENT_GRANT_ID_PREFIX, A2A_CONTENT_ROUTE_PREFIX } from "../files/content-contract.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { normalizeA2aOrigin } from "../origin.js";
import { stripProgressNoteLines } from "../../shared/text/progress-notes.js";
import { stripInlineDirectiveTagsForDisplay } from "../../utils/directive-tags.js";
import { type A2aPublicTaskState, isTerminalA2aTaskState } from "../conversation/task-state.js";

/**
 * Is this a location a peer could actually fetch from us?
 *
 * An absolute http(s) URL whose origin is the one this instance answers for,
 * on the content route. Anything else -- a bare path, another scheme, another
 * host, another route -- is not a share and does not cross.
 *
 * An instance with NO configured public origin answers false for everything,
 * which is the fail-closed direction: it cannot serve a content grant either,
 * so a file reference from it could only ever be a dead link or a leak.
 */
export function isA2aServableContentUri(uri: string): boolean {
  const expected = resolveA2aExpectedOrigin();
  if (!expected) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (normalizeA2aOrigin(parsed.origin) !== expected) {
    return false;
  }
  return parsed.pathname.startsWith(`${A2A_CONTENT_ROUTE_PREFIX}/${A2A_CONTENT_GRANT_ID_PREFIX}`);
}

/** A piece of a message as a peer receives it. */
export type A2aPublicPart =
  | { kind: "text"; text: string }
  | { kind: "file"; name: string; uri: string; mimeType?: string; bytes?: number };

/** Anything a caller might be tempted to send. */
export type A2aProjectable =
  /** A row out of a local transcript. Only an assistant row survives. */
  | { kind: "transcript_message"; message: unknown }
  /**
   * A string a LOCAL ACTOR deliberately chose to send.
   *
   * The operator's own words typed into a direct chat with an imported agent,
   * and a local agent's explicit teammate message: the two outbound cases where
   * the text is not a transcript row to be selected from but a message somebody
   * already decided to send. It exists so the outbound side goes through this
   * allowlist rather than around it -- without an arm of its own a caller has
   * nowhere to put the one thing it legitimately sends, and the honest next step
   * from there is to skip the projection entirely.
   *
   * THE CALLER HAS ALREADY DONE THE SELECTING, so this arm does the SANITISING:
   * the same directive-tag strip and the same redaction the assistant arm gets,
   * because local framing and a secret-shaped literal are exactly as local in a
   * person's sentence as in an agent's. Never hand it surrounding history,
   * reply guidance or a system record; those have arms of their own, and both of
   * those arms answer null.
   */
  | { kind: "local_message"; text: string }
  /** A typed system entry. None survives; see the note above. */
  | { kind: "system_entry"; entryType: string }
  /** A file a local actor deliberately shared. Section 03 decides that; this shapes it. */
  | { kind: "shared_file"; name: string; uri: string; mimeType?: string; bytes?: number }
  /** One of our own task's public states. */
  | { kind: "task_state"; state: A2aPublicTaskState };

/**
 * The system-entry types that may cross to a peer.
 *
 * EMPTY, and that is the contract rather than an omission. Every entry is an
 * internal record of what this instance did, and `docs/conversations.md` excludes
 * internal system records by name. A section that believes its entry belongs on
 * the wire adds it here, in a commit that says why, and the enumeration test
 * turns red until it does.
 */
const PUBLIC_SYSTEM_ENTRY_TYPES: ReadonlySet<string> = new Set<string>();

/**
 * The notice a peer gets when something was masked on the way out.
 *
 * Worded here rather than imported from `redactTeamChatMessage`: the shared FACT
 * is `redactSensitiveText`, which is imported, while the sentence is
 * reader-facing prose, and importing the team-chat wrapper for it would pull
 * that whole runtime into the A2A import graph for one string.
 */
const REDACTION_NOTICE = "[Notice: sensitive content was redacted before it left this instance.]";

/**
 * One sanitiser for both arms that carry words, and for BOTH routes: the paired
 * handler and the public-link handler hand the same `projectForPeer` to the one
 * reply stream, so there is no second place a note could leave by.
 *
 * Text that comes to nothing is null, which every caller reads as "send
 * nothing": the row is skipped and the task settles without a message, never
 * with an empty one. Nothing here writes: the local transcript keeps its notes,
 * and the local chat keeps drawing them on its progress line.
 *
 * `notes` says whether this text may still hold `[*]` progress-note lines. A
 * local actor's message is one string and is stripped here. An assistant row is
 * stripped BLOCK BY BLOCK before it gets here (`withoutProgressNotes`), and
 * must not be stripped again: see there for what a second pass would cost.
 */
function cleanOutboundText(raw: string, options: { notes: "strip" | "already_stripped" }): string | null {
  const untagged = stripInlineDirectiveTagsForDisplay(raw).text;
  const trimmed = (options.notes === "strip" ? stripProgressNoteLines(untagged) : untagged).trim();
  if (!trimmed) {
    return null;
  }
  const redacted = redactSensitiveText(trimmed);
  return redacted === trimmed ? trimmed : `${redacted}\n\n${REDACTION_NOTICE}`;
}

/**
 * An assistant row with the progress notes taken out of each text block.
 *
 * BLOCK BY BLOCK, AND BEFORE THE ROW IS READ, because of how it is read:
 * `extractAssistantText` joins a row's text blocks with NOTHING between them.
 * A row of two blocks, `[*] Reading the file` and `The file has three
 * sections.`, reads back as the one line `[*] Reading the fileThe file has
 * three sections.`, and a strip applied to that would take the whole answer out
 * with the note. A block is the unit the model wrote a line in, and it is the
 * unit the local chat splits notes out of (`splitProgressNotes` runs per part),
 * so this is also where the two agree.
 *
 * The direction of every doubt here is to let a note cross rather than lose a
 * word of the answer. A note that only becomes the start of a line after the
 * reader has removed a thinking tag in front of it crosses as text.
 *
 * A COPY. The row that was passed in is the local transcript's and is returned
 * untouched, as the same object, when it holds no note.
 */
function withoutProgressNotes(message: unknown): unknown {
  if (!message || typeof message !== "object") {
    return message;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return message;
  }
  let changed = false;
  const blocks = content.map((block: unknown) => {
    if (!block || typeof block !== "object") {
      return block;
    }
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type !== "text" || typeof text !== "string") {
      return block;
    }
    const stripped = stripProgressNoteLines(text);
    if (stripped === text) {
      return block;
    }
    changed = true;
    return { ...block, text: stripped };
  });
  return changed ? { ...message, content: blocks } : message;
}

/**
 * What a peer may see of this, or null.
 *
 * Null means nothing crosses. Every caller treats null as "send nothing" rather
 * than as "send an empty message", because an empty message is still a message
 * and would tell a peer that something happened here.
 */
export function projectForPeer(item: A2aProjectable): A2aPublicPart[] | null {
  switch (item.kind) {
    case "transcript_message": {
      // Not a role check of our own: `extractAssistantText` IS the role check,
      // and it returns undefined for a user, tool or system row.
      const said = extractAssistantText(withoutProgressNotes(item.message));
      if (!said) {
        return null;
      }
      const text = cleanOutboundText(said, { notes: "already_stripped" });
      return text ? [{ kind: "text", text }] : null;
    }
    case "local_message": {
      const text = cleanOutboundText(item.text, { notes: "strip" });
      return text ? [{ kind: "text", text }] : null;
    }
    case "system_entry":
      return PUBLIC_SYSTEM_ENTRY_TYPES.has(item.entryType) ? [] : null;
    case "shared_file": {
      // THE URI IS CHECKED HERE OR IT IS CHECKED NOWHERE. Every other arm of
      // this allowlist sanitises what it passes; this one was an identity
      // function over a caller-supplied string, so a `file:///home/...` path, a
      // `workspace://` link or an internal address crossed unchanged and the
      // only thing stopping one was whoever built the item remembering. The
      // module's own header says nothing leaves without this function, and that
      // has to be true of the arm that carries a location.
      //
      // The rule is narrow on purpose: an absolute URL on THIS instance's own
      // content route and nothing else. A peer cannot fetch anything of ours
      // that is not served by that route, so a reference to anywhere else is
      // either a mistake or a leak, and both are refusals rather than
      // best-effort repairs.
      return isA2aServableContentUri(item.uri)
        ? [
            {
              kind: "file",
              name: item.name,
              uri: item.uri,
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
              ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
            },
          ]
        : null;
    }
    case "task_state":
      // A state we could not classify is not news for a peer; telling it
      // "unknown" about its own task is noise that reads as information.
      return item.state === "unknown" ? null : [{ kind: "text", text: item.state }];
  }
}

/**
 * Project a whole list, dropping everything that may not cross.
 *
 * The shape every outbound surface uses, so none of them writes its own loop and
 * none of them can forget the null.
 */
export function projectAllForPeer(items: readonly A2aProjectable[]): A2aPublicPart[] {
  const parts: A2aPublicPart[] = [];
  for (const item of items) {
    const projected = projectForPeer(item);
    if (projected) {
      parts.push(...projected);
    }
  }
  return parts;
}

/** Re-exported so a caller shaping a task update does not import two modules. */
export { isTerminalA2aTaskState };
