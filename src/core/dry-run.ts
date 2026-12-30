// A dry run asked for where no route reads it: refused rather than the change made.

import type { RequestHandler } from "express";

const READS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses (400) a write whose query string asks for a dry run (`?dryRun=true`, `?dryRun=1`, in any case):
 * a route that takes one reads it in the body, and would make the change the client asked to look at.
 */
export const refuseQueryDryRun: RequestHandler = (req, res, next) => {
  if (!READS.has(req.method) && Object.keys(req.query).some((key) => key.toLowerCase() === "dryrun")) {
    res.status(400).json({ error: "dryRun: not taken in the query string, and nothing was changed. Where a route takes it, send dryRun: true in the JSON body." });
    return;
  }
  next();
};
