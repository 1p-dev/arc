/**
 * What an agent may ask a Sidekick phone for (Sidekick Mobile phase 8): photos (the latest, or one the person
 * picks), a document the person picks, the location, and the calendar's upcoming events.
 *
 * The phone decides. Each kind is off until the person allows it on the phone (Off, Ask every time, Allowed), and a
 * kind that is off comes back as `NOT_ALLOWED: not allowed on this phone ...`, which the agent passes on rather than
 * retries. So every request carries who asked and why (`requestedBy`, `reason`): the phone shows both when it asks
 * the person, and keeps them in its log of what each agent took. A request the person is asked about waits for them,
 * so it is given two minutes rather than the usual thirty seconds.
 */
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { cameraTempPath, parseCameraSnapPayload, writeCameraPayloadToFile } from "../../cli/nodes-camera.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { imageMimeFromFormat } from "../../media/mime.js";
import { resolveAgentName } from "../agent-name.js";
import type { ImageSanitizationLimits } from "../image-sanitization.js";
import { sanitizeToolResultImages } from "../tool-images.js";

/** How long the phone has to answer: long enough for the person to read the request and decide. */
export const PHONE_INVOKE_TIMEOUT_MS = 120_000;
/** The gateway call outlives the invoke it waits on. */
export const PHONE_GATEWAY_TIMEOUT_MS = PHONE_INVOKE_TIMEOUT_MS + 5_000;

/** The phone's actions, by the command each sends. */
export const PHONE_ACTION_COMMANDS = {
  photos_latest: "photos.latest",
  photos_pick: "photos.pick",
  documents_pick: "documents.pick",
  location_get: "location.get",
  calendar_events: "calendar.events",
} as const;

/** Who is asking and why, for the phone's prompt and its log. */
export function phoneRequester(params: { agentId?: string; config?: PlayerOneConfig; reason?: string }): {
  requestedBy: { agentId?: string; agentName?: string };
  reason?: string;
} {
  const agentName = params.agentId ? resolveAgentName(params.config ?? {}, params.agentId).trim() : undefined;
  const reason = params.reason?.trim().slice(0, 300);
  return {
    requestedBy: {
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(agentName ? { agentName } : {}),
    },
    ...(reason ? { reason } : {}),
  };
}

/** `{ photos: [...] }` from `photos.latest` or `photos.pick`, as files and (for a model that sees) images. */
export async function phonePhotosResult(params: {
  payload: unknown;
  label: string;
  remoteIp?: string;
  modelHasVision?: boolean;
  imageSanitization?: ImageSanitizationLimits;
}): Promise<AgentToolResult<unknown>> {
  const payload =
    params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
      ? (params.payload as Record<string, unknown>)
      : {};
  const photos = Array.isArray(payload.photos) ? payload.photos : [];
  if (photos.length === 0) {
    return await sanitizeToolResultImages({ content: [], details: [] }, params.label, params.imageSanitization);
  }
  const content: AgentToolResult<unknown>["content"] = [];
  const details: Array<Record<string, unknown>> = [];
  for (const [index, photoRaw] of photos.entries()) {
    const photo = parseCameraSnapPayload(photoRaw);
    const normalizedFormat = photo.format.toLowerCase();
    if (normalizedFormat !== "jpg" && normalizedFormat !== "jpeg" && normalizedFormat !== "png") {
      throw new Error(`unsupported photo format: ${photo.format}`);
    }
    const isJpeg = normalizedFormat === "jpg" || normalizedFormat === "jpeg";
    const filePath = cameraTempPath({ kind: "snap", ext: isJpeg ? "jpg" : "png", id: crypto.randomUUID() });
    await writeCameraPayloadToFile({
      filePath,
      payload: photo,
      expectedHost: params.remoteIp,
      invalidPayloadMessage: `invalid ${params.label} payload`,
    });
    // Same contract as camera_snap: the text report always lands, inline image data only when the model can see it.
    content.push({ type: "text", text: `MEDIA:${filePath}` });
    if (params.modelHasVision && photo.base64) {
      content.push({
        type: "image",
        data: photo.base64,
        mimeType: imageMimeFromFormat(photo.format) ?? (isJpeg ? "image/jpeg" : "image/png"),
      });
    }
    const createdAt =
      photoRaw && typeof photoRaw === "object" && !Array.isArray(photoRaw)
        ? (photoRaw as Record<string, unknown>).createdAt
        : undefined;
    details.push({
      index,
      path: filePath,
      width: photo.width,
      height: photo.height,
      ...(typeof createdAt === "string" ? { createdAt } : {}),
    });
  }
  const result: AgentToolResult<unknown> = {
    content,
    details: {
      photos: details,
      media: { mediaUrls: details.map((entry) => entry.path).filter((p): p is string => typeof p === "string") },
    },
  };
  return await sanitizeToolResultImages(result, params.label, params.imageSanitization);
}

/** A name that is safe as the last part of a path, keeping its extension. */
function safeFileName(raw: unknown): string {
  const base = typeof raw === "string" ? path.basename(raw.trim()) : "";
  const cleaned = base
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || "document";
}

/** `{ documents: [{ name, mimeType, size, base64 }] }` from `documents.pick`, as files on this machine. */
export async function phoneDocumentsResult(payload: unknown, tmpDir = os.tmpdir()): Promise<AgentToolResult<unknown>> {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  const documents = Array.isArray(record.documents) ? record.documents : [];
  const content: AgentToolResult<unknown>["content"] = [];
  const details: Array<Record<string, unknown>> = [];
  for (const raw of documents) {
    const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    if (typeof doc.base64 !== "string" || doc.base64.length === 0) {
      throw new Error("invalid documents.pick payload");
    }
    const name = safeFileName(doc.name);
    const dir = await fs.mkdtemp(path.join(tmpDir, "player-one-phone-"));
    const filePath = path.join(dir, name);
    const bytes = Buffer.from(doc.base64, "base64");
    await fs.writeFile(filePath, bytes);
    const mimeType = typeof doc.mimeType === "string" ? doc.mimeType : "application/octet-stream";
    content.push({ type: "text", text: `MEDIA:${filePath}` });
    content.push({
      type: "text",
      text: `${name} (${mimeType}, ${bytes.length} bytes) from the phone, saved at ${filePath}`,
    });
    details.push({ name, mimeType, size: bytes.length, path: filePath });
  }
  if (details.length === 0) {
    content.push({ type: "text", text: "The phone sent no file." });
  }
  return {
    content,
    details: { documents: details, media: { mediaUrls: details.map((entry) => entry.path as string) } },
  };
}
