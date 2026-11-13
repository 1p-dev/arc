import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listKnownProviderAuthEnvVarNames } from "../../secrets/provider-env-vars.js";
import { environmentReferenceOf, evaluateStoredCredentialEligibility } from "../auth-profiles/credential-state.js";
import { detectAwsCredentialSource } from "../aws-credentials.js";

/**
 * Providers are providers (operator, 2026-11-12; plan one-provider-connection):
 * every part takes a provider's key and endpoint from the provider's one
 * connection, through the provider access seam (`provider-access.ts`), and
 * chat takes its key from the same connection through its own dispatch
 * (`model-auth.ts`, which reads the connection's accounts and nothing else). A
 * provider key in the environment is never used to call a provider, and
 * neither is an inline key in the config; the Providers page imports an
 * environment key with one click, which makes it a connection.
 *
 * This reads every source file of the runtime and its extensions, so the next
 * part added cannot bring a key of its own. A reader is one of:
 *
 * - the shared key resolver, which only chat's dispatch and the seam call;
 * - an environment key lookup (by the registry's names), which only the import
 *   paths call;
 * - a provider's key read from the environment by name, which nothing reads;
 * - a provider's inline key in the config, which is retired.
 *
 * Each file that does one of these by a rule of its own is named below with
 * the rule. Voice's paths and the image and media adapters, guarded on their
 * own since phases 5 and 6, keep their narrower checks here. Comments may name
 * anything.
 *
 * Two roads to the same environment key are closed too (operator,
 * 2026-11-13): an auth profile whose key only references an environment
 * variable is not a connection, and Bedrock's API key in the environment
 * (`AWS_BEARER_TOKEN_BEDROCK`) is no host credential and no request carries it.
 */

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const REPO_ROOT = path.resolve(RUNTIME_ROOT, "..");

/**
 * Source files, and not the tests' own: a test, an e2e, its helpers and its
 * harnesses. A production file whose name only contains "harness" (the agent
 * harness's model, its spawn env) is read like any other.
 */
function isScannedName(name: string): boolean {
  return (
    /\.(?:ts|mts|mjs)$/.test(name) &&
    !/\.d\.m?ts$/.test(name) &&
    !name.endsWith(".test.ts") &&
    !name.endsWith(".e2e.ts") &&
    !name.includes(".test-") &&
    !name.includes("test-helpers") &&
    !name.includes("test-support") &&
    !/(?:test|e2e|mock)[\w-]*harness\.ts$|\.harness\.ts$/.test(name)
  );
}

/**
 * The source files under `dir`, walked by hand: an extension's `node_modules`
 * holds links into the package store, and a recursive read would follow them
 * (it ran a test worker out of memory), so it and every link are skipped.
 */
function tsFilesIn(dir: string): string[] {
  const files: string[] = [];
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(RUNTIME_ROOT, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "test-utils" && entry.name !== "__fixtures__") {
          walk(child);
        }
      } else if (entry.isFile() && isScannedName(entry.name)) {
        files.push(child);
      }
    }
  };
  walk(dir);
  return files;
}

/**
 * The file's code without its comments. Strings are matched first and kept, so
 * a `/*` or `//` inside one (a glob, a URL) starts no comment and hides no code.
 * A quote inside a regular expression literal can still swallow the rest of its
 * line, which only ever hides text on that one line.
 */
function codeOf(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match: string, literal: string | undefined) => literal ?? "",
  );
}

/** Every name a provider's key may sit under in the environment, the scrub lists' too. */
const PROVIDER_KEY_NAMES = listKnownProviderAuthEnvVarNames({})
  .filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name))
  // ClawHub's token is the skills hub's, not a model provider's (infra/clawhub.ts).
  .filter((name) => !name.includes("CLAWHUB"));

