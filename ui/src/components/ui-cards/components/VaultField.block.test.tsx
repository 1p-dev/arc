/**
 * The long vault field (the canon's VaultField `variant: "longText"`, vault-block.tsx and secret-text.ts): a secret of
 * several lines taken by paste or from a chosen file, held out of the DOM, shown only as its summary, and handed to
 * the host's `captureSecret` byte for byte on the form's submit. A one-line password input drops the line breaks of
 * what is pasted into it, which ran a PEM key's BEGIN and END lines into its body (operator, 2026-10-20).
 *
 * Every key here is a throwaway generated for this run (`generateKeyPairSync`), never a stored secret.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, type ReactElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import FormFlow from "./FormFlow";
import { SECRET_TEXT_MAX_BYTES, describeSecretText, secretTextSummary } from "./secret-text";
import { host } from "./test-host-b";
import VaultField, { type VaultFieldProps } from "./VaultField";

let pkcs8 = "";
let pkcs1 = "";

beforeAll(() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  pkcs8 = String(pair.privateKey.export({ type: "pkcs8", format: "pem" }));
  pkcs1 = String(pair.privateKey.export({ type: "pkcs1", format: "pem" }));
});

const figures = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
/** The summary a text should read as, worked out here from the text itself. */
function summaryOf(text: string, type?: string): string {
  const lines = text.replace(/(\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/).length;
  const characters = [...text].length;
  return [type, `${figures.format(lines)} lines`, `${figures.format(characters)} characters`].filter(Boolean).join(" · ");
}

/** A certificate's shape with a random body: what a chain looks like to the field, and nothing anyone could use. */
function fakeCertificate(): string {
  const body = randomBytes(900).toString("base64").replace(/.{64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

/** Everything the rendered page could show or hand a developer panel: its markup, every attribute, every control's value. */
function exposed(): string {
  const parts = [document.body.innerHTML];
  for (const el of document.body.querySelectorAll("*")) {
    for (const attr of el.attributes) parts.push(attr.value);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) parts.push(el.value);
  }
  return parts.join("\n");
}

/** The text is nowhere on the page: not whole, not with its line breaks dropped, and not any line of its body. */
function expectNotOnPage(text: string) {
  const seen = exposed();
  expect(seen).not.toContain(text);
  expect(seen).not.toContain(text.replace(/\r?\n/g, ""));
  for (const line of text.split(/\r?\n/).filter((part) => part.length >= 16 && !part.startsWith("-----"))) expect(seen).not.toContain(line);
}

/** A paste as the browser delivers it: the clipboard's text and its files; returns false when the field cancelled it. */
function paste(target: Element, text: string, files: File[] = []) {
  return fireEvent.paste(target, { clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), files } });
}

function choose(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  return input;
}

/** The form a long vault field sits in; `capture` is the spy the host's captureSecret is. */
function Form({ capture, required, ...over }: { capture?: ReturnType<typeof vi.fn>; required?: boolean; vaultName?: string; readOnly?: boolean; description?: string }) {
  const h = host("f");
  const captureSecret = capture; // secret-scan-ok: the test's spy, not a value
  return (
    <FormFlow {...h} action={{ event: { name: "connect" } }} submitLabel="Connect">
      <VaultField {...host("key", { captureSecret, readOnly: over.readOnly })} vaultName={"vaultName" in over ? over.vaultName : "deploy-key"} label="Private key" variant="longText" kind="private-key" required={required} description={over.description} />
    </FormFlow>
  );
}

/** Draws the form and waits for the long field's own module, which VaultField loads the first time it draws one. */
async function show(ui: ReactElement) {
  const result = render(ui);
  await screen.findByRole("button", { name: "Choose file" });
  return result;
}

/** Pastes in the commit that draws the form, while the passive effects of that draw are still to run. */
function PasteAsDrawn({ text, children }: { text: string; children: ReactElement }) {
  useLayoutEffect(() => {
    paste(target(), text);
  }, [text]);
  return children;
}

const target = () => screen.getByLabelText("Private key") as HTMLTextAreaElement;
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Connect" }));
const summaryText = () => document.querySelector(".uc-vault-held-text")?.textContent;

describe("the long vault field takes a pasted secret", () => {
  it("hands a pasted PEM key to captureSecret byte for byte on submit, and never puts it on the page", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    const { rerender } = await show(<Form capture={capture} />);
    expect(target().tagName).toBe("TEXTAREA");
    expect(target().value).toBe("");

    expect(paste(target(), pkcs8)).toBe(false);
    expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY"));
    // The paste target gives way to the summary, which the field's label names.
    expect(document.querySelector("textarea")).toBeNull();
    expect(screen.getByRole("group", { name: "Private key" })).toContainElement(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: "Clear" })).toHaveFocus();
    expectNotOnPage(pkcs8);
    expect(capture).not.toHaveBeenCalled();

    // Drawn again with other props, it still shows only the summary.
    rerender(<Form capture={capture} description="The deploy key for the build server." />);
    expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY"));
    expectNotOnPage(pkcs8);

    submit();
    expect(capture).toHaveBeenCalledTimes(1);
    const sent = (capture.mock.calls[0] as unknown as [{ name: string; value: string }])[0];
    expect(sent.name).toBe("deploy-key");
    // Exactly the clipboard's text: its line breaks, its trailing one, nothing trimmed.
    expect(sent.value).toBe(pkcs8);
    expect(sent.value.endsWith("-----\n")).toBe(true);
    expect(sent.value.split("\n")).toHaveLength(pkcs8.split("\n").length);
    expect(await screen.findByRole("status")).toHaveTextContent("Stored in the vault");
    expectNotOnPage(pkcs8);
    submit();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("moves focus to Clear for a paste that arrives before the effects of the field's first draw have run", async () => {
    // Loads the field's module, so the next form draws the field in its first commit.
    const { unmount } = await show(<Form capture={vi.fn()} />);
    unmount();
    render(
      <PasteAsDrawn text={pkcs8}>
        <Form capture={vi.fn()} />
      </PasteAsDrawn>,
    );
    expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY"));
    expect(screen.getByRole("button", { name: "Clear" })).toHaveFocus();
    expectNotOnPage(pkcs8);
  });

  it("keeps CRLF endings, inner spaces and a JSON credential file's indentation as pasted", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    const json = `${JSON.stringify({ type: "service_account", project_id: "throwaway", private_key: pkcs8 }, null, 2)}\n`;
    const text = `${pkcs1.replace(/\n/g, "\r\n")}  \t\r\n${json}`;
    await show(<Form capture={capture} />);
    paste(target(), text);
    expect(summaryText()).toBe(summaryOf(text, "RSA PRIVATE KEY"));
    expectNotOnPage(pkcs1);
    submit();
    expect((capture.mock.calls[0] as unknown as [{ value: string }])[0].value).toBe(text);
  });

  it("Clear lets go of it: nothing is sent, and a required field holds the submit again", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} required />);
    paste(target(), pkcs8);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(summaryText()).toBeUndefined();
    expect(target()).toHaveFocus();
    expect(target().value).toBe("");
    submit();
    expect(capture).not.toHaveBeenCalled();
    expect(await screen.findByText("Required")).toBeInTheDocument();
  });

  it("refuses to be typed into: the keystroke never lands, and the field says how to fill it", async () => {
    await show(<Form capture={vi.fn()} />);
    const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "s", cancelable: true, bubbles: true });
    act(() => {
      target().dispatchEvent(typed);
    });
    expect(typed.defaultPrevented).toBe(true);
    expect(screen.getByText(/Typing is off here/)).toBeInTheDocument();
    fireEvent.change(target(), { target: { value: "slipped past" } });
    expect(target().value).toBe("");
  });
});

