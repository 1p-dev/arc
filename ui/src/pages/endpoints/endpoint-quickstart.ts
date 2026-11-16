/**
 * What the LLM Endpoints page says about each endpoint the runtime lists
 * (`endpoints.list`): the URLs a client needs and the copy-paste quickstart.
 * Pure, so the page and its rows only draw.
 */

export type EndpointDescriptor = {
  id: string;
  label: string;
  /** The protocol a caller speaks: which quickstart and env var apply. */
  wire: "openai" | "anthropic";
  /** Whether families other than this wire's own are accepted. */
  translate: boolean;
  basePath: string;
  completionsPath?: string;
  messagesPath?: string;
  countTokensPath?: string;
  modelsPath: string;
  scope: string;
  enabled: boolean;
  modelCount: number;
};

export type Quickstart = { curl: string; sdkLabel: string; sdk: string; agents: string; note?: string };

/** The route a caller actually posts to, whichever protocol they speak. */
export function primaryPathFor(ep: EndpointDescriptor): string {
  return ep.messagesPath ?? ep.completionsPath ?? ep.modelsPath;
}

/**
 * Base URL to paste into SDKs and agent CLIs. OpenAI clients expect the /v1
 * suffix on their baseURL. Raw HTTP callers use the full paths instead.
 */
export function sdkBaseUrlFor(ep: EndpointDescriptor, origin: string): string {
  return `${origin}${ep.basePath}`;
}

/** Env var most coding agents read their base URL from (for the hint line). */
export function baseUrlEnvVar(ep: EndpointDescriptor): string {
  return ep.wire === "anthropic" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL";
}

/**
 * Who an endpoint is for, in one line under its name: keyed on what it speaks
 * and whether it translates, never on its id, so a fourth endpoint of a known
 * shape is described without a change here.
 */
export function endpointPurpose(ep: Pick<EndpointDescriptor, "wire" | "translate">): string {
  if (ep.wire === "openai") {
    return "For the OpenAI SDK, Codex CLI, Aider, Roo Code, Cline and other OpenAI-format tools. Models are named provider/model.";
  }
  if (!ep.translate) {
    return "For Claude Code and the Anthropic SDK, with Claude models under their own names. Requests reach Anthropic unchanged.";
  }
  return "For Anthropic-format tools calling a model from any family. Models are named provider/model.";
}

export function buildQuickstart(ep: EndpointDescriptor, origin: string): Quickstart {
  if (ep.wire === "anthropic") {
    return buildAnthropicQuickstart(ep, origin);
  }
  return {
    curl: [
      `curl ${origin}${ep.completionsPath} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "Authorization: Bearer ek_..." \\`,
      `  -d '{`,
      `    "model": "<model>",`,
      `    "messages": [{ "role": "user", "content": "Hello" }]`,
      `  }'`,
    ].join("\n"),
    sdkLabel: "OpenAI SDK",
    sdk: [
      `import OpenAI from "openai";`,
      ``,
      `const client = new OpenAI({`,
      `  baseURL: "${sdkBaseUrlFor(ep, origin)}",`,
      `  apiKey: "ek_...",`,
      `});`,
    ].join("\n"),
    agents: [
      `# Codex CLI, Aider, Roo Code, Cline and other OpenAI-compatible agents:`,
      `export OPENAI_BASE_URL="${sdkBaseUrlFor(ep, origin)}"`,
      `export OPENAI_API_KEY="ek_..."`,
      `# GUI tools: paste the base URL and key into the app's provider settings instead.`,
    ].join("\n"),
  };
}

/**
 * The Anthropic-wire quickstart.
 *
 * Claude Code takes the base URL and its own credential variable and needs
 * nothing else, so that block comes first: it is the whole setup. The strict
 * endpoint names Claude models plainly, the translating one names them
 * provider/model, which is the difference a reader has to see.
 */
function buildAnthropicQuickstart(ep: EndpointDescriptor, origin: string): Quickstart {
  const messagesUrl = `${origin}${primaryPathFor(ep)}`;
  const baseUrl = sdkBaseUrlFor(ep, origin);
  return {
    curl: [
      `curl ${messagesUrl} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "x-api-key: ek_..." \\`,
      `  -H "anthropic-version: 2023-06-01" \\`,
      `  -d '{`,
      `    "model": "<model>",`,
      `    "max_tokens": 1024,`,
      `    "messages": [{ "role": "user", "content": "Hello" }]`,
      `  }'`,
    ].join("\n"),
    sdkLabel: "Anthropic SDK",
    sdk: [
      `import Anthropic from "@anthropic-ai/sdk";`,
      ``,
      `const client = new Anthropic({`,
      `  baseURL: "${baseUrl}",`,
      `  apiKey: "ek_...",`,
      `});`,
    ].join("\n"),
    agents: ep.translate
      ? [
          `# Claude Code:`,
          `export ANTHROPIC_BASE_URL="${baseUrl}"`,
          `export ANTHROPIC_AUTH_TOKEN="ek_..."`,
          `export ANTHROPIC_MODEL="<provider/model>"`,
          `# Then run: claude`,
          ``,
          `# Claude Code drives only model ids its own release knows, so map`,
          `# the qualified id in ~/.claude/settings.json. The id is still sent`,
          `# verbatim; behavesAs decides client-side handling only.`,
          `{`,
          `  "modelPicker": {`,
          `    "options": [`,
          `      { "model": "<provider/model>", "behavesAs": "<claude-model-id>" }`,
          `    ]`,
          `  }`,
          `}`,
        ].join("\n")
      : [
          `# Claude Code:`,
          `export ANTHROPIC_BASE_URL="${baseUrl}"`,
          `export ANTHROPIC_AUTH_TOKEN="ek_..."`,
          `# Then run: claude`,
        ].join("\n"),
    note: ep.translate
      ? "This endpoint serves every connected model family, so ids are qualified (provider/model) and features Anthropic has that the chosen family does not are dropped, named in an x-player-one-proxy-unsupported response header."
      : "This endpoint serves Claude models only, under their plain Anthropic ids, and forwards your request and its anthropic-beta headers to the provider unchanged.",
  };
}
