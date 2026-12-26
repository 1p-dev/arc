/**
 * Reading a PROVIDER.md: the front matter, the derived description, and the
 * small YAML subset the manifest is allowed to use.
 *
 * Split out of `provider-registry.ts` (series 17B-e). This is the only half
 * that touches the filesystem and the only half that parses; the store half
 * never reads a file. Bodies are verbatim from the original.
 */
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import type { FlowProvider, FlowProviderKind, FlowProviderRunStatus, FlowProviderState } from "./provider-types.js";

function nowIso(): string {
  return new Date().toISOString();
}

export function readProviderManifest(params: {
  workspaceId: string;
  providerPath: string;
  directoryName: string;
}): FlowProvider {
  const content = nodeFs.readFileSync(params.providerPath, "utf8");
  const manifest = parseFrontMatter(content);
  const name = stringValue(manifest.name) || params.directoryName;
  const kind = parseKind(manifest.kind);
  const state = parseState(manifest.state) ?? "draft";
  const description = deriveProviderDescription(content, manifest, kind);
  const now = nowIso();
  return {
    id: makeProviderId(params.workspaceId, name),
    workspaceId: params.workspaceId,
    name,
    description,
    path: params.providerPath,
    kind,
    state,
    manifestHash: sha256(content),
    manifest,
    artifact: isPlainObject(manifest.artifact) ? manifest.artifact : undefined,
    createdAt: now,
    updatedAt: now,
    approvedAt: null,
    approvedBy: null,
    lastError: null,
    managedBy: "compiled-artifact",
  };
}

function parseFrontMatter(content: string): Record<string, unknown> {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    return {};
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) {
    return {};
  }
  return parseSimpleYaml(lines.slice(1, end));
}

function deriveProviderDescription(
  content: string,
  manifest: Record<string, unknown>,
  kind: FlowProviderKind,
): string | null {
  const fromManifest = stringValue(manifest.description);
  if (fromManifest) {
    return fromManifest;
  }

  const body = markdownBody(content);
  const paragraph = firstPlainParagraph(body);
  if (paragraph) {
    return paragraph;
  }

  const events = Array.isArray(manifest.eventTypes)
    ? manifest.eventTypes.filter((item): item is string => typeof item === "string")
    : [];
  const eventText =
    events.length === 1
      ? `the ${events[0]} event`
      : events.length > 1
        ? `${events.slice(0, 3).join(", ")}${events.length > 3 ? ", and other" : ""} events`
        : "provider events";
  const verb =
    kind === "webhook"
      ? "Receives"
      : kind === "cron"
        ? "Schedules"
        : kind === "listener"
          ? "Listens for"
          : "Checks for";
  return `${verb} changes from an external source and emits ${eventText}.`;
}

function markdownBody(content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    return content;
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return end >= 0 ? lines.slice(end + 1).join("\n") : content;
}

function firstPlainParagraph(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    if (!line || line.startsWith("#") || line.startsWith("|") || line.startsWith("- ") || line.startsWith("* ")) {
      if (current.length) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length) {
    paragraphs.push(current.join(" "));
  }
  const paragraph = paragraphs
    .map((text) =>
      text
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find((text) => text.length > 0);
  return paragraph ? truncateForModel(paragraph, 300, { what: "description" }) : "";
}

function parseSimpleYaml(lines: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]);
    if (!line.trim()) {
      continue;
    }
    const top = line.match(/^([A-Za-z0-9_-]+):(?:\s*(.*))?$/);
    if (!top) {
      continue;
    }
    const key = top[1];
    const rest = top[2]?.trim() ?? "";
    if (rest) {
      out[key] = parseScalar(rest);
      continue;
    }
    const block: string[] = [];
    while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
      i += 1;
      block.push(lines[i]);
    }
    out[key] = parseYamlBlock(block);
  }
  return out;
}

function parseYamlBlock(lines: string[]): unknown {
  const cleaned = lines.map((line) => stripComment(line)).filter((line) => line.trim());
  if (/^\s*-\s+/.test(cleaned[0] ?? "")) {
    const values: unknown[] = [];
    for (let i = 0; i < cleaned.length; i++) {
      const item = cleaned[i].replace(/^\s*-\s+/, "");
      const objectStart = item.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!objectStart) {
        values.push(parseScalar(item.trim()));
        continue;
      }
      const obj: Record<string, unknown> = {
        [objectStart[1]]: parseScalar(objectStart[2].trim()),
      };
      while (i + 1 < cleaned.length && !/^\s*-\s+/.test(cleaned[i + 1])) {
        i += 1;
        const child = cleaned[i].match(/^\s*([A-Za-z0-9_-]+):\s*(.*)$/);
        if (child) {
          obj[child[1]] = parseScalar(child[2].trim());
        }
      }
      values.push(obj);
    }
    return values;
  }
  const obj: Record<string, unknown> = {};
  for (const line of cleaned) {
    const match = line.match(/^\s*([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) {
      obj[match[1]] = parseScalar(match[2].trim());
    }
  }
  return obj;
}

function stripComment(line: string): string {
  const index = line.indexOf("#");
  return index >= 0 ? line.slice(0, index) : line;
}

function parseScalar(value: string): unknown {
  if (value === "") {
    return "";
  }
  const unquoted = value.replace(/^['"]|['"]$/g, "");
  if (unquoted === "true") {
    return true;
  }
  if (unquoted === "false") {
    return false;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(unquoted)) {
    return Number(unquoted);
  }
  return unquoted;
}

export function parseKind(value: unknown): FlowProviderKind {
  return value === "cron" || value === "webhook" || value === "listener" || value === "channel-message"
    ? value
    : "poller";
}

export function parseState(value: unknown): FlowProviderState | null {
  return value === "draft" || value === "active" || value === "disabled" ? value : null;
}

export function parseRunStatus(value: unknown): FlowProviderRunStatus {
  return value === "completed" || value === "failed" || value === "stopped" ? value : "running";
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A provider's id follows from its workspace and name, so a provider that moves to another workspace gets another id. */
export function makeProviderId(workspaceId: string, name: string): string {
  return `flow_provider_${sha256(`${workspaceId}\u0000${name}`).slice(0, 32)}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
