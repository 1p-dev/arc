import { describe, expect, it } from "vitest";
import { connectedByChoice, connectLabelOf, providerChoices, type ProviderChoice } from "@/components/add-account/catalogue";
import { arrangeChoices, groupCounts, matchesQuery, offeredGroups } from "@/components/add-account/choose";
import type { ListedKind } from "@/gateway/kindLists";
import {
  ALL_PROVIDERS,
  addProviderLabel,
  groupForKind,
  groupsServing,
  kindsOfGroup,
  PROVIDER_GROUPS,
} from "@/lib/provider-groups";
import { ROUTING_KINDS } from "@/lib/provider-kinds";
import { parseConnectableProviders } from "@/lib/providerConnectCards";

/**
 * The Add an account dialog's groups and its chooser, as pure rules: one table
 * of groups every surface reads, what a card is in, what a search finds, what
 * is recommended and in what order.
 */

const choice = (id: string, overrides: Partial<ProviderChoice> = {}): ProviderChoice => {
  const serves = overrides.serves ?? ["chat"];
  return {
    id,
    name: id,
    description: `${id} description`,
    logo: { providerId: id, colorClass: "" },
    method: "key",
    phrase: "pay_per_use",
    ...overrides,
    serves,
    groups: groupsServing(serves),
  };
};

describe("the provider groups", () => {
  it("put a provider in every group a new account of it would serve", () => {
    expect(groupsServing(["chat", "image-generation", "image-description", "pdf-reading"])).toEqual(["chat", "images"]);
    expect(groupsServing(["transcription", "spoken-replies", "live-voice", "embedding"])).toEqual(["voice", "embeddings"]);
    expect(groupsServing(["judgement"])).toEqual(["decisions"]);
    expect(groupsServing(["web-search"])).toEqual(["search"]);
    // Describing images runs on chat models: it opens Images without making every chat provider an image one.
    expect(groupsServing(["image-description"])).toEqual([]);
  });

  it("open each kind's page on the group that page is about", () => {
    const pages: Record<ListedKind, string> = {
      judgement: "decisions",
      "web-search": "search",
      "image-generation": "images",
      "image-description": "images",
      "video-description": "images",
      "pdf-reading": "images",
      transcription: "voice",
      "spoken-replies": "voice",
      "live-voice": "voice",
      "call-listening": "voice",
      realtime: "voice",
      embedding: "embeddings",
    };
    for (const [kind, group] of Object.entries(pages)) {
      expect(groupForKind(kind as ListedKind), kind).toBe(group);
    }
    expect(groupForKind("chat")).toBe("chat");
  });

  it("give every routing kind a group to open on", () => {
    for (const kind of ROUTING_KINDS) {
      expect(PROVIDER_GROUPS.map((group) => group.id)).toContain(groupForKind(kind));
    }
  });

  it("name each page's button in the group's words", () => {
    expect(addProviderLabel("images")).toBe("Add an image provider");
    expect(addProviderLabel("voice")).toBe("Add a voice provider");
    expect(addProviderLabel("decisions")).toBe("Add a decision provider");
    expect(addProviderLabel("embeddings")).toBe("Add an embedding provider");
    expect(addProviderLabel("search")).toBe("Add a search provider");
    expect(addProviderLabel("memory")).toBe("Add a memory provider");
  });

  it("lead the last step with what the group is for", () => {
    expect(kindsOfGroup("images")[0]).toBe("image-generation");
    expect(kindsOfGroup("voice")).toEqual(["transcription", "spoken-replies", "live-voice"]);
  });
});

describe("the chooser", () => {
  const claude = choice("claude-code", { method: "sign-in", phrase: "in_your_plan", serves: ["chat", "image-description"] });
  const codex = choice("codex", { method: "sign-in", phrase: "in_your_plan", serves: ["chat", "image-generation"] });
  const openai = choice("openai-api", {
    name: "OpenAI API key",
    serves: ["chat", "image-generation", "transcription", "spoken-replies", "embedding"],
  });
  const elevenlabs = choice("elevenlabs", { name: "ElevenLabs", serves: ["transcription", "spoken-replies", "live-voice"] });
  const brave = choice("brave", { name: "Brave Search", serves: ["web-search"] });
  const custom = choice("custom", { method: "endpoint", phrase: undefined, name: "Custom provider", serves: ["chat"] });
  const all = [claude, codex, openai, elevenlabs, brave, custom];

  it("finds a provider by its name, by what it serves, and by how it connects, every word in any order", () => {
    expect(matchesQuery(elevenlabs, "eleven")).toBe(true);
    expect(matchesQuery(elevenlabs, "voice")).toBe(true);
    expect(matchesQuery(elevenlabs, "transcription")).toBe(true);
    expect(matchesQuery(openai, "images key")).toBe(true);
    expect(matchesQuery(claude, "subscription")).toBe(true);
    expect(matchesQuery(custom, "ollama")).toBe(true);
    expect(matchesQuery(brave, "voice")).toBe(false);
    expect(matchesQuery(brave, "  ")).toBe(true);
  });

  it("ignores case and accents", () => {
    expect(matchesQuery(choice("mistral", { name: "Mistral AI" }), "MÍSTRAL")).toBe(true);
  });

  it("shows only the group's cards, the subscriptions that serve it first, the custom endpoint last", () => {
    const images = arrangeChoices(all, { group: "images", query: "" });
    expect(images.recommended.map((entry) => entry.id)).toEqual(["codex"]);
    expect(images.others.map((entry) => entry.id)).toEqual(["openai-api"]);

    const every = arrangeChoices(all, { group: ALL_PROVIDERS, query: "" });
    expect(every.recommended.map((entry) => entry.id)).toEqual(["claude-code", "codex"]);
    expect(every.others.map((entry) => entry.id)).toEqual(["brave", "elevenlabs", "openai-api", "custom"]);
  });

  it("counts each group's matches for a search, so the rail says where they are", () => {
    const counts = groupCounts(all, "voice");
    expect(counts[ALL_PROVIDERS]).toBe(2);
    expect(counts.voice).toBe(2);
    expect(counts.images).toBe(1);
    expect(counts.search).toBe(0);
  });

  it("offers only the groups a provider is in, Memory too once it is chosen", () => {
    expect(offeredGroups(all)).toEqual(["chat", "images", "voice", "search", "embeddings"]);
    expect(offeredGroups(all, "memory")).toContain("memory");
  });
});

