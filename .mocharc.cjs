// Mocha's settings for every run: `npm test` (plain `mocha`), an IDE's runner, `npx mocha
// test/some.test.ts`, from the repository's root or one of its folders. The setup files make runs
// deterministic: an unhandled error fails the run (no-unhandled-errors), and "this machine" is a fixed
// identity, not the developer's own interfaces (machine-identity). Paths are absolute (from this
// file's folder), so a run started from a subfolder finds them; globs take forward slashes only.
const path = require("node:path");

const fromRoot = (...segments) => path.join(__dirname, ...segments).split(path.sep).join("/");

// Whether the command line names test files itself (`mocha test/a.test.ts`, `--grep x` names none):
// read with mocha's own list of the options that take a value, or a copy of it when mocha's internal
// file cannot be read (test/setup/files-named.cjs).
const { filesNamed } = require(path.join(__dirname, "test", "setup", "files-named.cjs"));

module.exports = {
  "node-option": ["import=tsx"],
  require: [fromRoot("test", "setup", "no-unhandled-errors.ts"), fromRoot("test", "setup", "machine-identity.ts")],
  // The whole suite when no file is named (`npx mocha`, `npm test`).
  ...(filesNamed(process.argv.slice(2)) ? {} : { spec: [fromRoot("test", "**", "*.test.ts")] }),
  extension: ["ts"],
  recursive: true,
  timeout: 20000,
};
