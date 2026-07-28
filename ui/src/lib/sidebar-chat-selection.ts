export function nextSidebarChatSelection({
  selectedKeys,
  selectionOrder,
  sessionKey,
  anchorKey,
  shiftKey,
  additive,
}: {
  selectedKeys: Set<string>;
  selectionOrder: string[];
  sessionKey: string;
  anchorKey: string | null;
  shiftKey: boolean;
  additive: boolean;
}): Set<string> {
  if (shiftKey && anchorKey) {
    const anchorIndex = selectionOrder.indexOf(anchorKey);
    const targetIndex = selectionOrder.indexOf(sessionKey);
    if (anchorIndex >= 0 && targetIndex >= 0) {
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const next = additive ? new Set(selectedKeys) : new Set<string>();
      for (const key of selectionOrder.slice(start, end + 1)) next.add(key);
      return next;
    }
  }

  const next = new Set(selectedKeys);
  if (next.has(sessionKey)) next.delete(sessionKey);
  else next.add(sessionKey);
  return next;
}
