/**
 * Flow runtime search provider for context_search.
 *
 * Surfaces two related concepts under one provider key (`triggers`):
 *
 *   - **flow_providers** rows -- the registered event sources (Zendesk,
 *     IMAP, Telegram, channel-adapter, etc.). Searchable by name +
 *     description + kind. Helps an agent answer "what's feeding events
 *     into this install?".
 *
 *   - **flow_trigger_state** rows -- the registered subscriptions
 *     (flow X listens for event-type Y). Searchable by flowName +
 *     subscription type + the declaration JSON (eventType, route,
 *     cron expression) + lastError. Helps an agent answer "what's
 *     listening?" and "where are the broken/stale subscriptions?".
 *
 * Both kinds are returned through a single provider so a query like
 * "zendesk webhook" surfaces both the Zendesk provider AND every flow
 * subscribed to its events in one place.
 *
 * Uses the same Snowball-stemmed keyword approach as flowSearch and
 * skills-sync. No filesystem scan -- everything reads from the DB
 * which is already loaded in-process, so no cache TTL.
 */

import { newStemmer } from "snowball-stemmers";
import { getAllFlowTriggerSubscriptions } from "./list.js";
import { maskCommandTextForResponse } from "./runtime/artifact-response-mask.js";
import { listFlowProviders, type FlowProvider } from "./store/provider-registry.js";
import type { FlowTriggerSubscription } from "./store/trigger-registry.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface FlowRuntimeProviderHit {
  kind: "provider";
  id: string;
  name: string;
  workspaceId: string;
  providerKind: string; // cron | poller | webhook | listener | channel-message
  state: string; // draft | active | disabled
  description: string; // empty if null in DB
  lastError: string | null;
  score: number;
}

export interface FlowRuntimeTriggerHit {
  kind: "trigger";
  id: string;
  flowName: string;
  workspaceId: string;
  triggerType: string; // cron | event | webhook | channel-message | manual | ...
  state: string; // active | draft | disabled
  fireCount: number;
  lastError: string | null;
  /** Short human-readable summary of what this subscription is bound to. */
  binding: string;
  score: number;
}

export type FlowRuntimeHit = FlowRuntimeProviderHit | FlowRuntimeTriggerHit;

// ---------------------------------------------------------------------------
// Stemmer (shared shape with flowSearch.ts)
// ---------------------------------------------------------------------------

const englishStemmer = newStemmer("english");

function stem(word: string): string {
  return englishStemmer.stem(word.toLowerCase());
}

function tokenise(text: string): string[] {
  if (!text) {
    return [];
  }
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-_./:]/g, " ")
    .replace(/[-_./:]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .map(stem);
}

// ---------------------------------------------------------------------------
// Binding summary -- pull the eventType / cron / route out of declaration
// ---------------------------------------------------------------------------

