export type VisualBrowserBackend = {
  mode: "local" | "docker";
  noVncPort: number;
  noVncPassword?: string;
  downloadDir: string;
  cdpDownloadDir: string;
  stop: () => Promise<void>;
};

const backendsByProfile = new Map<string, VisualBrowserBackend>();

export function getVisualBrowserBackend(profile: string): VisualBrowserBackend | null {
  return backendsByProfile.get(profile) ?? null;
}

export function hasVisualBrowserBackend(profile: string): boolean {
  return backendsByProfile.has(profile);
}

export function registerVisualBrowserBackend(profile: string, backend: VisualBrowserBackend): void {
  backendsByProfile.set(profile, backend);
}

export async function stopVisualBrowserBackend(profile: string): Promise<boolean> {
  const backend = backendsByProfile.get(profile);
  if (!backend) {
    return false;
  }
  await backend.stop();
  if (backendsByProfile.get(profile) === backend) {
    backendsByProfile.delete(profile);
  }
  return true;
}

export async function stopAllVisualBrowserBackends(): Promise<void> {
  const entries = [...backendsByProfile.entries()];
  backendsByProfile.clear();
  for (const [, backend] of entries) {
    await backend.stop().catch(() => {});
  }
}

export function resetVisualBrowserBackendsForTest(): void {
  backendsByProfile.clear();
}
