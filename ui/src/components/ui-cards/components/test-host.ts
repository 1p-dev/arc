/**
 * The host side of the S8 contract for tests: a live, editable surface with a
 * spy for `onAction`. Tests override what they need.
 */
import { vi } from "vitest";
import type { HostProps } from "./types";

export function host(over: Partial<HostProps> = {}): HostProps {
  return {
    id: "c1",
    onAction: vi.fn(),
    readOnly: false,
    density: "comfortable",
    live: true,
    ...over,
  };
}
