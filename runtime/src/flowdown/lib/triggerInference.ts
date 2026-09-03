export type InferredTriggerType = "manual" | "cron" | "webhook" | "poller" | "event";

export interface TriggerInferenceResult {
  type: InferredTriggerType;
  matches: InferredTriggerType[];
}

const TRIGGER_PATTERNS: Array<{ type: InferredTriggerType; pattern: RegExp }> = [
  {
    type: "manual",
    pattern: /\b(manual|operator requests|when asked|on demand|when needed|run by hand)\b/i,
  },
  {
    type: "webhook",
    pattern:
      /\b(?:webhook|http\s+callback|https?\s+post|post\s+request)\b|\b(?:website|web\s*form|online\s+form)\b[^\n]{0,160}\bposts?\b[^\n]{0,120}\b(?:to|into)\s+(?:this|the)\s+flow\b/i,
  },
  { type: "poller", pattern: /\b(poll|check every|refresh every)\b/i },
  {
    type: "event",
    pattern: /\b(new|arriv(?:e|es|ed|ing|al)|receiv(?:e|es|ed|ing)|receipt|created|updated|changed|signal|event)\b/i,
  },
  {
    type: "cron",
    pattern: /\b(every|weekday|daily|weekly|monthly|hourly|morning|evening|\d{1,2}:\d{2})\b/i,
  },
];

export function analyseTriggerText(text: string): TriggerInferenceResult {
  const matches: InferredTriggerType[] = [];
  for (const entry of TRIGGER_PATTERNS) {
    if (entry.pattern.test(text)) {
      matches.push(entry.type);
    }
  }
  if (matches.includes("poller")) {
    remove(matches, "cron");
  }
  if (matches.includes("webhook")) {
    remove(matches, "event");
  }
  return {
    type: matches.length === 1 ? matches[0] : "manual",
    matches,
  };
}

export function inferTriggerType(text: string): InferredTriggerType {
  return analyseTriggerText(text).type;
}

function remove(values: InferredTriggerType[], value: InferredTriggerType): void {
  const index = values.indexOf(value);
  if (index >= 0) {
    values.splice(index, 1);
  }
}
