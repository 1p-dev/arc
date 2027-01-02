/**
 * The app rail gallery: the real rail (`src/components/app-rail/`) with invented projects, pages and counts, beside a
 * stand-in list and page. A press works as far as it can here: it changes the page or the project. Adding, moving and
 * removing work too, and are forgotten on a reload. Nothing here ships; it is served by `vite` from `ui/` at
 * `/dev-cards/gallery-app-rail.html`.
 *
 * Query parameters:
 * - `path=/dashboard`: the page the person is on (default `/`, a new chat).
 * - `layout=desktop|drawer`: the strip (default), or the left edge of the phone's drawer.
 * - `set=usual|many|new|added`: six pinned projects (default), enough of them to scroll, a new install with projects off,
 *   or a chat and an agent put on the rail.
 * - `project=<id>|all`: the project the person is in (default `p-harbour`; `p-kiln` is the one that is not pinned).
 * - `counts=0`: the unread counts are not known.
 * - `inbox=unread|read|none`: two unread of five that wait (default), ten that are all read, or nothing.
 * - `trash=0`: the Trash is empty, so it is not at the foot until "Delete a chat" in the stand-in list puts one in.
 * - `view=pictures`: every kind of entry picture, in every size, instead of the rail.
 * - `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { AppWindow, Bot, FlaskConical, FolderKanban, Globe } from "lucide-react";
import "../src/index.css";
import { AppRail } from "../src/components/app-rail/AppRail";
import { AppRailTile } from "../src/components/app-rail/AppRailTile";
import { appRailGroups, appRailProjectEntry } from "../src/components/app-rail/app-rail-entries";
import { appRailEntryActions } from "../src/components/app-rail/app-rail-entry-actions";
import { RAIL_TILE_STYLE, RAIL_WIDTHS } from "../src/components/app-rail/app-rail-measures";
import { appRailOffers } from "../src/components/app-rail/app-rail-offers";
import { canMoveEntry, orderAppRail, withMove, type AppRailChange, type SavedRailEntry } from "../src/components/app-rail/app-rail-order";
import { appRailPlusItems } from "../src/components/app-rail/app-rail-plus-items";
import type { AppRailEntry, AppRailGroups } from "../src/components/app-rail/app-rail-types";
import { EntryPicture } from "../src/components/entry-picture/EntryPicture";
import type { EntryPictureSource } from "../src/components/entry-picture/entry-picture";
import { inboxBadgeOf } from "../src/components/inbox-unified/inbox-badge";
import { MAIN_NAV, filterNavTree } from "../src/components/nav/nav-tree";
import { PlayerOneInlineMark } from "../src/components/PlayerOneInlineMark";
import type { ProjectAvatar } from "../src/monitors/projects";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const drawer = params.get("layout") === "drawer";
const set = params.get("set") ?? "usual";
/** What waits in the Inbox, as [unread, read]. */
const INBOX: Record<string, [number, number]> = { unread: [2, 3], read: [0, 10], none: [0, 0] };
const [inboxUnread, inboxRead] = INBOX[params.get("inbox") ?? "unread"] ?? INBOX.unread;

