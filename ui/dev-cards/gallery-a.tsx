/**
 * The components-a gallery: every primitive in every state, outside the app's
 * entry graph. Served by `vite` from `ui/` at `/dev-cards/gallery-a.html`;
 * `?theme=dark` applies the app's theme class and `gallery-a.shoot.mjs` takes
 * the screenshots. Nothing here ships, and the page is one file by design.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import Badge from "../src/components/ui-cards/components/Badge";
import Button, { PlainButton } from "../src/components/ui-cards/components/Button";
import Card from "../src/components/ui-cards/components/Card";
import CheckBox from "../src/components/ui-cards/components/CheckBox";
import ChoicePicker from "../src/components/ui-cards/components/ChoicePicker";
import Column from "../src/components/ui-cards/components/Column";
import DateTimeInput from "../src/components/ui-cards/components/DateTimeInput";
import Disclosure from "../src/components/ui-cards/components/Disclosure";
import Divider from "../src/components/ui-cards/components/Divider";
import FactList from "../src/components/ui-cards/components/FactList";
import Grid from "../src/components/ui-cards/components/Grid";
import Icon from "../src/components/ui-cards/components/Icon";
import { ICON_NAMES } from "../src/components/ui-cards/components/icons";
import Link from "../src/components/ui-cards/components/Link";
import List from "../src/components/ui-cards/components/List";
import Row from "../src/components/ui-cards/components/Row";
import Segmented from "../src/components/ui-cards/components/Segmented";
import Slider from "../src/components/ui-cards/components/Slider";
import Tabs from "../src/components/ui-cards/components/Tabs";
import Text from "../src/components/ui-cards/components/Text";
import TextField from "../src/components/ui-cards/components/TextField";
import AnsweredTag from "../src/components/ui-cards/components/AnsweredTag";
import UiSurface from "../src/components/ui-cards/UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import type { ActionEvent, Density, HostProps, Tone } from "../src/components/ui-cards/components/types";

const TONES: Tone[] = ["neutral", "brand", "success", "warning", "danger", "info"];
const PLANS = [
  { label: "Starter", value: "starter", description: "1 website, daily backups" },
  { label: "Pro", value: "pro", description: "Up to 10 websites, staging" },
  { label: "Business", value: "business", description: "Unlimited, SSO" },
];
const CONTACT = [
  { label: "Email", value: "email" },
  { label: "Phone", value: "phone" },
  { label: "Post", value: "post" },
];

let counter = 0;
function useHost(over: Partial<HostProps> = {}): HostProps & { log: string[] } {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (event: ActionEvent) => setLog((lines) => [...lines, JSON.stringify(event)].slice(-4));
  const id = useMemo(() => `g${++counter}`, []);
  return { id, onAction, readOnly: false, density: "comfortable", live: true, ...over, log };
}

function Section({ name, note, children }: { name: string; note?: string; children: ReactNode }) {
  return (
    <section className="g-section" data-section={name}>
      <p className="g-label">
        {name}
        {note ? <small>{note}</small> : null}
      </p>
      <div className="ui-card">{children}</div>
    </section>
  );
}

function Shell({ host, children }: { host: HostProps; children: ReactNode }) {
  return (
    <Card {...host} id={`${host.id}-card`}>
      <Column {...host} id={`${host.id}-col`}>
        {children}
      </Column>
    </Card>
  );
}

function TextSection() {
  const host = useHost();
  return (
    <Section name="Text" note="variants, tones, Markdown with HTML off, maxLines">
      <Shell host={host}>
        <Text {...host} text="Cards agents put in the chat" variant="h1" />
        <Text {...host} text="Pick a hosting plan" variant="h2" />
        <Text {...host} text="Three nights in Munich" variant="h3" />
        <Text {...host} text="Heading four" variant="h4" />
        <Text {...host} text="Heading five" variant="h5" />
        <Text {...host} text="Most picked" variant="overline" />
        <Text {...host} text="Monthly, cancel any time. Prices include VAT." variant="caption" />
        <Text
          {...host}
          text={"Body with **bold**, *italic*, `code`, a [link](https://example.com), a refused [one](javascript:alert(1)) and <b>raw HTML</b> shown as text.\n\n- Lunchbox flapjacks\n- Two loaves, one price\n\n> The agent receives the account, the mode and two vault references."}
        />
        <Text {...host} text="A paragraph capped at two lines: the quick brown fox jumps over the lazy dog, again and again, until the line clamp cuts it short somewhere around here, which is the point of the exercise." maxLines={2} />
        <Row {...host}>
          {TONES.map((tone) => (
            <Text key={tone} {...host} text={tone} tone={tone} variant="h5" />
          ))}
        </Row>
      </Shell>
    </Section>
  );
}

function IconSection() {
  const host = useHost();
  return (
    <Section name="Icon" note="the 49 allowed names; a reserved or unknown name draws nothing">
      <Shell host={host}>
        <Row {...host}>
          {ICON_NAMES.map((name) => (
            <Icon key={name} {...host} name={name} accessibility={{ label: name }} />
          ))}
          <Icon {...host} name="lock" />
          <Icon {...host} name="marquee" />
        </Row>
        <Row {...host} align="center">
          <Icon {...host} name="star" size="sm" />
          <Text {...host} text="small, beside text" variant="caption" />
        </Row>
      </Shell>
    </Section>
  );
}

function LayoutSection() {
  const host = useHost();
  return (
    <Section name="Row, Column, List, Divider, Grid" note="justify and align, the hairline list, container-driven columns">
      <Shell host={host}>
        <Row {...host} justify="spaceBetween" align="center">
          <Text {...host} text="Row, space between" variant="h5" />
          <Badge {...host} label="Updated today" />
        </Row>
        <Row {...host} justify="stretch">
          <PlainButton label="Menu" icon="utensils" />
          <PlainButton label="Map" icon="map-pin" />
          <PlainButton label="Call" icon="phone" />
        </Row>
        <Divider {...host} />
        <List {...host}>
          <Row {...host} justify="spaceBetween">
            <Text {...host} text="Charred leeks, romesco" />
            <Text {...host} text="£7.50" />
          </Row>
          <Row {...host} justify="spaceBetween">
            <Text {...host} text="Crispy squid" />
            <Text {...host} text="£9" />
          </Row>
          <Row {...host} justify="spaceBetween">
            <Text {...host} text="Lamb shoulder" />
            <Text {...host} text="£24" />
          </Row>
        </List>
        <Divider {...host} />
        <List {...host} direction="horizontal">
          {["Tip", "Offer", "Behind the scenes", "Announcement", "Reminder"].map((item, index) => (
            <Badge key={item} {...host} label={item} tone={TONES[(index + 1) % TONES.length]} />
          ))}
        </List>
        <Divider {...host} />
        <Grid {...host} columns={3}>
          {["Lunchbox flapjacks", "Two loaves, one price", "Meet the early shift"].map((title, index) => (
            <Card key={title} {...host} id={`${host.id}-idea-${index}`}>
              <Column {...host}>
                <Badge {...host} label={["Tip", "Offer", "Behind the scenes"][index]} tone={(["success", "brand", "warning"] as Tone[])[index]} />
                <Text {...host} text={title} variant="h4" />
                <Text {...host} text="A five-ingredient bake for busy mornings." variant="caption" maxLines={2} />
              </Column>
            </Card>
          ))}
        </Grid>
        <Row {...host} align="center">
          <Text {...host} text="Vertical" variant="caption" />
          <Divider {...host} axis="vertical" />
          <Text {...host} text="divider" variant="caption" />
        </Row>
      </Shell>
    </Section>
  );
}

function ButtonSection() {
  const host = useHost();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const act = { event: { name: "approve", context: { week: "w40" } } };
  return (
    <Section name="Button" note="default, primary, borderless; tones; busy and done; read only; icon only; plain pills">
      <Shell host={host}>
        <Row {...host}>
          <Button {...host} label="Approve & Generate" icon="refresh-cw" iconEnd="arrow-right" variant="primary" action={act} busy={busy} done={done} />
          <Button {...host} label="Continue" iconEnd="arrow-right" action={act} />
          <Button {...host} label="Back" icon="chevron-left" variant="borderless" action={act} />
          <Button {...host} icon="share-2" variant="borderless" action={act} />
        </Row>
        <Row {...host}>
          {TONES.map((tone) => (
            <Button key={tone} {...host} label={tone} tone={tone} action={act} />
          ))}
        </Row>
        <Row {...host}>
          <Button {...host} label="Delete" tone="danger" variant="primary" icon="trash-2" action={act} />
          <Button {...host} label="Booked" tone="success" variant="primary" icon="check" action={act} />
          <Button {...host} label="Working" variant="primary" action={act} busy />
          <Button {...host} label="Done" variant="primary" action={act} done />
          <Button {...host} label="Read only" variant="primary" action={act} readOnly />
          <Button {...host} label="Needs a plan" action={act} checks={[{ ok: false, message: "Pick a plan first" }]} />
        </Row>
        <Row {...host}>
          <PlainButton label="Choose" variant="primary" size="sm" />
          <PlainButton label="Open" iconEnd="external-link" size="sm" />
          <PlainButton icon="x" size="sm" variant="borderless" />
          <PlainButton label="Plain" />
        </Row>
        <Row {...host} align="center">
          <PlainButton label={busy ? "Stop busy" : "Make busy"} size="sm" data-demo="busy" onClick={() => setBusy((value) => !value)} />
          <PlainButton label={done ? "Undo done" : "Mark done"} size="sm" data-demo="done" onClick={() => setDone((value) => !value)} />
          <Text {...host} text={host.log.length ? host.log.join(" ") : "Press a button: the action event lands here."} variant="caption" />
        </Row>
      </Shell>
    </Section>
  );
}

function FieldsSection() {
  const host = useHost();
  const locked = useHost({ readOnly: true });
  const compact = useHost({ density: "compact" });
  const [name, setName] = useState("Crumb & Kettle");
  const [notes, setNotes] = useState("");
  const [guests, setGuests] = useState("4");
  const [agree, setAgree] = useState(true);
  const [people, setPeople] = useState(4);
  const [day, setDay] = useState("2026-10-17");
  const [when, setWhen] = useState("2026-10-17T19:30");
  return (
    <Section name="TextField, CheckBox, Slider, DateTimeInput" note="labels, descriptions, required, checks, read only, compact">
      <Shell host={host}>
        <TextField {...host} label="Account name" value={name} onChange={setName} required description="As it appears on your invoices." />
        <TextField {...host} label="Notes for the kitchen" variant="longText" value={notes} onChange={setNotes} placeholder="Allergies, a birthday, a window seat" />
        <TextField {...host} label="Guests" variant="number" value={guests} onChange={setGuests} checks={[{ ok: Number(guests) <= 8, message: "Tables seat up to eight" }]} />
        <CheckBox {...host} label="Save permanently as stripe.api-key" value={agree} onChange={setAgree} description="You can revoke it from the vault." />
        <Slider {...host} label="People" min={1} max={12} value={people} onChange={setPeople} />
        <Row {...host}>
          <DateTimeInput {...host} label="Day" value={day} onChange={setDay} enableDate weight={1} />
          <DateTimeInput {...host} label="When" value={when} onChange={setWhen} enableDate enableTime weight={1} />
        </Row>
        <Divider {...host} />
        <Text {...host} text="Read only" variant="overline" />
        <TextField {...locked} label="Account name" value={name} />
        <CheckBox {...locked} label="Save permanently" value />
        <Slider {...locked} label="People" min={1} max={12} value={people} />
        <DateTimeInput {...locked} label="Day" value={day} enableDate />
        <Divider {...host} />
        <Text {...host} text="Compact" variant="overline" />
        <TextField {...compact} label="Account name" value={name} onChange={setName} />
      </Shell>
    </Section>
  );
}

function ChoiceSection() {
  const host = useHost();
  const locked = useHost({ readOnly: true });
  // One choice is seeded and answered as a string, several as a list (the user-prompt template's shapes).
  const [one, setOne] = useState<string | string[]>("pro");
  const [many, setMany] = useState<string | string[]>(["email"]);
  const [custom, setCustom] = useState<string | string[]>("");
  const [list, setList] = useState<string | string[]>("starter");
  const [ticks, setTicks] = useState<string | string[]>(["phone", "post"]);
  return (
    <Section name="ChoicePicker" note="chips and lists, one or several, max, allowCustom, filterable, read only">
      <Shell host={host}>
        <ChoicePicker {...host} label="Plan" options={PLANS} value={one} onChange={setOne} displayStyle="chips" required />
        <ChoicePicker {...host} label="How should we contact you?" description="Pick up to two." options={CONTACT} value={many} onChange={setMany} displayStyle="chips" variant="multipleSelection" max={2} />
        <ChoicePicker {...host} label="Anything else?" options={CONTACT} value={custom} onChange={setCustom} displayStyle="chips" allowCustom />
        <ChoicePicker {...host} label="Plan, as a list" options={PLANS} value={list} onChange={setList} />
        <ChoicePicker {...host} label="Contact, as ticks" options={CONTACT} value={ticks} onChange={setTicks} variant="multipleSelection" filterable />
        <Divider {...host} />
        <Text {...host} text="Read only" variant="overline" />
        <ChoicePicker {...locked} label="Plan" options={PLANS} value={one} displayStyle="chips" />
        <ChoicePicker {...locked} label="Contact" options={CONTACT} value={ticks} variant="multipleSelection" />
      </Shell>
    </Section>
  );
}

function BadgeLinkSection() {
  const host = useHost();
  return (
    <Section name="Badge, Link" note="tones, busy pulse, icons; https and mailto only">
      <Shell host={host}>
        <Row {...host}>
          {TONES.map((tone) => (
            <Badge key={tone} {...host} label={tone} tone={tone} />
          ))}
        </Row>
        <Row {...host}>
          <Badge {...host} label="Running" tone="info" busy />
          <Badge {...host} label="Generating" tone="warning" busy />
          <Badge {...host} label="In the vault" tone="success" icon="circle-check" />
          <Badge {...host} label="Recommended" tone="brand" icon="sparkles" />
          <Badge {...host} label="Missing" tone="danger" icon="triangle-alert" />
        </Row>
        <Row {...host}>
          <Link {...host} href="https://example.com/menu" label="Open site" />
          <Link {...host} href="mailto:hello@example.com" label="Email us" icon="mail" />
          <Link {...host} href="https://example.com" />
          <Link {...host} href="javascript:alert(1)" label="Refused, shown as text" />
        </Row>
      </Shell>
    </Section>
  );
}

function FactsSection() {
  const host = useHost();
  return (
    <Section name="FactList" note="one and two columns, icons, tones, booleans">
      <Shell host={host}>
        <FactList
          {...host}
          facts={[
            { label: "Account", value: "Crumb & Kettle" },
            { label: "Mode", value: "Test" },
            { label: "API key", value: "In the vault", tone: "success", icon: "circle-check" },
            { label: "Webhook secret", value: "Missing", tone: "warning", icon: "triangle-alert" },
          ]}
        />
        <Divider {...host} />
        <FactList
          {...host}
          columns={2}
          facts={[
            { label: "Bags", value: "1 cabin bag up to 8 kg" },
            { label: "Changes", value: false },
            { label: "Refunds", value: true },
            { label: "Seat", value: 12 },
            { label: "Price", value: "£142" },
            { label: "Stops", value: 0 },
          ]}
        />
      </Shell>
    </Section>
  );
}

function TabsDisclosureSection() {
  const host = useHost();
  return (
    <Section name="Tabs, Disclosure" note="panels arrive with the card; measured expand and collapse">
      <Shell host={host}>
        <Tabs {...host} tabs={[{ title: "This week" }, { title: "Next week" }, { title: "Week after" }]} accessibility={{ label: "Week" }}>
          <Column {...host}>
            <Text {...host} text="Week 1 · Sep 21 to 27" variant="overline" />
            <Text {...host} text="Back to school bakes" variant="h3" />
            <Text {...host} text="Three posts scheduled." variant="caption" />
          </Column>
          <Column {...host}>
            <Text {...host} text="Week 2 · Sep 28 to Oct 4" variant="overline" />
            <Text {...host} text="Autumn on the counter" variant="h3" />
            <Badge {...host} label="Generating" tone="warning" busy />
          </Column>
          <Column {...host}>
            <Text {...host} text="Not planned yet. The theme is picked on Monday." variant="caption" />
          </Column>
        </Tabs>
        <Divider {...host} />
        <Disclosure {...host} summary="Fare rules">
          <FactList
            {...host}
            facts={[
              { label: "Bags", value: "1 cabin bag up to 8 kg; checked bags from £28 each way" },
              { label: "Changes", value: "Not permitted" },
              { label: "Refunds", value: "Not permitted" },
            ]}
          />
        </Disclosure>
        <Disclosure {...host} summary="Open from the start" open>
          <Text {...host} text="This one starts open; its height is `auto` once settled." variant="caption" />
        </Disclosure>
      </Shell>
    </Section>
  );
}

/** The live card from mai on 2026-10-08 (src/components/ui-cards/tabs-form.test.tsx): a FormFlow holding a Tabs, a field per tab. */
const TABS_FORM_SPEC = {
  components: [
    { id: "root", component: "FormFlow", title: "A little about you", action: { event: { name: "submit" } }, children: ["tabs"] },
    { id: "tabs", component: "Tabs", tabs: [{ title: "1. Your name", child: "name" }, { title: "2. Favourite city", child: "city" }] },
    { id: "name", component: "TextField", label: "Your name", required: true, value: { path: "/name" } },
    { id: "city", component: "TextField", label: "Favourite city", required: true, value: { path: "/city" } },
  ],
} as unknown as CardSpec;

