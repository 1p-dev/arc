/**
 * An agent's choice of a harness agent's routing profile meets the operator's rules on models as a default model does
 * (`default-model-gate.ts`; review of lane W, finding 1): the profile's first model is the agent's choice on purpose,
 * so one the operator keeps out of automatic use needs their yes (`pin-gate.ts`, spent once, after the last check that
 * can refuse); its later models run automatically, so none may be kept out at all; and a profile that puts a model that
 * bills per use ahead of the plan's models where the agent's sessions ran before is the operator's to give. So is a
 * profile that names an account used only when picked, since an agent's choice of it is no person's pick. The
 * operator's own choice, on the agent's page or the Profiles tab, is not gated.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { agentNamedAccountRefusal } from "../auth-profiles/agent-named-account.js";
import {
  harnessKeptOut,
  harnessPinRefusal,
  type HarnessPinGate,
  spendHarnessPin,
} from "../harness-chat-model/pin-gate.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import type { HarnessCreationRefusal, HarnessCreator } from "./creation.js";
import type { AgentHarnessRow, HarnessModelSetter } from "./store.js";

export type ProfileChoiceDeps = {
  /** A profile's chain entries; undefined when there is none of that id. */
  routingProfileModels?: (id: string) => string[] | undefined;
  /** The rows that bill per use `after` puts ahead of the plan's models, against `before`, as `provider/model`. */
  profileBillingAhead?: (before: readonly string[], after: readonly string[]) => Promise<string[]>;
  pinGate?: HarnessPinGate;
  /** Why an agent may not name an account; the accounts' own answer when left out (`agent-named-account.ts`). */
  namedAccountRefusal?: (profileId: string) => string | undefined;
};

/** A chain entry as the pin gate reads a model: `provider/model`, its level and account off. */
function refOf(entry: string): string {
  return splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model.trim();
}

/**
 * Who attached a row's routing profile, written by the runtime from who made the change and never from input: a new
 * profile is its editor's; one kept stays whoever attached it; none has none.
 */
export function harnessRoutingProfileSetBy(
  editor: HarnessCreator,
  routingProfile: string | null,
  before: Pick<AgentHarnessRow, "routingProfile" | "routingProfileSetBy"> | undefined,
): HarnessModelSetter | undefined {
  if (routingProfile === null) {
    return undefined;
  }
  return before && before.routingProfile === routingProfile ? (before.routingProfileSetBy ?? undefined) : editor.kind;
}

/**
 * Why an agent may not point a harness agent at `after`, or, when it may, the spending of the operator's yes for its
 * first model (undefined when none is needed). `before` is the profile it had (null: its harness's own).
 */
export async function routingProfileChoice(params: {
  editor: HarnessCreator;
  harness: HarnessId;
  before: string | null;
  after: string | null;
  done: "created" | "changed";
  deps: ProfileChoiceDeps;
}): Promise<{ refusal: HarnessCreationRefusal } | { spend?: () => HarnessCreationRefusal | undefined }> {
  const { editor, harness, before, after, deps } = params;
  if (editor.kind !== "agent" || after === null || after === before || !deps.routingProfileModels) {
    return {};
  }
  const refuse = (error: string, message: string) => ({
    refusal: { ok: false as const, error, message: `${message} Nothing was ${params.done}.` },
  });
  const entries = deps.routingProfileModels(after) ?? [];
  for (const entry of entries) {
    const account = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).profile;
    const refused = account ? (deps.namedAccountRefusal ?? agentNamedAccountRefusal)(account) : undefined;
    if (refused) {
      return refuse("operator_only", `The routing profile ${after} names an account. ${refused}`);
    }
  }
  const models = entries.map(refOf).filter((ref) => ref.includes("/"));
  // Kept out at all, grant or not: a yes is for a model chosen on purpose, and a later one runs by itself.
  for (const ref of models.slice(1)) {
    if (harnessKeptOut(ref, deps.pinGate)) {
      return refuse(
        "model_not_routable",
        `The routing profile ${after} lists ${ref} after its first model, and its later models run by themselves, which ${ref} may not: the operator keeps it out of automatic use.`,
      );
    }
  }
  const first = models[0];
  const firstRefused = first ? harnessPinRefusal(first, deps.pinGate) : undefined;
  if (firstRefused) {
    return refuse("model_not_routable", firstRefused.message);
  }
  const was = deps.routingProfileModels(before ?? harnessDefinition(harness).routingProfile) ?? [];
  const ahead = deps.profileBillingAhead ? await deps.profileBillingAhead(was, models) : [];
  if (ahead.length > 0) {
    return refuse(
      "operator_only",
      `The routing profile ${after} puts ${ahead.join(", ")}, which bills per use, ahead of the models in the operator's plan for this agent. The operator gives it on the agent's page.`,
    );
  }
  return first
    ? {
        spend: () => {
          const spent = spendHarnessPin(first, deps.pinGate);
          return spent
            ? { ok: false, error: "model_not_routable", message: `${spent.message} Nothing was ${params.done}.` }
            : undefined;
        },
      }
    : {};
}
