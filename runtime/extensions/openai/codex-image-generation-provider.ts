import { randomUUID } from "node:crypto";
import { curatedImageModelIdsForProvider } from "player-one/plugin-sdk/curated-models";
import type {
  GeneratedImageAsset,
  ImageGenerationProvider,
  ImageGenerationResult,
} from "player-one/plugin-sdk/image-generation";
import {
  deriveCodexAccountId,
  ensureAuthProfileStore,
  resolveApiKeyForProvider,
  resolveOutboundTransport,
} from "player-one/plugin-sdk/provider-auth";
import { openaiCodexDefaultModelRef } from "player-one/plugin-sdk/provider-models";

// Image generation on the ChatGPT subscription, not the paid Images API.
//
// A ChatGPT plan carries no API credits, so `openai` (api.openai.com/v1/images,
// api key) and this adapter are different money: this one spends the connected
// ChatGPT plan's Codex allowance via the same OAuth credential the chat provider
// already uses. Registering it under the `openai-codex` id is what makes the
// gateway see the ChatGPT provider itself as image-capable -- connect ChatGPT
// once and both chat and images light up, with no second credential.
//
// Transport: the ChatGPT backend's Responses surface with the hosted
// `image_generation` tool -- the same call the Codex CLI's native image_gen tool
// makes. The backend always serves it with its own image model regardless of which chat
// model hosts the turn. This is an internal, undocumented endpoint: OpenAI can
// change it, and the failure mode is a 4xx here rather than anywhere else in the
// gateway. Everything below was verified live against a Pro plan on 2026-08-13.
const CODEX_RESPONSES_BASE_URL = "https://chatgpt.com/backend-api/codex";
/**
 * The image model the backend serves this tool with: the catalogue's
 * openai-codex image row, read when asked (the catalogue can change while the
 * gateway runs).
 */
function codexImageModelId(): string {
  const id = curatedImageModelIdsForProvider("openai-codex")[0];
  if (!id) {
    throw new Error("The model catalogue has no OpenAI Codex image model");
  }
  return id;
}
const DEFAULT_OUTPUT_MIME = "image/png";

/**
 * The `model` field names the chat model that HOSTS the tool call, not the image
 * model -- the backend picks the image model itself. Track the codex default rather
 * than pinning an id that OpenAI can withdraw (an earlier Codex model already was).
 */
function resolveHostModel(): string {
  const ref = openaiCodexDefaultModelRef();
  if (!ref) {
    throw new Error("The model catalogue has no OpenAI Codex model to host image generation");
  }
  return ref.slice(ref.indexOf("/") + 1);
}

type CodexImageCall = {
  result?: string;
  revised_prompt?: string;
  size?: string;
  output_format?: string;
  action?: string;
};

type CodexStreamEvent = {
  type?: string;
  item?: { type?: string } & CodexImageCall;
  response?: { error?: { message?: string } | null; status?: string };
  error?: { message?: string } | null;
  message?: string;
};

function parseSseEvents(body: string): CodexStreamEvent[] {
  const events: CodexStreamEvent[] = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      continue;
    }
    try {
      events.push(JSON.parse(payload) as CodexStreamEvent);
    } catch {
      // Partial or non-JSON frame -- the completed item is what we need, and a
      // truncated frame is never it.
    }
  }
  return events;
}

function mimeTypeForFormat(format: string | undefined): string {
  switch (format?.toLowerCase()) {
    case "jpeg":
    case "jpg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    default:
      return DEFAULT_OUTPUT_MIME;
  }
}

function fileExtensionForFormat(format: string | undefined): string {
  switch (format?.toLowerCase()) {
    case "jpeg":
    case "jpg":
      return "jpg";
    case "webp":
      return "webp";
    default:
      return "png";
  }
}

function collectImages(events: CodexStreamEvent[]): GeneratedImageAsset[] {
  const images: GeneratedImageAsset[] = [];
  for (const event of events) {
    // The completed `image_generation_call` item carries the full base64 result.
    // The `partial_image` frames repeat the same bytes mid-render, so taking only
    // output_item.done avoids emitting an in-progress render as a second image.
    if (event.type !== "response.output_item.done") {
      continue;
    }
    const item = event.item;
    if (item?.type !== "image_generation_call" || typeof item.result !== "string") {
      continue;
    }
    const format = item.output_format;
    images.push({
      buffer: Buffer.from(item.result, "base64"),
      mimeType: mimeTypeForFormat(format),
      fileName: `image-${images.length + 1}.${fileExtensionForFormat(format)}`,
      ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {}),
      ...(item.size ? { metadata: { size: item.size } } : {}),
    });
  }
  return images;
}

function findStreamError(events: CodexStreamEvent[]): string | undefined {
  for (const event of events) {
    const message =
      event.response?.error?.message ??
      (event.type === "response.failed" ? event.error?.message : undefined) ??
      (event.type === "error" ? (event.error?.message ?? event.message) : undefined);
    if (message) {
      return message;
    }
  }
  return undefined;
}

