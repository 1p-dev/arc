import { z } from "zod";

// Write-boundary validators for the Model Router. Routing data lives in the
// runtime-owned SQLite store (src/agents/routing/store.ts), NOT in config --
// these schemas validate RPC/tool payloads and row JSON before they are
// persisted. Shape doc + rationale: types.model-routing.ts. Strict: unknown
// keys are rejected, so additions must land in types + schema together.

const RoutingPredicateSchema = z
  .object({
    provider: z.string().min(1),
    op: z.enum(["eq", "in", "matches"]).optional(),
    value: z.union([z.string(), z.array(z.string())]),
  })
  .strict();

const RoutingListRefSchema = z.union([
  z.object({ list: z.string().min(1) }).strict(),
  z.object({ models: z.array(z.string()) }).strict(),
  z.object({ role: z.string().min(1), provider: z.string().min(1).optional() }).strict(),
]);

const RoutingListSchema = z
  .object({
    label: z.string().optional(),
    models: z.array(z.string()),
  })
  .strict();

const RoutingRuleSchema = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().optional(),
    when: z.array(RoutingPredicateSchema),
    role: z.string().optional(),
    use: RoutingListRefSchema,
  })
  .strict();

export const ModelRoutingSchema = z
  .object({
    lists: z.record(z.string(), RoutingListSchema).optional(),
    rules: z.array(RoutingRuleSchema).optional(),
    default: RoutingListRefSchema.optional(),
    providerOrder: z.array(z.string()).optional(),
    migratedFrom: z.string().optional(),
  })
  .strict();

/** Session-scoped per-chat route override (stored on the session record). */
export const SessionRoutingOverrideSchema = RoutingListRefSchema;
