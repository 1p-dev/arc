import fs from "node:fs/promises";
import { getResolvedLoggerSettings } from "../../logging.js";
import { previousLogPartPath } from "../../logging/log-file-parts.js";
import { resolveConfiguredLogFileCandidates } from "../../logging/recent-log-lines.js";
import { clamp } from "../../utils.js";
import { ErrorCodes, errorShape, formatValidationErrors, validateLogsTailParams } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const DEFAULT_LIMIT = 500;
const DEFAULT_MAX_BYTES = 250_000;
const MAX_LIMIT = 5000;
const MAX_BYTES = 1_000_000;

async function resolveLogFile(file: string): Promise<string> {
  const resolved = await resolveConfiguredLogFileCandidates(file);
  return resolved.configured?.file ?? resolved.candidates[0]?.file ?? file;
}

async function readRange(file: string, start: number, end: number): Promise<string> {
  if (end <= start) {
    return "";
  }
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    const readResult = await handle.read(buffer, 0, end - start, start);
    return buffer.toString("utf8", 0, readResult.bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * A tail whose cursor is past the end of the file, while the file's `.1` part
 * is at least that long, was reading the file before the logger moved it aside
 * at maxFileBytes. Hand back the rest of the part, then the new file from its
 * start, so the open tail misses nothing and the order holds. Returns null
 * when this is not that case or the two reads would exceed maxBytes; the
 * caller then resets as before.
 */
async function readAcrossRotation(params: {
  file: string;
  cursor: number;
  size: number;
  limit: number;
  maxBytes: number;
}) {
  const part = await fs.stat(previousLogPartPath(params.file)).catch(() => null);
  if (!part?.isFile() || params.cursor > part.size) {
    return null;
  }
  if (part.size - params.cursor + params.size > params.maxBytes) {
    return null;
  }
  const partFile = previousLogPartPath(params.file);
  const prefix = params.cursor > 0 ? await readRange(partFile, params.cursor - 1, params.cursor) : "\n";
  let partLines = (await readRange(partFile, params.cursor, part.size)).split("\n");
  if (prefix !== "\n") {
    partLines = partLines.slice(1);
  }
  let lines = [...partLines, ...(await readRange(params.file, 0, params.size)).split("\n")].filter(
    (line) => line !== "",
  );
  if (lines.length > params.limit) {
    lines = lines.slice(lines.length - params.limit);
  }
  return { cursor: params.size, size: params.size, lines, truncated: false, reset: false };
}

async function readLogSlice(params: { file: string; cursor?: number; limit: number; maxBytes: number }) {
  const stat = await fs.stat(params.file).catch(() => null);
  if (!stat) {
    return {
      cursor: 0,
      size: 0,
      lines: [] as string[],
      truncated: false,
      reset: false,
    };
  }

  const size = stat.size;
  const maxBytes = clamp(params.maxBytes, 1, MAX_BYTES);
  const limit = clamp(params.limit, 1, MAX_LIMIT);
  let cursor =
    typeof params.cursor === "number" && Number.isFinite(params.cursor)
      ? Math.max(0, Math.floor(params.cursor))
      : undefined;
  let reset = false;
  let truncated = false;
  let start = 0;

  if (cursor != null) {
    if (cursor > size) {
      const carried = await readAcrossRotation({ file: params.file, cursor, size, limit, maxBytes });
      if (carried) {
        return carried;
      }
      reset = true;
      start = Math.max(0, size - maxBytes);
      truncated = start > 0;
    } else {
      start = cursor;
      if (size - start > maxBytes) {
        reset = true;
        truncated = true;
        start = Math.max(0, size - maxBytes);
      }
    }
  } else {
    start = Math.max(0, size - maxBytes);
    truncated = start > 0;
  }

  if (size === 0 || size <= start) {
    return {
      cursor: size,
      size,
      lines: [] as string[],
      truncated,
      reset,
    };
  }

  const handle = await fs.open(params.file, "r");
  try {
    let prefix = "";
    if (start > 0) {
      const prefixBuf = Buffer.alloc(1);
      const prefixRead = await handle.read(prefixBuf, 0, 1, start - 1);
      prefix = prefixBuf.toString("utf8", 0, prefixRead.bytesRead);
    }

    const length = Math.max(0, size - start);
    const buffer = Buffer.alloc(length);
    const readResult = await handle.read(buffer, 0, length, start);
    const text = buffer.toString("utf8", 0, readResult.bytesRead);
    let lines = text.split("\n");
    if (start > 0 && prefix !== "\n") {
      lines = lines.slice(1);
    }
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines = lines.slice(0, -1);
    }
    if (lines.length > limit) {
      lines = lines.slice(lines.length - limit);
    }

    cursor = size;

    return {
      cursor,
      size,
      lines,
      truncated,
      reset,
    };
  } finally {
    await handle.close();
  }
}

export const logsHandlers: GatewayRequestHandlers = {
  "logs.tail": async ({ params, respond }) => {
    if (!validateLogsTailParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid logs.tail params: ${formatValidationErrors(validateLogsTailParams.errors)}`,
        ),
      );
      return;
    }

    const p = params as { cursor?: number; limit?: number; maxBytes?: number };
    const configuredFile = getResolvedLoggerSettings().file;
    try {
      const file = await resolveLogFile(configuredFile);
      const result = await readLogSlice({
        file,
        cursor: p.cursor,
        limit: p.limit ?? DEFAULT_LIMIT,
        maxBytes: p.maxBytes ?? DEFAULT_MAX_BYTES,
      });
      respond(true, { file, ...result }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, `log read failed: ${String(err)}`));
    }
  },
};
