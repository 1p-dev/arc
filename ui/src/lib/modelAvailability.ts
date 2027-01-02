/**
 * Presentation rules for the `availability` annotation `models.list` stamps on
 * catalogue entries (operator ruling 23: the choosing surfaces show WHY a
 * model is off, at the level the reason lives, and never hide it).
 *
 * Shared by the chat-input model picker (ModelEffortPicker) and the routing
 * chain editor (ModelRoutingEditor) so both surfaces speak the same words for
 * the same state. Pure functions of the row plus `now`, deliberately -- the
 * runtime derives expiry at read time and fires NO event at the deadline, so
 * every consumer re-derives and arms its own re-render timer
 * (`nearestAvailabilityDeadline`).
 *
 * Tone contract, as the operator ruled it (2026-08-20, verbatim: "can we make
 * the off and ignored labels RED with white writing - everywhere"): a state
 * the operator CHOSE reads STRONG -- red ground, white text -- and an
 * automatic one reads amber. This deliberately overrides the earlier
 * calm-for-intent reading: the distinction that matters is intent versus
 * breakage, and the operator wants their own intent to carry, not recede.
 * The tone slots are named for what they MEAN (`intent` / `automatic`) rather
 * than how they look, so a future restyle changes one map and cannot leave a
 * slot called "muted" painting something red.
 *
 * Only operator intent makes a row unselectable -- automatic verdicts stay
 * selectable with a warning, because the manual-override doctrine says a
 * surface lets an operator re-check past an automatic verdict, while a
 * deliberate off is respected, not second-guessed.
 */

import type { BillingPhrase } from "@/lib/billingPhrase";
import { formatExactInstant } from "@/lib/duration";
import { SERVING_REFUSAL_CHIP, type ModelServingRefusalInfo } from "@/lib/modelServedBy";
import { splitTrailingThinkingLevel } from "@/lib/chainEntry";
import { splitEntryProfile } from "@/lib/providerAccountKind";

/** UI mirror of the runtime's ModelAvailabilityAnnotation (additive wire
 * field; absent = usable-as-today, including on older runtimes). */
export interface ModelAvailabilityInfo {
  state: "available" | "cooled" | "unavailable";
  level?: "model" | "account" | "provider";
  reason?:
    | "not_used_in_arc"
    | "model_ignored"
    | "model_unavailable"
    | "account_disabled"
    | "provider_disabled"
    | "cooled"
    | "extension_not_installed";
  source?: "operator" | "automatic";
  /** Earliest recovery when derivable. `until <= now` means NOT blocked --
   * the read-side derivation rule; no expiry event exists. */
  until?: number;
}

/**
 * Additive unified availability verdict stamped on `models.list` entries by
 * `evaluateAvailability` (Unified Routing Phase 2). When absent (older
 * runtime), surfaces fall back cleanly to `ModelAvailabilityInfo` + legacy
 * `notRoutable` + `billing`.
 */
export interface ModelAvailabilityVerdict {
  automatic: boolean;
  pickable: boolean;
  enabled: boolean;
  canBill: boolean;
  billingPhrase: BillingPhrase;
  reason: string;
  explanation: string;
  retryAt?: number;
}

/** intent = the operator chose this; automatic = something broke or is
 * recovering. Named for MEANING, so a palette ruling changes the map below
 * and never leaves a slot whose name contradicts its colour. */
export type AvailabilityTone = "intent" | "automatic";

/**
 * The palette for those slots, owned HERE so "red everywhere" is one edit
 * rather than a sweep with one straggler. Consumers paint from this and keep
 * their own GEOMETRY (padding, radius, icon) -- colour is the ruling, layout
 * is the surface's business.
 *
 * Solid `bg-destructive` is deliberate and, as of this change, unclaimed on
 * every consuming surface: existing destructive affordances there are tinted
 * (`bg-destructive/10`) or text-only, so weight alone separates "you turned
 * this off" from "this would delete something".
 */
export const AVAILABILITY_TONE_CLASSES: Readonly<Record<AvailabilityTone, string>> = Object.freeze({
  intent: "bg-destructive text-destructive-foreground",
  automatic: "border border-amber-500/40 bg-amber-500/10 text-[hsl(var(--tone-warning-fg))]",
});

