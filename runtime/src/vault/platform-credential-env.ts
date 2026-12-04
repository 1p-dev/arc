import {
  LEGACY_PLATFORM_CREDENTIAL_ENV_NAMES,
  LEGACY_PLATFORM_CREDENTIAL_ENV_PREFIXES,
} from "../canon/legacy-names.js";

const PLATFORM_CREDENTIAL_ENV_NAMES = new Set([
  "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
  "PLAYER_ONE_GATEWAY_PASSWORD",
  "PLAYER_ONE_GATEWAY_TOKEN",
  "PLAYER_ONE_INTERNAL_SECRET",
  // The confidential client's secret for sign in with Player One. Arrives
  // through the environment only until the vault holds it (operator decision
  // 3, 2026-10-15), and is scrubbed from agent children like the instance token.
  "PLAYER_ONE_OIDC_CLIENT_SECRET",
  "PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY",
  "PLAYER_ONE_RUNTIME_GATEWAY_TOKEN",
  "PLAYER_ONE_SEED_PASSWORD",
  "FLOWDOWN_AGENT_GATEWAY_TOKEN",
  // The name the platform gives Fold's Gemini embedding key, because Fold
  // detects that provider by it. It reached tenant gateways through the shared
  // tenant secret (patched in by hand, and rendered by the tenant chart until
  // 2026-07-30), and a hand-patched copy outlives the chart change, because
  // Helm never deletes a Secret key it did not render. On the gateway it is
  // never the operator's Google account: that is a connected account in the
  // store, or `GEMINI_API_KEY`.
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  // An older build's spellings: a host that still sets one keeps it out of a
  // child process the same way (ruling 45).
  ...LEGACY_PLATFORM_CREDENTIAL_ENV_NAMES,
  "SIDECAR_ADMIN_INSTANCE_TOKEN",
  "SIDECAR_INSTANCE_TOKEN",
  "SIDECAR_INTERNAL_SECRET",
  "SIDECAR_SEED_PASSWORD",
  "SIDECAR__ADMININSTANCETOKEN",
  "SIDECAR__INSTANCETOKEN",
  "SIDECAR__INTERNALSECRET",
  "SIDECAR__SEEDPASSWORD",
  "VOICE_AUTH_SECRET",
]);

// `LLM_PROVIDER_<ID>_API_KEY` is how the platform hands a tenant the key for
// a model provider it runs itself. One of them was printed into a transcript
// by an environment listing whose name-based filter knew only TOKEN, PASSWORD
// and SECRET (local-ai #7).
const PLATFORM_CREDENTIAL_ENV_PREFIX = new RegExp(
  `^(?:${["PLAYER_ONE_VAULT_", ...LEGACY_PLATFORM_CREDENTIAL_ENV_PREFIXES, "LLM_PROVIDER_"].join("|")})`,
  "u",
);

/**
 * A variable whose NAME says it holds a credential: its last segment (after
 * `_`, `__`, `.`, or `-`) carries `PASSWORD`, `PASSWD`, `PASS`, `SECRET`,
 * `TOKEN`, `KEY`, or `CREDENTIAL` -- including compound words such as
 * `SEEDPASSWORD`, `ADMININSTANCETOKEN`, or `APIKEY` -- while leaving plain
 * words (`KEYBOARD`, `MONKEY`, `PASSIVE`, `TOKENIZER_MODEL`, `SECRETARY`,
 * `BYPASS`, `GIT_ASKPASS`, `MAX_TOKENS`, `NEXT_PAGE_TOKEN`, `PRIMARY_KEY`,
 * `SORT_KEY`, `PUBLIC_KEY`) alone.
 *
 * The platform list above names what the platform sets; this is for everything
 * else in a gateway's environment, which an agent child must not inherit
 * (agent-runtime-env.ts) and whose value must not reach a transcript through a
 * tool's output (infra/exec-output-redaction.ts).
 */
