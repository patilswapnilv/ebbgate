import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

type Absolutize = (markdown: string, repo: { url: string; ref: string }) => string;

const script = fileURLToPath(new URL("../../../scripts/npm-readme.mjs", import.meta.url));
const repo = { url: "https://github.com/o/r", ref: "v1.2.3" };
const blob = "https://github.com/o/r/blob/v1.2.3";
const tree = "https://github.com/o/r/tree/v1.2.3";
const raw = "https://raw.githubusercontent.com/o/r/v1.2.3";

describe("absolutizeLinks", () => {
  let absolutize: Absolutize;
  beforeAll(async () => {
    absolutize = ((await import(pathToFileURL(script).href)) as { absolutizeLinks: Absolutize })
      .absolutizeLinks;
  });

  it("points relative Markdown links at the file on GitHub", () => {
    expect(absolutize("See [policy](./docs/policy.md).", repo)).toBe(
      `See [policy](${blob}/docs/policy.md).`,
    );
    expect(absolutize("[x](docs/a.md#part) [y](./LICENSE)", repo)).toBe(
      `[x](${blob}/docs/a.md#part) [y](${blob}/LICENSE)`,
    );
  });

  it("uses tree/ for directories and raw URLs for images", () => {
    expect(absolutize("[ex](./examples/compose/)", repo)).toBe(`[ex](${tree}/examples/compose/)`);
    expect(absolutize("![demo](./docs/demo.gif)", repo)).toBe(`![demo](${raw}/docs/demo.gif)`);
    expect(absolutize('<img src="./docs/demo.gif" alt="d">', repo)).toBe(
      `<img src="${raw}/docs/demo.gif" alt="d">`,
    );
    expect(absolutize('<a href="docs/a.md">a</a>', repo)).toBe(`<a href="${blob}/docs/a.md">a</a>`);
  });

  it("rewrites reference-style definitions and keeps link titles", () => {
    expect(absolutize('[a]: ./docs/a.md "A"\n', repo)).toBe(`[a]: ${blob}/docs/a.md "A"\n`);
    expect(absolutize('[a](./docs/a.md "A")', repo)).toBe(`[a](${blob}/docs/a.md "A")`);
  });

  it("leaves absolute URLs, anchors, mailto and code alone", () => {
    const keep = [
      "[gh](https://github.com/o/r)",
      "[top](#quickstart)",
      "[mail](mailto:a@b.c)",
      "`[not](./a-link.md)`",
      "```md\n[not](./a-link.md)\n```",
      "1. Step:\n\n   ```bash\n   echo [not](./a-link.md)\n   ```\n\n   Then [yes](#x).",
    ].join("\n");
    expect(absolutize(keep, repo)).toBe(keep);
  });
});