/**
 * The greyed treatment for an entry that cannot serve right now, on a
 * CONFIGURATION surface -- the admin model picker and the routing chain
 * editor. Those surfaces stay fully usable while greyed: picking or keeping a
 * currently-off model is legitimate there (you may be about to turn it back
 * on, or configuring ahead of time), so the grey carries information and never
 * behaviour. The chat composer picker is the opposite case and blocks instead.
 *
 * Muted ground and text, deliberately NOT `opacity`: opacity applies to the
 * whole subtree and a child cannot exceed its parent, so dimming the row would
 * wash out the very labels that say WHY it is off -- which is the one thing
 * the operator asked to be able to read. Chips keep their own colours on top.
 *
 * Callers append this to their own layout classes and must not re-assert
 * `text-foreground` on the label, or the muting stops at the row's edge.
 */
/**
 * TAG ORDER (operator ruling): availability tags come FIRST in any pill list
 * on a provider or model row -- before Recommended, Subscription, Primary,
 * plan names and capability grades. A tag that changes WHETHER the thing
 * serves outranks tags that describe WHAT it is; "Recommended, Ignored" reads
 * as a recommendation with a footnote, while "Ignored, Recommended" reads as
 * the truth followed by context.
 *
 * There is no shared renderer to enforce this -- each surface composes its own
 * pill list out of components from different modules -- so the rule lives here
 * beside the tones it applies to, and each surface's JSX orders itself to
 * match. If a shared tag-list renderer ever appears, this is its contract.
 */

export const UNAVAILABLE_CONFIG_ROW_CLASSES = "bg-muted/40 text-muted-foreground";

/**
 * The HEAVIER weight, for a whole provider the operator switched off.
 *
 * Two weights, deliberately not one. `UNAVAILABLE_CONFIG_ROW_CLASSES` above
 * means "this entry cannot serve right now" and is worn by single model rows
 * on the admin picker and the routing chain editor. This one means "the
 * operator switched this entire group off" -- a broader, deliberate act -- and
 * is worn by the account cards of a switched-off provider.
 *
 * Do NOT simplify these into one constant. Turning the first up to satisfy the
 * second restyles two surfaces that never asked for it, and makes a model that
 * happens to be unavailable read exactly as heavy as a provider the operator
 * deliberately shut down -- two different facts at one weight, which is the
 * failure this vocabulary exists to prevent.
 *
 * Muted tokens again, never `opacity`: the red "Off" chip and the switch that
 * undoes the state sit INSIDE these cards, and opacity applies to the whole
 * subtree, so dimming the container would wash out the label saying why and
 * the control for putting it back.
 */
export const GROUP_SWITCHED_OFF_ROW_CLASSES =
  "bg-[color-mix(in_srgb,hsl(var(--muted))_55%,hsl(var(--card)))] text-muted-foreground";

/** Mute a brand logo inside a switched-off group. A filter on the `img` alone,
 * so the mark greys without the cascade reaching the chip beside it. */
export const SWITCHED_OFF_LOGO_CLASSES = "grayscale opacity-60";

export function availabilityToneClasses(tone: AvailabilityTone): string {
  return AVAILABILITY_TONE_CLASSES[tone];
}

export interface AvailabilityChip {
  text: string;
  tone: AvailabilityTone;
  title: string;
}

export interface AvailabilityPresentation {
  /** The blocking-state chip, if anything blocks right now. */
  chip: AvailabilityChip | null;
  /** True only for operator-sourced states: the row is visible but not
   * selectable. Automatic states leave the row selectable with a warning. */
  unusable: boolean;
}

