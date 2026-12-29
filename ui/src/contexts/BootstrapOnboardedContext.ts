import { createContext, useContext } from "react";

// Defaults to true so isolated surfaces and tests rendered outside BootstrapGate
// keep their normal behaviour; BootstrapGate provides false while a pre-onboarding
// bypass route (/admin/vault*, /admin/backups*) or an unconfirmed localStorage
// hint renders before first-run setup has finished.
export const BootstrapOnboardedContext = createContext(true);

export function useBootstrapOnboarded(): boolean {
  return useContext(BootstrapOnboardedContext);
}
