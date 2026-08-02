export type EntryNavigationLocator = {
  entryId: string;
  entryTs?: number;
};

export type EntryNavigationTarget =
  | ({ kind: "entry" } & EntryNavigationLocator)
  | {
      kind: "gone";
      reason: "legacy_message_index" | "invalid_timestamp";
      entryId?: string;
    };

export function parseEntryNavigationTarget(
  searchParams: URLSearchParams,
): EntryNavigationTarget | null {
  const entryId = searchParams.get("at")?.trim();
  if (!entryId) return null;

  const rawTimestamp = searchParams.get("att");
  if (rawTimestamp === null) return { kind: "entry", entryId };
  if (!/^\d+$/.test(rawTimestamp)) {
    return { kind: "gone", reason: "invalid_timestamp", entryId };
  }
  const entryTs = Number(rawTimestamp);
  if (!Number.isSafeInteger(entryTs) || entryTs < 0) {
    return { kind: "gone", reason: "invalid_timestamp", entryId };
  }
  return { kind: "entry", entryId, entryTs };
}

export function entryNavigationKey(target: EntryNavigationTarget | null): string {
  if (!target) return "";
  if (target.kind === "gone") {
    return `gone:${target.reason}:${target.entryId ?? ""}`;
  }
  return `entry:${target.entryId}:${target.entryTs ?? ""}`;
}

export function chatRoute(
  sessionKey: string,
  locator?: EntryNavigationLocator,
): string {
  const base = `/chat/${sessionKey.replaceAll(":", "/")}`;
  if (!locator) return base;
  const params = new URLSearchParams({ at: locator.entryId });
  if (locator.entryTs !== undefined) params.set("att", String(locator.entryTs));
  return `${base}?${params.toString()}`;
}