/** Short clock time for a recovery deadline, e.g. "14:00". */
export function formatAvailabilityUntil(until: number): string {
  return new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const RESET_DAY_MS = 24 * 60 * 60 * 1000;
const UTC_RESET_CLOCK_RE =
  /(?:on \d{4}-\d{2}-\d{2} )?at \d{2}:\d{2} UTC|\b(until|after) (?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2} UTC|\((?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2} UTC\)/g;

function isSameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function calendarDaysAhead(at: Date, today: Date): number {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((startOfDay(at) - startOfDay(today)) / RESET_DAY_MS);
}

/**
 * Shared reset-time formatter for both the waiting-for-reset bar and rate-limit
 * routing cards so the same instant always appears in one local-time format.
 */
export function formatResetPhrase(
  until: number | string,
  now: number = Date.now(),
  formatClock: (until: number) => string = formatAvailabilityUntil,
): { prefix: string; timeText: string; exactTitle?: string } {
  const parsed = typeof until === "number" ? until : Date.parse(until);
  if (Number.isNaN(parsed)) {
    return { prefix: "at ", timeText: String(until) };
  }
  const at = new Date(parsed);
  const today = new Date(now);
  const clock = formatClock(parsed);
  const exactTitle = formatExactInstant(parsed);
  if (isSameCalendarDay(at, today)) {
    return { prefix: "at ", timeText: clock, exactTitle };
  }
  const days = calendarDaysAhead(at, today);
  if (days === 1) {
    return { prefix: "", timeText: `tomorrow at ${clock}`, exactTitle };
  }
  if (days === -1) {
    return { prefix: "", timeText: `yesterday at ${clock}`, exactTitle };
  }
  if (Math.abs(days) < 7) {
    return {
      prefix: "",
      timeText: `${at.toLocaleDateString(undefined, { weekday: "long" })} at ${clock}`,
      exactTitle,
    };
  }
  if (at.getFullYear() === today.getFullYear()) {
    return {
      prefix: "",
      timeText: `${at.toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${clock}`,
      exactTitle,
    };
  }
  return {
    prefix: "",
    timeText: `${at.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} at ${clock}`,
    exactTitle,
  };
}

/**
 * Replace the runtime's plain-text UTC reset clocks (`at HH:MM UTC`,
 * `on YYYY-MM-DD at HH:MM UTC`, `until/after [YYYY-MM-DD ]HH:MM UTC`, or
 * `([YYYY-MM-DD ]HH:MM UTC)`) in a terminal failure card message or attempt
 * detail with the shared local-time reset phrase.
 */
export function localizeResetTimeInMessage(
  message: string,
  resetAt: number | undefined,
  now: number = Date.now(),
): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) {
    return message;
  }
  let formatted: ReturnType<typeof formatResetPhrase> | null = null;
  return message.replace(UTC_RESET_CLOCK_RE, (match, preposition?: string) => {
    formatted ??= formatResetPhrase(resetAt, now);
    if (preposition) {
      return `${preposition} ${formatted.timeText}`;
    }
    if (match.startsWith("(")) {
      return `(${formatted.timeText})`;
    }
    return `${formatted.prefix}${formatted.timeText}`;
  });
}

const ISO_INSTANT_RE = /\b(at )?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)/g;

/**
 * A runtime sentence with each ISO instant in it as the reader's local time ("until 17:30", "until tomorrow at 09:00"),
 * in the words of `formatResetPhrase`. A text without one comes back as it is.
 */
export function localizeInstantsInText(text: string, now: number = Date.now()): string {
  return text.replace(ISO_INSTANT_RE, (match, at: string | undefined, instant: string) => {
    if (Number.isNaN(Date.parse(instant))) return match;
    const { prefix, timeText } = formatResetPhrase(instant, now);
    return at ? `${prefix}${timeText}` : timeText;
  });
}

/** The read-side derivation: a timed state whose `until` has passed is spent
 * and blocks nothing. */
function standing(a: ModelAvailabilityInfo, now: number): boolean {
  if (a.state === "available") return false;
  if (typeof a.until === "number" && a.until <= now) return false;
  return true;
}

export const NOT_USED_IN_ARC_CHIP = "Not used in Arc";

/** True when a model's verdict or availability annotation says its account is not used in Arc. */
export function isModelNotUsedInArc(model: {
  verdict?: ModelAvailabilityVerdict;
  availability?: ModelAvailabilityInfo;
}): boolean {
  return model.verdict?.reason === "not_used_in_arc" || model.availability?.reason === "not_used_in_arc";
}

/** True when at least one model or account is connected and every one is switched off in Arc. */
export function allAccountsOffInArc(params: {
  models: readonly { verdict?: ModelAvailabilityVerdict; availability?: ModelAvailabilityInfo }[];
  providers: readonly { uses?: { arc?: { allowed?: boolean } } }[];
}): boolean {
  return (
    (params.models.length > 0 && params.models.every((m) => isModelNotUsedInArc(m))) ||
    (params.providers.length > 0 && params.providers.every((p) => p.uses?.arc?.allowed === false))
  );
}

