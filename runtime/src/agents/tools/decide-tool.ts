import { Type } from "@sinclair/typebox";
import {
  JUDGEMENT_LIMITS,
  JUDGEMENT_PRIMITIVES,
  type JudgementQuestions,
  type JudgementState,
} from "../../canon/judgement-contract.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { judge, judgementKindOrder, productionDeps } from "../../judge/service.js";
import { JudgementError } from "../../judge/types.js";
import { decideOneCallModel } from "../one-call-model.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, errorResult, jsonResult } from "./common.js";

/**
 * `decide`: ask a connected decision model typed questions about a piece of
 * evidence and get probabilities back. Named for the capability, not the
 * vendor (operator ruling 2026-09-17), so nothing an agent or a customer
 * writes against it changes when a second vendor arrives.
 *
 * ALWAYS ATTACHED, never conditional on a provider being connected. A tool
 * that is advertised by the catalogue but missing from the runtime set makes a
 * model load it, hit "Tool not available" and loop (#91, the image_generate
 * scar). With no provider the call returns a `config` error that tells the
 * agent to use its own reasoning and NOT to pitch a vendor unprompted: a
 * customer without a decision model provider should never hear about one from us.
 * It sits in the discoverable tier, so it costs nothing in the prompt.
 */

const JudgeInput = Type.Object(
  {
    state: Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.Unknown(), {
      minProperties: 1,
      description:
        'The evidence to judge, as named fields, e.g. {"email": {"from": "...", "subject": "...", "body": "..."}, "policy": "..."}. Include only what the questions need: unrelated fields distract the model. Plain text goes in one field, e.g. {"text": "..."}. Refer to a field from a question with backticks, e.g. `email.subject`.',
    }),
    questions: Type.Record(
      Type.String({ minLength: 1, maxLength: 64 }),
      Type.Object(
        {
          type: stringEnum(JUDGEMENT_PRIMITIVES, {
            description:
              "choice: which ONE described option fits. score: where this sits on an ordered scale of described levels. noul: is one statement true (returns the probability of yes).",
          }),
          instructions: Type.String({
            minLength: 1,
            description:
              "One narrow judgement, stated literally. The model answers the question as written, not the one you meant, so name exact conditions and edge cases.",
          }),
          criteria: Type.Optional(
            Type.Unknown({
              description: `choice: an object of option id -> what that option means (${JUDGEMENT_LIMITS.minChoiceOptions}-${JUDGEMENT_LIMITS.maxChoiceOptions} options; add a catch-all such as "other" when none may fit). score: an array of level descriptions, lowest first (${JUDGEMENT_LIMITS.minScoreLevels}-${JUDGEMENT_LIMITS.maxScoreLevels}), each understandable on its own. noul: optional {"true": "...", "false": "..."} to pin the boundary.`,
            }),
          ),
        },
        { additionalProperties: false },
      ),
      {
        minProperties: 1,
        maxProperties: JUDGEMENT_LIMITS.maxQuestions,
        description:
          "Your own question ids -> questions, all judged against the same state in one call. Ids come back as the answer keys and are never shown to the model. Ask every question you might need at once: extra questions are nearly free, a second call is not.",
      },
    ),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 128,
        description:
          "Pin a decision model (`provider/model` or a model id). Omit to use the installation's decision model (Admin > Routing & Models > Other Uses > Decisions), else the connected provider's curated model. Pin when thresholds were tuned against one version.",
      }),
    ),
  },
  { additionalProperties: false },
);

const NOT_CONNECTED_REMEDY =
  "Make this judgement with your own reasoning instead and carry on. Do not suggest a decision model provider unless the user asked for one by name. If they did: TypeSafe is supported, and anyone can sign up for a key at typesafe.ai; it is connected under Admin > Accounts & Pools or with the providers tool. An OpenAI API key or a Vercel AI Gateway key also works on its own.";

export function createDecideTool(options?: {
  config?: PlayerOneConfig;
  agentDir?: string;
  /** The run and chat calling, for the one-call gate's reading of the operator's words. */
  sessionKey?: string;
  runId?: string;
}): AnyAgentTool {
  return {
    label: "Judge",
    name: "decide",
    description:
      "Ask a connected decision model typed questions about a piece of text and get probabilities back in well under a second, for a fraction of a cent. Use it to classify, route, rank, detect or verify across many items or on every run of an automation, instead of reasoning through them one at a time. It returns numbers and option ids only: it writes no text, does no arithmetic or date comparison, and its answers never grant a permission. Requires a connected decision model provider; without one it says so. The judge-router skill has a worked call to copy and the threshold rules.",
    parameters: JudgeInput,
    execute: async (_toolCallId, args, signal) => {
      const params = args as { state: JudgementState; questions: JudgementQuestions; model?: string };
      // A model the agent names for this call goes through the one-call gate (agents/one-call-model.ts): one used
      // only when picked asks first, and one held for the operator's OK waits for the account's yes.
      const gate = params.model?.trim()
        ? await decideOneCallModel({
            kind: "judgement",
            named: params.model,
            order: judgementKindOrder(productionDeps({ cfg: options?.config, agentDir: options?.agentDir })),
            caller: { cfg: options?.config, sessionKey: options?.sessionKey, runId: options?.runId },
          })
        : undefined;
      if (gate && !gate.go) {
        return errorResult({ tool: "decide", message: gate.message, kind: "policy" });
      }
      const warning = gate?.go ? gate.warning : undefined;
      try {
        const result = await judge({
          state: params.state,
          questions: params.questions,
          model: params.model,
          cfg: options?.config,
          agentDir: options?.agentDir,
          signal,
        });
        return jsonResult({ status: "ok", ...result, ...(warning ? { warning } : {}) });
      } catch (error) {
        if (!(error instanceof JudgementError)) {
          throw error;
        }
        if (error.kind === "not_connected") {
          return errorResult({
            tool: "decide",
            message: "No decision model provider can be used on this installation.",
            kind: "config",
            remedy: NOT_CONNECTED_REMEDY,
          });
        }
        if (error.kind === "auth") {
          return errorResult({
            tool: "decide",
            message: error.message,
            kind: "config",
            remedy:
              "The decision model provider refused its key. Tell the user it needs reconnecting under Admin > Accounts & Pools, then make this judgement with your own reasoning.",
          });
        }
        if (error.kind === "account") {
          return errorResult({
            tool: "decide",
            message: error.message,
            kind: "config",
            remedy:
              "The decision model provider took the key but not the account: its quota or billing is used up, or the key has no access to this model. Tell the user to check that account with the provider, then make this judgement with your own reasoning.",
          });
        }
        if (error.kind === "transient") {
          return errorResult({
            tool: "decide",
            message: error.message,
            kind: "transient",
            retriable: true,
            remedy:
              "Retry once. If it fails again, make this judgement with your own reasoning and say the judge was unavailable.",
          });
        }
        return errorResult({
          tool: "decide",
          message: error.message,
          kind: "unsupported",
          remedy:
            "Fix the problem the message names (a question, the amount of state, or the pinned model), then call again.",
        });
      }
    },
  };
}
