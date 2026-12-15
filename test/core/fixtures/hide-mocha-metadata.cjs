// Preloaded by mocharc.test.ts: mocha's internal run-option-metadata.cjs cannot be found, as in a
// mocha that moved it.
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (String(request).includes("run-option-metadata")) {
    const err = new Error(`Cannot find module '${request}'`);
    err.code = "MODULE_NOT_FOUND";
    throw err;
  }
  return resolve.call(this, request, ...rest);
};
