// A dry run asked for where no route reads it: refused rather than the change made.

import express, { type Request, type RequestHandler } from "express";

const READS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * `dryrun` as a word of its own, once a key is split in words: at the start or end of one on both sides, so not the
 * middle of `laundryRunner`. Its letters may be apart, and the words a client puts around it glued to it (isdryrun,
 * nodryrun, dryrunenabled, dryruns): those listed alone, each side of them being the end of a word too, so that no
 * longer word is taken for one.
 */
const DRY_RUN = /(?:^| )(?:is|x|do|no|use|with)?d ?r ?y ?r ?u ?n(?:s|only|mode|enabled)?(?: |$)/;

/**
 * Whether `key` is how a client spells a dry run, as the routes that take one name it or not. Taken for one:
 * - dryRun, dry_run, dry-run, "dryRun ", DRYRUN, and beside any other word set apart (isDryRun, x-dry-run, dryRunOnly);
 * - in the plural (dryRuns, dry_runs, dryruns);
 * - all in lowercase, glued to is, x, do, no, use or with before it, or to only, mode or enabled after it (usedryrun,
 *   nodryrun, dryrunenabled);
 * - in brackets or beside them (dryRun[], dryRun[0], [0]dryRun, [dryRun], a[dryRun]: the query string is not parsed
 *   further, and a body's key may be a form's);
 * - the same in full-width letters or with accents (NFKD).
 * Not taken for one: a longer word holding those letters (laundryRunner, foundryRun, dryRunner, dryRunning), and so, all in
 * lowercase, any word but those above glued to it (mydryrun), nothing telling the two apart.
 * Not seen: letters of another alphabet that look the same (a Cyrillic "у"), which no client types by mistake; a key
 * nested under another one of a JSON body ({"options": {"dryRun": true}}), only the body's own being read; and of a JSON
 * key given twice, the last one alone is there to read (JSON.parse): `{"dryRun": true, "dryRun": false}` is no dry run.
 */
export function namesDryRun(key: string): boolean {
  const words = key
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[^a-z]+/gi, " ")
    .toLowerCase();
  return DRY_RUN.test(words);
}

/** The query string names a dry run, as a parameter or as the value of one (`?mode=dryRun`): no write route takes a value that reads so. */
function queryAsks(req: Request): boolean {
  return Object.entries(req.query).some(([key, value]) => namesDryRun(key) || [value].flat().some((each) => typeof each === "string" && namesDryRun(each)));
}

/** A header does: by its name (`X-Dry-Run`, `Dry-Run`), or `Prefer`, which other APIs take one in, by its value (`Prefer: dry-run`; given twice, Node makes one of them). */
function headersAsk(req: Request): boolean {
  return Object.keys(req.headers).some(namesDryRun) || namesDryRun(String(req.headers.prefer ?? ""));
}

/**
 * Refuses (400) a write that asks for a dry run beside its body, however it is spelled, in the query string
 * (`?dryRun=true`, `?dry_run=1`, `?mode=dryRun`) or in a header, its value being `false` or not: a route that takes one
 * reads it in the body, and would make the change the client asked to look at. Not seen: one in the value of any
 * other header.
 */
export const refuseDryRunBesideBody: RequestHandler = (req, res, next) => {
  const where = READS.has(req.method) ? null : queryAsks(req) ? "the query string" : headersAsk(req) ? "a header" : null;
  if (where !== null) {
    res.status(400).json({ error: `dryRun: not taken in ${where}, and nothing was changed. Where a route takes it, send dryRun: true in the JSON body.` });
    return;
  }
  next();
};

const refuseBodyDryRun: RequestHandler = (req, res, next) => {
  const body: unknown = req.body;
  const key = typeof body === "object" && body !== null ? Object.keys(body).find(namesDryRun) : undefined;
  if (key !== undefined) {
    res.status(400).json({ error: `${key}: this route takes no dry run, and nothing was changed.` });
    return;
  }
  next();
};

/**
 * Any body but a JSON object is refused (400): what it asks for would not be read, a dryRun in it included. No body, and an
 * empty one (Content-Length: 0, as `fetch(url, { method: "POST" })` sends), is none: `req.body` undefined.
 */
const refuseOtherBody: RequestHandler = (req, res, next) => {
  if (req.body === "") {
    req.body = undefined;
  }
  const body: unknown = req.body;
  if (typeof body === "string") {
    res.status(400).json({ error: "The body must be JSON (Content-Type: application/json), and nothing was changed." });
    return;
  }
  if (Array.isArray(body)) {
    res.status(400).json({ error: "The body must be a JSON object, not a list, and nothing was changed." });
    return;
  }
  next();
};

/** The JSON body of a route that takes a dry run, or says in its own words that it takes none: any other body (text, a form, a list) is refused (400). */
export function jsonBodyOnly(options?: Parameters<typeof express.json>[0]): RequestHandler[] {
  return [express.json(options), express.text({ type: () => true }), refuseOtherBody];
}

/** The same for a write route that takes no dry run, one that reads no body included: asked for one, it is refused (400), not dropped and the change made. */
export function jsonBody(options?: Parameters<typeof express.json>[0]): RequestHandler[] {
  return [...jsonBodyOnly(options), refuseBodyDryRun];
}
