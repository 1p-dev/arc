import { questionPlain } from "@/lib/question-text";
import { firstSentence } from "../../../../runtime/src/shared/text/first-sentence.js";

export type NoticeSplit = { title: string; body: string };
type NoticeReq = { question?: unknown; context?: unknown; body?: unknown } | null | undefined;

const LIMIT = 160;
const LIST_START = /^(?:[-*•]|\d{1,3}[.)])\s+/;
const PROTECTED = /`[^`\n]+`|\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+\)|\*\*[^*\n]+?\*\*|__[^_\n]+?__/g;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function hasOwnBody(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const { markdown, uiIds, kind } = body as { markdown?: unknown; uiIds?: unknown; kind?: unknown };
  return nonEmpty(markdown) || nonEmpty(kind) || (Array.isArray(uiIds) && uiIds.some(nonEmpty));
}

function mapEnd(original: string, collapsed: string): number {
  let i = original.search(/\S/);
  if (i < 0) return 0;
  for (let j = 0; j < collapsed.length && i < original.length; j += 1) {
    if (collapsed[j] === " ") while (i < original.length && /\s/.test(original[i])) i += 1;
    else i += 1;
  }
  return i;
}

function bulletsToList(text: string): string {
  let fence = "";
  return text
    .split("\n")
    .map((line) => {
      const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (m) {
        if (!fence) fence = m[1];
        else if (m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = "";
        return line;
      }
      return fence ? line : line.replace(/^(\s{0,3})•\s+/, "$1- ");
    })
    .join("\n");
}

/** Split an eligible long or multi-line notice (no context, no body/cards, not Vault) into `{ title, body }`, else null. */
export function noticeSplitOf(req: NoticeReq, isInfo: boolean, isVault: boolean, extra?: unknown): NoticeSplit | null {
  if (!req || !isInfo || isVault || nonEmpty(req.context)) return null;
  if (hasOwnBody(req.body) || hasOwnBody(extra) || typeof req.question !== "string") return null;
  const norm = req.question.replace(/\\r\\n|\\n|\r\n?/g, "\n").trim();
  const nl = norm.indexOf("\n");
  if (!norm || (nl === -1 && norm.length <= LIMIT) || LIST_START.test(norm)) return null;
  const first = (nl === -1 ? norm : norm.slice(0, nl)).replace(/^#{1,6}\s+/, "");
  const masked = first.replace(PROTECTED, (m) => "x".repeat(m.length));
  let end = mapEnd(masked, firstSentence(masked));
  let tailAt = end;
  if ((questionPlain(first.slice(0, end)) || first.slice(0, end).trim()).length > LIMIT) {
    let [best, len] = [-1, 0];
    for (const sep of [": ", "; ", " — "]) {
      const idx = masked.slice(0, end).lastIndexOf(sep, LIMIT - 1);
      if (idx > best) [best, len] = [idx, sep.length];
    }
    if (best > 0) [end, tailAt] = [best, best + len];
  }
  const title = questionPlain(first.slice(0, end).trim()) || first.slice(0, end).trim();
  const tail = first.slice(tailAt).trim();
  const after = nl === -1 ? "" : norm.slice(nl + 1);
  const rest = tail ? (after ? `${tail}\n${after}` : tail) : after.replace(/^(?:[ \t]*\n)+/, "");
  return title && rest.trim() ? { title, body: bulletsToList(rest) } : null;
}