export function availabilityPresentation(
  a: ModelAvailabilityInfo | undefined,
  now: number,
): AvailabilityPresentation | null {
  if (!a) return null;

  // The `providerIntentOff` discrepancy chip is RETIRED (#488), field and all.
  // It existed to make one thing visible: the switch was set but not enforced,
  // so a model could be "off" and still answer. With admission gated that gap
  // is closed, and a notice about a mismatch that can no longer happen is
  // exactly the stale truth this surface exists to prevent. Provider intent now
  // arrives as a first-class `provider_disabled` reason at the top of the
  // ladder instead.
  if (!standing(a, now)) {
    return null;
  }

  const untilText = typeof a.until === "number" ? ` until ${formatAvailabilityUntil(a.until)}` : "";
  let chip: AvailabilityChip;
  let unusable = false;

  if (a.reason === "not_used_in_arc") {
    chip = {
      text: NOT_USED_IN_ARC_CHIP,
      tone: "intent",
      title: "This account is not used in Arc. Turn it on in its account window.",
    };
    unusable = true;
  } else if (a.reason === "provider_disabled") {
    // Top of the ladder: the broadest deliberate switch is the governing fact.
    chip = {
      text: "Off",
      tone: "intent",
      title:
        "You switched this provider off. Nothing routes to it and its models cannot be chosen to run; they stay listed so you can see what is off. Turn it back on under Admin → Accounts & Pools.",
    };
    unusable = true;
  } else if (a.reason === "extension_not_installed") {
    chip = {
      text: "Extension not installed",
      tone: "automatic",
      title:
        "This provider's extension is not installed. Reinstall the extension to use its models.",
    };
    unusable = true;
  } else if (a.reason === "model_ignored") {
    chip = {
      text: "Ignored",
      tone: "intent",
      title:
        "You've ignored this model. Routing skips it and it can't be picked here. Unignore it in model information.",
    };
    unusable = true;
  } else if (a.reason === "account_disabled" && a.source === "operator") {
    chip = {
      text: `Off${untilText}`,
      tone: "intent",
      title: `You turned this provider's accounts off${untilText}. Turn them back on in Admin → Accounts & Pools, or reconnect the account.`,
    };
    unusable = true;
  } else if (a.reason === "account_disabled") {
    chip = {
      text: `Locked${untilText}`,
      tone: "automatic",
      title:
        "This provider's accounts are locked out (billing or sign-in problem). Check Admin → Accounts & Pools.",
    };
  } else if (a.reason === "cooled") {
    chip = {
      text: `Cooling${untilText}`,
      tone: "automatic",
      title: `This provider's accounts are cooling down after failures or rate limits. They recover on their own${untilText ? ` at ${formatAvailabilityUntil(a.until as number)}` : ""}; picking this model now may fail over.`,
    };
  } else {
    // model_unavailable, and the safety net for reasons this build doesn't
    // know yet (a newer runtime) -- report honestly rather than hiding.
    chip = {
      text: "Unavailable",
      tone: "automatic",
      title:
        "Reported unavailable by its provider or missing from the model catalogue. Routing skips it; picking it may fail.",
    };
  }

  return { chip, unusable };
}

/**
 * The MODEL-level chip for a `routing_unavailable` flag (`routing.get`), which
 * the routing chain editor renders instead of the annotation's model arm --
 * those flags are what the compiler actually wrote, so they stay authoritative
 * for that surface and that level.
 *
 * Here because the tone contract is the point: `operator_ignored` is intent
 * and reads STRONG (red/white), while the two automatic reasons are broken and
 * read amber.
 * One word in two tones would be the doctrine's own vocabulary rendering
 * inconsistently -- and "Ignored" on a catalogue miss also blames a choice
 * nobody made, so the automatic reasons say "Unavailable" instead. The three
 * titles stay distinct because they name three different fixes.
 */
export function routingFlagChip(
  reason: "operator_ignored" | "model_not_found" | "not_in_catalog",
): AvailabilityChip {
  if (reason === "operator_ignored") {
    return {
      text: "Ignored",
      tone: "intent",
      title:
        "Routing skips this model because it was manually ignored. Open its model information to unignore it.",
    };
  }
  if (reason === "model_not_found") {
    return {
      text: "Unavailable",
      tone: "automatic",
      title:
        "Routing skips this model: its provider reported it as not found. Open its model information to retry it, or remove or replace it.",
    };
  }
  return {
    text: "Unavailable",
    tone: "automatic",
    title:
      "Routing skips this model: it is not in the model catalogue (removed, renamed, or its provider is gone). Remove or replace it — it cannot serve as a fallback.",
  };
}

/** Minimal shape of a catalogue row this module needs. Structural on purpose:
 * the module stays free of UI types so anything holding models can use it. */
export interface AvailabilityModelRow {
  provider: string;
  id: string;
  foldedIds?: string[];
  availability?: ModelAvailabilityInfo;
  verdict?: ModelAvailabilityVerdict;
}

export interface RoutingFlagRow {
  modelKey: string;
  reason: "operator_ignored" | "model_not_found" | "not_in_catalog";
}

