import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

type Absolutize = (markdown: string, repo: { url: string; ref: string; docs?: string }) => string;

const script = fileURLToPath(new URL("../../../scripts/npm-readme.mjs", import.meta.url));
const repo = {
  url: "https://github.com/o/r",
  ref: "v1.2.3",
  docs: "https://o.github.io/r/",
};
const blob = "https://github.com/o/r/blob/v1.2.3";
const tree = "https://github.com/o/r/tree/v1.2.3";
const raw = "https://raw.githubusercontent.com/o/r/v1.2.3";
const site = "https://o.github.io/r";

describe("absolutizeLinks", () => {
  let absolutize: Absolutize;
  beforeAll(async () => {
    absolutize = ((await import(pathToFileURL(script).href)) as { absolutizeLinks: Absolutize })
      .absolutizeLinks;
  });

  it("rewrites docs/*.md to the live docs site when docs is set", () => {
    expect(absolutize("See [policy](./docs/policy.md).", repo)).toBe(
      `See [policy](${site}/policy).`,
    );
    expect(absolutize("[x](docs/a.md#part) [y](./LICENSE)", repo)).toBe(
      `[x](${site}/a#part) [y](${blob}/LICENSE)`,
    );
    expect(absolutize("[home](./docs/index.md)", repo)).toBe(`[home](${site})`);
  });

  it("falls back to GitHub blob for docs/*.md when docs is omitted", () => {
    const githubOnly = { url: repo.url, ref: repo.ref };
    expect(absolutize("See [policy](./docs/policy.md).", githubOnly)).toBe(
      `See [policy](${blob}/docs/policy.md).`,
    );
  });

  it("uses tree/ for directories and raw URLs for images", () => {
    expect(absolutize("[ex](./examples/compose/)", repo)).toBe(`[ex](${tree}/examples/compose/)`);
    expect(absolutize("![demo](./docs/demo.gif)", repo)).toBe(`![demo](${raw}/docs/demo.gif)`);
    expect(absolutize('<img src="./docs/demo.gif" alt="d">', repo)).toBe(
      `<img src="${raw}/docs/demo.gif" alt="d">`,
    );
    expect(absolutize('<a href="docs/a.md">a</a>', repo)).toBe(`<a href="${site}/a">a</a>`);
    expect(absolutize("[tape](./docs/demo.tape)", repo)).toBe(`[tape](${blob}/docs/demo.tape)`);
  });

  it("rewrites reference-style definitions and keeps link titles", () => {
    expect(absolutize('[a]: ./docs/a.md "A"\n', repo)).toBe(`[a]: ${site}/a "A"\n`);
    expect(absolutize('[a](./docs/a.md "A")', repo)).toBe(`[a](${site}/a "A")`);
  });

  it("leaves absolute URLs, anchors, mailto and code alone", () => {
    const keep = [
      "[gh](https://github.com/o/r)",
      "[docs](https://patilswapnilv.github.io/ebbgate/)",
      "[top](#quickstart)",
      "[mail](mailto:a@b.c)",
      "`[not](./a-link.md)`",
      "```md\n[not](./a-link.md)\n```",
      "1. Step:\n\n   ```bash\n   echo [not](./a-link.md)\n   ```\n\n   Then [yes](#x).",
    ].join("\n");
    expect(absolutize(keep, repo)).toBe(keep);
  });
});
