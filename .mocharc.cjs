// Mocha's settings for every run: `npm test` (plain `mocha`), an IDE's runner, `npx mocha
// test/some.test.ts`, from the repository's root or one of its folders. The setup files make runs
// deterministic: an unhandled error fails the run (no-unhandled-errors), and "this machine" is a fixed
// identity, not the developer's own interfaces (machine-identity). Paths are absolute (from this
// file's folder), so a run started from a subfolder finds them; globs take forward slashes only.
const path = require("node:path");
const { aliases, types } = require("mocha/lib/cli/run-option-metadata.cjs");

const fromRoot = (...segments) => path.join(__dirname, ...segments).split(path.sep).join("/");

/**
 * Whether the command line names test files itself (`mocha test/a.test.ts`, `--spec x`): mocha adds
 * a config's `spec` to those named, so the whole suite is given only when none is. Read with mocha's
 * own list of the options that take a value (`--grep x`: x is no file).
 */
function filesNamed(argv) {
  const valued = new Set();
  for (const name of [...types.string, ...types.number, ...types.array]) {
    valued.add(name);
    for (const alias of aliases[name] ?? []) valued.add(alias);
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return i + 1 < argv.length;
    if (!arg.startsWith("-")) return true;
    const name = arg.replace(/^-+/, "");
    if (name === "spec" || name.startsWith("spec=")) return true;
    if (!name.includes("=") && valued.has(name)) i++;
  }
  return false;
}

module.exports = {
  "node-option": ["import=tsx"],
  require: [fromRoot("test", "setup", "no-unhandled-errors.ts"), fromRoot("test", "setup", "machine-identity.ts")],
  // The whole suite when no file is named (`npx mocha`, `npm test`).
  ...(filesNamed(process.argv.slice(2)) ? {} : { spec: [fromRoot("test", "**", "*.test.ts")] }),
  extension: ["ts"],
  recursive: true,
  timeout: 20000,
};
