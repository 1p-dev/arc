/**
 * The picture picker as a project's page has it, on an invented project. Served by vite from `ui/` at
 * `/dev-cards/gallery-project-picture.html`; `gallery-chat-picture.shoot.mjs` shoots it. Nothing here ships.
 * Query: `theme=dark`, `avatar=icon|initials`, and `before=1` for an older picker, saved as
 * `dev-cards/ProjectAvatarPicker.before.tsx` before vite starts (never committed).
 */
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { ProjectAvatarPicker } from "../src/components/projects/ProjectAvatarPicker";
import type { Project } from "../src/monitors/projects";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const older = import.meta.glob<{ ProjectAvatarPicker: typeof ProjectAvatarPicker }>("./ProjectAvatarPicker.before.tsx");

const AVATARS: Record<string, Project["avatar"]> = { icon: { kind: "icon", value: "lucide:brain" }, initials: { kind: "initials" } };
const project = { id: "project-garden", name: "Garden plan", avatar: AVATARS[params.get("avatar") ?? ""] ?? { kind: "default" } } as Project;

async function draw() {
  const Picker = params.get("before") === "1" ? (await older["./ProjectAvatarPicker.before.tsx"]()).ProjectAvatarPicker : ProjectAvatarPicker;
  createRoot(document.getElementById("root")!).render(
    <div className="flex items-center gap-4 p-6">
      <Picker project={project} editable onChange={async () => true} onUpload={async () => true} onSearch={async () => []} />
      <h1 className="text-2xl font-semibold">{project.name}</h1>
    </div>,
  );
}
void draw();
