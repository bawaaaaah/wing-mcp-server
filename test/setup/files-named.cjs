// Whether a mocha command line names test files itself (.mocharc.cjs adds the whole suite only when
// it does not). CommonJS: .mocharc.cjs requires it.

/**
 * Mocha's options that take a value (`--grep x`: x is no file), with their aliases, as of mocha 12:
 * what is used when mocha's own list (an internal file, not part of its API) cannot be read.
 */
const FALLBACK_VALUED = Object.freeze([
  "config", "fgrep", "f", "grep", "g", "package", "reporter", "R", "ui", "u", "slow", "s", "timeout", "t", "timeouts",
  "retries", "jobs", "j", "extension", "file", "global", "globals", "ignore", "exclude", "node-option", "n",
  "reporter-option", "reporter-options", "O", "require", "r", "spec", "watch-files", "watch-ignore",
]);

/** Mocha's internal list of its options, read where it is in mocha 12. */
const loadMochaMetadata = () => require("mocha/lib/cli/run-option-metadata.cjs");

/**
 * The options that take a value, from mocha's own list (`load`), or FALLBACK_VALUED when that list
 * cannot be read or has not the expected shape (a mocha that moved or renamed it): a run then still
 * starts, and takes the right files for every option mocha 12 has.
 */
function valuedOptions(load = loadMochaMetadata) {
  try {
    const { aliases, types } = load();
    const valued = new Set();
    for (const name of [...types.string, ...types.number, ...types.array]) {
      valued.add(name);
      for (const alias of (aliases && aliases[name]) || []) valued.add(alias);
    }
    if (valued.size > 0) return valued;
  } catch {
    // below
  }
  return new Set(FALLBACK_VALUED);
}

/**
 * Whether the command line (`argv`, without node and mocha) names test files itself (`mocha
 * test/a.test.ts`, `--spec x`): mocha adds a config's `spec` to those named.
 */
function filesNamed(argv, valued = valuedOptions()) {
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

module.exports = { filesNamed, valuedOptions, FALLBACK_VALUED };
