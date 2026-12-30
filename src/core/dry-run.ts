// A dry run asked for where no route reads it: refused rather than the change made.

import express, { type RequestHandler } from "express";

const READS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether `key` is how a client spells a dry run, as the routes that take one name it or not: dryRun, dry_run, dry-run, "dryRun ", dryRun[], dryRun[0]. */
export function namesDryRun(key: string): boolean {
  return key.replace(/\[.*$/s, "").replace(/[^a-z]/gi, "").toLowerCase() === "dryrun";
}

/**
 * Refuses (400) a write whose query string asks for a dry run (`?dryRun=true`, `?dry_run=1`, however it is spelled):
 * a route that takes one reads it in the body, and would make the change the client asked to look at.
 */
export const refuseQueryDryRun: RequestHandler = (req, res, next) => {
  if (!READS.has(req.method) && Object.keys(req.query).some(namesDryRun)) {
    res.status(400).json({ error: "dryRun: not taken in the query string, and nothing was changed. Where a route takes it, send dryRun: true in the JSON body." });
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

/** The JSON body of a write route that takes no dry run, one that reads no body included: asked for one, it is refused (400), not dropped and the change made. */
export function jsonBody(options?: Parameters<typeof express.json>[0]): RequestHandler[] {
  return [express.json(options), refuseBodyDryRun];
}

const refuseOtherBody: RequestHandler = (req, res, next) => {
  if (typeof req.body === "string" && req.body !== "") {
    res.status(400).json({ error: "The body must be JSON (Content-Type: application/json), and nothing was changed." });
    return;
  }
  next();
};

/** The JSON body of a route that takes a dry run, or says in its own words that it takes none: any other body (text, a form) is refused (400), as a dryRun in it would not be read. */
export const jsonBodyOnly: readonly RequestHandler[] = [express.json(), express.text({ type: () => true }), refuseOtherBody];
