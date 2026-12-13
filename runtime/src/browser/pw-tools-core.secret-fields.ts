import { ensurePageState, getPageForTargetId, refLocator, restoreRoleRefsForTarget } from "./pw-session.js";
import {
  ensureStickySecretFieldTrackerOnPage,
  inspectSecretFieldInPage,
  SECRET_AUTOCOMPLETE_TOKENS,
  SECRET_FIELDS_MAX_REFS,
  type SecretFieldTextContext,
  type SecretFieldVerdict,
  secretFieldProbeInPage,
} from "./secret-fields.js";

const PROBE_CONCURRENCY = 8;
/** A ref that does not resolve answers null, which masks: a short wait, so a stale page does not take a minute. */
const PROBE_TIMEOUT_MS = 500;

/**
 * Whether each ref's element is a secret field (secret-fields.ts), asked of the
 * page by `locator.evaluate`. `null` for a ref whose element could not be
 * asked (gone, detached, ambiguous): the caller treats it as a secret.
 */
export async function secretFieldsViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  refs: string[];
}): Promise<Record<string, boolean | null>> {
  const refs = [...new Set(opts.refs)].slice(0, SECRET_FIELDS_MAX_REFS);
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId });
  ensurePageState(page);
  await ensureStickySecretFieldTrackerOnPage(page);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  const answers: Record<string, boolean | null> = {};
  for (let from = 0; from < refs.length; from += PROBE_CONCURRENCY) {
    await Promise.all(
      refs.slice(from, from + PROBE_CONCURRENCY).map(async (ref) => {
        try {
          answers[ref] = await refLocator(page, ref).evaluate(secretFieldProbeInPage, tokens, {
            timeout: PROBE_TIMEOUT_MS,
          });
        } catch {
          answers[ref] = null;
        }
      }),
    );
  }
  return answers;
}

/**
 * Detailed per-ref inspection: whether each element is a secret field and whether
 * its snapshot accessible name, description, or placeholder carries text derived from
 * its live value. Never returns or logs the element's value.
 */
export async function inspectSecretFieldsViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  refs: string[];
  texts?: Record<string, SecretFieldTextContext>;
}): Promise<{
  isSecret: Record<string, boolean | null>; // secret-scan-ok: field-type flags, not credentials
  details: Record<string, SecretFieldVerdict>;
}> {
  const refs = [...new Set(opts.refs)].slice(0, SECRET_FIELDS_MAX_REFS);
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId });
  ensurePageState(page);
  await ensureStickySecretFieldTrackerOnPage(page);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  const isSecret: Record<string, boolean | null> = {};
  const details: Record<string, SecretFieldVerdict> = {};
  for (let from = 0; from < refs.length; from += PROBE_CONCURRENCY) {
    await Promise.all(
      refs.slice(from, from + PROBE_CONCURRENCY).map(async (ref) => {
        const ctx = opts.texts?.[ref];
        try {
          const verdict = await refLocator(page, ref).evaluate(
            inspectSecretFieldInPage,
            {
              tokens,
              ...(ctx?.name ? { name: ctx.name } : {}),
              ...(ctx?.description ? { description: ctx.description } : {}),
              ...(ctx?.placeholder ? { placeholder: ctx.placeholder } : {}),
            },
            { timeout: PROBE_TIMEOUT_MS },
          );
          const safeVerdict: SecretFieldVerdict = {
            secret: typeof verdict?.secret === "boolean" ? verdict.secret : null,
            ...(typeof verdict?.maskName === "boolean" ? { maskName: verdict.maskName } : {}),
            ...(typeof verdict?.maskDescription === "boolean" ? { maskDescription: verdict.maskDescription } : {}),
            ...(typeof verdict?.maskPlaceholder === "boolean" ? { maskPlaceholder: verdict.maskPlaceholder } : {}),
          };
          details[ref] = safeVerdict;
          isSecret[ref] = safeVerdict.secret;
        } catch {
          details[ref] = { secret: null };
          isSecret[ref] = null;
        }
      }),
    );
  }
  return { isSecret, details };
}
