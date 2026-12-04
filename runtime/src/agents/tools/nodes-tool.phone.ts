/**
 * What an agent may ask a Sidekick phone for (Sidekick Mobile phase 8): photos (the latest, or one the person
 * picks), a document the person picks, the location, and the calendar's upcoming events. Then: a new photo the
 * person takes, contacts matching a query that the person picks (name, phones and emails only), the open
 * reminders and a new one the person confirms (iPhone only), the clipboard's text once the person has seen it, and
 * places the person agrees to have watched, whose arrivals and departures come back as `place.event`.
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
// The clipboard's text goes into the tool result and so into the chat's transcript: a long paste is cut, not kept whole.
export const MAX_CLIPBOARD_CHARS = 8000;

/** The phone's clipboard answer with its text cut to MAX_CLIPBOARD_CHARS, saying so when it was. */
export function boundedClipboard(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") {
    return payload;
  }
  const text = (payload as { text?: unknown }).text;
  if (typeof text !== "string" || text.length <= MAX_CLIPBOARD_CHARS) {
    return payload;
  }
  return { ...payload, text: text.slice(0, MAX_CLIPBOARD_CHARS), truncated: true, totalChars: text.length };
}

/** The phone's actions, by the command each sends. */
export const PHONE_ACTION_COMMANDS = {
  photos_latest: "photos.latest",
  photos_pick: "photos.pick",
  documents_pick: "documents.pick",
  location_get: "location.get",
  calendar_events: "calendar.events",
  camera_take: "camera.take",
  contacts_pick: "contacts.pick",
  reminders_list: "reminders.list",
  // Not reminders.add: that is the unattended write a Mac node does, which stays on the dangerous list. On a
  // phone the agent proposes and the person adds it, so it is a verb of its own that no deny list already names.
  reminders_add: "reminders.propose",
  clipboard_read: "clipboard.read",
  place_watch: "place.watch",
  place_list: "place.list",
  place_unwatch: "place.unwatch",
} as const;

/** The longest contact query, reminder title, reminder notes and place name the phone is sent. */
export const PHONE_QUERY_MAX = 100;
export const PHONE_REMINDER_TITLE_MAX = 200;
export const PHONE_REMINDER_NOTES_MAX = 1000;
export const PHONE_PLACE_NAME_MAX = 80;
/** A watched place's radius, in metres: the phone keeps it inside these. */
export const PHONE_PLACE_RADIUS_MIN = 100;
export const PHONE_PLACE_RADIUS_MAX = 5000;
export const PHONE_PLACE_RADIUS_DEFAULT = 150;
export const PHONE_PLACE_ON = ["arrive", "leave", "both"] as const;

/** Who is asking and why, for the phone's prompt and its log. */
export function phoneRequester(params: {
  agentId?: string;
  config?: PlayerOneConfig;
  reason?: string;
  /** The chat that asked. A watched place's arrivals and departures come back into it (`place.event`). */
  sessionKey?: string;
}): {
  requestedBy: { agentId?: string; agentName?: string; sessionKey?: string };
  reason?: string;
} {
  const agentName = params.agentId ? resolveAgentName(params.config ?? {}, params.agentId).trim() : undefined;
  const reason = params.reason?.trim().slice(0, 300);
  const sessionKey = params.sessionKey?.trim();
  return {
    requestedBy: {
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(sessionKey ? { sessionKey } : {}),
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

/**
 * What `place.watch` sends: the place the agent proposes. The phone asks the person every time, and they may change
 * the name and the radius, so the answer (not this) is what is watched.
 */
export function phonePlaceWatchParams(params: Record<string, unknown>): Record<string, unknown> {
  const raw = params.placeName ?? params.name;
  const name = typeof raw === "string" ? raw.trim().slice(0, PHONE_PLACE_NAME_MAX) : "";
  if (!name) {
    throw new Error("placeName required: what the person calls the place, such as Home or the office");
  }
  const lat = finiteNumber(params.lat);
  const lon = finiteNumber(params.lon);
  if ((lat === undefined) !== (lon === undefined)) {
    throw new Error("give lat and lon together, or neither for the place the person is at now");
  }
  if (lat !== undefined && (lat < -90 || lat > 90)) {
    throw new Error("lat must be between -90 and 90");
  }
  if (lon !== undefined && (lon < -180 || lon > 180)) {
    throw new Error("lon must be between -180 and 180");
  }
  const radius = finiteNumber(params.radiusMeters);
  const on = typeof params.on === "string" ? params.on.trim().toLowerCase() : "";
  if (on && !(PHONE_PLACE_ON as readonly string[]).includes(on)) {
    throw new Error("on must be arrive, leave or both");
  }
  return {
    name,
    ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}),
    radiusMeters: Math.round(
      Math.min(PHONE_PLACE_RADIUS_MAX, Math.max(PHONE_PLACE_RADIUS_MIN, radius ?? PHONE_PLACE_RADIUS_DEFAULT)),
    ),
    on: on || "both",
  };
}

/** What `reminders.propose` sends: the reminder the person is asked to confirm. */
export function phoneReminderAddParams(params: Record<string, unknown>): Record<string, unknown> {
  const title = typeof params.title === "string" ? params.title.trim().slice(0, PHONE_REMINDER_TITLE_MAX) : "";
  if (!title) {
    throw new Error("title required: the reminder's words, which the person confirms on the phone");
  }
  const dueISO = typeof params.dueISO === "string" ? params.dueISO.trim() : "";
  if (dueISO && Number.isNaN(Date.parse(dueISO))) {
    throw new Error("dueISO must be an ISO 8601 time");
  }
  const notes = typeof params.notes === "string" ? params.notes.trim().slice(0, PHONE_REMINDER_NOTES_MAX) : "";
  return { title, ...(dueISO ? { dueISO } : {}), ...(notes ? { notes } : {}) };
}

/** What `contacts.pick` sends: the query the person sees, and how many they may pick. */
export function phoneContactsPickParams(params: Record<string, unknown>): Record<string, unknown> {
  const query = typeof params.query === "string" ? params.query.trim().slice(0, PHONE_QUERY_MAX) : "";
  if (!query) {
    throw new Error("query required: a name, a phone number or an email address to find");
  }
  const limit = finiteNumber(params.limit);
  return { query, ...(limit !== undefined ? { limit: Math.max(1, Math.min(10, Math.floor(limit))) } : {}) };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
