/**
 * Direct SDK/HTTP calls for providers that support native PDF document input.
 * This bypasses pi-ai's content type system which does not have a "document" type.
 */

import { resolveProviderMessagesForward } from "../../plugins/provider-runtime.js";
import type { ProviderRuntimeModel } from "../../plugins/types.js";
import { isRecord } from "../../utils.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { type NormalizedUsage, normalizeUsage, type UsageLike } from "../usage.js";

type PdfInput = {
  base64: string;
  filename?: string;
};

const ANTHROPIC_PDF_BETA = "pdfs-2024-09-25";

// ---------------------------------------------------------------------------
// Anthropic – native PDF via Messages API
// ---------------------------------------------------------------------------

type AnthropicDocBlock = {
  type: "document";
  source: {
    type: "base64";
    media_type: "application/pdf";
    data: string;
  };
};

type AnthropicTextBlock = {
  type: "text";
  text: string;
};

type AnthropicContentBlock = AnthropicDocBlock | AnthropicTextBlock;

type AnthropicResponseContent = Array<{ type: string; text?: string }>;

export async function anthropicAnalyzePdf(params: {
  apiKey: string;
  modelId: string;
  prompt: string;
  pdfs: PdfInput[];
  maxTokens?: number;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  /** True when routed through a virtual account adapter (skip direct Anthropic sign-in hooks). */
  virtualTransport?: boolean;
  /** Called with the tokens of an answered call, before its text is read: an answer without text is billed too. */
  onUsage?: (usage: NormalizedUsage | undefined) => void;
}): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  if (!apiKey) {
    throw new Error("Anthropic PDF: apiKey required");
  }

  const content: AnthropicContentBlock[] = [];
  for (const pdf of params.pdfs) {
    content.push({
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: pdf.base64,
      },
    });
  }
  content.push({ type: "text", text: params.prompt });

  const baseUrl = (params.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const model = {
    provider: "anthropic",
    id: params.modelId,
    name: params.modelId,
    api: "anthropic-messages",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: params.maxTokens ?? 4096, // secret-scan-ok: output token cap
  } as ProviderRuntimeModel;
  const forward = params.virtualTransport ? undefined : resolveProviderMessagesForward({ provider: "anthropic" });
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": ANTHROPIC_PDF_BETA,
  };
  const shapedHeaders = forward?.requestHeaders?.({
    model,
    credential: apiKey, // secret-scan-ok: handed to provider hook, never logged
    route: "messages",
    headers: Object.freeze({ ...baseHeaders }),
    callerHeaders: { "anthropic-beta": ANTHROPIC_PDF_BETA },
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": ANTHROPIC_PDF_BETA,
  };
  for (const [name, value] of Object.entries(shapedHeaders?.headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower !== "authorization" && lower !== "x-api-key") {
      headers[lower] = value;
    }
  }
  if (shapedHeaders?.authHeader === "authorization-bearer") {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers["x-api-key"] = apiKey;
  }
  const rawBody: Record<string, unknown> = {
    model: params.modelId,
    max_tokens: params.maxTokens ?? 4096, // secret-scan-ok: output token cap
    messages: [{ role: "user", content }],
  };
  const body =
    forward?.prepareBody?.({
      model,
      credential: apiKey, // secret-scan-ok: handed to provider hook, never logged
      route: "messages",
      body: Object.freeze({ ...rawBody }),
    }) ?? rawBody;
  const res = await (params.fetchFn ?? fetch)(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Anthropic PDF request failed (${res.status} ${res.statusText})${body ? `: ${body.slice(0, 400)}` : ""}`,
    );
  }

  const json = (await res.json().catch(() => null)) as unknown;
  if (!isRecord(json)) {
    throw new Error("Anthropic PDF response was not JSON.");
  }
  params.onUsage?.(isRecord(json.usage) ? normalizeUsage(json.usage as UsageLike) : undefined);

  const responseContent = json.content as AnthropicResponseContent | undefined;
  if (!Array.isArray(responseContent)) {
    throw new Error("Anthropic PDF response missing content array.");
  }

  const text = responseContent
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("");

  if (!text.trim()) {
    throw new Error("Anthropic PDF returned no text.");
  }

  return text.trim();
}

// ---------------------------------------------------------------------------
// Google Gemini – native PDF via generateContent API
// ---------------------------------------------------------------------------

type GeminiPart = { inline_data: { mime_type: string; data: string } } | { text: string };

type GeminiCandidate = {
  content?: { parts?: Array<{ text?: string }> };
};

/** Gemini counts cached tokens inside the prompt and thinking beside the answer. */
function geminiUsage(metadata: unknown): NormalizedUsage | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const cacheRead = count(metadata.cachedContentTokenCount);
  return {
    input: Math.max(0, count(metadata.promptTokenCount) - cacheRead),
    output: count(metadata.candidatesTokenCount) + count(metadata.thoughtsTokenCount),
    cacheRead,
  };
}

export async function geminiAnalyzePdf(params: {
  apiKey: string;
  modelId: string;
  prompt: string;
  pdfs: PdfInput[];
  baseUrl?: string;
  fetchFn?: typeof fetch;
  /** True when routed through a virtual account adapter (send x-goog-api-key header instead of query key). */
  virtualTransport?: boolean;
  /** Called with the tokens of an answered call, before its text is read: an answer without text is billed too. */
  onUsage?: (usage: NormalizedUsage | undefined) => void;
}): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  if (!apiKey) {
    throw new Error("Gemini PDF: apiKey required");
  }

  const parts: GeminiPart[] = [];
  for (const pdf of params.pdfs) {
    parts.push({
      inline_data: {
        mime_type: "application/pdf",
        data: pdf.base64,
      },
    });
  }
  parts.push({ text: params.prompt });

  const baseUrl = (params.baseUrl ?? "https://generativelanguage.googleapis.com")
    .replace(/\/+$/, "")
    .replace(/\/v1beta$/, "");
  const encodedModel = encodeURIComponent(params.modelId);
  const url = params.virtualTransport
    ? `${baseUrl}/v1beta/models/${encodedModel}:generateContent`
    : `${baseUrl}/v1beta/models/${encodedModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const headers: Record<string, string> = params.virtualTransport
    ? { "Content-Type": "application/json", "x-goog-api-key": apiKey }
    : { "Content-Type": "application/json" };

  const res = await (params.fetchFn ?? fetch)(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Gemini PDF request failed (${res.status} ${res.statusText})${body ? `: ${body.slice(0, 400)}` : ""}`,
    );
  }

  const json = (await res.json().catch(() => null)) as unknown;
  if (!isRecord(json)) {
    throw new Error("Gemini PDF response was not JSON.");
  }
  params.onUsage?.(geminiUsage(json.usageMetadata));

  const candidates = json.candidates as GeminiCandidate[] | undefined;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("Gemini PDF returned no candidates.");
  }

  const textParts = candidates[0].content?.parts?.filter((p) => typeof p.text === "string") ?? [];
  const text = textParts.map((p) => p.text!).join("");

  if (!text.trim()) {
    throw new Error("Gemini PDF returned no text.");
  }

  return text.trim();
}
