import type { CdpSendFn } from "./cdp.helpers.js";

export type VisualBrowserBackend = {
  mode: "local" | "docker";
  noVncPort: number;
  noVncPassword?: string;
  cdpUrl: string;
  downloadDir: string;
  stopping?: boolean;
  onAutomationAttached: (send: CdpSendFn) => Promise<void>;
  stop: () => Promise<void>;
};

const backendsByProfile = new Map<string, VisualBrowserBackend>();

function normalizeCdpUrl(value: string): string {
  return value.replace(/\/$/, "");
}

export function getVisualBrowserBackend(profile: string): VisualBrowserBackend | null {
  return backendsByProfile.get(profile) ?? null;
}

export function getVisualBrowserBackendForCdpUrl(cdpUrl: string): VisualBrowserBackend | null {
  const normalized = normalizeCdpUrl(cdpUrl);
  for (const backend of backendsByProfile.values()) {
    if (normalizeCdpUrl(backend.cdpUrl) === normalized) {
      return backend;
    }
  }
  return null;
}

export function hasVisualBrowserBackend(profile: string): boolean {
  return backendsByProfile.has(profile);
}

export function registerVisualBrowserBackend(profile: string, backend: VisualBrowserBackend): void {
  delete backend.stopping;
  backendsByProfile.set(profile, backend);
}

export async function stopVisualBrowserBackend(profile: string): Promise<boolean> {
  const backend = backendsByProfile.get(profile);
  if (!backend) {
    return false;
  }
  backend.stopping = true;
  try {
    await backend.stop();
  } catch (error) {
    delete backend.stopping;
    throw error;
  }
  if (backendsByProfile.get(profile) === backend) {
    backendsByProfile.delete(profile);
  }
  return true;
}

export async function stopAllVisualBrowserBackends(): Promise<void> {
  const entries = [...backendsByProfile.entries()];
  backendsByProfile.clear();
  for (const [, backend] of entries) {
    backend.stopping = true;
  }
  for (const [, backend] of entries) {
    await backend.stop().catch(() => {});
  }
}

export function resetVisualBrowserBackendsForTest(): void {
  backendsByProfile.clear();
}
