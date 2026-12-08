// Lists the Restore tab, the pull's confirm screen and the merge review share:
// what made this instance "in use" (the fresh check's findings, each kind by
// its own name, grouped), the built-in items a full restore replaces, and the
// items a backup lists that the restore leaves out.

import { AlertTriangle, Info } from "lucide-react";
import {
  ENGRAM_KEPT_WORDS,
  PREVIEW_ITEM_PROBLEM_WORDS,
  REPLACED_BUILT_INS_WORDS,
  wordsFor,
  type EntityTypeV7,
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

const ORPHAN_KIND_ORDER: readonly EntityTypeV7[] = ["chat", "workspace", "job", "scheduledTask"];

const ORPHAN_KIND_LABELS: Partial<Record<EntityTypeV7, [string, string]>> = {
  chat: ["chat", "chats"],
  workspace: ["workspace", "workspaces"],
  job: ["job", "jobs"],
  scheduledTask: ["scheduled task", "scheduled tasks"],
  memorySystem: ["Memory Space", "Memory Spaces"],
  flow: ["flow", "flows"],
};

function joinAnd(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Plain summary sentence for items whose owning agent no longer exists, or null when none. */
export function formatOrphanAgentCountsLine(counts: Partial<Record<EntityTypeV7, number>> | undefined): string | null {
  if (!counts) return null;
  const orderedKinds: EntityTypeV7[] = [
    ...ORPHAN_KIND_ORDER.filter((kind) => (counts[kind] ?? 0) > 0),
    ...(Object.keys(counts) as EntityTypeV7[])
      .filter((kind) => !ORPHAN_KIND_ORDER.includes(kind) && (counts[kind] ?? 0) > 0)
      .toSorted(),
  ];
  if (orderedKinds.length === 0) return null;
  let total = 0;
  const parts = orderedKinds.map((kind) => {
    const count = counts[kind] ?? 0;
    total += count;
    const [one, many] = ORPHAN_KIND_LABELS[kind] ?? [entityNoun(kind), `${entityNoun(kind)}s`];
    return `${count.toLocaleString()} ${count === 1 ? one : many}`;
  });
  return total === 1
    ? `${parts[0]} from an agent that no longer exists comes in as it is.`
    : `${joinAnd(parts)} from agents that no longer exist come in as they are.`;
}

/** Items from deleted/unregistered agents that arrive as they are on restore. */
export function OrphanAgentItems({ counts }: { counts: Partial<Record<EntityTypeV7, number>> | undefined }) {
  const line = formatOrphanAgentCountsLine(counts);
  if (!line) return null;
  return (
    <Notice tone="info">
      <Info aria-hidden="true" />
      <NoticeText>{line}</NoticeText>
    </Notice>
  );
}
