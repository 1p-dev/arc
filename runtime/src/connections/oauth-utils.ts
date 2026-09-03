const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1_024;

export function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function oauthCompletionHtml(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${htmlEscape(title)}</title>
    <style>body{font:16px system-ui,sans-serif;max-width:42rem;margin:12vh auto;padding:0 1.5rem;color:#18212b}main{border:1px solid #d9dee5;border-radius:12px;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{line-height:1.5;margin:0;color:#4b5563}</style>
  </head>
  <body>
    <main>
      <h1>${htmlEscape(title)}</h1>
      <p>${htmlEscape(body)}</p>
    </main>
  </body>
</html>`;
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("oauth_response_too_large");
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      total += result.value.byteLength;
      if (total > maxBytes) {
        throw new Error("oauth_response_too_large");
      }
      chunks.push(result.value);
    }
    const body = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return body.toString("utf8");
    } finally {
      body.fill(0);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    for (const chunk of chunks) {
      chunk.fill(0);
    }
  }
}

export async function fetchBoundedWithTimeout(
  fetchImplementation: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImplementation(url, { ...init, signal: controller.signal });
    return { response, text: await readBoundedResponseText(response) };
  } finally {
    clearTimeout(timeout);
  }
}
