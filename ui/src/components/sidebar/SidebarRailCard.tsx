import { useContext } from "react";
import { useNavigate } from "react-router-dom";
import { AppRailTile } from "@/components/app-rail/AppRailTile";
import type { AppRailPresentation } from "@/components/app-rail/app-rail-types";
import { OperatorAvatarFace } from "@/components/OperatorAvatar";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { GatewayContext } from "@/gateway/store";
import { SidebarAccountSheet } from "./SidebarAccountSheet";

/**
 * The person at the foot of the app rail: who their contact card says they are, never Branding. A press opens the
 * account panel, where Admin is. A page picked there opens at once and leaves a hidden list hidden.
 */
export function SidebarRailCard({ presentation, onNavigate }: { presentation: AppRailPresentation; onNavigate: () => void }) {
  const gateway = useContext(GatewayContext);
  const operator = useOperatorIdentity();
  const navigate = useNavigate();
  const [firstName] = operator.displayName.trim().split(/\s+/);
  const name = firstName || operator.displayName;
  return (
    <SidebarAccountSheet
      drawer={presentation === "drawer"}
      userAvatar={<OperatorAvatarFace initialsClassName="text-[11px]" />}
      operatorName={operator.displayName}
      {...(operator.description ? { operatorDescription: operator.description } : {})}
      operatorCardPath={operator.cardPath}
      gateway={gateway}
      onOpen={(to) => {
        navigate(to);
        onNavigate();
      }}
      onNavigate={onNavigate}
    >
      <AppRailTile
        presentation={presentation}
        // Admin is reached only from here, and a name alone doesn't say so.
        title="Account and Admin"
        aria-label={`${name}, account and Admin`}
        entry={{
          name,
          current: false,
          here: false,
          look: {
            kind: "face",
            face: (
              <span className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-sidebar-primary leading-none text-sidebar-primary-foreground [corner-shape:round]">
                <OperatorAvatarFace initialsClassName="text-sm" />
              </span>
            ),
          },
        }}
      />
    </SidebarAccountSheet>
  );
}