describe("the long vault field takes a chosen file", () => {
  it("reads the file with FileReader and hands its bytes on as they are, a byte-order mark and CRLF included", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} />);
    const text = `\uFEFF${pkcs8.replace(/\n/g, "\r\n")}`;
    const bytes = new TextEncoder().encode(text);
    const input = choose(new File([bytes], "deploy.pem", { type: "application/x-pem-file" }));
    // The element lets go of the file at once.
    expect(input.value).toBe("");
    await waitFor(() => expect(summaryText()).toBe(summaryOf(text, "PRIVATE KEY")));
    expectNotOnPage(pkcs8);
    submit();
    const value = (capture.mock.calls[0] as unknown as [{ value: string }])[0].value;
    expect([...new TextEncoder().encode(value)]).toEqual([...bytes]);
  });

  it("takes a file pasted from the clipboard the same way", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} />);
    const certificate = fakeCertificate();
    paste(target(), "deploy.pem", [new File([certificate], "deploy.pem")]);
    await waitFor(() => expect(summaryText()).toBe(summaryOf(certificate, "CERTIFICATE")));
    submit();
    expect((capture.mock.calls[0] as unknown as [{ value: string }])[0].value).toBe(certificate);
  });

  it("takes a file dropped on it", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} />);
    const zone = document.querySelector(".uc-vault-block") as HTMLElement;
    fireEvent.drop(zone, { dataTransfer: { files: [new File([pkcs8], "deploy.pem")], getData: () => "" } });
    await waitFor(() => expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY")));
    submit();
    expect((capture.mock.calls[0] as unknown as [{ value: string }])[0].value).toBe(pkcs8);
  });

  it("refuses a file over the cap on its size, before reading a byte of it", async () => {
    const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer");
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} />);
    choose(new File([new Uint8Array(SECRET_TEXT_MAX_BYTES + 1).fill(0x41)], "huge.pem"));
    expect(await screen.findByRole("alert")).toHaveTextContent("more than 256 KB");
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(summaryText()).toBeUndefined();
    submit();
    expect(capture).not.toHaveBeenCalled();
  });

  it("refuses a file that is not text: a binary key, bytes that are not UTF-8, a control character", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} />);
    for (const bytes of [Uint8Array.from([0x30, 0x82, 0x04, 0xa4, 0x02, 0x01, 0x00, 0xff, 0xfe]), new TextEncoder().encode("key\u0000body\n")]) {
      choose(new File([bytes], "key.der"));
      expect(await screen.findByRole("alert")).toHaveTextContent("That is not text");
      expect(summaryText()).toBeUndefined();
    }
    submit();
    expect(capture).not.toHaveBeenCalled();
  });

  // Security review of lane card-secret-block, notes 2 and 4 (2026-10-20).
  it("refuses a text with a lone surrogate, which UTF-8 would turn into U+FFFD on its way to the vault", async () => {
    await show(<Form capture={vi.fn()} />);
    paste(target(), `${pkcs8.slice(0, 40)}\uD800${pkcs8.slice(40)}`);
    expect(screen.getByRole("alert")).toHaveTextContent("That is not text");
    expect(summaryText()).toBeUndefined();
  });

  it("zeroes a chosen file's bytes once they are decoded", async () => {
    // The reader the field uses, kept so its result can be looked at after the field is done with it.
    const readers: FileReader[] = [];
    const original = FileReader.prototype.readAsArrayBuffer;
    const spy = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (this: FileReader, blob: Blob) {
      readers.push(this);
      original.call(this, blob);
    });
    await show(<Form capture={vi.fn()} />);
    choose(new File([pkcs8], "deploy.pem"));
    await waitFor(() => expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY")));
    spy.mockRestore();
    const bytes = new Uint8Array(readers[0].result as ArrayBuffer);
    expect(bytes.length).toBe(pkcs8.length);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it("says a pasted secret is still on the clipboard, and says nothing of the kind for a chosen file", async () => {
    await show(<Form capture={vi.fn()} />);
    paste(target(), pkcs8);
    expect(screen.getByText(/clipboard still holds it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText(/clipboard still holds it/)).toBeNull();
    choose(new File([pkcs8], "deploy.pem"));
    await waitFor(() => expect(summaryText()).toBe(summaryOf(pkcs8, "PRIVATE KEY")));
    expect(screen.queryByText(/clipboard still holds it/)).toBeNull();
  });

  it("refuses a pasted text over the cap, and an empty file", async () => {
    await show(<Form capture={vi.fn()} />);
    paste(target(), "A".repeat(SECRET_TEXT_MAX_BYTES + 1));
    expect(screen.getByRole("alert")).toHaveTextContent("more than 256 KB");
    choose(new File([], "empty.pem"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("holds nothing"));
    expect(summaryText()).toBeUndefined();
  });
});

describe("where the long vault field cannot reach the vault", () => {
  it("is drawn locked when the host gave it no vault name: no paste, no file, nothing captured", async () => {
    const capture = vi.fn(async () => ({ ok: true }));
    await show(<Form capture={capture} vaultName={undefined} />);
    expect(screen.getByText("Not connected to the vault yet.")).toBeInTheDocument();
    expect(target()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choose file" })).toBeDisabled();
    paste(target(), pkcs8);
    expect(summaryText()).toBeUndefined();
    submit();
    expect(capture).not.toHaveBeenCalled();
    expectNotOnPage(pkcs8);
  });

  it("is drawn locked on a read-only surface", async () => {
    await show(<Form capture={vi.fn()} readOnly />);
    expect(target()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choose file" })).toBeDisabled();
  });

  it("reads back as the lock and the marker once answered, as every secret does, and never as its summary", async () => {
    render(
      <FormFlow {...host("f", { answered: "connect" })} action={{ event: { name: "connect" } }}>
        <VaultField {...host("key")} vaultName="deploy-key" label="Private key" variant="longText" required />
      </FormFlow>,
    );
    const answer = document.querySelector(".uc-field-answer") as HTMLElement;
    expect(answer).toHaveTextContent(/^Saved to vault$/);
    expect(answer.querySelector(".uc-secret svg.uc-secret-lock")).not.toBeNull();
    expect(document.querySelector("textarea, .uc-vault-held")).toBeNull();
  });
});

// Coordinator ruling, 2026-10-20: the canon's vaultFieldTakesLongText draws a key, a certificate or a credential file
// long unless the card asks for one line.
describe("which vault fields are long", () => {
  const field = (props: Partial<VaultFieldProps>) =>
    render(
      <FormFlow {...host("f")} action={{ event: { name: "connect" } }}>
        <VaultField {...host("key", { captureSecret: vi.fn() })} vaultName="k" label="Secret" {...props} />
      </FormFlow>,
    );

  it("draws a key, a certificate or a credential file long without being asked, and keeps one line when asked", async () => {
    const long: Partial<VaultFieldProps>[] = [{ kind: "private-key" }, { kind: "certificate" }, { kind: "credential-bundle" }];
    for (const props of long) {
      const { unmount } = field(props);
      expect(await screen.findByRole("button", { name: "Choose file" }), JSON.stringify(props)).toBeInTheDocument();
      expect(document.querySelector("textarea")).not.toBeNull();
      expect(document.querySelector('input[type="password"]')).toBeNull();
      unmount();
    }
    const short: Partial<VaultFieldProps>[] = [{ kind: "private-key", variant: "shortText" }, { kind: "api-key" }, { persist: { name: "client", kind: "credential-bundle" } }, {}];
    for (const props of short) {
      const { unmount } = field(props);
      expect(document.querySelector('input[type="password"]'), JSON.stringify(props)).not.toBeNull();
      expect(document.querySelector("textarea, .uc-vault-block")).toBeNull();
      unmount();
    }
  });
});

describe("the summary of a secret", () => {
  it("names its lines and characters, and a PEM file's type, and nothing else of it", async () => {
    expect(describeSecretText(secretTextSummary(pkcs8))).toBe(summaryOf(pkcs8, "PRIVATE KEY"));
    const json = '{\n  "type": "service_account"\n}\n';
    expect(describeSecretText(secretTextSummary(json))).toBe("3 lines · 32 characters");
    expect(secretTextSummary("one\r\ntwo\rthree\nfour")).toEqual({ lines: 4, characters: 19 });
    expect(secretTextSummary("one line\n")).toEqual({ lines: 1, characters: 9 });
    expect(describeSecretText(secretTextSummary("x"))).toBe("1 line · 1 character");
    // A surrogate pair is one character.
    expect(secretTextSummary("🔑\n").characters).toBe(2);
    // Only an RFC 7468 type opening the text names one: capitals, digits and spaces, in a few short words.
    expect(secretTextSummary("\uFEFF\n-----BEGIN X509 CRL-----\nAAAA\n").pemType).toBe("X509 CRL");
    for (const text of ["-----BEGIN my secret word-----\n", "note\n-----BEGIN CERTIFICATE-----\n", `-----BEGIN ${"A".repeat(17)}-----\n`, "-----BEGIN A B C D E F G-----\n", "-----BEGIN CERTIFICATE-----AAAA\n"]) {
      expect(secretTextSummary(text).pemType, text).toBeUndefined();
    }
  });
});