function summariseBinding(sub: FlowTriggerSubscription): string {
  const d = sub.declaration ?? {};
  // Pull the most useful identifier per subscription type
  const eventType = typeof d.eventType === "string" ? d.eventType : null;
  const route = typeof d.route === "string" ? d.route : null;
  const cron = typeof d.cron === "string" ? d.cron : null;
  const channel = typeof d.channel === "string" ? d.channel : null;
  const path = typeof d.path === "string" ? d.path : null;
  const provider = typeof d.provider === "string" ? d.provider : null;
  const parts: string[] = [];
  if (eventType) {
    parts.push(eventType);
  }
  if (route) {
    parts.push(route);
  }
  if (cron) {
    parts.push(`cron:${cron}`);
  }
  if (channel) {
    parts.push(`channel:${channel}`);
  }
  if (path) {
    parts.push(path);
  }
  if (provider && !parts.length) {
    parts.push(`provider:${provider}`);
  }
  return parts.length ? parts.join(" ") : sub.type;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

interface IndexedProvider {
  provider: FlowProvider;
  nameStems: string[];
  descStems: string[];
  kindStems: string[];
  allStems: string[];
}

interface IndexedTrigger {
  sub: FlowTriggerSubscription;
  binding: string;
  flowStems: string[];
  typeStems: string[];
  bindingStems: string[];
  errorStems: string[];
  allStems: string[];
}

function indexProvider(p: FlowProvider): IndexedProvider {
  const nameStems = tokenise(p.name);
  const descStems = tokenise(p.description ?? "");
  const kindStems = tokenise(p.kind);
  return {
    provider: p,
    nameStems,
    descStems,
    kindStems,
    allStems: [...nameStems, ...descStems, ...kindStems],
  };
}

function indexTrigger(s: FlowTriggerSubscription): IndexedTrigger {
  const binding = summariseBinding(s);
  const flowStems = tokenise(s.flowName);
  const typeStems = tokenise(s.type);
  const bindingStems = tokenise(binding);
  const errorStems = tokenise(s.lastError ?? "");
  return {
    sub: s,
    binding,
    flowStems,
    typeStems,
    bindingStems,
    errorStems,
    allStems: [...flowStems, ...typeStems, ...bindingStems, ...errorStems],
  };
}

/** Scoring rules mirror flowSearch:
 *   - exact stem match in combined text: +1
 *   - prefix match (>= 3 chars either side): +0.5
 *   - name / flowName match bonus: +2
 *   - description / binding match bonus: +1
 *   - normalise by query length
 */
function scoreProvider(entry: IndexedProvider, queryStems: string[]): number {
  if (queryStems.length === 0) {
    return 0;
  }
  let score = 0;
  for (const q of queryStems) {
    const inAll = entry.allStems.includes(q);
    const prefix =
      !inAll && entry.allStems.some((s) => (s.startsWith(q) && q.length >= 3) || (q.startsWith(s) && s.length >= 3));
    if (!inAll && !prefix) {
      continue;
    }
    score += inAll ? 1 : 0.5;
    if (
      entry.nameStems.includes(q) ||
      entry.nameStems.some((s) => (s.startsWith(q) && q.length >= 3) || (q.startsWith(s) && s.length >= 3))
    ) {
      score += 2;
    }
    if (entry.descStems.includes(q)) {
      score += 1;
    }
  }
  return score / queryStems.length;
}

function scoreTrigger(entry: IndexedTrigger, queryStems: string[]): number {
  if (queryStems.length === 0) {
    return 0;
  }
  let score = 0;
  for (const q of queryStems) {
    const inAll = entry.allStems.includes(q);
    const prefix =
      !inAll && entry.allStems.some((s) => (s.startsWith(q) && q.length >= 3) || (q.startsWith(s) && s.length >= 3));
    if (!inAll && !prefix) {
      continue;
    }
    score += inAll ? 1 : 0.5;
    if (
      entry.flowStems.includes(q) ||
      entry.flowStems.some((s) => (s.startsWith(q) && q.length >= 3) || (q.startsWith(s) && s.length >= 3))
    ) {
      score += 2;
    }
    if (entry.bindingStems.includes(q)) {
      score += 1;
    }
  }
  return score / queryStems.length;
}

// ---------------------------------------------------------------------------
// Public search API
// ---------------------------------------------------------------------------

export interface FlowRuntimeSearchOptions {
  /** Filter to this workspace plus the workspace-agnostic '*' sentinel. */
  workspaceId?: string;
}

/**
 * Keyword search across registered flow providers + trigger subscriptions.
 * Empty query returns empty array.
 */
export async function searchFlowRuntime(
  query: string,
  opts: FlowRuntimeSearchOptions = {},
  limit: number = 5,
): Promise<FlowRuntimeHit[]> {
  if (!query) {
    return [];
  }
  const queryStems = tokenise(query);
  if (queryStems.length === 0) {
    return [];
  }

  const providers = listFlowProviders(opts.workspaceId ? { workspaceId: opts.workspaceId } : {});
  const subscriptions = await getAllFlowTriggerSubscriptions(opts.workspaceId ? { workspaceId: opts.workspaceId } : {});

  const providerHits: FlowRuntimeProviderHit[] = providers
    .map((p) => ({ entry: indexProvider(p), score: 0 }))
    .map((r) => ({ ...r, score: scoreProvider(r.entry, queryStems) }))
    .filter((r) => r.score > 0)
    .map((r) => ({
      kind: "provider" as const,
      id: r.entry.provider.id,
      name: r.entry.provider.name,
      workspaceId: r.entry.provider.workspaceId,
      providerKind: r.entry.provider.kind,
      state: r.entry.provider.state,
      description: r.entry.provider.description ?? "",
      lastError: r.entry.provider.lastError,
      score: r.score,
    }));

  const triggerHits: FlowRuntimeTriggerHit[] = subscriptions
    .map((s) => ({ entry: indexTrigger(s), score: 0 }))
    .map((r) => ({ ...r, score: scoreTrigger(r.entry, queryStems) }))
    .filter((r) => r.score > 0)
    .map((r) => ({
      kind: "trigger" as const,
      id: r.entry.sub.id,
      flowName: r.entry.sub.flowName,
      workspaceId: r.entry.sub.workspaceId,
      triggerType: r.entry.sub.type,
      state: r.entry.sub.state,
      fireCount: r.entry.sub.fireCount,
      lastError: r.entry.sub.lastError ? maskCommandTextForResponse(r.entry.sub.lastError) : null,
      binding: r.entry.binding,
      score: r.score,
    }));

  return [...providerHits, ...triggerHits].toSorted((a, b) => b.score - a.score).slice(0, limit);
}
