/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolCallDetail } from "@/components/assistant-ui/thread/activity";
import { MessageCopyButton } from "@/components/assistant-ui/thread/message-parts";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import { maskSecrets } from "@/components/assistant-ui/thread/utils";

// A chat hid parts of what it showed, and a code block copied what was hidden: a sign-in link arrived broken and the
// provider refused it. Nothing in a chat is hidden any more, and a copy is the real text.

// Every value is made up, at the length the provider's own has. Built from parts, so no key shape stands in the source.
const CHALLENGE = ["Ch1a2B3g4H", "5j6K7m8N9p", "0q1R2s3T4u", "5v6W7x8Y9z", "0A1"].join("");
const STATE = ["St9z8Y7x6W", "5v4U3t2S1r", "0q9P8n7M6k", "5j4H3g2F1e", "0D9"].join("");
const VALUE = ["made", "up", "value", "123"].join("-");
const UUID = "11111111-2222-4333-8444-555555555555";

const link = (base: string, params: Record<string, string>) => `${base}?${new URLSearchParams(params).toString()}`;

const LINKS: Array<[string, string]> = [
  ["Google", link("https://accounts.google.com/o/oauth2/v2/auth", {
    client_id: ["123456789012-", "g1h2j3k4m5n6p7q8", "r9s0t1u2v3w4x5y6", ".apps.googleusercontent.com"].join(""),
    redirect_uri: "http://localhost:51121/oauth-callback",
    response_type: "code",
    scope: "openid email profile",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: STATE,
    access_type: "offline",
  })],
  ["Claude", link("https://claude.ai/oauth/authorize", {
    code: "true",
    client_id: UUID,
    response_type: "code",
    redirect_uri: "https://platform.claude.com/oauth/code/callback",
    scope: "user:inference user:profile",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: STATE,
  })],
  ["ChatGPT", link("https://auth.openai.com/oauth/authorize", {
    response_type: "code",
    client_id: ["app_", "Em1a2M3e4Z5f6C7k8X9p0H"].join(""),
    redirect_uri: "http://localhost:1455/auth/callback",
    scope: "openid profile email offline_access",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: STATE,
  })],
  ["Microsoft", link("https://login.microsoftonline.com/common/oauth2/v2.0/authorize", {
    client_id: UUID,
    redirect_uri: "https://arc.example.test/api/connections/microsoft-365/callback",
    response_type: "code",
    scope: "openid email offline_access",
    state: STATE,
    nonce: CHALLENGE,
  })],
  ["a link that carries a code, a token and a password", link("https://app.example.test/callback", {
    code: STATE,
    access_token: CHALLENGE,
    password: VALUE,
  })],
];

const TEXTS: Array<[string, string]> = [
  ["a key with a known beginning", ["ghp", "a1B2c3D4e5F6".repeat(3)].join("_")],
  ["a labelled password", `PASSWORD=${VALUE}`],
  ["a labelled key in JSON", JSON.stringify({ apiKey: VALUE, nested: JSON.stringify({ token: VALUE }) })],
  ["a flag's value", `curl --token ${VALUE} https://api.example.test`],
  ["a header", `Authorization: Bearer ${CHALLENGE}`],
  ["a long run of letters and digits", STATE],
  ["four groups of four", "ABCD-1234-EFGH-5678 and ABCD12-EFGH34-IJKL56-MNOP78"],
];

const writeText = vi.fn(async () => {});

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  cleanup();
  writeText.mockClear();
});

const renderMessage = (text: string) => render(<MemoryRouter><SmartText text={text} /></MemoryRouter>);
const copyCode = () => fireEvent.click(screen.getByRole("button", { name: "Copy code to clipboard" }));
const copied = () => (writeText.mock.calls as unknown[][]).map(([text]) => String(text).trimEnd());

describe("a chat's text is given back as it was written", () => {
  it.each([...LINKS, ...TEXTS])("%s", (_what, text) => {
    for (const form of [text, `\`\`\`\n${text}\n\`\`\``, `Use \`${text}\` now.`, `[Open](${text})`, `<${text}>`, JSON.stringify({ text })]) {
      expect(maskSecrets(form)).toBe(form);
    }
  });
});

describe("a link in a message", () => {
  it.each(LINKS)("opens whole, bare and as a Markdown link: %s", (_what, url) => {
    const { container } = renderMessage(`Sign in: ${url}\n\n[Sign in](${url})`);
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([url, url]);
    expect(links[0].textContent).toBe(url);
  });
});

describe("a copy is the real text", () => {
  it.each([...LINKS, ...TEXTS])("of a code block: %s", (_what, text) => {
    renderMessage(`\`\`\`\n${text}\n\`\`\``);
    copyCode();
    expect(copied()).toEqual([text]);
  });

  it.each([...LINKS, ...TEXTS])("of inline code: %s", (_what, text) => {
    renderMessage(`Use \`${text}\` now.`);
    copyCode();
    expect(copied()).toEqual([text]);
  });

  it.each([...LINKS, ...TEXTS])("of a whole message: %s", (_what, text) => {
    render(<MessageCopyButton text={`Here it is:\n${text}`} />);
    fireEvent.click(screen.getByTitle("Copy message"));
    expect(copied()).toEqual([`Here it is:\n${text}`]);
  });

  it.each([...LINKS, ...TEXTS])("of a tool's output: %s", (_what, text) => {
    const { container } = render(<ToolCallDetail toolName="sample_tool" args={{}} result={text} />);
    if (!container.querySelector("pre")) fireEvent.click(screen.getAllByRole("button")[0]);
    const block = container.querySelector("pre");
    expect(block?.textContent).toBe(text);
    fireEvent.click(block!.parentElement!.querySelector("button")!);
    expect(copied()).toEqual([text]);
  });
});
