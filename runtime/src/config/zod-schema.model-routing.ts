import { z } from "zod";
import { CHAIN_ENTRY_THINKING_LEVELS, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { isVoiceOnlyProvider, providerOfModelRef, voiceOnlyProviderRefusal } from "../canon/player-one-voice.js";
import { AUTO_NOTE_MAX_CHARS, ROUTING_ON_LIMIT } from "./types.model-routing.js";

// Write-boundary validators for the Model Router. Routing data lives in the
// runtime-owned SQLite store (src/agents/routing/store.ts), NOT in config --
// these schemas validate RPC/tool payloads and row JSON before they are
// persisted. Shape doc + rationale: types.model-routing.ts. Strict: unknown
// keys are rejected, so additions must land in types + schema together.

/**
 * One chain entry: `provider/model[@profile][ [level] ]` (canon/chain-entry.ts).
 * A bracketed token outside the level vocabulary is refused HERE, before the
 * write, because the router would otherwise drop the entry as unparseable at
 * resolution and the operator would learn of the typo from a shrunken chain.
 */
export const ChainEntrySchema = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    const { ref, invalidThinking } = splitTrailingThinkingLevel(value);
    if (invalidThinking !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `"${value}": "${invalidThinking}" is not a thinking level. ` +
          `Use one of ${CHAIN_ENTRY_THINKING_LEVELS.join(", ")}, or omit the brackets for the default.`,
      });
    } else if (!ref) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `"${value}": a thinking level needs a model in front of it.`,
      });
    } else {
      // Player One Provider only transcribes voice: no chain, pick or route may name it.
      const provider = providerOfModelRef(ref);
      if (provider && isVoiceOnlyProvider(provider)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${value}": ${voiceOnlyProviderRefusal(provider)}` });
      }
    }
  });

/** A provider in the operator's provider order: any chat provider, never a voice-only one. */
const ProviderOrderEntrySchema = z.string().superRefine((value, ctx) => {
  if (isVoiceOnlyProvider(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: voiceOnlyProviderRefusal(value) });
  }
});

const RoutingPredicateSchema = z
  .object({
    provider: z.string().min(1),
    op: z.enum(["eq", "in", "matches"]).optional(),
    value: z.union([z.string(), z.array(z.string())]),
  })
  .strict();

/**
 * The needs a `{ need }` ref names (types.model-routing.ts `RoutingNeed`): the
 * catalogue's ranked needs, spelled here so the config schema does not load
 * the catalogue module. A test pins them to `MODEL_NEEDS`.
 */
export const ROUTING_NEEDS = ["fast", "cheap"] as const;

const RoutingListRefSchema = z.union([
  z.object({ list: z.string().min(1) }).strict(),
  z.object({ models: z.array(ChainEntrySchema) }).strict(),
  z.object({ role: z.string().min(1), provider: z.string().min(1).optional() }).strict(),
  z.object({ need: z.enum(ROUTING_NEEDS) }).strict(),
  z.object({ auto: z.literal(true), models: z.array(ChainEntrySchema).optional() }).strict(),
]);

const RoutingListSchema = z
  .object({
    label: z.string().optional(),
    models: z.array(ChainEntrySchema),
    onLimit: z.enum(ROUTING_ON_LIMIT).optional(),
  })
  .strict();

const RoutingRuleSchema = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().optional(),
    when: z.array(RoutingPredicateSchema),
    role: z.string().optional(),
    use: RoutingListRefSchema,
    onLimit: z.enum(ROUTING_ON_LIMIT).optional(),
  })
  .strict();

export const ModelRoutingSchema = z
  .object({
    lists: z.record(z.string(), RoutingListSchema).optional(),
    rules: z.array(RoutingRuleSchema).optional(),
    default: RoutingListRefSchema.optional(),
    providerOrder: z.array(ProviderOrderEntrySchema).optional(),
    autoNote: z.string().max(AUTO_NOTE_MAX_CHARS).optional(),
    migratedFrom: z.string().optional(),
  })
  .strict();

/** Session-scoped per-chat route override (stored on the session record). */
export const SessionRoutingOverrideSchema = RoutingListRefSchema;
