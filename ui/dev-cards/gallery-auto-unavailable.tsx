/**
 * Auto while no chat model is used automatically (`models.purposes` answers `auto.routable: false`): the chat picker's
 * Use bar shows Auto but will not take it, with one line saying why, and the Auto pick switch (Agent Models' Default
 * tab, an agent's Models tab, a routing rule) cannot be turned on, with its line saying why. The real components over
 * the shell gallery's fake gateway. Served by `vite` from `ui/` at `/dev-cards/gallery-auto-unavailable.html`;
 * `gallery-auto-unavailable.shoot.mjs` shoots it. `?theme=dark` for dark. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { ModelUseBar } from "../src/components/chat/model-picker/ModelUseBar";
import { AutoPickToggle } from "../src/components/settings/AutoPickToggle";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const gateway = createShellGateway({ chats: false });
const original = gateway.request.bind(gateway);
gateway.request = async (method: string, request: Record<string, unknown> = {}) => {
  if (method === "models.purposes") {
    const payload = {
      revision: 1,
      purposes: { judgement: { providers: [{ provider: "typesafe", usable: true, default: { id: "jev-1.13.0" } }] } },
      auto: { routable: false },
    };
    return { type: "res", id: method, ok: true, payload } satisfies ResponseFrame;
  }
  return original(method, request);
};

const noop = () => {};

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <div className="min-h-[100dvh] bg-background px-4 py-6 text-foreground">
        <div className="mx-auto flex max-w-[720px] flex-col gap-8">
          <section data-gallery-picker className="overflow-hidden rounded-2xl border border-input bg-popover">
            <p className="px-4 pt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Chat picker, a new chat
            </p>
            <ModelUseBar
              draft={{ kind: "routing" }}
              offerAuto
              autoUnavailable="Auto needs a model that is used automatically, and none is now."
              description="Your routing chooses the model. It has not answered yet."
              canUse={false}
              inUse
              onChoose={noop}
              onUse={noop}
            />
          </section>
          <section data-gallery-switch className="flex flex-col gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Agent Models, Default tab</p>
            <AutoPickToggle on={false} onChange={noop} />
          </section>
        </div>
      </div>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
