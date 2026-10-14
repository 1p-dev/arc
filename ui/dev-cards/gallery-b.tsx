/*
 * The components-b gallery: every component in every state, served by vite from
 * this worktree (`VITE_NO_HTTPS=1 npx vite --port <p>` in ui/, then
 * /dev-cards/gallery-b.html?theme=dark|light&reduce=1). Outside the app's
 * entry graph; nothing imports it. The cards wear the app's index.css and the
 * card stylesheets, as they do in the chat; `?theme` sets the app's theme class.
 */
import { type ReactNode, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "framer-motion";

import "../src/index.css";
import "../src/components/ui-cards/styles";

import AnsweredTag, { Slot } from "@/components/ui-cards/components/AnsweredTag";
import AudioPlayer from "@/components/ui-cards/components/AudioPlayer";
import CardStack from "@/components/ui-cards/components/CardStack";
import ChoiceCards from "@/components/ui-cards/components/ChoiceCards";
import ConfirmField from "@/components/ui-cards/components/ConfirmField";
import FormFlow from "@/components/ui-cards/components/FormFlow";
import Image from "@/components/ui-cards/components/Image";
import KeyValueField from "@/components/ui-cards/components/KeyValueField";
import type { ActionEvent, HostProps } from "@/components/ui-cards/components/props-b";
import SortableList from "@/components/ui-cards/components/SortableList";
import Stepper from "@/components/ui-cards/components/Stepper";
import VaultField from "@/components/ui-cards/components/VaultField";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") ?? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
document.documentElement.classList.add(theme === "dark" ? "dark" : "light");
const reduce = params.get("reduce") === "1";

const log: ActionEvent[] = [];
function host(id: string, over: Partial<HostProps> = {}): HostProps {
  return {
    id,
    onAction: (e) => {
      log.push(e);
      console.info("[gallery-b] action", id, JSON.stringify(e));
    },
    readOnly: false,
    density: "comfortable",
    live: true,
    ...over,
  };
}

function Turn({ id, label, slug, agent, children }: { id: string; label: string; slug: string; agent?: string; children: ReactNode }) {
  return (
    <section className="turn" id={id} aria-labelledby={`${id}-l`}>
      <div className="section-label" id={`${id}-l`}>
        {label} <code>{slug}</code>
      </div>
      {agent ? <p className="agent-line">{agent}</p> : null}
      {children}
    </section>
  );
}

function Card({ title, sub, children, right }: { title: string; sub?: string; children: ReactNode; right?: ReactNode }) {
  return (
    <div className="ui-card g-card">
      <div className="card-head">
        <div>
          <p className="card-title">{title}</p>
          {sub ? <p className="card-sub">{sub}</p> : null}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

const PLANS = [
  { value: "starter", title: "Starter", price: "£5 a month", description: "1 website, daily backups, email support.", meta: "For one site" },
  { value: "pro", title: "Pro", price: "£15 a month", description: "Up to 10 websites, staging, priority support.", meta: "Most picked", badge: "Recommended", tone: "info" as const },
  { value: "business", title: "Business", price: "£40 a month", description: "Unlimited websites, SSO, 99.9% uptime.", meta: "For teams" },
];
const HOTELS = [
  { value: "h1", title: "The Lindenhof", description: "Altstadt · 0.3 mi from Marienplatz", price: "£612 total", meta: "4.6 · Free cancellation", image: "/og-image-player-one.png", alt: "Room at the Lindenhof", badge: "Free cancellation", tone: "success" as const },
  { value: "h2", title: "Hotel Isarblick", description: "Au-Haidhausen · riverside", price: "£489 total", meta: "4.4 · Breakfast included", image: "/og-image.png", alt: "Room at Hotel Isarblick", badge: "Breakfast", tone: "info" as const },
];
const MANY = Array.from({ length: 12 }, (_, i) => ({ value: `t${i}`, title: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"][i] + ` ${8 + i}:00`, icon: i % 3 === 0 ? "clock" : undefined }));

/** The tag the chat frame draws in a locked card's head (chat/UiCardEntry.tsx); the gallery's card draws it in the same place. */
function Tag({ answered, reopen }: { answered: string | true | undefined; reopen?: () => void }) {
  return answered === undefined ? null : <AnsweredTag {...host("tag", reopen ? { onAction: reopen } : { readOnly: true })} />;
}

function ChoiceScene() {
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  return (
    <Turn id="choice" label="Question" slug="ChoiceCards" agent="Which plan should I put it on?">
      <Card title="Pick a hosting plan" sub="Monthly, cancel any time." right={<Tag answered={answered} reopen={() => setAnswered(undefined)} />}>
        <ChoiceCards
          {...host("plans", {
            onAction: (e) => {
              log.push(e);
              setBusy(true);
              setTimeout(() => {
                setBusy(false);
                setAnswered(e.name);
              }, 700);
            },
          })}
          label="Hosting plan"
          options={PLANS}
          action={{ event: { name: "choose_plan" } }}
          chooseLabel="Choose plan"
          busy={busy}
          answered={answered}
        />
      </Card>
      <Card title="Three nights in Munich" sub="Fri 17 to Mon 20 Oct · 1 room · pictures, two-up">
        <ChoiceCards {...host("hotels")} label="Hotel" options={HOTELS} columns={2} action={{ event: { name: "book" } }} chooseLabel="Book" />
      </Card>
      <Card title="Answered, with Change answer" sub="Items leave the tab order; the primary is Done, the tag in the head" right={<Tag answered="choose_plan" reopen={() => undefined} />}>
        <ChoiceCards {...host("plans-answered", { answered: "choose_plan" })} label="Hosting plan" options={PLANS} value="pro" action={{ event: { name: "choose_plan" } }} chooseLabel="Choose plan" />
      </Card>
      <Card title="Several, with min 2 and max 3" sub="multipleSelection">
        <ChoiceCards {...host("slots")} label="Delivery slots" variant="multipleSelection" min={2} max={3} options={MANY.slice(0, 6)} action={{ event: { name: "slots" } }} chooseLabel="Confirm slots" />
      </Card>
      <Card title="Twelve options, four columns, compact, read-only" sub="readOnly locks the group and dims what was not picked">
        <ChoiceCards {...host("twelve", { density: "compact", readOnly: true })} label="Slots" options={MANY} columns={4} value="t4" />
      </Card>
    </Turn>
  );
}

function FormScene() {
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const captured: string[] = [];
  const captureSecret = async (input: { name: string; value: string }) => {
    captured.push(input.name);
    return { ok: true };
  };
  return (
    <Turn id="form" label="Secure form" slug="FormFlow · ConfirmField · KeyValueField · VaultField" agent="I need the account details and two keys. The keys go straight into Player One Vault.">
      <Card title="Connect Stripe" sub="Three steps; only the body animates, the buttons never move" right={<Tag answered={answered} />}>
        <FormFlow
          {...host("stripe", {
            onAction: (e) => {
              log.push(e);
              console.info("[gallery-b] submit", JSON.stringify(e), "captured:", captured.join(", "));
              if (e.context?.skipped) return;
              setBusy(true);
              setTimeout(() => {
                setBusy(false);
                setAnswered(e.name);
              }, 900);
            },
          })}
          action={{ event: { name: "connect_stripe" } }}
          title="Connect Stripe"
          description="Test mode first; you can switch later."
          submitLabel="Connect"
          allowSkip
          busy={busy}
          answered={answered}
        >
          <div className="g-stack">
            <KeyValueField {...host("account")} label="Account" keys={["Account name", "Country"]} value={{ "Account name": "Crumb & Kettle" }} placeholder="Type here" required />
            <ConfirmField {...host("company-card")} label="Use the company card for the fees?" description="You can change this later in Billing." required />
          </div>
          <div className="g-stack">
            <VaultField {...host("stripe-key", { captureSecret })} vaultName="stripe-api-key" label="Secret API key" kind="api-key" persist={{ name: "stripe.api-key", kind: "api-key", default: true }} required />
            <VaultField {...host("stripe-webhook", { captureSecret })} vaultName="stripe-webhook-secret" label="Webhook signing secret" placeholder="whsec_…" disablePasswordManager />
          </div>
          <div>
            <Stepper {...host("review-steps")} steps={[{ label: "Account" }, { label: "Keys" }, { label: "Review" }]} current={2} />
            <p className="card-sub" style={{ marginTop: 8 }}>
              The agent receives the account, the answer and two vault references.
            </p>
          </div>
        </FormFlow>
      </Card>
      <Card title="One step, a failing check, a required field" sub="The submit holds while a check fails">
        <FormFlow {...host("checks")} action={{ event: { name: "send" } }} submitLabel="Send">
          <div className="g-stack">
            <ConfirmField {...host("ok")} label="Send the invoice now?" value={true} confirmLabel="Send it" denyLabel="Hold it" checks={[{ ok: false, message: "The invoice has no line items yet." }]} />
            <KeyValueField {...host("cc")} label="Copy to" keys={["Email"]} />
          </div>
        </FormFlow>
      </Card>
      <Card title="Answered" sub="Locked: the primary is Done, the tag in the head" right={<Tag answered="send" />}>
        <FormFlow {...host("done", { answered: "send" })} action={{ event: { name: "send" } }} submitLabel="Send">
          <div>
            <ConfirmField {...host("ok2")} label="Send the invoice now?" value={true} confirmLabel="Send it" denyLabel="Hold it" />
          </div>
        </FormFlow>
      </Card>
      <Card title="autoSubmit, one confirm" sub="The pick is the answer">
        <FormFlow {...host("auto")} action={{ event: { name: "confirm" } }} autoSubmit>
          <ConfirmField {...host("go")} label="Go ahead and book it?" />
        </FormFlow>
      </Card>
    </Turn>
  );
}

const RESULTS = [
  { id: "r1", title: "New and used cars marketplace", site: "autoscout24.com", detail: "Europe-wide listings with filters for price, mileage and country of registration.", image: "/og-image-player-one.png" },
  { id: "r2", title: "mobile.de", site: "mobile.de", detail: "Germany's largest car marketplace, with dealer and private listings.", image: "/og-image.png" },
  { id: "r3", title: "Autohaus24: new cars at dealer prices", site: "autohaus24.de", detail: "A dealer group selling new cars with delivery across Germany.", image: "/og-image-player-one.png" },
  { id: "r4", title: "Cars from Germany for export across Europe", site: "autode.net", detail: "German cars prepared for export, with paperwork handled.", image: "/og-image.png" },
  { id: "r5", title: "TheParking.eu: one search, many sites", site: "theparking.eu", detail: "A meta-search across classified sites in several countries.", image: "/og-image-player-one.png" },
];

function StackScene() {
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <Turn id="stack" label="Results" slug="CardStack" agent="Google's top hits are below. Tap the stack to see them all.">
      <div className="ui-card g-card" style={{ padding: 10 }}>
        <CardStack {...host("results")} label="5 car sites in Germany" choose action={{ event: { name: "use_site" } }} value={chosen} onChange={setChosen}>
          {RESULTS.map((r) => (
            <div key={r.id} id={r.id}>
              <Image {...host(`${r.id}-img`)} url={r.image} description={r.title} variant="largeFeature" />
              <div className="rcard-title">{r.title}</div>
              <div className="rcard-site">{r.site}</div>
              <div className="rcard-detail">{r.detail}</div>
            </div>
          ))}
        </CardStack>
      </div>
    </Turn>
  );
}

const POSTS = [
  { id: "a", t: "How we pour a flat white", s: "Tip · Mon 8:00" },
  { id: "b", t: "Cardamom bun bake", s: "Behind the scenes · Wed 10:30" },
  { id: "c", t: "Berry galette is back", s: "Announcement · Fri 15:00" },
  { id: "d", t: "Weekend sourdough drop", s: "Offer · Sat 9:00" },
];

function SortableScene() {
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const post = (p: (typeof POSTS)[number]) => (
    <div key={p.id} id={p.id}>
      <span className="sort-title">{p.t}</span>
      <span className="sort-sub">{p.s}</span>
    </div>
  );
  return (
    <Turn id="sortable" label="Reorder" slug="SortableList" agent="Drag to reorder, or use Alt and the arrow keys. Send when it's right.">
      <Card title="Posting order" sub="Next week's four posts" right={<Tag answered={answered} />}>
        <FormFlow
          {...host("order-form", {
            onAction: (e) => {
              log.push(e);
              setBusy(true);
              setTimeout(() => {
                setBusy(false);
                setAnswered(e.name);
              }, 700);
            },
          })}
          action={{ event: { name: "send_order" } }}
          submitLabel="Send order"
          busy={busy}
          answered={answered}
        >
          <SortableList {...host("order")} label="Posting order">
            {POSTS.map(post)}
          </SortableList>
        </FormFlow>
      </Card>
      <Card title="Locked" sub="Grips gone, help gone, items out of the tab order">
        <SortableList {...host("order-locked")} label="Posting order" readOnly value={["c", "a", "b", "d"]}>
          {POSTS.map(post)}
        </SortableList>
      </Card>
    </Turn>
  );
}

function StepperScene() {
  const steps = [{ label: "Theme" }, { label: "Ideas" }, { label: "Review posts" }];
  return (
    <Turn id="stepper" label="Progress" slug="Stepper" agent="Where the plan is.">
      <Card title="Current 1 of 3">
        <Stepper {...host("s1")} steps={steps} current={1} />
      </Card>
      <Card title="All done">
        <Stepper {...host("s2")} steps={steps} current={3} />
      </Card>
      <Card title="An error, with descriptions">
        <Stepper {...host("s3")} steps={[{ label: "Theme", state: "done", description: "Autumn" }, { label: "Ideas", state: "error", description: "Needs a theme" }, { label: "Review", description: "Monday" }]} />
      </Card>
    </Turn>
  );
}

function MediaScene() {
  return (
    <Turn id="media" label="Media" slug="Image · AudioPlayer" agent="Pictures and a clip.">
      <Card title="Image variants" sub="largeFeature, mediumFeature, smallFeature, avatar, icon; then http: and an SVG refused">
        <div className="media-row">
          <Image {...host("i1")} url="/og-image-player-one.png" description="Player One, the large feature" variant="largeFeature" />
          <Image {...host("i2")} url="/og-image.png" description="Player One, the medium feature" variant="mediumFeature" />
        </div>
        <div className="media-row" style={{ marginTop: 14, alignItems: "center" }}>
          <Image {...host("i3")} url="/og-image.png" description="Small feature" variant="smallFeature" />
          <Image {...host("i4")} url="/icon-512.png" description="Avatar" variant="avatar" />
          <Image {...host("i5")} url="/icon-192.png" description="Icon" variant="icon" />
        </div>
        <div className="media-row" style={{ marginTop: 14 }}>
          <Image {...host("i6")} url="http://example.com/room.jpg" description="Refused: http" variant="mediumFeature" />
          <Image {...host("i7")} url="https://example.com/logo.svg" description="Refused: an SVG" variant="mediumFeature" />
        </div>
        <div style={{ marginTop: 14 }}>
          <Image {...host("i8")} url="/og-image.png" description="Header, 21:9, contain" variant="header" fit="contain" />
        </div>
      </Card>
      <Card title="AudioPlayer" sub="Seeks; never autoplays; then an http: clip refused">
        <div className="media-row">
          <AudioPlayer {...host("a1")} url="/audio/reconnect-loop.mp3" description="Voice reply" />
          <AudioPlayer {...host("a2")} url="http://example.com/reply.mp3" description="Voice reply" />
        </div>
      </Card>
    </Turn>
  );
}

function AnsweredScene() {
  const [fixing, setFixing] = useState(true);
  const [reopened, setReopened] = useState(0);
  return (
    <Turn id="answered" label="Answered" slug="AnsweredTag · Slot" agent="The tag with its x, and a value whose space is reserved.">
      <Card title="Answered tags" sub={`Reopened ${reopened} times`} right={<AnsweredTag {...host("t1", { onAction: () => setReopened((n) => n + 1) })} />}>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
          <AnsweredTag {...host("t2")} text="Booked" />
          <AnsweredTag {...host("t3", { readOnly: true })} text="Connected (read-only: no x)" />
          <AnsweredTag {...host("t4")} text="Not reopenable" reopenable={false} />
        </div>
      </Card>
      <Card title="Site move" sub="The Fixing pill has its space reserved, so nothing shifts" right={<button type="button" className="uc-btn" data-size="sm" onClick={() => setFixing((f) => !f)}>Toggle</button>}>
        <div className="stats">
          <div className="stat">
            <span className="g-overline">Photos</span>
            <span className="v">1,240</span>
            <Slot k="a">
              <span className="g-muted">of 1,240</span>
            </Slot>
          </div>
          <div className="stat">
            <span className="g-overline">Pages</span>
            <span className="v">86</span>
            <Slot k="b">
              <span className="g-muted">of 86</span>
            </Slot>
          </div>
          <div className="stat">
            <span className="g-overline">Links</span>
            <span className="v">412</span>
            <Slot k="c">
              <span className="g-muted">checked</span>
            </Slot>
          </div>
          <div className="stat">
            <span className="g-overline">Broken</span>
            <span className="v">3</span>
            <Slot k={fixing ? "fix" : "none"}>{fixing ? <span className="uc-badge" data-tone="warning">Fixing</span> : <span className="g-muted">so far</span>}</Slot>
          </div>
        </div>
      </Card>
    </Turn>
  );
}

function App() {
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <nav className="theme" aria-label="Theme">
        <a href="?theme=light">Light</a>
        <a href="?theme=dark">Dark</a>
        <a href="?">Auto</a>
      </nav>
      <main className="wrap">
        <div className="intro">
          <h1>Cards gallery B</h1>
          <p>ChoiceCards, FormFlow and its fields, CardStack, SortableList, Stepper, Image, AudioPlayer, AnsweredTag. Press things; actions log to the console.</p>
        </div>
        <ChoiceScene />
        <FormScene />
        <StackScene />
        <SortableScene />
        <StepperScene />
        <MediaScene />
        <AnsweredScene />
      </main>
    </MotionConfig>
  );
}

createRoot(document.getElementById("app")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