describe("the cards, from the connectable list", () => {
  it("read a sign-in card's kinds and phrase from the sign-in's answer and a key card's from the key's", () => {
    const rows = parseConnectableProviders({
      providers: [
        {
          id: "openai-codex",
          label: "ChatGPT",
          newAccount: {
            key: { serves: ["chat", "transcription"], phrase: "pay_per_use" },
            signIn: { serves: ["chat", "image-generation", "bogus"], phrase: "in_your_plan" },
          },
        },
        { id: "openai", label: "OpenAI", newAccount: { key: { serves: ["embedding", "chat"], phrase: "pay_per_use" } } },
        { id: "anthropic", label: "Anthropic", authKinds: ["oauth"] },
        { id: "custom", label: "Custom", newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } } },
      ],
    });
    const choices = providerChoices(rows);
    const byId = new Map(choices.map((entry) => [entry.id, entry]));
    expect(byId.get("codex")).toMatchObject({ method: "sign-in", serves: ["chat", "image-generation"], phrase: "in_your_plan", groups: ["chat", "images"] });
    // The canon's order, whatever order the row sent.
    expect(byId.get("openai-api")).toMatchObject({ method: "key", serves: ["chat", "embedding"], phrase: "pay_per_use" });
    // A custom endpoint may be a free local server: it says nothing about billing.
    expect(byId.get("custom")).toMatchObject({ method: "endpoint", serves: ["chat"] });
    expect(byId.get("custom")).not.toHaveProperty("phrase");
    // A card the runtime offered without `newAccount` is in no group, and only the all-providers view shows it.
    expect(byId.get("claude-code")).toMatchObject({ serves: [], groups: [] });
    // A provider the runtime did not offer at all (uninstalled extension) is absent.
    expect(byId.get("xai")).toBeUndefined();
  });

  it("say which card an account came from, a key and a sign-in of one provider apart", () => {
    const counts = connectedByChoice([
      { provider: "anthropic", type: "oauth" },
      { provider: "anthropic", type: "api_key" },
      { provider: "openai", type: "api_key" },
      { provider: "openai", type: "api_key" },
    ]);
    expect(counts.get("claude-code")).toBe(1);
    expect(counts.get("anthropic-api")).toBe(1);
    expect(counts.get("openai-api")).toBe(2);
  });

  // A router-held subscription is stored as the router's key (`type: "api_key"`), but it is a subscription's sign-in.
  it("count a router-held subscription on its sign-in card, and a router-held key on the key card", () => {
    const counts = connectedByChoice([
      { provider: "anthropic", type: "api_key", viaRouter: true, profileSource: "oauth", accountKind: "subscription" },
      { provider: "anthropic", type: "api_key", viaRouter: true, accountKind: "subscription" },
      { provider: "anthropic", type: "api_key" },
      { provider: "xai", type: "api_key", viaRouter: true, profileSource: "oauth", accountKind: "subscription" },
      // An owner's billing word can call a key a subscription: the router's own word, or none, keeps it a key.
      { provider: "anthropic", type: "api_key", viaRouter: true, profileSource: "api_key", accountKind: "subscription" },
      { provider: "anthropic", type: "api_key", accountKind: "subscription" },
    ]);
    expect(counts.get("claude-code")).toBe(2);
    expect(counts.get("anthropic-api")).toBe(3);
    expect(counts.get("xai")).toBe(1);
    expect(counts.get("xai-api")).toBeUndefined();
  });
  // Operator, 2026-11-23: GitHub Copilot's card leads with Sign in with GitHub, so its card says Sign in, though its
  // key (a GitHub token) still connects it and its kinds are read from the key's answer.
  it("say Sign in on GitHub Copilot's card, which leads with its GitHub sign-in", () => {
    const card = {
      auth: "api_key",
      description: "Copilot through your GitHub account",
      keyPlaceholder: "github_pat_...",
      keyHelp: { url: "https://github.com/settings/personal-access-tokens/new", linkText: "Make a token" },
    };
    const rows = parseConnectableProviders({
      providers: [
        { id: "github-copilot", label: "GitHub Copilot", card, newAccount: { key: { serves: ["chat"], phrase: "in_your_plan" } } },
        { id: "acme", label: "Acme", card, newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } } },
      ],
    });
    const byId = new Map(providerChoices(rows).map((entry) => [entry.id, entry]));
    const copilot = byId.get("github-copilot");
    expect(copilot).toMatchObject({ method: "key", serves: ["chat"], groups: ["chat"] });
    expect(copilot && connectLabelOf(copilot)).toBe("Sign in");
    const acme = byId.get("acme");
    expect(acme && connectLabelOf(acme)).toBe("API key");
  });
});
