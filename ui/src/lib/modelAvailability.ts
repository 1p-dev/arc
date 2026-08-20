/**
 * Presentation rules for the `availability` annotation `models.list` stamps on
 * catalogue entries (operator ruling 23: the choosing surfaces show WHY a
 * model is off, at the level the reason lives, and never hide it).
 *
 * Shared by the chat-input model picker (ModelMenuPopover) and the routing
 * chain editor (ModelRoutingEditor) so both surfaces speak the same words for
 * the same state. Pure functions of the row plus `now`, deliberately -- the
 * gateway derives expiry at read time and fires NO event at the deadline, so
 * every consumer re-derives and arms its own re-render timer
 * (`nearestAvailabilityDeadline`).
 *
 * Tone contract (from the account-row lane, upheld here): a state the
 * operator chose reads CALM (muted), a broken state reads broken (amber).
 * And only operator intent makes a row unselectable -- automatic verdicts
 * stay selectable with a warning, because the manual-override doctrine says
 * a surface lets an operator re-check past an automatic verdict, while a
 * deliberate off is respected, not second-guessed.
 */

/** UI mirror of the gateway's ModelAvailabilityAnnotation (additive wire
 * field; absent = usable-as-today, including on older gateways). */
export interface ModelAvailabilityInfo {
  state: "available" | "cooled" | "unavailable";
  level?: "model" | "account" | "provider";
  reason?: "model_ignored" | "model_unavailable" | "account_disabled" | "cooled";
  source?: "operator" | "automatic";
  /** Earliest recovery when derivable. `until <= now` means NOT blocked --
   * the read-side derivation rule; no expiry event exists. */
  until?: number;
  /** The provider's off switch is set but not yet enforced everywhere (D4
   * window) -- the model may still serve. Shown as its own calm marker. */
  providerIntentOff?: true;
}

export interface AvailabilityChip {
  text: string;
  /** muted = operator intent (calm); warn = automatic state (broken). */
  tone: "muted" | "warn";
  title: string;
}

export interface AvailabilityPresentation {
  /** The blocking-state chip, if anything blocks right now. */
  chip: AvailabilityChip | null;
  /** The provider intent-off discrepancy marker, independent of `chip`. */
  intentChip: AvailabilityChip | null;
  /** True only for operator-sourced states: the row is visible but not
   * selectable. Automatic states leave the row selectable with a warning. */
  unusable: boolean;
}

/** Short clock time for a recovery deadline, e.g. "14:00". */
export function formatAvailabilityUntil(until: number): string {
  return new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The read-side derivation: a timed state whose `until` has passed is spent
 * and blocks nothing. The intent-off flag has no window and survives. */
function standing(a: ModelAvailabilityInfo, now: number): boolean {
  if (a.state === "available") return false;
  if (typeof a.until === "number" && a.until <= now) return false;
  return true;
}

export function availabilityPresentation(
  a: ModelAvailabilityInfo | undefined,
  now: number,
): AvailabilityPresentation | null {
  if (!a) return null;

  const intentChip: AvailabilityChip | null = a.providerIntentOff
    ? {
        text: "Provider off",
        tone: "muted",
        title:
          "This provider is switched off, but the switch is not fully enforced yet — its models may still answer. This notice makes the mismatch visible.",
      }
    : null;

  if (!standing(a, now)) {
    return intentChip ? { chip: null, intentChip, unusable: false } : null;
  }

  const untilText = typeof a.until === "number" ? ` until ${formatAvailabilityUntil(a.until)}` : "";
  let chip: AvailabilityChip;
  let unusable = false;

  if (a.reason === "model_ignored") {
    chip = {
      text: "Ignored",
      tone: "muted",
      title:
        "You ignored this model. Routing skips it and it can't be picked here. Unignore it in model information.",
    };
    unusable = true;
  } else if (a.reason === "account_disabled" && a.source === "operator") {
    chip = {
      text: `Off${untilText}`,
      tone: "muted",
      title: `You turned this provider's accounts off${untilText}. Turn them back on in Settings → Providers, or reconnect the account.`,
    };
    unusable = true;
  } else if (a.reason === "account_disabled") {
    chip = {
      text: `Locked${untilText}`,
      tone: "warn",
      title:
        "This provider's accounts are locked out (billing or sign-in problem). Check Settings → Providers.",
    };
  } else if (a.reason === "cooled") {
    chip = {
      text: `Cooling${untilText}`,
      tone: "warn",
      title: `This provider's accounts are cooling down after failures or rate limits. They recover on their own${untilText ? ` at ${formatAvailabilityUntil(a.until as number)}` : ""}; picking this model now may fail over.`,
    };
  } else {
    // model_unavailable, and the safety net for reasons this build doesn't
    // know yet (a newer gateway) -- report honestly rather than hiding.
    chip = {
      text: "Unavailable",
      tone: "warn",
      title:
        "Reported unavailable by its provider or missing from the model catalogue. Routing skips it; picking it may fail.",
    };
  }

  return { chip, intentChip, unusable };
}

/**
 * The MODEL-level chip for a `routing_unavailable` flag (`routing.get`), which
 * the routing chain editor renders instead of the annotation's model arm --
 * those flags are what the compiler actually wrote, so they stay authoritative
 * for that surface and that level.
 *
 * Here because the tone contract is the point: `operator_ignored` is intent
 * and reads CALM, while the two automatic reasons are broken and read amber.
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
      tone: "muted",
      title:
        "Routing skips this model because it was manually ignored. Open its model information to unignore it.",
    };
  }
  if (reason === "model_not_found") {
    return {
      text: "Unavailable",
      tone: "warn",
      title:
        "Routing skips this model: its provider reported it as not found. Open its model information to retry it, or remove or replace it.",
    };
  }
  return {
    text: "Unavailable",
    tone: "warn",
    title:
      "Routing skips this model: it is not in the model catalogue (removed, renamed, or its provider is gone). Remove or replace it — it cannot serve as a fallback.",
  };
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
