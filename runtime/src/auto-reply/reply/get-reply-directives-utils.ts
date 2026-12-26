import type { InlineDirectives } from "./directive-handling.js";

const CLEARED_EXEC_FIELDS = {
  hasExecDirective: false,
  execHost: undefined,
  execSecurity: undefined,
  execAsk: undefined,
  execNode: undefined,
  rawExecHost: undefined,
  rawExecSecurity: undefined,
  rawExecAsk: undefined,
  rawExecNode: undefined,
  hasExecOptions: false,
  invalidExecHost: false,
  invalidExecSecurity: false,
  invalidExecAsk: false,
  invalidExecNode: false,
} satisfies Partial<InlineDirectives>;

export function clearInlineDirectives(cleaned: string): InlineDirectives {
  return {
    cleaned,
    hasThinkDirective: false,
    thinkLevel: undefined,
    rawThinkLevel: undefined,
    hasVerboseDirective: false,
    verboseLevel: undefined,
    rawVerboseLevel: undefined,
    hasFastDirective: false,
    fastMode: undefined,
    rawFastMode: undefined,
    hasReasoningDirective: false,
    reasoningLevel: undefined,
    rawReasoningLevel: undefined,
    hasElevatedDirective: false,
    elevatedLevel: undefined,
    rawElevatedLevel: undefined,
    ...CLEARED_EXEC_FIELDS,
    hasStatusDirective: false,
    hasModelDirective: false,
    rawModelDirective: undefined,
    hasQueueDirective: false,
    queueMode: undefined,
    queueReset: false,
    rawQueueMode: undefined,
    debounceMs: undefined,
    cap: undefined,
    dropPolicy: undefined,
    rawDebounce: undefined,
    rawCap: undefined,
    rawDrop: undefined,
    hasQueueOptions: false,
  };
}

export function clearExecInlineDirectives(directives: InlineDirectives): InlineDirectives {
  return {
    ...directives,
    ...CLEARED_EXEC_FIELDS,
  };
}

export function isReadOnlyModelDirective(
  directives: Pick<InlineDirectives, "hasModelDirective" | "rawModelDirective" | "rawModelProfile">,
): boolean {
  if (!directives.hasModelDirective || directives.rawModelProfile) {
    return false;
  }
  const raw = directives.rawModelDirective?.trim().toLowerCase();
  return !raw || raw === "status" || raw === "list";
}

export function keepBasicChannelDirectives(
  directives: InlineDirectives,
  opts: { allowStatusDirective: boolean },
): InlineDirectives {
  const cleared = clearInlineDirectives(directives.cleaned);
  const keepModel = isReadOnlyModelDirective(directives);
  return {
    ...cleared,
    ...(opts.allowStatusDirective && directives.hasStatusDirective ? { hasStatusDirective: true } : {}),
    ...(keepModel
      ? {
          hasModelDirective: true,
          rawModelDirective: directives.rawModelDirective,
        }
      : {}),
  };
}
