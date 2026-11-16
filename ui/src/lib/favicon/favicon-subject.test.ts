import { describe, expect, it } from "vitest";

import { faviconFace } from "./favicon-face";
import { faviconSubject, type FaviconAgent, type FaviconProject } from "./favicon-subject";

const betsy: FaviconAgent = { id: "betsy", name: "Betsy", identity: { avatarUrl: "/__avatars__/betsy.png" } };
const agents = [betsy];
const designPartners: FaviconProject = { id: "p-design", name: "Design Partners", avatar: { kind: "initials" } };
const plainProject: FaviconProject = { id: "p-plain", name: "Plain", avatar: { kind: "default" } };

const subject = (pathname: string, project: FaviconProject | null = designPartners) =>
  faviconSubject({ pathname, agents, project });

describe("whose face the browser tab wears", () => {
  it("is the chat's agent, ahead of the project the chat sits in", () => {
    expect(subject("/chat/agent/betsy/aa/0b5e")).toEqual({ kind: "agent", agent: betsy });
    expect(subject("/chat/betsy")).toEqual({ kind: "agent", agent: betsy });
  });

  it("is the agent on every one of the agent's own pages", () => {
    expect(subject("/agents/betsy")).toEqual({ kind: "agent", agent: betsy });
    expect(subject("/agents/betsy/settings/voice")).toEqual({ kind: "agent", agent: betsy });
  });

  it("is the project on the agents list and on any other page in the project", () => {
    for (const path of ["/agents", "/agents/all", "/agents/tag/sales", "/", "/dashboard", "/chat/agent/ghost/aa/1"]) {
      expect(subject(path), path).toEqual({ kind: "project", project: designPartners });
    }
  });

  it("is nobody's on Admin, under All projects, and for a project still on the default avatar", () => {
    expect(subject("/admin/site")).toBeNull();
    expect(subject("/admin/site", designPartners)).toBeNull();
    expect(subject("/dashboard", null)).toBeNull();
    expect(subject("/dashboard", plainProject)).toBeNull();
  });
});

describe("the face the tab draws", () => {
  it("draws an agent's picture, then the face the UI swaps in, then its initial", () => {
    const face = faviconFace({ kind: "agent", agent: betsy });
    expect(face.lead?.kind).toBe("picture");
    const urls = face.lead?.kind === "picture" ? face.lead.urls : [];
    expect(urls[0]).toBe("/__avatars__/betsy.png");
    expect(urls[1]).toMatch(/^\/__avatars__\/generated\/betsy\?v=/);
    expect(face.initials.text).toBe("B");
  });

  it("draws a project's initials badge in its own pastel, as the sidebar row does", () => {
    const face = faviconFace({ kind: "project", project: designPartners });
    expect(face.lead).toBeNull();
    expect(face.initials.text).toBe("DP");
    expect(face.initials.fill).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("draws a project's icon on the primary, and its uploaded picture as a picture", () => {
    const icon = faviconFace({ kind: "project", project: { ...designPartners, avatar: { kind: "icon", value: "lucide:briefcase" } } });
    expect(icon.lead).toMatchObject({ kind: "glyph", lucide: "briefcase", fill: "#262523", ink: "#FCFCFA" });
    const served = faviconFace({ kind: "project", project: { ...designPartners, avatar: { kind: "icon", value: "mdi:rocket" } } });
    expect(served.lead).toMatchObject({ kind: "glyph", url: "/__avatars__/project-icons/mdi/rocket.svg" });
    const picture = faviconFace({ kind: "project", project: { ...designPartners, avatar: { kind: "image", value: "7" } } });
    expect(picture.lead).toEqual({ kind: "picture", urls: ["/__avatars__/projects/p-design.webp?v=7"] });
  });
});
