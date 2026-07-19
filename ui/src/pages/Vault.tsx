import PageShell from "@/components/PageShell";
import { VaultItemDetails } from "@/components/settings/VaultItemDetails";
import { VaultAccessActivity } from "@/components/settings/VaultAccessActivity";
import { VaultSection } from "@/components/settings/VaultSection";
import { useParams } from "react-router-dom";

export default function Vault() {
  const { itemId } = useParams<{ itemId?: string }>();
  return (
    <PageShell maxWidth="wide" padding="p-4 sm:p-6">
      <div className="space-y-4">
        <VaultAccessActivity itemId={itemId} />
        {itemId ? <VaultItemDetails itemId={itemId} /> : <VaultSection assistSurface="page" />}
      </div>
    </PageShell>
  );
}
