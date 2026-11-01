import { z } from "zod";
import {
  normalizeDestinationOrigin,
  pathPrefixProblem,
  SIGNED_REQUEST_DESTINATION_ID_PATTERN,
} from "../signed-requests/destination-rules.js";
import { SIGNED_REQUEST_PROFILE_IDS } from "../signed-requests/profiles.js";

const SignedRequestDestinationSchema = z
  .object({
    origin: z
      .string()
      .refine(
        (value) => normalizeDestinationOrigin(value) !== null,
        "Expected an https origin such as https://us.meme.1p.dev, lowercase, with no path, query or credentials",
      ),
    pathPrefixes: z
      .array(
        z.string().superRefine((prefix, ctx) => {
          const problem = pathPrefixProblem(prefix);
          if (problem) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `A path prefix ${problem}` });
          }
        }),
      )
      .min(1)
      .max(16),
    profile: z.enum(SIGNED_REQUEST_PROFILE_IDS),
    label: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
  })
  .strict();

export const SignedRequestsSchema = z
  .object({
    destinations: z
      .record(
        z
          .string()
          .regex(
            SIGNED_REQUEST_DESTINATION_ID_PATTERN,
            "A destination id is lowercase letters, digits and hyphens, starting with a letter or digit",
          ),
        SignedRequestDestinationSchema,
      )
      .optional(),
  })
  .strict()
  .optional();
