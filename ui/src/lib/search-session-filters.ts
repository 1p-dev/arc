export type SessionFilterMetadata = {
  unread: boolean;
  isPinned: boolean;
};

export type SessionFilters = {
  unreadOnly: boolean;
  pinnedOnly: boolean;
};

export function matchesSessionFilters(
  metadata: SessionFilterMetadata | undefined,
  filters: SessionFilters,
): boolean {
  if (!filters.unreadOnly && !filters.pinnedOnly) return true;
  if (!metadata) return false;
  if (filters.unreadOnly && !metadata.unread) return false;
  if (filters.pinnedOnly && !metadata.isPinned) return false;
  return true;
}
