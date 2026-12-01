export type NotificationLevel = "urgent" | "normal" | "low";

export function normalizeNotificationLevel(value: string | undefined): NotificationLevel {
  switch (value?.trim().toLowerCase()) {
    case "urgent":
    case "critical":
      return "urgent";
    case "low":
    case "fyi":
      return "low";
    case "normal":
    case "quiet":
    default:
      return "normal";
  }
}

export function isUrgentNotificationLevel(value: string | undefined): boolean {
  return normalizeNotificationLevel(value) === "urgent";
}
