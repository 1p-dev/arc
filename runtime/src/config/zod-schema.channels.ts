import { z } from "zod";

export const ChannelSentryVisibilitySchema = z
  .object({
    showOk: z.boolean().optional(),
    showAlerts: z.boolean().optional(),
    useIndicator: z.boolean().optional(),
  })
  .strict()
  .optional();

export const ChannelHealthMonitorSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .strict()
  .optional();

/**
 * Per-account inbound routing.
 *
 * `unclaimed` decides what happens to a message no flow claimed: "agent" makes
 * it a turn in the per-sender chat, which is what every account does and is the
 * default, and "none" makes no agent turn and no chat while still letting
 * observers (flows with an observing trigger) see it.
 *
 * The block is optional on every channel and every field in it is optional, so
 * an account written before the setting existed validates unchanged and keeps
 * today's behaviour.
 */
export const ChannelInboundRoutingSchema = z
  .object({
    unclaimed: z.enum(["agent", "none"]).optional(),
  })
  .strict()
  .optional();
