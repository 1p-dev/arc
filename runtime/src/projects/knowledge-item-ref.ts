import type { KnowledgeItemType } from "./knowledge-inheritance-rule.js";
import { ProjectRefusal } from "./project-refusal.js";

/**
 * The boundary check for a knowledge item reference (an RPC frame, a tool
 * call, a backup row): a known item type and an id that is a plain key. The id
 * is only ever a database key, never a path, so anything else about it is
 * decided by whether the project has the item.
 */

export const KNOWLEDGE_ITEM_TYPES = ["memory", "workspace", "source"] as const satisfies readonly KnowledgeItemType[];

export const KNOWLEDGE_ITEM_ID_MAX_LENGTH = 512;

// oxlint-disable-next-line no-control-regex -- the point is to find control characters.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function invalid(sentence: string): ProjectRefusal {
  return new ProjectRefusal("project_knowledge_item_invalid", sentence);
}

export function parseKnowledgeItemType(value: unknown): KnowledgeItemType {
  if (typeof value === "string" && (KNOWLEDGE_ITEM_TYPES as readonly string[]).includes(value)) {
    return value as KnowledgeItemType;
  }
  throw invalid("The item type must be memory, workspace or source.");
}

export function parseKnowledgeItemId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid("The item id is required.");
  }
  if (value.length > KNOWLEDGE_ITEM_ID_MAX_LENGTH) {
    throw invalid(`The item id is longer than ${KNOWLEDGE_ITEM_ID_MAX_LENGTH} characters.`);
  }
  if (CONTROL_CHARACTER.test(value)) {
    throw invalid("The item id holds a control character.");
  }
  return value.trim();
}
