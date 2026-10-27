import { base64ToBytes } from "@/lib/file-mime";
import { checkZipBudget } from "./fflate-bounded";

/**
 * The largest model the preview reads. The browser holds the file, the parsed model and the GPU buffers at once, so a
 * bigger one is offered as a download instead of taking the tab down.
 */
export const MAX_MODEL_BYTES = 200 * 1024 * 1024;

export type ModelFileFault = "too-large" | "unpacks-too-large" | "unreadable-archive" | "fetch-failed";

export type ModelFileResult = { ok: true; file: File } | { ok: false; fault: ModelFileFault };

/** Formats that are always a zip: their loaders unzip whatever the first bytes say. */
const ZIP_FORMATS = /\.(3mf|fcstd)$/i;

/**
 * A zip-based model judged by what it says it unpacks to, before the viewer is handed it, so the person reads why
 * (fflate-bounded.ts holds the loaders to the same budget while they unpack). 3MF and FreeCAD are zips whatever they
 * start with; anything else starting "PK" is one too (compressed AMF), as the AMF loader reads it.
 */
export function checkZipExpansion(bytes: Uint8Array, fileName: string): ModelFileFault | null {
  const zipped = ZIP_FORMATS.test(fileName) || (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b);
  return zipped ? checkZipBudget(bytes) : null;
}

/** The body of a response, stopping as soon as it passes `limit` rather than after reading it all. */
async function readCapped(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!response.body) {
    const whole = new Uint8Array(await response.arrayBuffer());
    return whole.length > limit ? null : whole;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export interface ModelFileSource {
  /** The file's signed URL, read when given. */
  directUrl?: string;
  directUrlToken?: string;
  /** The file as base64, when it came with no URL. */
  content: string;
  /** The name the viewer picks its importer by: the extension is the format. */
  fileName: string;
}

/** The model as a File the viewer can import, or why it will not be shown. */
export async function readModelFile(
  source: ModelFileSource,
  deps: { fetch: typeof fetch; signal?: AbortSignal } = { fetch },
): Promise<ModelFileResult> {
  let bytes: Uint8Array<ArrayBuffer> | null;
  if (source.directUrl) {
    const headers: HeadersInit = source.directUrlToken ? { Authorization: `Bearer ${source.directUrlToken}` } : {};
    // Called bare: a browser's fetch refuses to run as a method of any object but the window.
    const fetchFile = deps.fetch;
    const response = await fetchFile(source.directUrl, { headers, signal: deps.signal });
    if (!response.ok) return { ok: false, fault: "fetch-failed" };
    bytes = await readCapped(response, MAX_MODEL_BYTES);
  } else {
    const base64 = source.content.startsWith("data:") ? source.content.slice(source.content.indexOf(",") + 1) : source.content;
    // Base64 is four characters for every three bytes: judge the size before decoding it.
    bytes = (base64.length / 4) * 3 > MAX_MODEL_BYTES + 3 ? null : base64ToBytes(base64);
    if (bytes && bytes.length > MAX_MODEL_BYTES) bytes = null;
  }
  if (!bytes) return { ok: false, fault: "too-large" };
  const zipFault = checkZipExpansion(bytes, source.fileName);
  if (zipFault) return { ok: false, fault: zipFault };
  return { ok: true, file: new File([bytes], source.fileName) };
}
