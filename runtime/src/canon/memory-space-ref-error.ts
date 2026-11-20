/**
 * Why a string is not a memory space ref, as a value (code-shape: expected
 * failures are values). The code is what a caller branches on; the message is
 * a short sentence a caller may pass on as it is.
 */

export type MemorySpaceRefErrorCode =
  | "too_long"
  | "not_a_ref"
  | "bad_server"
  | "bad_space_id"
  | "bad_path"
  | "bad_lines";

export type MemorySpaceRefError = { code: MemorySpaceRefErrorCode; message: string };

export type MemorySpaceRefResult<T> = { ok: true; value: T } | { ok: false; error: MemorySpaceRefError };

export function refRefused(code: MemorySpaceRefErrorCode, message: string): { ok: false; error: MemorySpaceRefError } {
  return { ok: false, error: { code, message } };
}