const NON_SECRET_KEY_SUFFIX = /(?:MON|DON|TUR|HOC|JOC|WHIS|LAC|TURN|MALAR|CRI|FLUN|SMO|PO|HIC|MIC|HOT|PUB)KEY$/u;
const NON_SECRET_PASS_SUFFIX = /(?:BY|COM|SUR|OVER|UNDER|TRES|ENCOM|OUT|IM|ASK)PASS$/u;
const NON_SECRET_SECRET_SEGMENT = /SECRET(?:AR|ION|IVE|E(?:D|S)?$|ING)/u;
const NON_SECRET_TOKEN_QUALIFIER = new Set([
  "PAGE",
  "CONTINUATION",
  "CURSOR",
  "MAX",
  "MIN",
  "PROMPT",
  "INPUT",
  "OUTPUT",
  "TOTAL",
  "CONTEXT",
]);
const NON_SECRET_KEY_QUALIFIER = new Set([
  "PRIMARY",
  "FOREIGN",
  "SORT",
  "PARTITION",
  "SHARD",
  "CACHE",
  "GROUP",
  "ORDER",
  "INDEX",
  "LOOKUP",
  "PUBLIC",
  "PUB",
  "ROUTING",
  "IDEMPOTENCY",
  "I18N",
  "LOCALE",
  "METRIC",
  "MAP",
  "OBJECT",
  "RECORD",
  "ROW",
  "REACT",
  "DEDUP",
  "TRANSLATION",
  "CONFIG",
  "SETTING",
  "LABEL",
  "TAG",
  "FIELD",
  "COLUMN",
]);
/** Exact non-secret dotted/compound config keys that happen to end with a secret-like stem. */
const NON_SECRET_EXACT_KEYS = new Set(["USER.SIGNINGKEY"]);

export function isCredentialShapedEnvironmentKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (!normalized || NON_SECRET_EXACT_KEYS.has(normalized)) {
    return false;
  }
  const segments = normalized.split(/[_.-]+/u).filter(Boolean);
  const last = segments.at(-1);
  if (!last) {
    return false;
  }
  const prev = segments.length >= 2 ? segments.at(-2) : undefined;
  let stemEnd = last.length;
  while (stemEnd > 0) {
    const code = last.charCodeAt(stemEnd - 1);
    if (code < 48 || code > 57) {
      break;
    }
    stemEnd -= 1;
  }
  const stem = stemEnd === last.length ? last : last.slice(0, stemEnd);
  if (!stem) {
    return false;
  }
  if (/(?:PASSWORD|PASSWD)/u.test(stem) && !stem.includes("PASSWORDLESS")) {
    return true;
  }
  if (stem.includes("CREDENTIAL")) {
    return true;
  }
  if (stem.includes("SECRET") && !NON_SECRET_SECRET_SEGMENT.test(stem)) {
    return true;
  }
  if (stem.includes("TOKEN") && !stem.includes("TOKENIZ") && !stem.endsWith("TOKENS")) {
    if (stem === "TOKEN" && prev && NON_SECRET_TOKEN_QUALIFIER.has(prev)) {
      return false;
    }
    return true;
  }
  if (/PASS(?:PHRASE|CODE|KEY|$)/u.test(stem) && !NON_SECRET_PASS_SUFFIX.test(stem)) {
    return true;
  }
  if (stem.endsWith("KEY") && !NON_SECRET_KEY_SUFFIX.test(stem)) {
    if (stem === "KEY" && prev && NON_SECRET_KEY_QUALIFIER.has(prev)) {
      return false;
    }
    return true;
  }
  return false;
}

/** A platform credential, or a variable whose name says it holds one. */
export function isCredentialEnvironmentKey(key: string): boolean {
  return isPlatformCredentialEnvironmentKey(key) || isCredentialShapedEnvironmentKey(key);
}

/** Platform credentials must never enter generic legacy migration or agent environments. */
export function isPlatformCredentialEnvironmentKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  return PLATFORM_CREDENTIAL_ENV_NAMES.has(normalized) || PLATFORM_CREDENTIAL_ENV_PREFIX.test(normalized);
}
