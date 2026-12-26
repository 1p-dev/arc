/**
 * Allow's question for a Pay per use model that waits for its own yes, on a provider with twelve accounts.
 * `?accounts=0` is the question with no accounts to name, `1` covers one of the provider's accounts, `3` several and
 * `12` more than a phone shows at once. `?theme=dark` draws it dark. Sample names only.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { BillingConfirmDialog } from "../src/components/routing-list/BillingConfirmDialog";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const NAMES = ["Studio", "Travel", "Team", "Archive", "Workshop", "Garden", "Library", "Harbour", "Kitchen", "Gallery"];
const ACCOUNTS = [
  ...NAMES.map((name) => ({ customName: `${name} router` })),
  { account: { email: "sam@example.com" } },
  {},
].map((named, index) => ({
  id: `my-router:${index + 1}`,
  provider: "my-router",
  source: "profile",
  type: "api_key",
  ...named,
}));

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> =>
  method === "onboard.status"
    ? ({ type: "res", id: method, ok: true, payload: { providers: ACCOUNTS } } as ResponseFrame)
    : shellRequest(method, request ?? {})) as GatewayClient["request"];

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <BillingConfirmDialog
        open
        onOpenChange={() => undefined}
        biller="My router"
        phrase="pay_per_use"
        uses={[{ label: "Fixture Large for chat, by itself and as a fallback" }]}
        accounts={ACCOUNTS.slice(0, Number(params.get("accounts") ?? 3)).map(({ id }) => ({ id, label: "my-router (API key)" }))}
        confirmLabel="Allow for chat"
        onConfirm={() => undefined}
      />
    </GatewayContext.Provider>
  </StrictMode>,
);
