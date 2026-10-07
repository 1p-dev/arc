import { vi } from "vitest";

import type { HostProps } from "./props-b";

/** The host props a test hands a component: an id, a spy for `onAction`, and the comfortable live defaults. */
export function host(id: string, over: Partial<HostProps> = {}): HostProps & { onAction: ReturnType<typeof vi.fn> } {
  return { id, onAction: vi.fn(), readOnly: false, density: "comfortable", live: true, ...over } as HostProps & { onAction: ReturnType<typeof vi.fn> };
}
