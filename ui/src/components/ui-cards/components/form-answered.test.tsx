/**
 * An answered form reads as its answers: each field its short label in the muted tone over the answer as plain text,
 * as the demo reads an answered form back (its review's facts), with no box, nothing to edit and no help line; a secret
 * reads "Saved to vault" behind a lock, as the answer bubble draws it; an empty answer says "Not given". A form that is only
 * read-only (a press on its way, another chat's card) keeps its controls, locked. Ported by hand from the form-keys
 * lane's d384ee2c0 onto today's fields, with the four it left out (Segmented, Slider, ConfirmField, VaultField).
 */
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import CheckBox from "./CheckBox";
import ChoicePicker from "./ChoicePicker";
import ConfirmField from "./ConfirmField";
import DateTimeInput from "./DateTimeInput";
import FormFlow from "./FormFlow";
import KeyValueField from "./KeyValueField";
import Segmented from "./Segmented";
import Slider from "./Slider";
import TextField from "./TextField";
import VaultField from "./VaultField";
import { host } from "./test-host";
import { topRules } from "./test-styles";

/** The fields recipe as it ships (runtime/assets/ui-cards/recipes/fields.json). */
const FORM = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/fields.json"), "utf8")) as {
  title: string;
  components: unknown[];
  finalActions: string[];
};

const submit = { event: { name: "submit" } };
const plans = [
  { label: "Pro", value: "pro" },
  { label: "Team", value: "team" },
  { label: "Enterprise", value: "ent" },
];

function Fields() {
  return (
    <div>
      <TextField {...host({ id: "name" })} label="Your name" value="Ada Lovelace" />
      <TextField {...host({ id: "notes" })} label="Notes" variant="longText" value={"First line\nSecond line"} />
      <TextField {...host({ id: "nick" })} label="Nickname" value="" />
      <ChoicePicker {...host({ id: "plan" })} label="Plan" displayStyle="chips" options={plans} value="team" />
      <ChoicePicker {...host({ id: "extras" })} label="Extras" variant="multipleSelection" options={plans} value={["pro", "ent"]} />
      <CheckBox {...host({ id: "terms" })} label="I agree to the terms" value={true} />
      <CheckBox {...host({ id: "news" })} label="Send me news" value={false} />
      <DateTimeInput {...host({ id: "when" })} label="When" enableDate value="2026-10-08" />
      <KeyValueField {...host({ id: "env" })} label="Settings" keys={["HOST", "PORT"]} value={{ HOST: "example.com", PORT: "" }} />
      <Segmented {...host({ id: "mode" })} label="Mode" options={[{ label: "Test", value: "test" }, { label: "Live", value: "live" }]} value="live" />
      <Slider {...host({ id: "seats" })} label="Seats" max={50} value={12} />
      <ConfirmField {...host({ id: "go" })} label="Go ahead?" confirmLabel="Yes, connect" value={true} />
      <VaultField {...host({ id: "key" })} label="Secret API key" vaultName="api_key" required />
      <VaultField {...host({ id: "hook" })} label="Webhook signing secret" vaultName="webhook_secret" />
    </div>
  );
}

const LABELS = ["Your name", "Notes", "Nickname", "Plan", "Extras", "I agree to the terms", "Send me news", "When", "Settings", "Mode", "Seats", "Go ahead?", "Secret API key", "Webhook signing secret"];

/** The field whose question is `label`, and the answer it reads back. */
const field = (label: string) => screen.getByText(label, { selector: ".uc-field-label" }).closest(".uc-field") as HTMLElement;
const answer = (label: string) => field(label).querySelector(".uc-field-answer") as HTMLElement;