const LIGHTHOUSE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#17324d"/><path d="M26 22h12l4 34H22z" fill="#fff"/><path d="M25 34h14l1 8H24z" fill="#d8493a"/><rect x="25" y="14" width="14" height="8" fill="#ffd166"/><path d="M24 14l8-7 8 7z" fill="#d8493a"/></svg>',
)}`;

type SampleProject = { id: string; name: string; avatar: ProjectAvatar };
const project = (id: string, name: string, avatar: ProjectAvatar = { kind: "initials" }): SampleProject => ({ id, name, avatar });
const PINNED: SampleProject[] = [
  project("p-harbour", "Harbour Works"),
  project("p-orchard", "Orchard"),
  project("p-lantern", "Paper Lanterns"),
  project("p-lab", "Testing", { kind: "icon", value: "lucide:flask" }),
  project("p-import", "Import trial", { kind: "default" }),
  project("p-market", "The Winter Night Market"),
];
const MORE = ["Quay Side", "Bell Tower", "Glasshouse", "Ferry Times", "Old Mill", "Salt Road", "Windmill Hill"].map((name, index) =>
  project(`p-more-${index}`, name),
);
const UNPINNED = project("p-kiln", "Kiln");
const PROJECTS = [...PINNED, ...MORE, UNPINNED];

const NAV = filterNavTree(MAIN_NAV, {
  projects: set !== "new-no-projects",
  concreteProject: true,
  advanced: false,
  development: false,
  promptCapture: false,
});
const PAGES = [
  { id: "tides", title: "Tide Tables" },
  { id: "boats", title: "Boat Log" },
  { id: "figures", title: "Weekly Figures" },
];
const CHATS = [
  { sessionKey: "agent:marlow:aa:fair-1", title: "Summer fair plans", picture: { kind: "icon-ref" as const, value: "lucide:flask" }, unread: 3, needsYou: true },
  { sessionKey: "agent:wren:aa:tides-2", title: "Tide tables", picture: { kind: "letters" as const }, unread: 1, needsYou: false },
];
const AGENTS = [{ id: "marlow", name: "Marlow" }, { id: "wren", name: "Wren" }];

type Saved = { pinned: string[]; menuPages: string[]; lines: SavedRailEntry[] };
const initialPinned = set === "new" || set === "new-no-projects" ? [] : (set === "many" ? [...PINNED, ...MORE] : PINNED).map((candidate) => candidate.id);
const initialPages = set === "new" || set === "new-no-projects" ? [] : ["tides"];
const START: Saved = {
  pinned: initialPinned,
  menuPages: initialPages,
  lines:
    set === "new" || set === "new-no-projects"
      ? []
      : [
          { kind: "builtin", ref: "inbox", zone: "top" },
          { kind: "builtin", ref: "chats", zone: "top" },
          ...initialPinned.map((ref): SavedRailEntry => ({ kind: "project", ref, zone: "top" })),
          ...initialPages.map((ref): SavedRailEntry => ({ kind: "page", ref, zone: "top" })),
          ...(set === "added"
            ? ([
                { kind: "chat", ref: CHATS[0].sessionKey, zone: "top" },
                { kind: "agent", ref: "marlow", zone: "top" },
              ] satisfies SavedRailEntry[])
            : []),
          { kind: "builtin", ref: "dashboard", zone: "bottom" },
        ],
};

function savedFromGroups(groups: AppRailGroups): SavedRailEntry[] {
  return [
    ...groups.top.filter(canMoveEntry).map(({ kind, ref }): SavedRailEntry => ({ kind, ref, zone: "top" })),
    ...groups.bottom.filter(canMoveEntry).map(({ kind, ref }): SavedRailEntry => ({ kind, ref, zone: "bottom" })),
  ];
}

/** What the runtime does with one change, as far as this page needs it. `shown` is the rail as it was drawn. */
function save(saved: Saved, change: AppRailChange, shown: AppRailGroups): Saved {
  const { op, entry } = change;
  const hidden = saved.lines.filter((line) => line.hidden);
  const current = savedFromGroups(shown);
  const others = [...current, ...hidden].filter((line) => line.kind !== entry.kind || line.ref !== entry.ref);
  if (op === "move") {
    return { ...saved, lines: [...savedFromGroups(withMove(shown, change)), ...hidden] };
  }
  const zone = entry.kind === "builtin" && entry.ref === "dashboard" ? "bottom" : "top";
  const added: SavedRailEntry = { ...entry, zone };
  const put = (ids: string[]) => (op === "add" ? [...ids.filter((id) => id !== entry.ref), entry.ref] : ids.filter((id) => id !== entry.ref));
  if (entry.kind === "project") return { ...saved, lines: op === "add" ? [...others, added] : others, pinned: put(saved.pinned) };
  if (entry.kind === "page") return { ...saved, lines: op === "add" ? [...others, added] : others, menuPages: put(saved.menuPages) };
  if (entry.kind === "builtin") return { ...saved, lines: op === "remove" ? [...others, { ...entry, hidden: true }] : [...others, added] };
  return { ...saved, lines: op === "add" ? [...others, added] : others };
}

function Frame() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [projectId, setProjectId] = useState(params.get("project") ?? (set === "new" ? "all" : "p-harbour"));
  const [activePanel, setActivePanel] = useState<"projects" | "settings" | null>(null);
  const [saved, setSaved] = useState(START);
  const [said, setSaid] = useState("");
  const [trashCount, setTrashCount] = useState(set === "new" || set === "new-no-projects" || params.get("trash") === "0" ? 0 : 3);

  const projectsInput =
    set === "new-no-projects"
      ? null
      : {
          current: PROJECTS.find((candidate) => candidate.id === projectId) ?? null,
          pinned: saved.pinned.flatMap((id) => PROJECTS.find((candidate) => candidate.id === id) ?? []),
        };
  const unreadChats = params.get("counts") === "0" ? null : { all: 104, byProject: { "p-harbour": 1, "p-lantern": 12 } };
  const presentation = drawer ? "drawer" : "desktop";

  const builtIn = appRailGroups({
    nav: NAV,
    ownPages: PAGES.filter((page) => saved.menuPages.includes(page.id)).map((page) => ({
      key: `page-${page.id}`,
      label: page.title,
      icon: AppWindow,
      to: `/pages/${page.id}`,
    })),
    pathname,
    chatsTo: "/",
    projects: projectsInput,
    unreadChats,
    inboxBadge: inboxBadgeOf(Array.from({ length: inboxUnread + inboxRead }, (_, index) => ({ unread: index < inboxUnread }))),
    trashCount,
    chats: CHATS.filter((chat) => saved.lines.some((line) => line.ref === chat.sessionKey)),
    agents: AGENTS.filter((agent) => saved.lines.some((line) => line.kind === "agent" && line.ref === agent.id)),
  });
  const groups = orderAppRail(builtIn, saved.lines);
  const projectEntry = appRailProjectEntry({ projects: projectsInput, unreadChats });
  const change = (next: AppRailChange) => setSaved((was) => save(was, next, groups));
  const offers = appRailOffers({
    groups: builtIn,
    saved: saved.lines,
    projects: set === "new-no-projects" ? null : PROJECTS,
    pages: PAGES.map((page) => ({ ...page, onMenu: saved.menuPages.includes(page.id) })),
    agents: AGENTS,
    openChat: { sessionKey: CHATS[1].sessionKey, title: CHATS[1].title },
  });

  const press = (entry: AppRailEntry) => {
    setActivePanel(null);
    if (entry.kind === "project") setProjectId(entry.ref);
    else if (entry.to) navigate(entry.to);
  };

  return (
    <div className="flex h-dvh bg-background text-foreground">
      <AppRail
        groups={groups}
        presentation={presentation}
        logo={
          <div
            aria-hidden="true"
            data-app-rail-logo="mark"
            className={`mx-auto flex shrink-0 items-center justify-center ${RAIL_WIDTHS.desktop.tile}`}
            style={RAIL_TILE_STYLE.desktop}
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#121A2D] dark:ring-1 dark:ring-[hsl(var(--brand-mark-ring))]">
              <PlayerOneInlineMark plain className="h-9 w-9" />
            </span>
          </div>
        }
        project={projectEntry}
        projectOpen={activePanel === "projects"}
        onProjectPress={() => setActivePanel((open) => (open === "projects" ? null : "projects"))}
        activePanel={activePanel}
        settingsOpen={activePanel === "settings"}
        onSettingsPress={() => setActivePanel((open) => (open === "settings" ? null : "settings"))}
        onPress={press}
        actionsFor={(entry) =>
          appRailEntryActions(entry, groups, {
            change,
            editPage: (id) => setSaid(`Edit the page ${id}`),
            deletePage: (id) => setSaid(`Delete the page ${id}`),
            emptyTrash: () => setTrashCount(0),
          })}
        onMove={change}
        plusItems={appRailPlusItems(offers, { change, newPage: () => setSaid("A new page") })}
        card={
          <AppRailTile
            presentation={presentation}
            entry={{
              name: "Robin",
              current: false,
              here: false,
              look: {
                kind: "face",
                face: (
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-sidebar-primary text-sm font-semibold leading-none text-sidebar-primary-foreground [corner-shape:round]">
                    R
                  </span>
                ),
              },
            }}
          />
        }
      />
      <div className="w-72 shrink-0 bg-sidebar text-sidebar-foreground">
        {activePanel === "projects" ? (
          <div className="space-y-1 p-4 text-sm">
            <p className="pb-1 font-medium text-foreground">Projects</p>
            <button
              type="button"
              className="block text-left text-muted-foreground hover:text-foreground"
              onClick={() => { setProjectId("all"); setActivePanel(null); }}
            >
              All projects
            </button>
            {PROJECTS.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="block text-left text-muted-foreground hover:text-foreground"
                onClick={() => { setProjectId(candidate.id); setActivePanel(null); }}
              >
                {candidate.name}
              </button>
            ))}
          </div>
        ) : activePanel === "settings" ? (
          <div className="space-y-2 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Settings</p>
            <p>Settings panel</p>
          </div>
        ) : (
          <div className="space-y-2 p-4 text-sm text-muted-foreground">
            <p>The page's list</p>
            <button type="button" className="underline" onClick={() => setTrashCount((count) => count + 1)}>Delete a chat</button>
          </div>
        )}
      </div>
      <p className="p-4 text-sm text-muted-foreground">{said || pathname}</p>
    </div>
  );
}

const PICTURES: [string, EntryPictureSource, string][] = [
  ["Image", { kind: "image", src: LIGHTHOUSE }, "Lighthouse"],
  ["Image that fails", { kind: "image", src: "data:image/png;base64,AAAA" }, "Harbour Works"],
  ["Icon", { kind: "icon", icon: FlaskConical }, "Testing"],
  ["Stored icon", { kind: "icon-ref", value: "lucide:briefcase" }, "Orchard"],
  ["Letters", { kind: "letters" }, "Paper Lanterns"],
  ["No letters to take", { kind: "letters" }, "!?"],
];

function Pictures() {
  return (
    <div className="min-h-dvh space-y-6 bg-sidebar p-6 text-sidebar-foreground">
      {([[20, "square"], [36, "square"], [40, "round"]] as const).map(([size, shape]) => (
        <div key={size} className="flex flex-wrap gap-6">
          {PICTURES.map(([label, source, name]) => (
            <figure key={label} className="flex w-20 flex-col items-center gap-2 text-center text-xs text-muted-foreground">
              <EntryPicture source={source} name={name} seed={name} fallbackIcon={Bot} size={size} shape={shape} />
              <figcaption>{label}</figcaption>
            </figure>
          ))}
          <figure className="flex w-20 flex-col items-center gap-2 text-center text-xs text-muted-foreground">
            <EntryPicture source={{ kind: "icon", icon: Globe }} name="All" seed="all" fallbackIcon={FolderKanban} iconTone="alert" size={size} shape={shape} />
            <figcaption>All</figcaption>
          </figure>
        </div>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <MemoryRouter initialEntries={[params.get("path") ?? "/"]}>{params.get("view") === "pictures" ? <Pictures /> : <Frame />}</MemoryRouter>
  </StrictMode>,
);