const escaped = PROVIDER_KEY_NAMES.map((name) => name.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&")).join("|");

const KEY_READERS = {
  resolver: {
    name: "the shared key resolver",
    pattern: /\b(?:resolveApiKeyForProvider|getApiKeyForModel|getApiKeyAndHeaders)\b/,
  },
  envLookup: {
    name: "an environment key lookup",
    pattern:
      /\b(?:resolveEnvApiKey|getEnvApiKey|resolveProviderEnvApiKey|PROVIDER_ENV_API_KEY_CANDIDATES|PROVIDER_AUTH_ENV_VAR_CANDIDATES|PROVIDER_ENV_VARS|getProviderEnvVars|collectProviderApiKeys\w*|executeWithApiKeyRotation)\b/,
  },
  envByName: {
    name: "a provider's key read from the environment by name",
    pattern: new RegExp(
      `\\benv\\??(?:\\.(?:${escaped})\\b|\\.?\\[\\s*["'\`](?:${escaped})["'\`]\\s*\\])|\\{[^}]*\\b(?:${escaped})\\b[^}]*\\}\\s*=\\s*(?:process\\.)?env\\b`,
    ),
  },
  inlineKey: {
    name: "a provider's inline config key",
    pattern: /models\??\.providers\??(?:\.[\w$]+\??|\.?\[[^\]]*\]\??)*\.apiKey\b/,
  },
} as const;

type ReaderId = keyof typeof KEY_READERS;

/**
 * Chat's own dispatch, which takes the key of the connection a chat model
 * runs on through the shared resolver (it reads the connection's accounts and
 * nothing else), and the seam itself.
 */
const CHAT_DISPATCH = new Map<string, string>([
  ["src/agents/providers/provider-access.ts", "the seam: the connection's API-key account, through the resolver"],
  ["src/agents/model-auth.ts", "the resolver itself"],
  ["src/agents/auth-profile-rotation.ts", "chat's account rotation"],
  ["src/agents/btw.ts", "a side question on the session's chat model"],
  ["src/agents/simple-completion.ts", "a one-shot completion on a chat model"],
  ["src/agents/pi-embedded-runner/run.ts", "the agent turn"],
  ["src/agents/pi-embedded-runner/compact.ts", "compaction on the session's chat model"],
  ["src/agents/providers/account-probe.ts", "the Providers page's Test, on the account it names"],
  ["src/agents/providers/discovery-cache.ts", "a custom connection's own /models list, on its own account"],
  ["src/agents/tools/media-tool-shared.ts", "image and PDF tools on a chat model"],
  ["src/agents/tools/tool-runtime.helpers.ts", "a tool's chat model call"],
  ["src/gateway/protocol-proxy-inference.ts", "the gateway's LLM endpoint, dispatching a chat model"],
  ["src/gateway/protocol-proxy-anthropic-credentials.ts", "the gateway's Anthropic endpoint, dispatching a chat model"],
  ["src/media-understanding/image.ts", "image description, which runs on a chat model"],
  ["src/tts/tts-core.ts", "the summary of a long text to speak, on a chat model"],
  ["src/commands/models/scan.ts", "the CLI's OpenRouter scan, on the OpenRouter connection"],
  ["src/infra/clawhub.ts", "ClawHub, the skills hub, which is no model provider"],
  ["src/plugins/runtime/index.ts", "the plugin runtime's model auth, chat's resolver for plugins"],
  ["src/plugins/runtime/runtime-model-auth.runtime.ts", "the plugin runtime's model auth, chat's resolver for plugins"],
  ["src/plugins/runtime/types-core.ts", "the plugin runtime's model auth type"],
  ["src/plugin-sdk/provider-auth.ts", "the SDK's export of chat's resolver"],
  [
    "src/agents/pi-extensions/compaction-safeguard.ts",
    "compaction's key: pi's registry's, or the connection's in place of one pi took from the environment",
  ],
  ["extensions/telegram/src/sticker-cache.ts", "sticker description, which runs on a chat model"],
  ["extensions/openai/codex-image-generation-provider.ts", "ChatGPT's Codex images, on the ChatGPT sign-in"],
]);

/**
 * The import paths, which read an operator's key from the environment to make
 * it a connection (the Providers page's one-click import, onboarding, the
 * Vault's migration), and the registry of the names they look under.
 */
