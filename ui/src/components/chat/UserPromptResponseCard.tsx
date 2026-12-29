/* eslint-disable react-refresh/only-export-components */
import { Check, LockKeyhole, MinusCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface VaultReference {
  source: "vault";
  id: string;
}

interface PersistedAnswer {
  name?: string;
}

interface UserPromptResponsePayload {
  skipped: boolean;
  /** The operator closed the whole card rather than skipping a question. */
  closed?: boolean;
  answers: Record<string, unknown>;
  persisted?: Record<string, PersistedAnswer>;
}

export interface UserPromptResponseEntry {
  id: string;
  label: string;
  displayValue?: string;
  vaultBacked: boolean;
  persistedName?: string;
}

export interface ParsedUserPromptResponse {
  promptId?: string;
  skipped: boolean;
  /** Closed outright. A stricter case of skipped, and reported as its own. */
  closed: boolean;
  entries: UserPromptResponseEntry[];
  additionalText?: string;
}

const RESPONSE_MARKER = "<!-- user_prompt_response:";
/** Kept in step with the same constant in UserPromptCard. */
export const CLOSED_TEXT = "Closed this question without answering.";
const ANSWER_LINE = /^\*\*(.+?):\*\*\s*(.*)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVaultReference(value: unknown): value is VaultReference {
  return isRecord(value) && value.source === "vault" && typeof value.id === "string";
}

function fieldLabel(fieldId: string): string {
  const words = fieldId.replace(/[-_]+/gu, " ").trim();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : "Answer";
}

function cleanSummaryValue(value: string): string {
  return value
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/\*\*([^*]*)\*\*/gu, "$1")
    .replace(/[_*]/gu, "")
    .trim();
}

function answerDisplayValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(answerDisplayValue).filter(Boolean).join(", ");
  if (isRecord(value)) {
    return Object.entries(value)
      .map(([key, entry]) => `${key}=${answerDisplayValue(entry)}`)
      .join(", ");
  }
  return "";
}

function hasSubmittedValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function parsePayload(value: unknown): UserPromptResponsePayload | null {
  if (!isRecord(value) || typeof value.skipped !== "boolean" || !isRecord(value.answers)) {
    return null;
  }

  const persisted = isRecord(value.persisted)
    ? Object.fromEntries(
        Object.entries(value.persisted)
          .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
          .map(([key, entry]) => [
            key,
            { name: typeof entry.name === "string" ? entry.name : undefined },
          ]),
      )
    : undefined;

  return {
    skipped: value.skipped,
    closed: value.closed === true,
    answers: value.answers,
    persisted,
  };
}

export function parseUserPromptResponse(text: string): ParsedUserPromptResponse | null {
  const markerStart = text.indexOf(RESPONSE_MARKER);
  if (markerStart === -1) return null;
  const markerEnd = text.indexOf("-->", markerStart + RESPONSE_MARKER.length);
  if (markerEnd === -1) return null;

  const markerBody = text.slice(markerStart + RESPONSE_MARKER.length, markerEnd).trim();
  const jsonStart = markerBody.indexOf("{");
  if (jsonStart === -1) return null;

  let payload: UserPromptResponsePayload | null;
  try {
    payload = parsePayload(JSON.parse(markerBody.slice(jsonStart)));
  } catch {
    return null;
  }
  if (!payload) return null;

  const promptId = markerBody.slice(0, jsonStart).trim() || undefined;
  const visibleText = `${text.slice(0, markerStart)}${text.slice(markerEnd + 3)}`.trim();
  const summaries: Array<{ label: string; value: string }> = [];
  const additionalLines: string[] = [];

  for (const line of visibleText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || (payload.skipped && (trimmed === "Skipped." || trimmed === CLOSED_TEXT))) continue;
    const match = trimmed.match(ANSWER_LINE);
    if (match) {
      summaries.push({ label: match[1].trim(), value: cleanSummaryValue(match[2]) });
    } else {
      additionalLines.push(line);
    }
  }

  const entries = Object.entries(payload.answers)
    .filter(([, value]) => hasSubmittedValue(value))
    .map(([id, value], index) => {
      const persistedName = payload.persisted?.[id]?.name;
      const summary = summaries[index];
      const vaultReference = isVaultReference(value);
      return {
        id,
        label: summary?.label || fieldLabel(id),
        displayValue: vaultReference ? undefined : (summary?.value || answerDisplayValue(value)),
        vaultBacked: vaultReference,
        persistedName,
      };
    });

  return {
    promptId,
    skipped: payload.skipped,
    closed: payload.closed === true,
    entries,
    additionalText: additionalLines.join("\n").trim() || undefined,
  };
}

export function UserPromptResponseCard({ response }: { response: ParsedUserPromptResponse }) {
  const vaultEntries = response.entries.filter((entry) => entry.vaultBacked);
  const allVaultEntriesPersisted =
    response.entries.length === vaultEntries.length &&
    vaultEntries.length > 0 &&
    vaultEntries.every((entry) => Boolean(entry.persistedName));
  const title = response.closed
    ? "Prompt closed"
    : response.skipped
    ? "Prompt skipped"
    : allVaultEntriesPersisted
      ? "Saved to Vault"
      : "Details submitted";
  const Icon = response.skipped ? MinusCircle : vaultEntries.length > 0 ? LockKeyhole : Check;

  return (
    <div className="flex w-full justify-end">
      <Card className="w-full max-w-md overflow-hidden" role="group" aria-label={title}>
        <CardHeader className="flex-row items-center gap-2 space-y-0 px-3 py-2.5">
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]">
            <Icon className="h-3.5 w-3.5" strokeWidth={2.5} aria-hidden="true" />
          </span>
          <CardTitle className="text-sm">{title}</CardTitle>
        </CardHeader>

        {response.entries.length > 0 ? (
          <CardContent className="space-y-2 px-3 pb-3 pt-0">
            {response.entries.map((entry) => (
              <div key={entry.id} className="rounded-lg bg-muted/40 px-3 py-2">
                <div className="text-xs font-medium text-muted-foreground">{entry.label}</div>
                {entry.vaultBacked ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-sm">
                    {entry.persistedName ? (
                      <Check
                        className="h-3.5 w-3.5 text-[hsl(var(--status-warn))]"
                        strokeWidth={2.5}
                        aria-hidden="true"
                      />
                    ) : (
                      <LockKeyhole
                        className="h-3.5 w-3.5 text-[hsl(var(--status-done))]"
                        aria-hidden="true"
                      />
                    )}
                    <span>{entry.persistedName ? "Stored securely" : "Sent securely"}</span>
                    {entry.persistedName && (
                      <code className="rounded bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                        {entry.persistedName}
                      </code>
                    )}
                  </div>
                ) : (
                  <div className="mt-1 break-words text-sm">{entry.displayValue || "Submitted"}</div>
                )}
              </div>
            ))}
          </CardContent>
        ) : response.skipped ? (
          <CardContent className="px-3 pb-3 pt-0 text-xs text-muted-foreground">
            No details were submitted.
          </CardContent>
        ) : null}
      </Card>
    </div>
  );
}
