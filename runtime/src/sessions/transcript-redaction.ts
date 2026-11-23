import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as readline from "node:readline";
import { type KnownCredential, knownCredentials, redactionMarker } from "../infra/exec-output-redaction.js";
import { createTranscriptReadStream } from "./transcript-file.js";
import { invalidateSessionTranscriptMutation } from "./transcript-mutations.js";

/**
 * Remediation for a transcript that already holds a credential value
 * (local-ai #7): a tool printed one before the exec output was redacted, and
 * the transcript is persisted. The gateway knows the VALUES of its own
 * credential-named variables (infra/exec-output-redaction.ts), so it can find
 * them in a transcript and take them out without the caller ever naming or
 * seeing one: the plan reports which entries hold which variable NAMES, and
 * the apply rewrites those lines with the same `[REDACTED:NAME]` marker the
 * live redaction uses. Entry ids, parents, sequence and timestamps are kept,
 * so every locator into the chat stays valid; only the text changes.
 *
 * The rewrite is a streamed temp-and-rename, the same shape as a delete
 * (transcript-tree.ts), and it publishes the "rewrite" invalidation that
 * rebuilds the paging index. Callers run it in the session's lane.
 */

export type CredentialRedactionEntry = {
  /** The entry's id, or null for a line with none. */
  id: string | null;
  /** 0-based line number in the file, header included. */
  line: number;
  /** The VARIABLE names found on this line, never a value. */
  names: string[];
};

export type CredentialRedactionPlan = {
  file: string;
  /** Lines in the file, blank lines included. */
  totalLines: number;
  entries: CredentialRedactionEntry[];
  /** Occurrences per variable name across the file. */
  countsByName: Record<string, number>;
  /** The names the gateway holds and looked for (not what it found). */
  searched: string[];
};

type SearchForm = { name: string; forms: string[] };

/**
 * The strings to look for per credential: the value itself and, when JSON
 * would escape it, the escaped spelling it has inside a transcript's string.
 */
function searchForms(credentials: readonly KnownCredential[]): SearchForm[] {
  const forms: SearchForm[] = [];
  for (const credential of credentials) {
    const escaped = JSON.stringify(credential.value).slice(1, -1);
    forms.push({
      name: credential.name,
      forms: escaped === credential.value ? [credential.value] : [credential.value, escaped],
    });
  }
  return forms;
}

function countOccurrences(line: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let at = line.indexOf(needle);
  while (at >= 0) {
    count += 1;
    at = line.indexOf(needle, at + needle.length);
  }
  return count;
}

/** The line with every credential form replaced by its marker, and which names it held. */
export function redactLine(
  line: string,
  forms: readonly SearchForm[],
): { line: string; names: string[]; counts: Record<string, number> } {
  let next = line;
  const names: string[] = [];
  const counts: Record<string, number> = {};
  for (const { name, forms: spellings } of forms) {
    let hits = 0;
    for (const spelling of spellings) {
      const n = countOccurrences(next, spelling);
      if (n > 0) {
        hits += n;
        next = next.split(spelling).join(redactionMarker(name));
      }
    }
    if (hits > 0) {
      names.push(name);
      counts[name] = hits;
    }
  }
  return { line: next, names, counts };
}

function entryId(line: string): string | null {
  try {
    const parsed = JSON.parse(line) as { id?: unknown } | null;
    return parsed && typeof parsed === "object" && typeof parsed.id === "string" ? parsed.id : null;
  } catch {
    return null;
  }
}

async function scan(
  file: string,
  credentials: readonly KnownCredential[],
  onLine: ((rewritten: string) => Promise<void>) | null,
): Promise<CredentialRedactionPlan> {
  const forms = searchForms(credentials);
  const plan: CredentialRedactionPlan = {
    file,
    totalLines: 0,
    entries: [],
    countsByName: {},
    searched: forms.map((form) => form.name),
  };
  const input = createTranscriptReadStream(file, { encoding: "utf-8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = plan.totalLines;
      plan.totalLines += 1;
      const {
        line: rewritten,
        names,
        counts,
      } = forms.length > 0 ? redactLine(rawLine, forms) : { line: rawLine, names: [], counts: {} };
      if (names.length > 0) {
        plan.entries.push({ id: entryId(rawLine), line, names });
        for (const [name, n] of Object.entries(counts)) {
          plan.countsByName[name] = (plan.countsByName[name] ?? 0) + n;
        }
      }
      if (onLine) {
        await onLine(rewritten);
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return plan;
}

/** What a rewrite would change, without touching the file. */
export async function planCredentialRedaction(
  file: string,
  credentials: readonly KnownCredential[] = knownCredentials(),
): Promise<CredentialRedactionPlan> {
  return await scan(file, credentials, null);
}

/**
 * Rewrite the file with every known credential value replaced by its marker.
 * Streamed to a temp file beside it and renamed over; nothing else about any
 * line changes, and a file with no occurrence is left exactly as it was.
 */
export async function applyCredentialRedaction(
  file: string,
  credentials: readonly KnownCredential[] = knownCredentials(),
): Promise<CredentialRedactionPlan> {
  const writeTarget = `${file}.tmp.${randomUUID()}`;
  const out = createWriteStream(writeTarget, { encoding: "utf-8" });
  const outErr = once(out, "error").then(([e]) => {
    throw e;
  });
  outErr.catch(() => {});
  let plan: CredentialRedactionPlan;
  try {
    plan = await scan(file, credentials, async (line) => {
      if (!out.write(`${line}\n`)) {
        await once(out, "drain");
      }
    });
    await new Promise<void>((resolve, reject) => {
      out.end((e: Error | null | undefined) => (e ? reject(e) : resolve()));
    });
    if (plan.entries.length === 0) {
      await fs.unlink(writeTarget);
      return plan;
    }
    await fs.rename(writeTarget, file);
    invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
  } catch (err) {
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    try {
      await fs.unlink(writeTarget);
    } catch {
      /* ignore */
    }
    throw err;
  }
  return plan;
}
