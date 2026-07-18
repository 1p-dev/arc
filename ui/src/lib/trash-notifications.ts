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
  const visible = failures.slice(0, 4).map((failure) => `“${failure.title}”: ${failure.message}`);
  if (failures.length > visible.length) visible.push(`${failures.length - visible.length} more failed.`);
  return [completedDescription, ...visible].filter(Boolean).join(" ");
}

export function showPersistentTrashError(message: string, description?: string): void {
  toast.error(message, {
    ...(description ? { description } : {}),
    closeButton: true,
    duration: Infinity,
  });
}