const IMPORT_PATHS = new Map<string, string>([
  ["src/agents/model-auth-env.ts", "the lookup itself, for import"],
  ["src/agents/model-auth-env-vars.ts", "the names, for import and scrubbing"],
  ["src/secrets/provider-env-vars.ts", "the names, for import and scrubbing"],
  ["src/plugins/provider-auth-input.ts", "a connect flow that imports the environment's key"],
  ["src/commands/onboard-non-interactive/api-keys.ts", "onboarding, which imports the environment's key"],
  ["src/infra/clawhub.ts", "ClawHub's own token, which is no model provider's"],
  ["src/gateway/provider-readd-env-keys.ts", "the re-add notice, which names a key to import, never its value"],
  ["src/agents/live-test-keys.ts", "the live tests' keys, read by the live tests only"],
  ["src/agents/auth-profiles/migrate-from-env.ts", "the one-click import itself"],
  ["src/plugin-sdk/provider-env-vars.ts", "the SDK's export of the names, for import and scrubbing"],
  ["src/plugins/provider-auth-helpers.ts", "the CLI's ref mode, which imports the key the provider's variable holds"],
  ["src/plugins/provider-auth-ref.ts", "the CLI's ref prompt's default variable, whose key is then imported"],
  ["src/secrets/configure.ts", "the secrets setup's suggested names, for import"],
  ["src/vault/migration/provider-env.ts", "the Vault's migration, which imports the environment's keys"],
]);

/** Files that read a provider key from the environment by name, each by a rule of its own. */
const ENV_BY_NAME = new Map<string, string>([
  ["src/infra/env.ts", "copies Z.AI's older spelling onto its name, for import; reads no key to call with"],
]);

/** Files that touch a provider's inline config key, each by a rule of its own. */
const INLINE_KEY = new Map<string, string>([]);

const ALLOWED: Record<ReaderId, ReadonlyMap<string, string>> = {
  resolver: CHAT_DISPATCH,
  envLookup: IMPORT_PATHS,
  envByName: ENV_BY_NAME,
  inlineKey: INLINE_KEY,
};

/** Voice's paths (phase 6): no shell profile files, no speech setting's own key or endpoint, no voice key store. */
const VOICE_PATHS = (): string[] => [
  ...tsFilesIn("src/voice"),
  ...tsFilesIn("src/tts"),
  "src/config/talk.ts",
  "src/gateway/server-methods/voice.ts",
  "src/gateway/server-methods/tts.ts",
  "src/gateway/server-methods/talk.ts",
  "src/media-understanding/elevenlabs-provider.ts",
  ...tsFilesIn("extensions/elevenlabs"),
  "extensions/openai/speech-provider.ts",
  ...tsFilesIn("extensions/talk-voice"),
  ...tsFilesIn("extensions/voice-call"),
];
const VOICE_READERS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "a voice provider's key or endpoint in the environment, by name",
    pattern: /\b(?:ELEVENLABS_API_KEY|XI_API_KEY|OPENAI_API_KEY|OPENAI_TTS_BASE_URL)\b/,
  },
  { name: "the shell's profile files", pattern: /["'`]\.(?:zprofile|zshrc|bashrc|profile)["'`]/ },
  {
    name: "a speech setting's own key or endpoint",
    pattern: /\.(?:elevenlabs|openai)\??\.(?:apiKey|baseUrl)\b|\bopenaiApiKey\b/,
  },
  { name: "the voice key store", pattern: /voice-(?:bindings|credentials)\.json|\bresolveVoiceCredentials\b/ },
];
const VOICE_OWN_PATH = new Map([
  ["src/voice/retired-key-store.ts", "the retired store's provider names only, for the re-add notice"],
]);

/** The image and media adapters (phase 5): no configured provider endpoint. */
const MEDIA_PATHS = (): string[] => {
  const files = [...tsFilesIn("src/media-understanding"), ...tsFilesIn("src/image-generation")];
  for (const extension of fs.readdirSync(path.join(RUNTIME_ROOT, "extensions"))) {
    for (const name of ["media-understanding-provider.ts", "image-generation-provider.ts", "audio.ts"]) {
      if (fs.existsSync(path.join(RUNTIME_ROOT, "extensions", extension, name))) {
        files.push(`extensions/${extension}/${name}`);
      }
    }
  }
  return files;
};
const MEDIA_READERS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "a configured provider endpoint", pattern: /models\??\.providers\??\.[\w$?.]*(?:baseUrl|imageBaseUrl)/ },
  {
    name: "the environment, by a name it computes or a key's name",
    pattern: /process\.env\s*\[|process\.env\.\w*KEY\b/,
  },
];

