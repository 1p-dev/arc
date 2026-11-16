import bravePlugin from "../extensions/brave/index.js";
import duckduckgoPlugin from "../extensions/duckduckgo/index.js";
import exaPlugin from "../extensions/exa/index.js";
import firecrawlPlugin from "../extensions/firecrawl/index.js";
import googlePlugin from "../extensions/google/index.js";
import moonshotPlugin from "../extensions/moonshot/index.js";
import openrouterPlugin from "../extensions/openrouter/index.js";
import perplexityPlugin from "../extensions/perplexity/index.js";
import tavilyPlugin from "../extensions/tavily/index.js";
import type { PlayerOnePluginApi } from "./plugins/types.js";

type RegistrablePlugin = {
  id: string;
  register: (api: PlayerOnePluginApi) => void;
};

export const bundledWebSearchPluginRegistrations: ReadonlyArray<{
  readonly plugin: RegistrablePlugin;
}> = [
  {
    get plugin() {
      return bravePlugin;
    },
  },
  {
    get plugin() {
      return exaPlugin;
    },
  },
  {
    get plugin() {
      return duckduckgoPlugin;
    },
  },
  {
    get plugin() {
      return firecrawlPlugin;
    },
  },
  {
    get plugin() {
      return googlePlugin;
    },
  },
  {
    get plugin() {
      return moonshotPlugin;
    },
  },
  {
    get plugin() {
      return openrouterPlugin;
    },
  },
  {
    get plugin() {
      return perplexityPlugin;
    },
  },
  {
    get plugin() {
      return tavilyPlugin;
    },
  },
  // No xai entry: the xai extension has no web-search register() hook (Grok web
  // search is intentionally disabled), so it registers no providers.
];
