import { ensurePageState, getPageForTargetId, refLocator, restoreRoleRefsForTarget } from "./pw-session.js";
import { SECRET_AUTOCOMPLETE_TOKENS, SECRET_FIELDS_MAX_REFS, secretFieldProbeInPage } from "./secret-fields.js";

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
