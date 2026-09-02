import { z } from "zod";
import { AgentDefaultsSchema } from "./zod-schema.agent-defaults.js";
import { AgentEntrySchema } from "./zod-schema.agent-runtime.js";
import { TranscribeAudioSchema } from "./zod-schema.core.js";

export const AgentsSchema = z
  .object({
    defaults: z.lazy(() => AgentDefaultsSchema).optional(),
    default: z.string().optional(),
    list: z.array(AgentEntrySchema).optional(),
  })
  .strict()
  .optional();

const BindingMatchSchema = z
  .object({
    channel: z.string(),
    accountId: z.string().optional(),
    peer: z
      .object({
        kind: z.union([
          z.literal("direct"),
          z.literal("group"),
          z.literal("channel"),
          /** @deprecated Use `direct` instead. Kept for backward compatibility. */
          z.literal("dm"),
        ]),
        id: z.string(),
      })
      .strict()
      .optional(),
    guildId: z.string().optional(),
    teamId: z.string().optional(),
    roles: z.array(z.string()).optional(),
  })
  .strict();

const RouteBindingSchema = z
  .object({
    type: z.literal("route").optional(),
    agentId: z.string(),
    comment: z.string().optional(),
    /**
     * Project a session created by this route is filed under. Optional so
     * every existing binding stays valid -- a bindings block that fails
     * validation can stop the gateway starting -- but the connect flow always
     * sets it. Absent falls back to the default Project, which is what the
     * platform already did for an unstamped session.
     */
    projectId: z.string().optional(),
    match: BindingMatchSchema,
  })
  .strict();

const AcpBindingSchema = z
  .object({
    type: z.literal("acp"),
    agentId: z.string(),
    comment: z.string().optional(),
    match: BindingMatchSchema,
    acp: z
      .object({
        mode: z.enum(["persistent", "oneshot"]).optional(),
        label: z.string().optional(),
        cwd: z.string().optional(),
        backend: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const peerId = value.match.peer?.id?.trim() ?? "";
    if (!peerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["match", "peer"],
        message: "ACP bindings require match.peer.id to target a concrete conversation.",
      });
      return;
    }
    const channel = value.match.channel.trim().toLowerCase();
    if (channel !== "discord" && channel !== "telegram" && channel !== "feishu") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["match", "channel"],
        message:
          'ACP bindings currently support only "discord", "telegram", and "feishu" channels.',
      });
      return;
    }
    if (channel === "telegram" && !/^-\d+:topic:\d+$/.test(peerId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["match", "peer", "id"],
        message:
          "Telegram ACP bindings require canonical topic IDs in the form -1001234567890:topic:42.",
      });
    }
    if (channel === "feishu") {
      const peerKind = value.match.peer?.kind;
      const isDirectId =
        (peerKind === "direct" || peerKind === "dm") &&
        /^[^:]+$/.test(peerId) &&
        !peerId.startsWith("oc_") &&
        !peerId.startsWith("on_");
      const isTopicId =
        peerKind === "group" && /^oc_[^:]+:topic:[^:]+(?::sender:ou_[^:]+)?$/.test(peerId);
      if (!isDirectId && !isTopicId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["match", "peer", "id"],
          message:
            "Feishu ACP bindings require direct peer IDs for DMs or topic IDs in the form oc_group:topic:om_root[:sender:ou_xxx].",
        });
      }
    }
  });

/**
 * Pins one session's outbound destination. Deliberately has no `match`: a route
 * binding matches inbound traffic, whereas this names where a named chat sends.
 * Reusing `match` for a destination would give one field opposite meanings in
 * the same array.
 */
const DeliveryBindingSchema = z
  .object({
    type: z.literal("delivery"),
    sessionKey: z.string().min(1),
    comment: z.string().optional(),
    destination: z
      .object({
        channel: z.string().min(1),
        accountId: z.string().optional(),
        to: z.string().min(1),
        threadId: z.union([z.string(), z.number()]).optional(),
      })
      .strict(),
  })
  .strict();

export const BindingsSchema = z
  .array(z.union([RouteBindingSchema, AcpBindingSchema, DeliveryBindingSchema]))
  .optional();

export const BroadcastStrategySchema = z.enum(["parallel", "sequential"]);

export const BroadcastSchema = z
  .object({
    strategy: BroadcastStrategySchema.optional(),
  })
  .catchall(z.array(z.string()))
  .optional();

export const AudioSchema = z
  .object({
    transcription: TranscribeAudioSchema,
  })
  .strict()
  .optional();
