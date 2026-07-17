/**
 * Pure helpers used by the before_prompt_build hook to detect image-generation
 * intent in the latest user message and render the routing directive that
 * steers the LLM toward native image output (rather than ASCII / SVG / code
 * fallbacks). Kept dependency-free so the hook stays easy to reason about.
 */

export function getLatestUserText(messages: unknown[] | undefined): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (!msg || msg.role !== "user") continue;
    const content = msg.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((part) => {
        if (!part || typeof part !== "object") return "";
        const record = part as { type?: unknown; text?: unknown };
        return record.type === "text" && typeof record.text === "string" ? record.text : "";
      })
      .join(" ")
      .trim();
  }
  return "";
}

const SITE_CONTEXT_MARKER = /<!--\s*site-context:\s*\{[\s\S]*?\}\s*-->/i;

/** Whether the current user prompt carries the marker produced by Site Assist. */
export function hasSiteContextMarker(text: unknown): boolean {
  return typeof text === "string" && SITE_CONTEXT_MARKER.test(text);
}

export function isDirectImageRequest(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return false;
  if (/\bdraw up\b/.test(normalized)) return false;

  const directImageVerb =
    /\b(draw|sketch|paint|illustrate|render|generate|create|make|show)\b/.test(normalized);
  const imageNoun =
    /\b(image|picture|photo|photograph|portrait|illustration|drawing|logo|icon|wallpaper|poster|banner|cover|thumbnail|meme)\b/.test(normalized);

  if (directImageVerb && imageNoun) return true;
  if (/\b(draw|sketch|paint|illustrate|render)\b/.test(normalized)) return true;
  if (/\b(create|make|generate|show)\s+(?:me\s+|us\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|drawing|logo|icon|wallpaper|poster|banner|cover|thumbnail|meme)\b/.test(normalized)) {
    return true;
  }
  return false;
}

export function buildImageIntentDirective(userText: string): string {
  const quoted = JSON.stringify(userText);
  return [
    "## Image Request Routing",
    "",
    `The latest user request is an image request: ${quoted}.`,
    "",
    "Return an actual generated image for this request. Do not satisfy it with ASCII art, SVG, HTML/canvas artifacts, p5 sketches, code, or prose descriptions unless the user explicitly asks for those formats.",
    "",
    "Use native inline image output when the current model truly supports native image generation in this runtime. That includes `gpt-4o`, `gpt-4o-mini`, OpenAI GPT-5 / Codex / Responses-path image-capable models, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, and `gemini-3-pro-image`.",
    "",
    "For OpenAI GPT-5 family models, OpenAI Codex models, and other OpenAI Responses-path models in this stack, prefer the model's native image generation path first. Do not fall back to ASCII art, HTML/canvas artifacts, or algorithmic-art for plain requests like \"draw a dog\".",
    "",
    "Use `image_generate` only when the user explicitly needs provider selection, size/aspect ratio/resolution control, editing with reference images, multiple outputs, or when the current model does not support native image generation. When using `image_generate` for an OpenAI-backed image request, prefer `model: \"openai/gpt-image-1\"` unless the user asked for a different provider or model.",
    "",
    "Do not read or use `algorithmic-art` for plain requests like \"draw a dog\". Only use algorithmic/code-art skills when the user explicitly asks for generative art, code art, HTML art, SVG art, canvas sketches, or a programmable artifact.",
  ].join("\n");
}
