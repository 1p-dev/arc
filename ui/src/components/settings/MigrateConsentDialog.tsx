import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ProviderDataTermsConsent } from "@/components/setup/ProviderDataTermsConsent";
import { apiKeyDataTermsId } from "@/components/setup/provider-defs";
import { isProviderDataTermsConfirmed, setProviderDataTermsConfirmed } from "@/lib/provider-data-terms";
import { dataTermsCompany } from "@/lib/provider-display";

/**
 * Migrate puts a provider into use through the UI as surely as connecting it
 * does: the key in the environment goes into the store, where the operator now
 * manages it. So it asks the same data terms question first, as every connect
 * does (operator, 2026-09-24: "the data privacy notice we have - that should
 * be standard"), under the same id as the provider's API-key card, and the
 * Migrate button waits for the tick.
 */
export function MigrateConsentDialog({
  provider,
  providerName,
  fromProcessEnv,
  onCancel,
  onConfirm,
}: {
  /** The canonical provider whose environment key moves into the store. */
  provider: string;
  providerName: string;
  /** The key is baked into the container or system environment, not the config. */
  fromProcessEnv: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const termsId = apiKeyDataTermsId(provider);
  const [confirmed, setConfirmed] = useState(() => isProviderDataTermsConfirmed(termsId));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent className="sm:max-w-[520px]" data-migrate-consent={provider}>
        <DialogHeader>
          <DialogTitle>Migrate {providerName} to the secure store</DialogTitle>
          <DialogDescription>
            {fromProcessEnv
              ? "This key comes from a container or system environment variable. Migrate copies it into the secure store, with no restart; the variable stays as an inert fallback."
              : "This key lives in an environment variable. Migrate moves it into the secure store so it is managed here, with no restart."}
          </DialogDescription>
        </DialogHeader>
        <ProviderDataTermsConsent
          providerName={dataTermsCompany(provider, providerName)}
          kind="api_key"
          checked={confirmed}
          onChange={(checked) => {
            setConfirmed(checked);
            setProviderDataTermsConfirmed(termsId, checked);
          }}
        />
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={!confirmed}>
            Migrate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
