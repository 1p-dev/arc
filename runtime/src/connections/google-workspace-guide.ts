import type { GoogleWorkspaceRequirements, GoogleWorkspaceService } from "./google-workspace-config.js";
import type { ConnectionSetupGuideStep } from "./types.js";

/**
 * Each service's API, as Google's enable link names it. These are the links
 * the `google-workspace` skill gives in the chat; the two must agree.
 */
const ENABLE_API: Record<GoogleWorkspaceService, { label: string; id: string }> = {
  admin: { label: "Admin SDK", id: "admin.googleapis.com" },
  calendar: { label: "Calendar", id: "calendar-json.googleapis.com" },
  docs: { label: "Docs", id: "docs.googleapis.com" },
  drive: { label: "Drive", id: "drive.googleapis.com" },
  gmail: { label: "Gmail", id: "gmail.googleapis.com" },
  sheets: { label: "Sheets", id: "sheets.googleapis.com" },
  slides: { label: "Slides", id: "slides.googleapis.com" },
  tasks: { label: "Tasks", id: "tasks.googleapis.com" },
  youtube: { label: "YouTube", id: "youtube.googleapis.com" },
};

const CONSOLE = "https://console.cloud.google.com";

export function googleEnableApiUrl(service: GoogleWorkspaceService): string {
  return `${CONSOLE}/apis/enableflow;apiid=${ENABLE_API[service].id}`;
}

/** Top-level names that are on no public list: a network's own, and the reserved ones. */
const PRIVATE_TLDS = new Set([
  "localhost",
  "local",
  "lan",
  "internal",
  "home",
  "test",
  "example",
  "invalid",
  "intranet",
  "corp",
  "private",
  "arpa",
]);

/**
 * Whether Google takes this as a web client's redirect address. Its rules: the host is plain
 * `localhost`, a loopback address, or a name that ends in a public top-level domain; any other
 * address, and a name under a network's own or a reserved one such as `.localhost`, is refused.
 * The address is https, except that plain `localhost` and a loopback address may also be http.
 */
export function googleTakesRedirect(callbackUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(host);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    return false;
  }
  if (loopback) {
    return true;
  }
  if (/^[\d.]+$/u.test(host) || host.startsWith("[")) {
    return false;
  }
  const labels = host.split(".");
  const tld = labels.at(-1) ?? "";
  return labels.length > 1 && /^[a-z]{2,}$/u.test(tld) && !PRIVATE_TLDS.has(tld);
}

/**
 * The Google Cloud steps for one set of choices, in the words of the person
 * doing them. They follow Google's Personal-mode quick setup and the skill's
 * walkthrough (`runtime/assets/skills/google-workspace/SKILL.md`): Personal
 * mode (never External), the exact callback in Authorized redirect URIs, the
 * JSON downloaded from the creation dialog, and the Personal mode project
 * checked when enabling APIs, because Google reopens the last project used.
 * A Personal mode key made before by the same account is reused with a new
 * secret: Google shows a secret only when it is made, and the JSON must be
 * downloaded after the address is saved, since a JSON that does not list this
 * instance's callback is refused.
 */
export function googleWorkspaceSetupGuide(requirements: GoogleWorkspaceRequirements): ConnectionSetupGuideStep[] {
  return [
    {
      title: "Set up Personal mode",
      body: "Open Personal mode setup signed in as the account being connected. Only the Google account that creates the app can authorise it. Keep the new project it offers, or choose an earlier Personal mode project.",
      links: [{ label: "Open Personal mode setup", url: `${CONSOLE}/auth/overview/personal` }],
      tip: "Personal mode works for a company Google account too; an admin may still have to allow Gmail and Drive access for it. For one app that several staff connect through, an administrator uses the Internal route instead.",
    },
    {
      title: "Create the key",
      body: "Under Application type, choose Web application. Under Authorized redirect URIs, not Authorized JavaScript origins, click Add URI and paste the address below. Tick Use this client for an AI-powered agent, since Arc is one; it grants nothing extra. Accept the terms of service and click Continue. In OAuth client created, click Download JSON. Google shows the secret only in this dialogue.",
      copy: { label: "Redirect address", value: requirements.callbackUrl },
      tip: googleTakesRedirect(requirements.callbackUrl)
        ? "Already made a Personal mode key for this account before? Open it in Google Cloud, add the address under Authorized redirect URIs and click Save. Then click Add secret and download the JSON beside the new secret: Google never shows an older secret again, and the JSON must include this address."
        : "Google will refuse this address: it takes only an https address whose name ends in a public domain, such as .com, or plain localhost on this computer. Give this installation an address like that, then come back and start again.",
    },
    {
      title: requirements.services.length === 1 ? "Turn on the API" : "Turn on the APIs",
      body: "Open each one, check your Personal mode project is selected in Google's project selector, and click Enable.",
      links: requirements.services.map((service) => ({
        label: `Enable ${ENABLE_API[service].label}`,
        url: googleEnableApiUrl(service),
      })),
    },
  ];
}
