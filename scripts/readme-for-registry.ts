// Makes README.md displayable on a package registry page, for the duration of `npm pack` / `npm publish`.
//
// The README uses relative paths (docs/screenshots/mixer-light.png, docs/ui/README.md) so that it works
// on GitHub for every branch and in a checkout. A registry page (GitHub Packages, npmjs.com) shows the
// README out of the tarball, where those paths lead nowhere and the pictures are broken. So:
//
//   prepack   copies README.md aside and rewrites its relative links and images to absolute GitHub URLs
//   postpack  puts the original back, so the working tree is never left modified
//
// Pictures become raw.githubusercontent.com URLs and everything else github.com/.../blob/... ones, at a
// git ref: the release tag when this runs in the tag-triggered release workflow (the pictures then match
// the published version for good), `main` otherwise.
//
//   tsx scripts/readme-for-registry.ts rewrite | restore

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const README = join(ROOT, "README.md");
// Hidden on purpose: npm packs every file named README* whatever package.json "files" says.
const BACKUP = join(ROOT, ".prepack-readme-backup");

const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i;

/** `owner/name` of the GitHub repository, from package.json's `repository.url`. */
export function repoSlug(repositoryUrl: string): string {
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(repositoryUrl);
  if (!m?.[1]) throw new Error(`Not a GitHub repository URL: ${repositoryUrl}`);
  return m[1];
}

function isRelative(target: string): boolean {
  return target !== "" && !/^([a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(target);
}

/** A relative target made absolute; one that climbs out of the repository (`../x`) is left as it is. */
function absolute(rawTarget: string, repo: string, ref: string): string {
  const target = rawTarget.replace(/^<(.*)>$/, "$1");
  const cut = target.search(/[?#]/);
  const pathPart = cut === -1 ? target : target.slice(0, cut);
  const suffix = cut === -1 ? "" : target.slice(cut);
  const path = posix.normalize(pathPart);
  if (pathPart === "" || path.startsWith("../") || path === "..") return rawTarget;
  const kept = pathPart.endsWith("/") && !path.endsWith("/") ? `${path}/` : path;
  if (IMAGE.test(kept)) return `https://raw.githubusercontent.com/${repo}/${ref}/${kept}${suffix}`;
  return `https://github.com/${repo}/${kept.endsWith("/") ? "tree" : "blob"}/${ref}/${kept}${suffix}`;
}

const rewriteTarget = (target: string, repo: string, ref: string): string => (isRelative(target.replace(/^</, "")) ? absolute(target, repo, ref) : target);

/** A `srcset` is a comma-separated list of `url [descriptor]`. */
function rewriteSrcset(value: string, repo: string, ref: string): string {
  return value
    .split(",")
    .map((candidate) => {
      const [url, ...rest] = candidate.trim().split(/\s+/);
      return [url === undefined ? "" : rewriteTarget(url, repo, ref), ...rest].join(" ");
    })
    .join(", ");
}

/**
 * Rewrites the relative targets of markdown links and images (`](path)`), of reference definitions
 * (`[ref]: path`) and of HTML `src`, `srcset` and `href` attributes (either quote, any case). Fenced code
 * blocks and inline code are left alone.
 */
export function absolutizeReadme(markdown: string, repo: string, ref: string): string {
  // The fence being inside, as its marker: it closes on the same character, at least as long.
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence === null && marker) {
        fence = marker;
        return line;
      }
      if (fence !== null) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^\s*(`+|~+)\s*$/.test(line)) fence = null;
        return line;
      }
      // Odd-numbered pieces of a split on backticks are inline code.
      return line
        .split(/(`[^`]*`)/)
        .map((piece) =>
          piece.startsWith("`")
            ? piece
            : piece
                // One level of parentheses in a path is allowed: [a](docs/x(1).md)
                .replace(/(\]\()((?:[^()\s]|\([^()\s]*\))+)/g, (_all, open: string, target: string) => open + rewriteTarget(target, repo, ref))
                .replace(/^(\s{0,3}\[(?!\^)[^\]]+\]:\s*)(\S+)/, (_all, open: string, target: string) => open + rewriteTarget(target, repo, ref))
                .replace(/\b(src|href)=(["'])([^"']*)\2/gi, (_all, attr: string, quote: string, target: string) => `${attr}=${quote}${rewriteTarget(target, repo, ref)}${quote}`)
                .replace(/\bsrcset=(["'])([^"']*)\1/gi, (_all, quote: string, value: string) => `srcset=${quote}${rewriteSrcset(value, repo, ref)}${quote}`),
        )
        .join("");
    })
    .join("\n");
}

function main(): void {
  const mode = process.argv[2];
  if (mode === "rewrite") {
    // A leftover backup means a previous pack died before postpack: its backup is the real README. Put it
    // back only if the README is still what that pack wrote; anything else is an edit made since, which a
    // stale backup must not overwrite.
    if (existsSync(BACKUP)) {
      const pkgUrl = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { repository: { url: string } }).repository.url;
      const current = readFileSync(README, "utf8");
      const backup = readFileSync(BACKUP, "utf8");
      const written = (atRef: string): string => absolutizeReadme(backup, repoSlug(pkgUrl), atRef);
      const untouched = current === backup || current === written("main") || (process.env.GITHUB_REF_NAME ? current === written(process.env.GITHUB_REF_NAME) : false);
      if (!untouched) {
        console.error(`README.md changed since an interrupted pack, so ${BACKUP.replace(`${ROOT}/`, "")} was not restored over it. Merge by hand, then delete that file.`);
        process.exit(1);
      }
      renameSync(BACKUP, README);
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { repository: { url: string } };
    const ref = process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME ? process.env.GITHUB_REF_NAME : "main";
    copyFileSync(README, BACKUP);
    writeFileSync(README, absolutizeReadme(readFileSync(README, "utf8"), repoSlug(pkg.repository.url), ref));
    console.log(`README.md: relative links made absolute (${repoSlug(pkg.repository.url)}@${ref}) for the package page`);
  } else if (mode === "restore") {
    if (existsSync(BACKUP)) renameSync(BACKUP, README);
  } else {
    console.error("usage: readme-for-registry.ts rewrite | restore");
    process.exit(2);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
