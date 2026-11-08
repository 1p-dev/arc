import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";

/**
 * An agent's own model switch, taking effect inside the running turn
 * (private-repo/1p/tasks/model-switch-mid-turn.md).
 *
 * `models(action=switch)` saves the session's new model as it always has. When
 * a run of that session is live and can take the switch, the tool also hands
 * the target here. The attempt then stops at the next safe seam, the point
 * before a provider call where the preceding tool batch is already durable, by
 * the same stream-function pause compaction uses, and the run raises a
 * `ModelSwitchRequest`. The model-fallback walk dispatches the target next and
 * the turn resumes from the persisted transcript on the new model, with its
 * attached tools and search record (both persisted) and a cold cache.
 *
 * Why not swap `agent.state.model` in place: an attempt is built for one
 * provider (its stream function, payload wrappers, tool plan, schema
 * sanitising, context guard and pricing), so a new model needs a new attempt.
 * The walk already starts one that resumes the turn when a provider fails
 * mid-turn; a switch is the same hop, chosen instead of suffered.
 */

/**
 * Where the turn goes: a model, and the effort it runs at when the switch set
 * one. An effort-only switch is the same model with a new `thinkLevel`: the
 * attempt bakes the level into its system prompt, the provider's effort
 * wrappers and the transcript snapshot, so it too needs a fresh attempt.
 */
export type ModelSwitchTarget = { provider: string; model: string; thinkLevel?: ThinkLevel };

/** What the switching tool learns: whether this turn takes the switch. */
export type ModelSwitchOffer = { accepted: true } | { accepted: false; reason: "no_live_run" | "unchanged" };

type Handler = (target: ModelSwitchTarget) => ModelSwitchOffer;

// On globalThis, as the yield triggers are: a bundle split must not leave the
// tool and the attempt holding two different maps.
const handlers = ((globalThis as Record<string, unknown>).__g1_runModelSwitchHandlers ??= new Map()) as Map<
  string,
  Handler
>;

/**
 * Register a live attempt's handler under its session keys. Returns the
 * cleanup, which removes only this handler (a later attempt may own the key).
 */
export function registerRunModelSwitch(sessionKeys: readonly string[], handler: Handler): () => void {
  const keys = [...new Set(sessionKeys.filter((key) => key.trim().length > 0))];
  for (const key of keys) {
    handlers.set(key, handler);
  }
  return () => {
    for (const key of keys) {
      if (handlers.get(key) === handler) {
        handlers.delete(key);
      }
    }
  };
}

/** Offer a saved switch to the session's running turn. */
export function offerRunModelSwitch(sessionKey: string, target: ModelSwitchTarget): ModelSwitchOffer {
  const handler = handlers.get(sessionKey.trim());
  return handler ? handler(target) : { accepted: false, reason: "no_live_run" };
}

/** The error text pi records on the zero-usage tail the pause leaves; removed after. */
export const MODEL_SWITCH_SEAM_PAUSE_MESSAGE = "Player One model switch is pending at the next pre-call safe seam";

// Recognised by a registered symbol, not `instanceof`: the walk and the
// runner can hold different copies of this module (a bundle split, a test's
// module reset), and a request the walk failed to recognise would read as a
// failure of the model that switched.
const SEAM_PAUSE = Symbol.for("player-one.model-switch.seam-pause");
const SWITCH_REQUEST = Symbol.for("player-one.model-switch.request");

function hasBrand(value: unknown, brand: symbol): boolean {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[brand] === true;
}

export class ModelSwitchSeamPause extends Error {
  readonly [SEAM_PAUSE] = true;
  readonly target: ModelSwitchTarget;

  constructor(target: ModelSwitchTarget) {
    super(MODEL_SWITCH_SEAM_PAUSE_MESSAGE);
    this.name = "ModelSwitchSeamPause";
    this.target = target;
  }
}

export function isModelSwitchSeamPause(value: unknown): value is ModelSwitchSeamPause {
  return hasBrand(value, SEAM_PAUSE);
}

/**
 * Before each provider call: when a switch is pending, pause instead of
 * calling. pi turns the throw into a zero-usage error message, which the
 * attempt removes again, so the transcript ends on the switch's tool result.
 */
export function wrapStreamFnModelSwitchSeam(
  baseFn: StreamFn,
  params: { pending: () => ModelSwitchTarget | undefined; onPause: (pause: ModelSwitchSeamPause) => void },
): StreamFn {
  return (model, context, options) => {
    const target = params.pending();
    if (target) {
      const pause = new ModelSwitchSeamPause(target);
      params.onPause(pause);
      throw pause;
    }
    return baseFn(model, context, options);
  };
}

/**
 * Raised by the runner to the model-fallback walk: run `target` next and
 * resume the turn. Not a failure: nothing is benched or cooled for it.
 */
export class ModelSwitchRequest extends Error {
  readonly [SWITCH_REQUEST] = true;
  readonly target: ModelSwitchTarget;
  readonly from: ModelSwitchTarget;

  constructor(params: { from: ModelSwitchTarget; target: ModelSwitchTarget }) {
    super(
      `The agent switched this session from ${params.from.provider}/${params.from.model} to ` +
        `${params.target.provider}/${params.target.model}; the turn continues on the new model.`,
    );
    this.name = "ModelSwitchRequest";
    this.target = params.target;
    this.from = params.from;
  }
}

export function isModelSwitchRequest(value: unknown): value is ModelSwitchRequest {
  return hasBrand(value, SWITCH_REQUEST);
}

/** For tests. */
export function resetRunModelSwitchHandlersForTests(): void {
  handlers.clear();
}
