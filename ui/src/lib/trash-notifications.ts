import { toast } from "sonner";

export type TrashOperationFailure = {
  title: string;
  message: string;
};

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

export function describeTrashFailures(
  failures: TrashOperationFailure[],
  completedDescription?: string,
): string {
  const affected = failures.slice(0, 2).map((failure) => {
    const title = failure.title.replace(/\s+/g, " ").trim();
    return `“${title.length > 48 ? `${title.slice(0, 47)}…` : title}”`;
  });
  const affectedDescription = failures.length > affected.length
    ? `${affected.join(", ")} and ${failures.length - affected.length} more were left in Trash.`
    : `${affected.join(failures.length === 2 ? " and " : "")} ${failures.length === 1 ? "was" : "were"} left in Trash.`;
  const firstMessage = failures[0]?.message.replace(/\s+/g, " ").trim() ?? "";
  const reason = firstMessage.startsWith("Linked child chats must be permanently deleted first")
    ? "Their linked child chats could not be cleared safely."
    : firstMessage.length > 160
      ? `${firstMessage.slice(0, 159)}…`
      : firstMessage;
  return [completedDescription, affectedDescription, reason].filter(Boolean).join(" ");
}

export function showPersistentTrashError(message: string, description?: string): void {
  toast.error(message, {
    ...(description ? { description } : {}),
    closeButton: true,
    duration: Infinity,
  });
}