export function buildOpenAICodexImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: "openai-codex",
    // The ChatGPT plan's sign-in, which the provider access seam never hands
    // out: this adapter reads the sign-in account itself, as chat does.
    auth: "sign-in",
    aliases: ["chatgpt"],
    label: "ChatGPT (subscription)",
    get defaultModel() {
      return codexImageModelId();
    },
    get models() {
      return [codexImageModelId()];
    },
    // Verified live, 2026-08-13. The hosted tool accepts `size` and `quality` in
    // its spec but IGNORES them -- two probes requesting 1024x1536/high both came
    // back 1254x1254/low -- so declaring geometry support here would advertise
    // overrides the backend silently drops. Reference-image edits DO work: the
    // completed item reports action "edit". One image per call.
    capabilities: {
      generate: {
        maxCount: 1,
        supportsSize: false,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      edit: {
        enabled: true,
        maxCount: 1,
        maxInputImages: 5,
        supportsSize: false,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      // The sign-in is chosen for making images: one the operator kept out of the kind is passed over while another
      // ChatGPT sign-in may serve it, and a model the list chose by itself never runs on a kept-out one (the pick
      // refuses); a model the call named may, and one the operator allowed may when the sign-in cannot bill.
      const auth = await resolveApiKeyForProvider({
        provider: "openai-codex",
        cfg: req.cfg,
        agentDir: req.agentDir,
        store: req.authStore,
        routableFor: "image-generation",
        use: req.onPurpose ? "on-purpose" : req.allowed ? "allowed" : "automatic",
      });
      if (!auth.apiKey) {
        throw new Error("ChatGPT (Codex) OAuth credential missing -- connect a ChatGPT account.");
      }
      const hostModel = resolveHostModel();
      const authStore =
        req.authStore ??
        (auth.profileId ? ensureAuthProfileStore(req.agentDir, { allowKeychainPrompt: false }) : undefined);
      const transport = resolveOutboundTransport(
        authStore,
        auth.profileId,
        // ChatGPT's /responses surface is always hosted by the Codex chat model
        // (never the image-only id `gpt-image-2`, which CLIProxyAPI rejects with
        // 503 on /v1/responses). Both direct and virtual modes send hostModel +
        // the hosted image_generation tool so text-to-image and edits share one wire.
        `openai-codex/${hostModel}`,
        "image-generation",
        {
          api: "openai-responses",
          clientToken: auth.apiKey, // secret-scan-ok: resolved runtime credential
          cfg: req.cfg,
        },
      );
      if (!transport.ok) {
        throw new Error(transport.message);
      }

      const isVirtual = transport.mode === "virtual";
      const accountId = isVirtual ? undefined : deriveCodexAccountId(auth.apiKey);
      if (!isVirtual && !accountId) {
        throw new Error("ChatGPT (Codex) credential carries no chatgpt_account_id claim -- reconnect the account.");
      }

      const content: Array<Record<string, string>> = [{ type: "input_text", text: req.prompt }];
      for (const image of req.inputImages ?? []) {
        content.push({
          type: "input_image",
          image_url: `data:${image.mimeType};base64,${image.buffer.toString("base64")}`,
        });
      }

      const controller = new AbortController();
      const timeoutMs = req.timeoutMs;
      const timeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;

      const requestId = randomUUID();
      const targetUrl = isVirtual
        ? `${transport.baseUrl.replace(/\/+$/, "")}/responses`
        : `${CODEX_RESPONSES_BASE_URL}/responses`;
      const requestHeaders: Record<string, string> = isVirtual
        ? {
            accept: "text/event-stream",
            "content-type": "application/json",
            "x-client-request-id": requestId,
            // Normalize transport.headers keys to lowercase so `Authorization`
            // from the virtual adapter never collides case-sensitively with our
            // lowercase `authorization` key (Node's Headers would merge both
            // into `Bearer <k>, Bearer <k>` and trigger 401 Invalid API key).
            ...Object.fromEntries(
              Object.entries(transport.headers).map(([name, value]) => [name.toLowerCase(), value]),
            ),
            authorization: `Bearer ${transport.token}`,
          }
        : {
            accept: "text/event-stream",
            authorization: `Bearer ${auth.apiKey}`,
            "chatgpt-account-id": accountId!,
            "content-type": "application/json",
            // The backend gates this surface on the Codex client identity.
            originator: "codex_cli_rs",
            "session-id": randomUUID(),
            "x-client-request-id": requestId,
          };
      const fetchFn = isVirtual ? transport.fetch : fetch;
      const outboundModel = isVirtual ? transport.wireModelId : hostModel;
      const response = await fetchFn(targetUrl, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          model: outboundModel,
          instructions: "",
          input: [{ type: "message", role: "user", content }],
          tools: [{ type: "image_generation", output_format: "png" }],
          tool_choice: "auto",
          parallel_tool_calls: false,
          prompt_cache_key: requestId,
          // Non-negotiable: the backend rejects stream:false outright with
          // 400 "Stream must be set to true".
          stream: true,
          store: false,
          reasoning: null,
        }),
        signal: controller.signal,
      }).finally(() => {
        clearTimeout(timeout);
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`ChatGPT image generation failed (${response.status}): ${text || response.statusText}`);
      }

      const events = parseSseEvents(await response.text());
      const images = collectImages(events);
      if (images.length === 0) {
        const streamError = findStreamError(events);
        throw new Error(
          streamError
            ? `ChatGPT image generation failed: ${streamError}`
            : // The model can answer in prose instead of calling the tool, usually
              // when the prompt trips content policy.
              "ChatGPT image generation returned no image (the model declined the request or produced only text).",
        );
      }

      return {
        images,
        model: codexImageModelId(),
      };
    },
  };
}
