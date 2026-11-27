import { z } from "zod";

/** The most pretend projects the config names: a handful of test projects, never a list that grows. */
export const PRETEND_PROJECT_IDS_MAX = 20;

export const ArcSchema = z
  .object({
    pretendProjectIds: z.array(z.string().trim().min(1).max(100)).max(PRETEND_PROJECT_IDS_MAX).optional(),
  })
  .strict()
  .optional();
