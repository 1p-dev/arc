import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Append `next` onto `prev`, dropping any item whose key already appears.
 * Used by endless-scroll lists that page by offset over a newest-first,
 * server-mutated list: between page fetches the ordering can shift (an
 * updatedAt bump, a new/deleted row), so the boundary item can come back a
 * second time. Deduping by a stable key keeps rows unique (and avoids React
 * duplicate-key collisions) without needing cursor pagination.
 */
export function appendUnique<T>(prev: T[], next: T[], keyOf: (item: T) => string): T[] {
  if (!next.length) return prev;
  const seen = new Set(prev.map(keyOf));
  const merged = prev.slice();
  for (const item of next) {
    const k = keyOf(item);
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(item);
  }
  return merged;
}