function tabsFormCard(uiId: string, state: CardRecord["state"], data: Record<string, unknown>): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:gallery",
    projectId: null,
    title: "A little about you",
    spec: TABS_FORM_SPEC,
    data,
    finalActions: ["submit"],
    wait: true,
    round: 1,
    revision: 1,
    state,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
  };
}

function TabsFormSection() {
  const host = useHost();
  const open = useMemo(() => tabsFormCard("ui_galleryatabsform0001", "open", { name: "", city: "" }), []);
  const answered = useMemo(() => tabsFormCard("ui_galleryatabsform0002", "answered", { name: "Frank", city: "Lisbon" }), []);
  return (
    <Section name="Form in tabs" note="the live card through the engine: open, then answered (read for reading, locked for input)">
      <div className="ui-card uc-frame" data-state="open" data-demo="tabs-form-open">
        <UiSurface card={open} onAction={host.onAction} readOnly={false} live />
      </div>
      <div className="ui-card uc-frame" data-state="answered" data-demo="tabs-form-answered">
        <UiSurface card={answered} onAction={() => {}} readOnly={false} answered="submit" live />
        <AnsweredTag {...host} id="answered" text="Answered" onAction={() => {}} />
      </div>
      {host.log.length ? <p className="g-log">{host.log.join("\n")}</p> : null}
    </Section>
  );
}

