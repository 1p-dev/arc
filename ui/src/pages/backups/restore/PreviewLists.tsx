// Lists the Restore tab, the pull's confirm screen and the merge review share:
// what made this instance "in use" (the fresh check's findings, each kind by
// its own name, grouped), the built-in items a full restore replaces, and the
// items a backup lists that the restore leaves out.

import { AlertTriangle } from "lucide-react";
import {
  ENGRAM_KEPT_WORDS,
  PREVIEW_ITEM_PROBLEM_WORDS,
  REPLACED_BUILT_INS_WORDS,
  wordsFor,
  type FreshCheckResult,
  type ImportPreviewSummary,
  type ReplacedBuiltIns,
} from "@/gateway/backupApi";
import { describeFreshFindings, describeReplacedBuiltIns, entityNoun } from "./restore-state";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

/** "This one already has", then one line per group: "Your work: 12 chats and 3 agents". Nothing when the check found nothing. */
export function FreshFindings({ fresh }: { fresh: FreshCheckResult | null }) {
  const lines = describeFreshFindings(fresh);
  if (lines.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-sm text-muted-foreground">This one already has:</p>
      <ul className="space-y-1 text-sm" aria-label="What this instance already has">
        {lines.map((line) => (
          <li key={line.group}>
            <span className="font-medium">{line.heading}:</span> {line.words}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * This instance's built-in items a full restore replaces with the backup's
 * versions, by group, said before the operator confirms. Nothing for a merge,
 * or when it replaces none.
 */
export function BuiltInsReplaced({ replaces }: { replaces: ReplacedBuiltIns | null | undefined }) {
  const lines = describeReplacedBuiltIns(replaces);
  if (lines.length === 0) return null;
  return (
    <Notice tone="warning" accent className="gap-y-2">
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>This restore replaces built-in items</NoticeTitle>
      <NoticeText>{REPLACED_BUILT_INS_WORDS}</NoticeText>
      <ul className="space-y-1 text-sm" aria-label="This restore replaces">
        {lines.map((line) => (
          <li key={line.group} className="break-words">
            <span className="font-medium">{line.heading}:</span> {line.words}
          </li>
        ))}
      </ul>
      <NoticeText>{ENGRAM_KEPT_WORDS}</NoticeText>
    </Notice>
  );
}

/** The items the backup lists that can't be restored, and why; the rest of the backup restores without them. */
export function ItemProblems({ preview }: { preview: ImportPreviewSummary }) {
  const problems = preview.itemProblems ?? [];
  const total = Math.max(preview.itemProblemCount ?? 0, problems.length);
  if (total === 0) return null;
  return (
    <Notice tone="warning" accent className="gap-y-2">
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>
        {total === 1 ? "1 item in this backup can't be restored" : `${total.toLocaleString()} items in this backup can't be restored`}
      </NoticeTitle>
      <NoticeText>
        The restore leaves {total === 1 ? "it" : "them"} out and brings everything else. Anything that needs {total === 1 ? "it" : "one of them"} shows as missing something it needs.
      </NoticeText>
      <ul className="space-y-1 text-sm" aria-label="Can't be restored">
        {problems.map((item) => (
          <li key={`${item.type}:${item.id}`} className="break-words">
            {item.name} <span className="text-muted-foreground">({entityNoun(item.type)}): {wordsFor(PREVIEW_ITEM_PROBLEM_WORDS, item.problem) ?? "it can't be read"}</span>
          </li>
        ))}
      </ul>
      {total > problems.length ? (
        <NoticeText>And {(total - problems.length).toLocaleString()} more.</NoticeText>
      ) : null}
    </Notice>
  );
}
