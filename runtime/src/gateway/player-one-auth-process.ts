/**
 * The process's single Player One auth service, and a non-creating peek at it.
 *
 * The lazy singleton used to be a module-local in `server-runtime-state.ts`,
 * which meant the only way to reach the service was to import that module --
 * the whole HTTP/WS runtime graph -- so nothing else ever did. It lives here so
 * a read of "who is signed in on this device" costs one small import.
 *
 * `peekProcessPlayerOneAuthService` never constructs the service. Construction seeds
 * a user from the environment, and a read-only caller must not be the thing
 * that brings an auth service into existence: when the runtime has not started
 * one, the honest answer is "unknown", not a freshly seeded roster.
 */
import { createPlayerOneAuthService, type PlayerOneAuthService } from "./player-one-auth-service.js";

let processPlayerOneAuthService: Promise<PlayerOneAuthService> | undefined;
let resolvedPlayerOneAuthService: PlayerOneAuthService | undefined;

export function getProcessPlayerOneAuthService(): Promise<PlayerOneAuthService> {
  processPlayerOneAuthService ??= createPlayerOneAuthService().then((service) => {
    resolvedPlayerOneAuthService = service;
    return service;
  });
  return processPlayerOneAuthService;
}

/** The service if this process already built one, else undefined. Never constructs. */
export function peekProcessPlayerOneAuthService(): PlayerOneAuthService | undefined {
  return resolvedPlayerOneAuthService;
}

/** Test seam: forget the process service so a suite can install its own. */
export function setProcessPlayerOneAuthServiceForTest(service: PlayerOneAuthService | undefined): void {
  resolvedPlayerOneAuthService = service;
  processPlayerOneAuthService = service ? Promise.resolve(service) : undefined;
}