function TabsManySection() {
  const host = useHost();
  const locked = useHost({ readOnly: true });
  const steps = ["1. Your name", "2. Favourite city", "3. Dates", "4. Who is coming", "5. Rooms and beds", "6. Anything else we should know before we book"];
  return (
    <Section name="Tabs, many" note="sized to the titles, never wider than the card: the track scrolls with a fade; a read-only card still switches">
      <Shell host={host}>
        <Tabs {...host} tabs={steps.map((title) => ({ title }))} accessibility={{ label: "Steps" }}>
          {steps.map((title) => (
            <Text key={title} {...host} text={`The panel for ${title}.`} variant="caption" />
          ))}
        </Tabs>
        <Divider {...host} />
        <Tabs {...locked} tabs={[{ title: "This week" }, { title: "Next week" }]} accessibility={{ label: "Week, read only" }}>
          <TextField {...locked} id="g-locked-a" label="Theme" value="Back to school bakes" />
          <TextField {...locked} id="g-locked-b" label="Theme" value="Autumn on the counter" />
        </Tabs>
      </Shell>
    </Section>
  );
}

function SegmentedSection() {
  const host = useHost();
  const locked = useHost({ readOnly: true });
  const [mode, setMode] = useState("test");
  const [view, setView] = useState("fan");
  return (
    <Section name="Segmented" note="the thumb belongs to the track; one tab stop, arrows move">
      <Shell host={host}>
        <Segmented
          {...host}
          label="Mode"
          description="Start with Test; you can switch later."
          options={[
            { label: "Test", value: "test" },
            { label: "Live", value: "live" },
          ]}
          value={mode}
          onChange={setMode}
        />
        <Segmented
          {...host}
          options={[
            { label: "Fan", value: "fan" },
            { label: "Grid", value: "grid" },
            { label: "List", value: "list" },
          ]}
          value={view}
          onChange={setView}
          accessibility={{ label: "View" }}
        />
        <Segmented
          {...locked}
          label="Read only"
          options={[
            { label: "Auto", value: "auto" },
            { label: "Light", value: "light" },
            { label: "Dark", value: "dark" },
          ]}
          value="light"
        />
      </Shell>
    </Section>
  );
}