describe("an answered form reads as its answers", () => {
  it("draws every field as the question and the answer as plain text, with no control left", () => {
    render(
      <FormFlow {...host({ id: "f", answered: "submit" })} action={submit}>
        <Fields />
      </FormFlow>,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(document.querySelector("input, textarea")).toBeNull();

    for (const label of LABELS) expect(field(label), label).toHaveAttribute("data-answered");
    expect(answer("Your name")).toHaveTextContent(/^Ada Lovelace$/);
    // Several lines keep their breaks.
    expect(answer("Notes").textContent).toBe("First line\nSecond line");
    expect(answer("Nickname")).toHaveTextContent(/^Not given$/);
    // A choice reads as the chosen labels, the others gone.
    expect(answer("Plan")).toHaveTextContent(/^Team$/);
    expect(answer("Extras")).toHaveTextContent(/^Pro, Enterprise$/);
    expect(answer("I agree to the terms")).toHaveTextContent(/^Yes$/);
    expect(answer("Send me news")).toHaveTextContent(/^No$/);
    // A date in words in the reader's locale, not the ISO value.
    expect(answer("When").textContent).not.toBe("2026-10-08");
    expect(answer("When").textContent).toMatch(/2026/);
    // Key and value pairs: the ones given, a line each.
    expect(answer("Settings").textContent).toBe("HOST: example.com");
    expect(answer("Mode")).toHaveTextContent(/^Live$/);
    expect(answer("Seats")).toHaveTextContent(/^12$/);
    expect(answer("Go ahead?")).toHaveTextContent(/^Yes, connect$/);
    // A secret reads only "Saved to vault" behind the lock, as the answer bubble draws it; a required one cannot have been sent empty.
    expect(answer("Secret API key")).toHaveTextContent(/^Saved to vault$/);
    expect(answer("Secret API key").querySelector(".uc-secret svg.uc-secret-lock")).toHaveAttribute("aria-hidden", "true");
    // An optional one the page knows nothing of was not given.
    expect(answer("Webhook signing secret")).toHaveTextContent(/^Not given$/);
    // Nothing to fill in or be told about: no help line, no checks block, no vault chrome.
    expect(document.querySelector(".uc-field-checks, .uc-field-desc, .uc-vault")).toBeNull();
  });

  it("keeps the controls, locked, while the form is only read-only", () => {
    render(
      <FormFlow {...host({ id: "f", readOnly: true, sending: "submit" })} action={submit}>
        <Fields />
      </FormFlow>,
    );
    expect(screen.getByRole("textbox", { name: "Your name" })).toBeDisabled();
    expect(document.querySelectorAll("[data-answered]")).toHaveLength(0);
  });

  it("brings the controls back with their values when the answer is withdrawn", () => {
    const { rerender } = render(
      <FormFlow {...host({ id: "f", answered: "submit" })} action={submit}>
        <TextField {...host({ id: "name" })} label="Your name" value="Ada" />
      </FormFlow>,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    rerender(
      <FormFlow {...host({ id: "f" })} action={submit}>
        <TextField {...host({ id: "name" })} label="Your name" value="Ada" />
      </FormFlow>,
    );
    expect(screen.getByRole("textbox", { name: "Your name" })).toHaveValue("Ada");
    expect(screen.getByRole("textbox", { name: "Your name" })).toBeEnabled();
  });

  it("leaves a field outside a form alone, answered card or not", () => {
    render(<TextField {...host({ id: "loose", readOnly: true, answered: "submit" })} label="Loose" value="kept" />);
    expect(screen.getByRole("textbox", { name: "Loose" })).toHaveValue("kept");
  });
});

/** The fields recipe as it ships, stored as `ui_show { recipe: "fields", data }` stores it. */
function formCard(state: CardRecord["state"]): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_formkeystwoanswered",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: FORM.title,
    spec: { root: "root", components: FORM.components } as unknown as CardSpec,
    data: { answers: { account: "Crumb & Kettle", mode: "test" } },
    finalActions: FORM.finalActions,
    wait: true,
    round: 1,
    revision: 1,
    state,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: state === "answered" ? "entry-1" : null,
  };
}

