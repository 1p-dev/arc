/** Types for the shared session-reader contract checker. See check-shape.mjs. */

export type ShapeDescriptor = {
  /** `exact` forbids undeclared keys; `required` tolerates them. Defaults to `exact`. */
  mode?: "exact" | "required";
  required?: Record<string, string>;
  optional?: Record<string, string>;
  /** Allow the path to select nothing, for genuinely empty collections. */
  mayBeEmpty?: boolean;
};

/** A contract `shape`: path (`$.reports[].coveredRange`) to descriptor. */
export type Shape = Record<string, ShapeDescriptor>;

export function resolvePath(root: unknown, contractPath: string): unknown[];

export function jsonTypeOf(value: unknown): string;

/** Returns one human-readable string per violation; empty means the payload honours the contract. */
export function checkShape(payload: unknown, shape: Shape | Record<string, unknown>): string[];
