/**
 * The compact answer a card press leaves in the chat, drawn in place of the
 * raw user entry the way UserPromptResponseCard draws a user_prompt answer:
 * the card's title, one line per value ("Chose: Harbour House" for a choice,
 * "Name: Ada" for text), and a chip naming what was pressed by the card's own
 * label, never the action name. Labels and option titles come from the card's
 * record when this page has read it (the mount above shares it through
 * chat/cardRecords.ts); without it the lines fall back to the keys and values
 * the runtime wrote. A later reopen or revision of the same card marks the
 * answer as changed. The marker is never shown.
 */
import { useCallback, useSyncExternalStore } from "react";
import { useAuiState } from "@assistant-ui/store";
import type { CardRecord } from "../host/cardRecord";
import { readCardLoad, subscribeCardRecord } from "./cardRecords";
import { supersededInThread, type UiResponseEntry } from "./uiResponseEntry";
import "../styles/tokens.css";
import "../styles/surfaces.css";
import "../styles/chat.css";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data;
  for (const segment of path.replace(/^\//, "").split("/")) {
    if (segment === "") continue;
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A prop's value with a `{ path }` binding resolved against the card's data. */
function resolved(record: CardRecord, raw: unknown): unknown {
  if (isRecord(raw) && typeof raw.path === "string" && typeof raw.componentId !== "string") return readPath(record.data, raw.path);
  return raw;
}

function optionTitles(record: CardRecord, raw: unknown): Map<string, string> | null {
  const list = resolved(record, raw);
  if (!Array.isArray(list)) return null;
  const titles = new Map<string, string>();
  for (const item of list) {
    if (typeof item === "string") titles.set(item, item);
    else if (isRecord(item)) {
      const value = typeof item.value === "string" ? item.value : typeof item.id === "string" ? item.id : null;
      if (value === null) continue;
      const title = [item.title, item.label].find((candidate) => typeof candidate === "string" && candidate);
      titles.set(value, (title as string | undefined) ?? value);
    }
  }
  return titles;
}

const VALUE_PROPS = new Set(["value", "selections", "selected"]);

/** The component that writes the field at `/key`: its label and, when it lists them, its option titles. */
function fieldFor(record: CardRecord, key: string): { label?: string; titles: Map<string, string> | null } | null {
  for (const component of record.spec.components) {
    for (const [prop, raw] of Object.entries(component)) {
      if (!VALUE_PROPS.has(prop) || !isRecord(raw) || raw.path !== `/${key}`) continue;
      const label = resolved(record, component.label);
      return { label: typeof label === "string" && label ? label : undefined, titles: optionTitles(record, component.options ?? component.items) };
    }
  }
  return null;
}

/** The label of the control that raises `action`: its own label, or its Text child's words. */
function actionLabel(record: CardRecord, action: string): string | undefined {
  const byId = new Map(record.spec.components.map((component) => [component.id, component]));
  for (const component of record.spec.components) {
    const event = (component.action as { event?: { name?: unknown } } | undefined)?.event;
    if (event?.name !== action) continue;
    for (const prop of ["label", "chooseLabel", "submitLabel"]) {
      const text = resolved(record, component[prop]);
      if (typeof text === "string" && text) return text;
    }
    const child = typeof component.child === "string" ? byId.get(component.child) : undefined;
    const text = child ? resolved(record, child.text) : undefined;
    if (typeof text === "string" && text) return text;
  }
  return undefined;
}

function keyLabel(key: string): string {
  const last = key.split("/").filter(Boolean).at(-1) ?? key;
  const words = last.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(", ");
  if (isRecord(value)) {
    if (value.source === "vault") return "secret";
    return Object.entries(value)
      .map(([k, v]) => `${k}: ${plain(v)}`)
      .join(", ");
  }
  return "";
}

export type UiResponseSummary = { title: string; lines: string[]; chip: string };

/** The words the bubble shows for an entry, with the card's own labels where the record is at hand. */
export function describeUiResponse(entry: UiResponseEntry, record: CardRecord | null): UiResponseSummary {
  const title = record?.title || entry.title;
  const lines: string[] = [];
  for (const [key, value] of Object.entries(entry.values)) {
    const field = record ? fieldFor(record, key) : null;
    const label = field?.label ?? keyLabel(key);
    if (field?.titles) {
      const chosen = (Array.isArray(value) ? value : [value]).map((item) => field.titles!.get(String(item)) ?? String(item));
      lines.push(`Chose: ${chosen.join(", ")}`);
    } else {
      lines.push(`${label}: ${plain(value)}`);
    }
  }
  let chip: string;
  if (entry.action === "dismiss") chip = "Dismissed";
  else if (entry.action === "reopen") chip = "Changed the answer";
  else chip = (record && actionLabel(record, entry.action)) ?? (lines.length ? "Answered" : "Confirmed");
  return { title, lines, chip };
}


export function UiResponseCard({ entry, messageId }: { entry: UiResponseEntry; messageId?: string }) {
  const load = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeCardRecord(entry.uiId, listener), [entry.uiId]),
    useCallback(() => readCardLoad(entry.uiId), [entry.uiId]),
  );
  const record = load.status === "ready" ? load.record : null;
  const superseded = useAuiState((s) => supersededInThread(s.thread.messages as never, messageId, entry));
  const summary = describeUiResponse(entry, record);
  return (
    <div className="ui-card uc-response" data-ui-cards="response" data-ui-id={entry.uiId} data-superseded={superseded}>
      {summary.title ? <span className="uc-response-title">{summary.title}</span> : null}
      {summary.lines.map((line, index) => (
        <p key={index} className="uc-response-line">
          {line}
        </p>
      ))}
      <span className="uc-response-chip" role="status">
        {superseded ? "Changed" : summary.chip}
      </span>
    </div>
  );
}

