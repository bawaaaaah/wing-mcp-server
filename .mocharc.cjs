// Mocha's settings for every run: `npm test`, an IDE's runner, `npx mocha test/some.test.ts`. The
// setup files make runs deterministic: an unhandled error fails the run (no-unhandled-errors), and
// "this machine" is a fixed identity, not the developer's own interfaces (machine-identity).
module.exports = {
  "node-option": ["import=tsx"],
  require: ["test/setup/no-unhandled-errors.ts", "test/setup/machine-identity.ts"],
  recursive: true,
  timeout: 20000,
};
