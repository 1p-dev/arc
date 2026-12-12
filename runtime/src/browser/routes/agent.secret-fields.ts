import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import { SECRET_FIELDS_MAX_REFS, type SecretFieldTextContext } from "../secret-fields.js";
import type { BrowserRouteContext } from "../server-context.js";
import { readBody, resolveTargetIdFromBody, withPlaywrightRouteContext } from "./agent.shared.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, toStringArray } from "./utils.js";

const TEXT_FIELD_MAX_CHARS = 1000;

function readFieldTexts(raw: unknown, refs: readonly string[]): Record<string, SecretFieldTextContext> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const source = raw as Record<string, unknown>;
  const allowed = new Set(refs);
  const out: Record<string, SecretFieldTextContext> = {};
  for (const [ref, entry] of Object.entries(source)) {
    if (!allowed.has(ref) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === "string" && obj.name ? obj.name.slice(0, TEXT_FIELD_MAX_CHARS) : undefined;
    const description =
      typeof obj.description === "string" && obj.description
        ? obj.description.slice(0, TEXT_FIELD_MAX_CHARS)
        : undefined;
    const placeholder =
      typeof obj.placeholder === "string" && obj.placeholder
        ? obj.placeholder.slice(0, TEXT_FIELD_MAX_CHARS)
        : undefined;
    if (name || description || placeholder) {
      out[ref] = {
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(placeholder ? { placeholder } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * `POST /secret-fields { refs, targetId?, texts? }`: for each snapshot ref, whether its
 * element is a password input or is marked `autocomplete` for a secret (see
 * secret-fields.ts), plus boolean-only flags for whether its rendered name, description,
 * or placeholder carries text derived from its live value. Never returns or logs values.
 */
export function registerBrowserAgentSecretFieldRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  app.post("/secret-fields", async (req, res) => {
    const body = readBody(req);
    const refs = toStringArray(body.refs) ?? [];
    if (refs.length === 0 || refs.length > SECRET_FIELDS_MAX_REFS) {
      return jsonError(res, 400, `refs takes 1 to ${SECRET_FIELDS_MAX_REFS} snapshot refs`);
    }
    const texts = readFieldTexts(body.texts, refs);
    await withPlaywrightRouteContext({
      req,
      res,
      ctx,
      targetId: resolveTargetIdFromBody(body),
      feature: "secret fields",
      run: async ({ profileCtx, cdpUrl, tab, pw }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          return jsonError(res, 501, "existing-session browsers cannot say which fields hold a secret.");
        }
        const inspected = await pw.inspectSecretFieldsViaPlaywright({
          cdpUrl,
          targetId: tab.targetId,
          refs,
          texts,
        });
        res.json({ ok: true, targetId: tab.targetId, isSecret: inspected.isSecret, details: inspected.details });
      },
    });
  });
}
