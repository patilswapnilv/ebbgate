import { defineConfig } from "vitepress";

const GITHUB_BLOB = "https://github.com/patilswapnilv/ebbgate/blob/develop";

/**
 * Repo-root links such as `../README.md` resolve on GitHub when browsing the
 * markdown. On the VitePress site they are rewritten to blob URLs so the build
 * stays free of dead-link errors without duplicating those files under docs/.
 */
function rewriteRepoRootLinks(md: {
  renderer: {
    rules: {
      link_open?: (
        tokens: Array<{ attrIndex: (name: string) => number; attrs?: [string, string][] }>,
        idx: number,
        options: unknown,
        env: unknown,
        self: { renderToken: (...args: unknown[]) => string },
      ) => string;
    };
  };
}): void {
  const defaultRender =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const hrefIndex = token.attrIndex("href");
    if (hrefIndex >= 0 && token.attrs) {
      const href = token.attrs[hrefIndex]?.[1] ?? "";
      const attr = token.attrs[hrefIndex];
      if (attr && href.startsWith("../")) {
        attr[1] = `${GITHUB_BLOB}/${href.slice(3)}`;
      }
    }
    return defaultRender(tokens, idx, options, env, self);
  };
}

export default defineConfig({
  title: "Ebbgate",
  description:
    "Presence-aware task handover for AI agents — and, in v0.2.0, hardware-aware multi-model routing: local when you are on and capable, cloud when you are not, private work waits at the gate.",
  base: "/ebbgate/",
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: [
    // Rewritten at render time; still listed so link checks stay quiet if a page is skipped.
    /^\.\.\//,
    // Local Paperclip / dispatcher URLs shown as examples in the guides.
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i,
  ],
  themeConfig: {
    logo: undefined,
    nav: [
      { text: "Get started", link: "/getting-started" },
      { text: "Architecture", link: "/architecture" },
      { text: "Two-axis routing", link: "/two-axis-routing" },
      { text: "GitHub", link: "https://github.com/patilswapnilv/ebbgate" },
    ],
    sidebar: [
      {
        text: "Getting Started",
        items: [
          { text: "Introduction", link: "/" },
          { text: "Getting started", link: "/getting-started" },
          { text: "Troubleshooting", link: "/troubleshooting" },
        ],
      },
      {
        text: "Concepts",
        items: [
          { text: "Architecture", link: "/architecture" },
          { text: "Policy", link: "/policy" },
          { text: "Privacy guarantee", link: "/privacy-guarantee" },
          { text: "Explainability", link: "/explainability" },
          { text: "Durable queue", link: "/durable-queue" },
        ],
      },
      {
        text: "v0.2.0 (proposed)",
        items: [
          { text: "Two-axis routing spec", link: "/two-axis-routing" },
          {
            text: "Orchestra example",
            link: "https://github.com/patilswapnilv/ebbgate/tree/develop/examples/orchestra",
          },
        ],
      },
      {
        text: "Operations",
        items: [
          { text: "Localhost proxy", link: "/proxy" },
          { text: "Compose M4 stack", link: "/compose-m4" },
          { text: "Security", link: "/security" },
          { text: "Paperclip admission", link: "/paperclip-admission" },
        ],
      },
      {
        text: "Reference",
        items: [{ text: "Why not LiteLLM fallbacks", link: "/why-not-litellm-fallbacks" }],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/patilswapnilv/ebbgate" }],
    search: {
      provider: "local",
    },
    editLink: {
      pattern: "https://github.com/patilswapnilv/ebbgate/edit/develop/docs/:path",
      text: "Edit this page on GitHub",
    },
    footer: {
      message: "Released under the MIT License.",
      copyright: "Not an official Paperclip project.",
    },
  },
  markdown: {
    config: rewriteRepoRootLinks,
  },
});