function findReaders(
  files: readonly string[],
  readers: ReadonlyArray<{ id?: ReaderId; name: string; pattern: RegExp }>,
  allowed: (file: string, id: ReaderId | undefined) => boolean,
): string[] {
  const found: string[] = [];
  for (const file of files) {
    const code = codeOf(fs.readFileSync(path.join(RUNTIME_ROOT, file), "utf8"));
    for (const { id, name, pattern } of readers) {
      if (pattern.test(code) && !allowed(file, id)) {
        found.push(`${file}: ${name}`);
      }
    }
  }
  return found;
}

const treeReaders = (Object.keys(KEY_READERS) as ReaderId[]).map((id) => ({ id, ...KEY_READERS[id] }));

describe("provider keys", () => {
  const files = [...tsFilesIn("src"), ...tsFilesIn("extensions")];

  it("reads the whole tree", () => {
    expect(files.length).toBeGreaterThan(2000);
    expect(files).toEqual(
      expect.arrayContaining([
        "src/agents/harness-model.ts",
        "src/canon/a2ui-chat-catalogue.mjs",
        "src/agents/model-auth.ts",
        "src/memory/embeddings-gemini.ts",
        "src/web-search/runtime.ts",
        "extensions/memory-lancedb/index.ts",
        "extensions/llm-task/src/llm-task-tool.ts",
      ]),
    );
    expect(files).not.toContain("src/agents/models-config.e2e-harness.ts");
    expect(files).not.toContain("src/gateway/server-http.test-harness.ts");
    expect(PROVIDER_KEY_NAMES).toEqual(
      expect.arrayContaining(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "ELEVENLABS_API_KEY"]),
    );
  });

  it("are read only by chat's dispatch, the seam and the import paths, each named with its rule", () => {
    expect(findReaders(files, treeReaders, (file, id) => Boolean(id && ALLOWED[id].has(file)))).toEqual([]);
  });

  it("names no file that no longer reads one, so the list cannot hide a new reader", () => {
    const stale: string[] = [];
    for (const id of Object.keys(ALLOWED) as ReaderId[]) {
      for (const file of ALLOWED[id].keys()) {
        const full = path.join(RUNTIME_ROOT, file);
        if (!fs.existsSync(full) || !KEY_READERS[id].pattern.test(codeOf(fs.readFileSync(full, "utf8")))) {
          stale.push(`${file}: ${KEY_READERS[id].name}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  it("finds a reader when one is there, so a pass means something", () => {
    const planted = codeOf(
      [
        "const a = await resolveApiKeyForProvider({ provider });",
        'const b = process.env["OPENAI_API_KEY"]; const c = ctx.env.ZAI_API_KEY;',
        "const d = resolveEnvApiKey(provider);",
        'const e = cfg.models?.providers?.["cloud-ollama"]?.apiKey;',
        'const f = "src/**/x.ts"; const g = env?.["OPENAI_API_KEY"];',
        "// a comment may say process.env.OPENAI_API_KEY",
      ].join("\n"),
    );
    expect(treeReaders.filter(({ pattern }) => pattern.test(planted)).map(({ name }) => name)).toEqual([
      "the shared key resolver",
      "an environment key lookup",
      "a provider's key read from the environment by name",
      "a provider's inline config key",
    ]);
    expect(codeOf("const url = 'https://example.com'; // OPENAI_API_KEY")).toContain("https://example.com");
    expect(codeOf("const url = 'https://example.com'; // OPENAI_API_KEY")).not.toContain("OPENAI_API_KEY");
    // A glob in a string starts no comment, so the reader after it is still seen.
    expect(codeOf('const glob = "src/**/*.ts"; const k = process.env.OPENAI_API_KEY; // */')).toContain(
      "process.env.OPENAI_API_KEY",
    );
    const destructured = codeOf("const { OPENAI_API_KEY: key } = process.env;");
    expect(KEY_READERS.envByName.pattern.test(destructured)).toBe(true);
  });

  it("keeps voice's paths off the shell's profile files, the speech settings' keys and the voice key store", () => {
    const voiceFiles = VOICE_PATHS();
    expect(voiceFiles).toEqual(
      expect.arrayContaining(["src/voice/connection.ts", "src/tts/tts.ts", "extensions/voice-call/src/webhook.ts"]),
    );
    expect(findReaders(voiceFiles, VOICE_READERS, (file) => VOICE_OWN_PATH.has(file))).toEqual([]);
    const planted = codeOf(
      'const k = "XI_API_KEY"; const f = ".zprofile"; const u = req.config.openai.baseUrl; // resolveVoiceCredentials',
    );
    expect(VOICE_READERS.filter(({ pattern }) => pattern.test(planted)).map(({ name }) => name)).toEqual([
      "a voice provider's key or endpoint in the environment, by name",
      "the shell's profile files",
      "a speech setting's own key or endpoint",
    ]);
  });

  it("keeps the image and media adapters off a configured provider endpoint", () => {
    const mediaFiles = MEDIA_PATHS();
    expect(mediaFiles).toEqual(
      expect.arrayContaining([
        "src/media-understanding/runner.entries.ts",
        "extensions/fal/image-generation-provider.ts",
      ]),
    );
    expect(findReaders(mediaFiles, MEDIA_READERS, () => false)).toEqual([]);
    const planted = codeOf("const a = process.env[name]; const b = process.env.FAL_KEY;");
    expect(MEDIA_READERS.filter(({ pattern }) => pattern.test(planted)).map(({ name }) => name)).toEqual([
      "the environment, by a name it computes or a key's name",
    ]);
  });

  it("writes no auth profile whose key only references the environment, which is no connection", () => {
    const envReferenceWrite = {
      name: "an auth profile's key written as a reference to the environment",
      pattern: /\b(?:keyRef|tokenRef)\s*:\s*\{[^}]*\bsource\s*:\s*["'`]env["'`]/,
    };
    expect(findReaders(files, [envReferenceWrite], () => false)).toEqual([]);
    expect(
      envReferenceWrite.pattern.test(codeOf('const p = { keyRef: { source: "env", provider: "default", id: "X" } };')),
    ).toBe(true);
    // A profile that holds one, present and unused: not eligible, so nothing counts it.
    const profile = {
      type: "api_key" as const,
      provider: "openai",
      keyRef: { source: "env" as const, provider: "default", id: "OPENAI_API_KEY" },
    };
    expect(environmentReferenceOf(profile)).toBe("OPENAI_API_KEY");
    expect(evaluateStoredCredentialEligibility({ credential: profile }).eligible).toBe(false);
  });

  it("leaves Bedrock's API key in the environment to the import: no host credential, and no request reads it", () => {
    // Read by name it is a provider key read from the environment (above).
    expect(PROVIDER_KEY_NAMES).toContain("AWS_BEARER_TOKEN_BEDROCK");
    // Its constant names it only where it is declared, among the variables test harnesses clear.
    const byConstant = { name: "Bedrock's API key, by its constant", pattern: /\bAWS_BEARER_TOKEN_ENV\b/ };
    expect(findReaders(files, [byConstant], (file) => file === "src/agents/aws-credentials.ts")).toEqual([]);
    // Present and unused: it is no host credential.
    expect(detectAwsCredentialSource({ AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-env-key" })).toBeUndefined(); // secret-scan-ok: fake fixture
    // pi-ai's Bedrock adapter, and the AWS SDK under it, would read it on their
    // own: the patch drops the adapter's read and has the SDK sign with SigV4
    // when the call carries no key.
    const patchPath = "patches/@earendil-works__pi-ai@0.82.0.patch"; // pii-ok: scoped package path
    const patch = fs.readFileSync(path.join(RUNTIME_ROOT, patchPath), "utf8");
    expect(patch).toMatch(/^-\s*getProviderEnvValue\("AWS_BEARER_TOKEN_BEDROCK", options\.env\) \|\|$/m);
    expect(patch).toMatch(/^\+\s*config\.authSchemePreference = \["sigv4"\];$/m);
  });

  it("leaves the voice-bot no provider key in its environment", () => {
    const configPy = fs.readFileSync(path.join(REPO_ROOT, "services/voice-bot/src/voice_bot/config.py"), "utf8");
    expect(configPy.replace(/#.*$/gm, "")).not.toMatch(/VOICE_(?:STT|TTS)_API_KEY/);
  });
});
