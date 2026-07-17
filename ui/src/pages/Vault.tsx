import PageShell from "@/components/PageShell";
import { VaultSection } from "@/components/settings/VaultSection";

export default function Vault() {
  return (
    <PageShell maxWidth="wide" padding="p-4 sm:p-6">
      <VaultSection assistSurface="page" />
    </PageShell>
  );
}
