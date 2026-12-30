import { z } from "zod";

/** What a change asked about beforehand was told to do, in a body (`confirmedAsks`: a dry run's `asks.told`, a 403's `told`): see ToldAsk. */
export const CONFIRMED_ASKS = z.array(z.object({ ask: z.string(), devices: z.number().int().min(0).optional() })).optional();