describe("the fields recipe, answered, through the real surface", () => {
  it("reads its step back as the answer was sent, the secrets the chat's row names reading secret", () => {
    render(<UiSurface card={formCard("answered")} onAction={vi.fn()} readOnly answered="submit" answeredSecrets={["webhook_secret"]} density="comfortable" live />);
    // Drawn answered, it opens on the step it was sent from, the keys; Done stands alone in the footer.
    expect(screen.getByText("Step 2 of 2 · Keys")).toBeInTheDocument();
    expect(document.querySelector("input")).toBeNull();
    expect(answer("Secret API key")).toHaveTextContent(/^Saved to vault$/);
    expect(answer("Webhook signing secret")).toHaveTextContent(/^Saved to vault$/);
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("reads back what this page sent: the secret typed and the optional one left empty", () => {
    const captureSecret = vi.fn(() => Promise.resolve());
    const onAction = vi.fn();
    const { rerender } = render(<UiSurface card={formCard("open")} onAction={onAction} captureSecret={captureSecret} readOnly={false} density="comfortable" live />); // secret-scan-ok: a spy
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(screen.getByLabelText(/Secret API key/, { selector: "input" }), { target: { value: "sk_test_123" } });
    fireEvent.input(screen.getByLabelText(/Secret API key/, { selector: "input" }), { target: { value: "sk_test_123" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(captureSecret).toHaveBeenCalledWith(expect.objectContaining({ name: "api_key", value: "sk_test_123" }));
    rerender(<UiSurface card={formCard("answered")} onAction={onAction} captureSecret={captureSecret} readOnly answered="submit" density="comfortable" live />); // secret-scan-ok: a spy
    expect(answer("Secret API key")).toHaveTextContent(/^Saved to vault$/);
    expect(answer("Secret API key").querySelector(".uc-secret-lock")).not.toBeNull();
    expect(answer("Webhook signing secret")).toHaveTextContent(/^Not given$/);
    // The secret itself is nowhere on the page.
    expect(document.body.textContent).not.toContain("sk_test_123");
    expect(within(document.body).queryByDisplayValue("sk_test_123")).toBeNull();
  });
});

// Operator, 2026-10-20: the answered "Sample Banking credentials" card read each field back under its whole label, help
// and all, in a column as wide as that label, so the value beside it was a few characters wide and a UUID broke after
// every hyphen.
describe("an answered field reads back under its short label, over its answer", () => {
  const APP_ID = "5e1f0a2b-0d3e-4c55-9a8e-1b2c3d4e5f60";
  const APP_LABEL = "Application ID (from the Sample Banking control panel)";
  const KEY_LABEL = "Private key: open the .pem file in a text editor and paste all of it, including the BEGIN and END lines";

  function SampleBanking() {
    return (
      <FormFlow {...host({ id: "f", answered: "submit" })} action={submit}>
        <TextField {...host({ id: "app" })} label={APP_LABEL} description="Under API applications, the long id beside the name." value={APP_ID} />
        <VaultField {...host({ id: "key" })} label={KEY_LABEL} vaultName="private_key" required />
      </FormFlow>
    );
  }

  it("names a field by its short label, never by the help an agent wrote into it or by its description", () => {
    render(<SampleBanking />);
    const labels = [...document.querySelectorAll(".uc-field[data-answered] > .uc-field-label")].map((label) => label.textContent);
    expect(labels).toEqual(["Application ID", "Private key"]);
    expect(document.body.textContent).not.toMatch(/control panel|BEGIN|text editor|Under API applications/);
  });

  it("stacks the label over the answer, so a UUID has the field's whole width and wraps only where a line must end", () => {
    render(<SampleBanking />);
    const app = field("Application ID");
    // The label, then the answer, each a box of its own: the answer one text, nothing inserted to break it.
    expect([...app.children].map((child) => child.className)).toEqual(["uc-field-label", "uc-field-answer"]);
    const value = answer("Application ID");
    expect(value.childNodes).toHaveLength(1);
    expect(value.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(value.textContent).toBe(APP_ID);
    // jsdom lays nothing out, so the layout is read from the rules: the field is the shared field's column, and no rule
    // about an answered field puts the label and the answer side by side again.
    const rules = topRules();
    const body = (selector: string) => rules.find((rule) => rule.selector === selector)?.body ?? "";
    expect(body(".ui-card .uc-field")).toMatch(/display:\s*flex;[\s\S]*flex-direction:\s*column/);
    const answeredRules = rules.filter((rule) => rule.selector.includes("data-answered"));
    expect(answeredRules.length).toBeGreaterThan(0);
    for (const rule of answeredRules) expect(rule.body, rule.selector).not.toMatch(/display:\s*(grid|contents|inline)|grid-template|flex-direction:\s*row|float/);
    // The answer wraps at its spaces and breaks a word only where it would overflow: never anywhere, never every hyphen.
    const wrap = body(".ui-card .uc-field-answer");
    expect(wrap).toMatch(/overflow-wrap:\s*break-word/);
    expect(wrap).not.toMatch(/anywhere|break-all|word-break|hyphens:\s*auto/);
  });

  it("draws a secret as the lock and the word, never a value", () => {
    render(<SampleBanking />);
    const key = answer("Private key");
    expect(key.querySelector(".uc-secret")?.textContent).toBe("Saved to vault");
    expect(key.querySelector(".uc-secret svg.uc-secret-lock")).toHaveAttribute("aria-hidden", "true");
    expect(document.querySelector("input")).toBeNull();
  });
});
