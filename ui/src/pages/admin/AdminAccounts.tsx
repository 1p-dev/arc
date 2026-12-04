import SettingsSurface from "@/pages/Settings";
import { MemoryAccountsSection } from "@/components/memory-providers/MemoryAccountsSection";
import { ProviderStatusBar } from "@/components/settings/ProviderStatusBar";
import { ProvidersHeaderActions, ProvidersSection } from "@/components/settings/ProvidersSection";
import {
  ProviderAddButton,
  ProviderAddTriggerProvider,
  useAccountCount,
} from "@/components/settings/provider-add-trigger";

/**
 * The Accounts page title carries the count in brackets ("Accounts (17)") so
 * the list below needs no heading of its own. It sits inside
 * ProviderAddTriggerProvider, which is where ProvidersSection reports the
 * count, so the title and the list never disagree.
 */
function AccountsTitle() {
  const accountCount = useAccountCount();
  return <>{accountCount !== null ? `Accounts (${accountCount})` : "Accounts"}</>;
}

export default function AdminAccounts() {
  return (
    <ProviderAddTriggerProvider>
      <SettingsSurface
        tab="Providers"
        title={<AccountsTitle />}
        underDescription={<ProvidersHeaderActions />}
        actions={<ProviderAddButton />}
      >
        <div className="space-y-6">
          <ProviderStatusBar />
          {/* Provider connection + order live in the providers store (the
              ProvidersSection card order). The old auth-profile ordering
              section was removed -- provider/account order is set here now. */}
          <ProvidersSection />
          <MemoryAccountsSection />
        </div>
      </SettingsSurface>
    </ProviderAddTriggerProvider>
  );
}