export interface ChainEntryState {
  /** Everything to render beside the entry, in order. */
  chips: AvailabilityChip[];
  /** Not serving right now, for whatever reason -- blocked OR recovering.
   * This is the greying test on a config surface; `blocked` is the narrower
   * "needs you" test the chain summary counts. */
  unavailable: boolean;
  /** This entry cannot serve right now -- routing skips it, or nothing behind
   * it can answer. Recovering cooldowns are NOT blocked. */
  blocked: boolean;
  /** Recovering on its own; it will serve again without anyone acting. */
  cooling: boolean;
  /** True when the model's account is switched off for Use in Arc. */
  notUsedInArc?: boolean;
  /** One-word grouping key for a summary line. */
  summary?: "ignored" | "unavailable" | "off" | "locked" | "cooling";
}

/**
 * The state of ONE chain entry, from the two authorities a chain row has: the
 * routing store's compile-skip flags and the account/provider availability
 * annotation. This exists so a summary ABOVE a list and the rows IN it cannot
 * disagree -- the operator caught exactly that (a banner counting only
 * model-level ignores while four rows showed as unusable), and the only
 * durable fix is one derivation feeding both, not two that are carefully kept
 * in step.
 *
 * Level split, as elsewhere: the MODEL level belongs to the routing flags
 * (they are what the compiler actually wrote), so the annotation's model arm
 * is suppressed here rather than double-reported.
 */
export function resolveChainEntryState(params: {
  ref: string;
  models: readonly AvailabilityModelRow[];
  flags?: readonly RoutingFlagRow[];
  now: number;
}): ChainEntryState {
  const { ref: rawRef, models, flags, now } = params;
  const ref = splitEntryProfile(splitTrailingThinkingLevel(rawRef).ref).model;
  const model =
    models.find((m) => `${m.provider}/${m.id}` === ref || m.id === ref) ??
    models.find((m) => Boolean(m.foldedIds?.some((fid) => `${m.provider}/${fid}` === ref || fid === ref)));

  // A bare-id entry is flagged under the runtime's normalized "provider/id"
  // key, so bare rows also match a flag by its model segment.
  const keys = model ? [`${model.provider}/${model.id}`, ref] : [ref];
  const bare = !ref.includes("/");
  const flagged = flags?.find(
    (u) =>
      keys.includes(u.modelKey) ||
      (bare && u.modelKey.slice(u.modelKey.indexOf("/") + 1) === ref),
  );

  const chips: AvailabilityChip[] = [];
  let summary: ChainEntryState["summary"];
  let blocked = false;
  let cooling = false;
  let notUsedInArc = false;

  if (flagged) {
    chips.push(routingFlagChip(flagged.reason));
    blocked = true;
    summary = flagged.reason === "operator_ignored" ? "ignored" : "unavailable";
  }

  const annotation = model?.availability;
  const verdict = model?.verdict;
  if (verdict?.reason === "not_used_in_arc" || annotation?.reason === "not_used_in_arc") {
    chips.push({
      text: NOT_USED_IN_ARC_CHIP,
      tone: "intent",
      title: verdict?.explanation || "This account is not used in Arc. Turn it on in its account window.",
    });
    blocked = true;
    notUsedInArc = true;
    summary ??= "off";
  } else {
    const presentation = availabilityPresentation(annotation, now);
    if (presentation?.chip && annotation?.level !== "model") {
      chips.push(presentation.chip);
      if (annotation?.state === "cooled") {
        cooling = true;
        summary ??= "cooling";
      } else {
        blocked = true;
        summary ??= annotation?.source === "operator" ? "off" : "locked";
      }
    }
  }

  return { chips, unavailable: blocked || cooling, blocked, cooling, ...(notUsedInArc ? { notUsedInArc: true } : {}), summary };
}

/** Earliest future recovery deadline across a set of rows, for the caller's
 * single re-render timer. Null when nothing is pending. */
export function nearestAvailabilityDeadline(
  annotations: Iterable<ModelAvailabilityInfo | undefined>,
  now: number,
): number | null {
  let nearest: number | null = null;
  for (const a of annotations) {
    const until = a?.until;
    if (typeof until === "number" && until > now && (nearest === null || until < nearest)) {
      nearest = until;
    }
  }
  return nearest;
}

const COOLING_VERDICT_REASONS = new Set([
  "cooldown_account_model",
  "cooldown_account",
  "connection_unreachable",
]);