function ComposedSection() {
  const host = useHost();
  const [plan, setPlan] = useState<string | string[]>("");
  const [mode, setMode] = useState("test");
  const picked = Array.isArray(plan) ? plan[0] : plan;
  const chosen = PLANS.find((item) => item.value === picked);
  return (
    <Section name="Composed" note="a card as an agent would build it from these parts">
      <Card {...host}>
        <Column {...host}>
          <Row {...host} justify="spaceBetween" align="start">
            <Column {...host}>
              <Text {...host} text="Pick a hosting plan" variant="h3" />
              <Text {...host} text="Monthly, cancel any time." variant="caption" />
            </Column>
            <Badge {...host} label="Recommended: Pro" tone="brand" icon="sparkles" />
          </Row>
          <ChoicePicker {...host} label="Plan" options={PLANS} value={plan} onChange={setPlan} displayStyle="chips" required />
          <Segmented
            {...host}
            label="Mode"
            options={[
              { label: "Test", value: "test" },
              { label: "Live", value: "live" },
            ]}
            value={mode}
            onChange={setMode}
          />
          <Disclosure {...host} summary="What each plan includes">
            <FactList
              {...host}
              facts={PLANS.map((item) => ({ label: item.label, value: item.description }))}
            />
          </Disclosure>
          <Divider {...host} />
          <Row {...host} justify="spaceBetween" align="center">
            <Text {...host} text={chosen ? `Selected: ${chosen.label}` : "Choose a plan to continue"} variant="caption" />
            <Button {...host} label="Continue" iconEnd="arrow-right" variant="primary" action={{ event: { name: "continue", context: { plan: picked || null, mode } } }} checks={[{ ok: Boolean(picked), message: "Pick a plan first" }]} />
          </Row>
        </Column>
      </Card>
      {host.log.length ? <p className="g-log">{host.log.join("\n")}</p> : null}
    </Section>
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const [theme, setTheme] = useState(params.get("theme") === "dark" ? "dark" : "light");
  const [density, setDensity] = useState<Density>(params.get("density") === "compact" ? "compact" : "comfortable");
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    if (document.fonts?.ready) document.fonts.ready.then(ready, ready);
    else ready();
  }, []);
  const chrome: HostProps = { id: "chrome", onAction: () => {}, readOnly: false, density, live: true };
  return (
    <div className="g-wrap">
      <header className="g-top ui-card">
        <h1>Cards gallery A</h1>
        <Row {...chrome}>
          <Segmented
            {...chrome}
            id="chrome-theme"
            options={[
              { label: "Light", value: "light" },
              { label: "Dark", value: "dark" },
            ]}
            value={theme}
            onChange={setTheme}
            accessibility={{ label: "Theme" }}
          />
          <Segmented
            {...chrome}
            id="chrome-density"
            options={[
              { label: "Comfortable", value: "comfortable" },
              { label: "Compact", value: "compact" },
            ]}
            value={density}
            onChange={(value) => setDensity(value as Density)}
            accessibility={{ label: "Density" }}
          />
        </Row>
      </header>
      <TextSection />
      <IconSection />
      <LayoutSection />
      <ButtonSection />
      <FieldsSection />
      <ChoiceSection />
      <BadgeLinkSection />
      <FactsSection />
      <TabsDisclosureSection />
      <TabsFormSection />
      <TabsManySection />
      <SegmentedSection />
      <ComposedSection />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
