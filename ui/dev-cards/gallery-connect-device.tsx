/**
 * Gallery page rendering ConnectDevice cards for browser visual checks.
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "../src/index.css";
import { SIDEKICK_EXTENSION_ORIGINS } from "../src/lib/sidekick-frame";
import ConnectDevice from "../src/pages/ConnectDevice";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const view = params.get("view") === "signed-in" ? "signed-in" : "approve";
document.documentElement.classList.toggle("dark", theme === "dark");

const extensionId = SIDEKICK_EXTENSION_ORIGINS[0].replace("chrome-extension://", "");

function initialRoute(): string {
  if (view === "signed-in") {
    return "/connect-device?code=sample-code-123&state=sample-state-1234567890";
  }
  const query = new URLSearchParams({
    state: "sample-state-value-1234567890",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    redirect_uri: `https://${extensionId}.chromiumapp.org/`,
    device: "Chrome on Linux",
    platform: "browser",
  });
  return `/connect-device?${query.toString()}`;
}

function Page() {
  useEffect(() => {
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  return (
    <MemoryRouter initialEntries={[initialRoute()]}>
      <Routes>
        <Route path="/connect-device" element={<ConnectDevice />} />
      </Routes>
    </MemoryRouter>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