/**
 * True when a model is switched off in configuration (`off === true` or
 * `verdict?.enabled === false`) and belongs under the collapsed "Switched off"
 * disclosure rather than the live runnable list.
 */
export function isModelSwitchedOff(model: {
  off?: boolean;
  verdict?: ModelAvailabilityVerdict;
}): boolean {
  return model.off === true || model.verdict?.enabled === false;
}

/**
 * Presentation rules preferring the unified `verdict` when present, falling
 * back cleanly to legacy `availability` for older runtimes.
 */
export function modelAvailabilityPresentation(
  model: {
    off?: boolean;
    verdict?: ModelAvailabilityVerdict;
    availability?: ModelAvailabilityInfo;
    servingRefusal?: ModelServingRefusalInfo;
  },
  now: number,
): AvailabilityPresentation | null {
  const verdict = model.verdict;
  if (verdict) {
    if (verdict.reason === "not_used_in_arc") {
      return {
        chip: {
          text: NOT_USED_IN_ARC_CHIP,
          tone: "intent",
          title:
            verdict.explanation ||
            "This account is not used in Arc. Turn it on in its account window.",
        },
        unusable: true,
      };
    }
    if (verdict.reason === "extension_not_installed") {
      return {
        chip: {
          text: "Extension not installed",
          tone: "automatic",
          title:
            verdict.explanation ||
            "This provider's extension is not installed. Reinstall the extension to use its models.",
        },
        unusable: true,
      };
    }
    if (!verdict.enabled) {
      const isIgnored = verdict.reason === "model_ignored" || verdict.reason.includes("ignored");
      const text = isIgnored ? "Ignored" : "Off";
      return {
        chip: {
          text,
          tone: "intent",
          title:
            verdict.explanation ||
            (isIgnored
              ? "You've ignored this model. Unignore it in model information."
              : "Switched off for chat."),
        },
        unusable: !verdict.pickable,
      };
    }
    if (model.servingRefusal) {
      return {
        chip: {
          text: SERVING_REFUSAL_CHIP,
          tone: "intent",
          title: model.servingRefusal.message,
        },
        unusable: true,
      };
    }
    if (COOLING_VERDICT_REASONS.has(verdict.reason)) {
      const retryAt = verdict.retryAt;
      if (typeof retryAt === "number" && retryAt <= now) return null;
      const untilText = typeof retryAt === "number" ? ` until ${formatAvailabilityUntil(retryAt)}` : "";
      return {
        chip: {
          text: `Cooling${untilText}`,
          tone: "automatic",
          title:
            verdict.explanation ||
            `Accounts for this model are cooling down${untilText}. Picking this model now may fail over.`,
        },
        unusable: !verdict.pickable,
      };
    }
    if (verdict.reason === "auth_expired" || verdict.reason === "billing_hold") {
      return {
        chip: {
          text: verdict.reason === "auth_expired" ? "Sign-in expired" : "Billing hold",
          tone: "automatic",
          title: verdict.explanation || "Account cannot serve right now.",
        },
        unusable: !verdict.pickable,
      };
    }
    if (!verdict.pickable) {
      return {
        chip: {
          text: "Unavailable",
          tone: "automatic",
          title: verdict.explanation || "Unavailable right now.",
        },
        unusable: true,
      };
    }
    return null;
  }
  if (model.servingRefusal) {
    return {
      chip: {
        text: SERVING_REFUSAL_CHIP,
        tone: "intent",
        title: model.servingRefusal.message,
      },
      unusable: true,
    };
  }
  const legacy = availabilityPresentation(model.availability, now);
  if (legacy) return legacy;
  if (model.off === true) {
    return {
      chip: {
        text: "Off",
        tone: "intent",
        title: "Switched off for chat.",
      },
      unusable: true,
    };
  }
  return null;
}

/**
 * Earliest future recovery deadline across both legacy `availability.until`
 * and unified `verdict.retryAt`, for the picker's single re-render timer.
 */
export function nearestModelAvailabilityDeadline(
  models: Iterable<{ availability?: ModelAvailabilityInfo; verdict?: ModelAvailabilityVerdict }>,
  now: number,
): number | null {
  let nearest: number | null = null;
  for (const model of models) {
    for (const candidate of [model.verdict?.retryAt, model.availability?.until]) {
      if (
        typeof candidate === "number" &&
        Number.isFinite(candidate) &&
        candidate > now &&
        (nearest === null || candidate < nearest)
      ) {
        nearest = candidate;
      }
    }
  }
  return nearest;
}
