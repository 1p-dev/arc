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

export function notificationLevelLabel(value: string | undefined): "Urgent" | "Normal" | "Low" {
  switch (normalizeNotificationLevel(value)) {
    case "urgent":
      return "Urgent";
    case "low":
      return "Low";
    case "normal":
    default:
      return "Normal";
  }
}
