import { Type } from "@sinclair/typebox";

/**
 * `auth.renew`: a connection that signed in with an instance token (`gateway/platform-token.ts`) hands the gateway the
 * next one before its own expires. Read by phone apps that are not deployed with the runtime, so it changes only by
 * adding optional fields.
 */
export const AuthRenewParamsSchema = Type.Object(
  { platformToken: Type.String({ minLength: 1, maxLength: 16_384 }) }, // secret-scan-ok: a schema field, no value
  { additionalProperties: false },
);

/** When the new token expires, epoch milliseconds: the phone renews again before then. */
export const AuthRenewResultSchema = Type.Object(
  { expiresAtMs: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);
