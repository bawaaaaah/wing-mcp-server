// The README is read from the npm tarball on the registry page, where relative paths lead nowhere:
// scripts/readme-for-registry.ts makes them absolute for `npm pack` / `npm publish` only.

import { expect } from "chai";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { absolutizeReadme, repoSlug } from "../../scripts/readme-for-registry.js";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = "acme/widget";
const run = (md: string, ref = "main"): string => absolutizeReadme(md, REPO, ref);

describe("README for the registry page", () => {
  it("reads the owner/name out of a repository URL", () => {
    expect(repoSlug("git+https://github.com/acme/widget.git")).to.equal("acme/widget");
    expect(repoSlug("https://github.com/acme/widget")).to.equal("acme/widget");
    expect(() => repoSlug("https://example.com/x")).to.throw();
  });

  it("sends pictures to raw.githubusercontent.com and other files to github.com/blob", () => {
    expect(run("![a](docs/shot.png)")).to.equal("![a](https://raw.githubusercontent.com/acme/widget/main/docs/shot.png)");
    expect(run("[g](docs/ui/README.md)")).to.equal("[g](https://github.com/acme/widget/blob/main/docs/ui/README.md)");
    expect(run("[d](docs/ui/)")).to.equal("[d](https://github.com/acme/widget/tree/main/docs/ui/)");
    expect(run("[l](./LICENSE)")).to.equal("[l](https://github.com/acme/widget/blob/main/LICENSE)");
  });

  it("keeps a fragment and pins the ref it is given", () => {
    expect(run("[c](docs/configuration.md#pluginswing)", "v1.2.3")).to.equal("[c](https://github.com/acme/widget/blob/v1.2.3/docs/configuration.md#pluginswing)");
  });

  it("rewrites HTML src, srcset and href", () => {
    const out = run('<a href="docs/ui/mixer.md"><picture><source srcset="docs/a-dark.png"><img src="docs/a-light.png"></picture></a>');
    expect(out).to.contain('href="https://github.com/acme/widget/blob/main/docs/ui/mixer.md"');
    expect(out).to.contain('srcset="https://raw.githubusercontent.com/acme/widget/main/docs/a-dark.png"');
    expect(out).to.contain('src="https://raw.githubusercontent.com/acme/widget/main/docs/a-light.png"');
  });

  it("leaves absolute URLs, anchors, mail links and root paths alone", () => {
    for (const same of ["[a](https://x.test/a.png)", "[a](#install)", "[a](mailto:a@b.c)", "[a](//cdn.test/a.png)", "[a](/abs/path)", '<img src="https://x.test/a.png">']) {
      expect(run(same)).to.equal(same);
    }
  });

  it("does not touch fenced or inline code", () => {
    const md = "```\n[a](docs/x.md)\n```\nuse `[a](docs/x.md)` like that, or [b](docs/y.md)";
    expect(run(md)).to.equal("```\n[a](docs/x.md)\n```\nuse `[a](docs/x.md)` like that, or [b](https://github.com/acme/widget/blob/main/docs/y.md)");
  });

  it("handles parentheses, angle brackets, queries, reference links, single quotes and srcset lists", () => {
    expect(run("[a](docs/x(1).md)")).to.equal("[a](https://github.com/acme/widget/blob/main/docs/x(1).md)");
    expect(run("[a](<docs/my.md>)")).to.equal("[a](https://github.com/acme/widget/blob/main/docs/my.md)");
    expect(run("![a](docs/a.png?raw=true)")).to.equal("![a](https://raw.githubusercontent.com/acme/widget/main/docs/a.png?raw=true)");
    expect(run("[ref]: docs/ref.md")).to.equal("[ref]: https://github.com/acme/widget/blob/main/docs/ref.md");
    expect(run("<img SRC='docs/a.png'>")).to.equal("<img SRC='https://raw.githubusercontent.com/acme/widget/main/docs/a.png'>");
    expect(run('<img srcset="docs/a.png 1x, docs/b.png 2x">')).to.equal(
      '<img srcset="https://raw.githubusercontent.com/acme/widget/main/docs/a.png 1x, https://raw.githubusercontent.com/acme/widget/main/docs/b.png 2x">',
    );
  });

  it("normalises ./ and leaves a path that climbs out of the repository", () => {
    expect(run("[a](docs/../LICENSE)")).to.equal("[a](https://github.com/acme/widget/blob/main/LICENSE)");
    expect(run("[a](../x.md)")).to.equal("[a](../x.md)");
  });

  it("closes a fence only on a marker of the same kind, at least as long", () => {
    const md = "````\n```\n[a](docs/x.md)\n```\n````\n[b](docs/y.md)\n~~~\n[c](docs/z.md)\n```\n[d](docs/w.md)\n~~~\n[e](docs/v.md)";
    const out = run(md).split("\n");
    expect(out[2]).to.equal("[a](docs/x.md)");
    expect(out[5]).to.contain("https://github.com/acme/widget/blob/main/docs/y.md");
    expect(out[6 + 1]).to.equal("[c](docs/z.md)");
    expect(out[6 + 3]).to.equal("[d](docs/w.md)");
    expect(out[11]).to.contain("https://github.com/acme/widget/blob/main/docs/v.md");
  });

  it("leaves no relative link or picture in this repository's own README", () => {
    const out = absolutizeReadme(readFileSync(path.join(REPO_ROOT, "README.md"), "utf8"), REPO, "main");
    const outsideCode = out.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    const targets = [...outsideCode.matchAll(/\]\(([^)\s]+)/g)].map((m) => m[1] as string);
    targets.push(...[...outsideCode.matchAll(/\b(?:src|srcset|href)="([^"]+)"/g)].map((m) => m[1] as string));
    const relative = targets.filter((t) => !/^([a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(t));
    expect(relative, "relative targets left").to.deep.equal([]);
  });

  it("leaves footnote definitions alone", () => {
    const md = "Text[^1].\n\n[^1]: See docs/x.md for details\n";
    expect(run(md)).to.equal(md);
  });
});
