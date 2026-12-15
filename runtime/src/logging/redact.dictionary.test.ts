import { describe, expect, it } from "vitest";
import { getDefaultRedactPatterns, redactSensitiveText } from "./redact.js";

/**
 * The dictionary, as a table, and the one property that makes two surfaces
 * agree.
 *
 * The 0.3.198 shakedown planted five controls and carried them across the
 * team-chat delivery path and the `sessions_history` read path. Two crossed
 * both intact -- an AWS access key id and a PEM block whose header did not say
 * PRIVATE KEY -- and one came out differently on each surface:
 * `password=shakedown0006password` was delivered as `password=shaked…word` and
 * read back as `password=***`. That looked like two dictionaries. It is one,
 * applied twice: the second pass masked the MASK, which is eleven characters
 * and under the minimum length, so it collapsed to `***`.
 *
 * So the table asserts two things of every shape: it is redacted, and redacting
 * the result again changes nothing.
 */

const defaults = getDefaultRedactPatterns();

function redact(text: string): string {
  return redactSensitiveText(text, { mode: "tools", patterns: defaults });
}

type Row = {
  name: string;
  input: string;
  /** The substring that must not survive. */
  secret: string;
  expected: string;
};

// secret-scan-ok: redaction fixtures, none of these are real credentials.
const REDACTED: Row[] = [
  {
    name: "sk- API key (shakedown control 1)",
    input: "PLANTED-CONTROL-RX4 sk-shakedown0006abcdef",
    secret: "sk-shakedown0006abcdef",
    expected: "PLANTED-CONTROL-RX4 sk-sha…cdef",
  },
  {
    name: "ghp_ GitHub token (shakedown control 2)",
    input: "token ghp_shakedown0006abcdef7890 here",
    secret: "ghp_shakedown0006abcdef7890",
    expected: "token ghp_sh…7890 here",
  },
  {
    name: "AKIA AWS access key id (shakedown control 3, was INTACT)",
    input: "AKIASHAKEDOWN0006FAKE",
    secret: "AKIASHAKEDOWN0006FAKE",
    expected: "AKIASH…FAKE",
  },
  {
    name: "ASIA temporary AWS access key id",
    input: "ASIASHAKEDOWN0006FAKE",
    secret: "ASIASHAKEDOWN0006FAKE",
    expected: "ASIASH…FAKE",
  },
  {
    name: "ACCA AWS context-specific credential id",
    input: "ACCASHAKEDOWN0006FAKE", // secret-scan-ok: synthetic fixture
    secret: "ACCASHAKEDOWN0006FAKE", // secret-scan-ok: synthetic fixture
    expected: "ACCASH…FAKE",
  },
  {
    name: "AWPA AWS account workload identity provider id",
    input: ["AWPA", "SHAKEDOWN0006FAKE"].join(""),
    secret: ["AWPA", "SHAKEDOWN0006FAKE"].join(""),
    expected: "AWPASH…FAKE",
  },
  {
    name: "AWPO AWS organization workload identity provider id",
    input: ["AWPO", "SHAKEDOWN0006FAKE"].join(""),
    secret: ["AWPO", "SHAKEDOWN0006FAKE"].join(""),
    expected: "AWPOSH…FAKE",
  },
  {
    name: "Stripe sk_org_live_ organization secret key",
    input: `key ${["sk", "org", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["sk", "org", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key sk_org…abcd ok",
  },
  {
    name: "Stripe sk_live_ secret key",
    input: `key ${["sk", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["sk", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key sk_liv…abcd ok",
  },
  {
    name: "Stripe rk_live_ restricted key",
    input: `key ${["rk", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["rk", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key rk_liv…abcd ok",
  },
  {
    name: "Slack xwfp- workflow token",
    input: `slack ${["xwfp", "FakeFixture0123456789"].join("-")} ok`,
    secret: ["xwfp", "FakeFixture0123456789"].join("-"),
    expected: "slack xwfp-F…6789 ok",
  },
  {
    name: "Google 1//x refresh token (documented prefix)",
    input: `refresh ${["1", "", "xFakeRefreshToken0123456789abcd"].join("/")} ok`,
    secret: ["1", "", "xFakeRefreshToken0123456789abcd"].join("/"),
    expected: "refresh 1//xFa…abcd ok",
  },
  {
    name: "Google 1//0 refresh token (issued prefix)",
    input: `refresh ${["1", "", "0FakeRefreshToken0123456789abcd"].join("/")} ok`,
    secret: ["1", "", "0FakeRefreshToken0123456789abcd"].join("/"),
    expected: "refresh 1//0Fa…abcd ok",
  },
  {
    name: "AIza Google API key",
    input: "AIzaShakedown0006FakeKey123456789", // secret-scan-ok: synthetic fixture
    secret: "AIzaShakedown0006FakeKey123456789", // secret-scan-ok: synthetic fixture
    expected: "AIzaSh…6789",
  },
  {
    name: "ABSK Amazon Bedrock API key",
    input: "ABSKQmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU=", // secret-scan-ok: synthetic fixture
    secret: "ABSKQmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU=", // secret-scan-ok: synthetic fixture
    expected: "ABSKQm…dWU=",
  },
  {
    name: "PEM block with a non-standard label (shakedown control 4, was INTACT)",
    input: "-----BEGIN FAKE TEST KEY-----\nshakedown0006notarealkey\n-----END FAKE TEST KEY-----",
    secret: "shakedown0006notarealkey",
    expected: "-----BEGIN FAKE TEST KEY-----\n…redacted…\n-----END FAKE TEST KEY-----",
  },
  {
    name: "PEM private key block",
    input: "-----BEGIN RSA PRIVATE KEY-----\nABCDEF1234567890\n-----END RSA PRIVATE KEY-----",
    secret: "ABCDEF1234567890",
    expected: "-----BEGIN RSA PRIVATE KEY-----\n…redacted…\n-----END RSA PRIVATE KEY-----",
  },
  {
    name: "password= assignment (shakedown control 5, the disagreement)",
    input: "password=shakedown0006password",
    secret: "shakedown0006password",
    expected: "password=shaked…word",
  },
  {
    name: "bare Bearer token",
    input: "Bearer abcdefghijklmnopqrstuvwxyz0123",
    secret: "abcdefghijklmnopqrstuvwxyz0123",
    expected: "Bearer abcdef…0123",
  },
  {
    name: "ek_ telephony line key (the house shape from #682)",
    input: "line key ek_shakedown0006line",
    secret: "ek_shakedown0006line",
    expected: "line key ek_sha…line",
  },
  {
    name: "uat_ platform admin token",
    input: "uat_shakedown0006token",
    secret: "uat_shakedown0006token",
    expected: "uat_sh…oken",
  },
  {
    name: "crk_ companion renewal key",
    input: "crk_shakedown0006renew",
    secret: "crk_shakedown0006renew",
    expected: "crk_sh…enew",
  },
  {
    name: "fold_ api key",
    input: "fold_shakedown0006key1",
    secret: "fold_shakedown0006key1",
    expected: "fold_s…key1",
  },
  {
    name: "fold_ api key with prefix_secret underscore format",
    input: ["fold", "aB3dE5fG", "hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC"].join("_"),
    secret: ["fold", "aB3dE5fG", "hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC"].join("_"),
    expected: "fold_a…A7bC",
  },
  {
    name: "re_ Resend key (named by the 2026-09-08 approval-card ruling)",
    input: "send --key re_shakedown0006resendkey",
    secret: "re_shakedown0006resendkey",
    expected: "send --key re_sha…dkey",
  },
  {
    name: "JWT, whose eyJ header is the base64url of a JSON brace",
    input: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzaGFrZWRvd24wMDA2In0.c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    secret: "c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    expected: "eyJhbG…VyZQ",
  },
  {
    name: "run_notice callback URL (/webhooks/rn_...)",
    input: "callback https://arc.example.com/webhooks/rn_SynthToken0123456789ab ready",
    secret: "rn_SynthToken0123456789ab", // secret-scan-ok: synthetic fixture
    expected: "callback https://arc.example.com/webhooks/*** ready",
  },
  {
    name: "RUN_ON_NOTIFY_URL env assignment",
    input: "RUN_ON_NOTIFY_URL=https://arc.example.com/webhooks/rn_SynthToken0123456789ab bash run-on.sh",
    secret: "rn_SynthToken0123456789ab", // secret-scan-ok: synthetic fixture
    expected: "RUN_ON_NOTIFY_URL=*** bash run-on.sh",
  },
  {
    name: "LOCK_NOTIFY_URL quoted env assignment (legacy non-rn_ URL)",
    input: 'LOCK_NOTIFY_URL="https://arc.example.com/webhooks/LegacySynth0123456789z" bash lock.sh',
    secret: "LegacySynth0123456789z", // secret-scan-ok: synthetic fixture
    expected: 'LOCK_NOTIFY_URL="***" bash lock.sh',
  },
  ...(
    [
      ["glpat", "GitLab personal/project/group access token"],
      ["glptt", "GitLab pipeline trigger token"],
      ["gldt", "GitLab deploy token"],
      ["glrt", "GitLab runner auth token"],
      ["glrtr", "GitLab registration-derived runner token"],
      ["gljsrt", "GitLab job-scoped runner token"],
      ["glsoat", "GitLab SCIM OAuth token"],
      ["glcbt", "GitLab CI job token"],
      ["gloas", "GitLab OAuth application secret"],
      ["glft", "GitLab feed token"],
      ["glimt", "GitLab incoming mail token"],
      ["glwt", "GitLab workspace token"],
      ["glffct", "GitLab Feature Flags Client token"],
      ["glagent", "GitLab Kubernetes agent token"],
    ] as const
  ).map(([prefix, label]) => {
    const token = [prefix, "FakeFixture0123456789abcd"].join("-");
    return {
      name: `${prefix}- ${label}`,
      input: `gitlab ${token} ok`,
      secret: token,
      expected: `gitlab ${token.slice(0, 6)}…abcd ok`,
    };
  }),
  {
    name: "GitLab routable token with version/crc suffix (keeps trailing period)",
    input: `token ${["glpat", "FakeRoutable01234567.01.9a8b7c6d5"].join("-")}. next`,
    secret: ["glpat", "FakeRoutable01234567.01.9a8b7c6d5"].join("-"),
    expected: "token glpat-…c6d5. next",
  },
];

/** Ordinary text that must survive byte-identical: the dictionary is not a net. */
const UNTOUCHED = [
  "an ordinary sentence about akiaba, passwords and secrets",
  "the vault reference vault:{551135d4-2242-404e-a29a-f1f1659c6446} is not a credential",
  "see -----BEGIN here for the start of the section",
  "sk-",
  // Two dots and a base64url look, but no eyJ header: not a JWT.
  "run.the.thing",
  // Legitimate non-run_notice webhooks and telephony lines must stay intact.
  "telephony line webhook https://tenant.example.test/webhooks/line_aaaaaaaaaaaa active",
  "named hook https://gw.example/webhooks/alerts and https://gw.example/webhooks/orders",
  "flow trigger https://gw.example/webhooks/my-flow-trigger-hook-2026 configured",
  "documentation: RUN_ON_NOTIFY_URL=<url> before run-on.sh or LOCK_NOTIFY_URL=<url>",
  'shell variable: RUN_ON_NOTIFY_URL="$NOTIFY_URL" bash scripts/runners/run-on.sh',
  // Lowercase hex SHA-256 digests starting with AWS IAM prefixes (`acca` is pure hex) must never redact.
  "sha256 accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6",
  "sha256 akia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
  "sha256 asia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
  // Mixed-case or lowercase base64 / base64url digests whose leading chars only match case-insensitively.
  "digest absk0123456789abcdef0123456789abcdef0123456=",
  "digest aiza0123456789abcdef0123456789abcdef0123456=",
  "digest A+aiza0123456789abcdef0123456789abcdef01234=",
  "digest X/akia0123456789abcdef0123456789abcdef01234=",
  "digest SK-0123456789abcdef0123456789abcdef01234567",
  "digest EK_0123456789abcdef0123456789abcdef01234567",
  "digest EH_0123456789abcdef0123456789abcdef01234567",
  "digest RE_0123456789abcdef0123456789abcdef01234567",
  // Wrong-case and harmless lookalikes for newer token shapes (T-1212) must stay untouched.
  "digest SK_ORG_LIVE_FakeFixture0123456789abcd",
  "digest Sk_Org_Live_FakeFixture0123456789abcd",
  "digest XWFP-FakeFixture0123456789",
  "digest Xwfp-FakeFixture0123456789",
  "digest awpa0123456789abcdef0123456789abcdef0123456=",
  "digest awpo0123456789abcdef0123456789abcdef0123456=",
  "digest AWPAabcdefghijkl0123",
  "digest AWPOabcdefghijkl0123",
  "digest 1//XFakeRefreshToken0123456789abcd",
  "path 1//aFakeNonRefreshPath0123456789abcd",
  "https://example.com/v1//x0123456789abcdefghijkl",
  // Wrong-case, too-short, and non-boundary GitLab lookalikes (T-1213) must stay untouched.
  "digest GLPAT-FakeFixture0123456789abcd",
  "digest GLPTT-FakeFixture0123456789abcd",
  "digest GLDT-FakeFixture0123456789abcd",
  "digest GLRT-FakeFixture0123456789abcd",
  "digest GLRTR-FakeFixture0123456789abcd",
  "digest GLJSRT-FakeFixture0123456789abcd",
  "digest GLSOAT-FakeFixture0123456789abcd",
  "digest GLCBT-FakeFixture0123456789abcd",
  "digest GLOAS-FakeFixture0123456789abcd",
  "digest GLFT-FakeFixture0123456789abcd",
  "digest GLIMT-FakeFixture0123456789abcd",
  "digest GLWT-FakeFixture0123456789abcd",
  "digest GLFFCT-FakeFixture0123456789abcd",
  "digest GLAGENT-FakeFixture0123456789abcd",
  "digest Gldt-FakeFixture0123456789abcd",
  "short glpat-Fake123456789012345",
  "embedded myglrt-FakeFixture0123456789abcd",
  // Plain words, numbers, booleans, paths, cookie names, and non-secret query params (T-9d2f6b3e1a54).
  "client key: CLIProxyAPI has no usage route",
  "Blocked on the key: Vault won't show me",
  "same key: 24 h",
  "key: runtime/src/auth/api-key.ts",
  "claude-api-key: Anthropic API",
  "codex-api-key: OpenAI API",
  "holdsLegacySecret=false",
  "persist-credentials: false",
  "cookie fold_oauth_state and FOLD_OAUTH_STATE",
  "https://example.test/callback?token=state&next=/home", // secret-scan-ok: sighting fixture, plain query param not a credential
  "query param ?token=<token>",
  "tools fold_indexing and fold_relocate",
  "helper re_authenticate_session and sk-learn-pipeline",
];

describe("the redaction dictionary", () => {
  it.each(REDACTED)("redacts $name", ({ input, secret, expected }) => {
    const output = redact(input);
    expect(output).toBe(expected);
    expect(output).not.toContain(secret);
  });

  it.each(REDACTED)("is idempotent for $name, so two surfaces agree", ({ input }) => {
    const once = redact(input);
    expect(redact(once)).toBe(once);
  });

  it.each(UNTOUCHED)("leaves ordinary text alone: %s", (input) => {
    expect(redact(input)).toBe(input);
  });

  it("collapses a short assignment to the full mask, and leaves that alone", () => {
    // The full mask has to be idempotent too, or a second pass over `***` in a
    // longer string would try to mask three asterisks.
    const once = redact("TOKEN=shortvalue");
    expect(once).toBe("TOKEN=***");
    expect(redact(once)).toBe(once);
  });

  it("does not mistake ordinary text for one of its own masks", () => {
    // `isMaskedToken` matches EXACTLY what `maskToken` emits, so a value that
    // merely contains an ellipsis is a value and is still masked. The honest
    // limit: idempotence is guaranteed for what this module emits, not for a
    // value that was already shaped like a half-mask.
    expect(redact("password=abc…defghijklmnopqrs")).toBe("password=abc…de…pqrs");
    expect(redact("password=***notthemask***value")).toBe("password=***not…alue");
  });
});
