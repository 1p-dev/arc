import type { ParsedFlow } from './types.js';

// ---------------------------------------------------------------------------
// Flow diff
// ---------------------------------------------------------------------------
//
// Pure AST diff: compares two parsed flows and reports which steps were
// added, changed, or removed. Used by the visualiser to flash-highlight
// steps when the LLM edits a flow file.
//
// Equality is body-string based. If two steps have the same name but
// different body text, the step is "changed". If a name appears only in
// the new flow, it's "added". If only in the old, it's "removed".

export interface FlowDiff {
  added: Set<string>;
  changed: Set<string>;
  removed: Set<string>;
  /** True if the flow-level metadata (name, description, trigger) changed. */
  metaChanged: boolean;
  /** True if there's any change at all (useful for skipping no-op rerenders). */
  hasChanges: boolean;
}

export function diffFlow(prev: ParsedFlow | null, next: ParsedFlow): FlowDiff {
  const added = new Set<string>();
  const changed = new Set<string>();
  const removed = new Set<string>();

  if (!prev) {
    // First load - nothing to animate. Report empty diff.
    return { added, changed, removed, metaChanged: false, hasChanges: false };
  }

  const prevByName = new Map<string, string>();
  for (const step of prev.steps) {
    prevByName.set(step.name.toLowerCase().trim(), normaliseBody(step.body));
  }

  const nextNames = new Set<string>();
  for (const step of next.steps) {
    const key = step.name.toLowerCase().trim();
    nextNames.add(key);
    const prevBody = prevByName.get(key);
    const nextBody = normaliseBody(step.body);
    if (prevBody === undefined) {
      added.add(step.name);
    } else if (prevBody !== nextBody) {
      changed.add(step.name);
    }
  }

  for (const step of prev.steps) {
    const key = step.name.toLowerCase().trim();
    if (!nextNames.has(key)) {
      removed.add(step.name);
    }
  }

  const metaChanged =
    prev.name !== next.name ||
    prev.description !== next.description ||
    prev.trigger !== next.trigger ||
    prev.onFlowError !== next.onFlowError;

  const hasChanges =
    added.size > 0 || changed.size > 0 || removed.size > 0 || metaChanged;

  return { added, changed, removed, metaChanged, hasChanges };
}

/**
 * Normalise a step body for comparison. Collapses whitespace and trims
 * each line so insignificant formatting edits don't trigger a flash.
 */
function normaliseBody(body: string): string {
  return body
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n');
}
