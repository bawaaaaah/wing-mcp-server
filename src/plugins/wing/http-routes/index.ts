// The dashboard's REST API for the WING plugin, mounted by the gateway under /api/plugins/wing
// (behind its bearer-token check). Each module owns one area of the console; they are registered in
// the order the routes used to appear in the single file they came from. Only routes inside one
// module overlap (a literal segment next to a parameter, e.g. /talkback/assign and
// /talkback/:source), so the order between modules does not change what matches.
//
// Error statuses, the same in every module (and in the gateway's own routes): 400 a request that
// cannot be read (a body or path parameter of the wrong shape); 422 a well-formed request whose value
// is refused (WingValueError); 403 show mode asking for `confirm: true` (with `reasons`) or refusing
// on a path without one; 404 a named thing that does not exist; 409 a conflict; 413 too large; 502
// the console could not be reached or did not answer in time (a WingError, a socket error); 503 the
// plugin stopping; 500 the server's own failure, any other error, with a generic message (the error
// is logged). Every route's catch goes through shared.ts's sendRouteError, which applies them.

import type { Router } from "express";
import { refuseDryRunBesideBody } from "../../../core/dry-run.js";
import type { WingPluginContext } from "../wing-plugin.js";
import { registerAutoEqRoutes } from "./auto-eq.js";
import { registerAutomationRoutes } from "./automation.js";
import { registerBridgeRoutes } from "./bridge.js";
import { registerConsoleRoutes } from "./console.js";
import { registerIoRoutes } from "./io.js";
import { registerMediaRoutes } from "./media.js";
import { registerMixerRoutes } from "./mixer.js";
import { registerMonitoringRoutes } from "./monitoring.js";
import { registerOverviewRoutes } from "./overview.js";
import { registerParamPanelsRoutes } from "./param-panels.js";
import { registerProcessingRoutes } from "./processing.js";
import { registerScenesPresetsRoutes } from "./scenes-presets.js";
import { registerSyncRoutes } from "./sync.js";
import { registerWritesRoutes } from "./writes.js";

export function registerWingHttpRoutes(router: Router, ctx: WingPluginContext): void {
  router.use(refuseDryRunBesideBody);
  registerOverviewRoutes(router, ctx);
  registerMediaRoutes(router, ctx);
  registerMixerRoutes(router, ctx);
  registerParamPanelsRoutes(router, ctx);
  registerProcessingRoutes(router, ctx);
  registerIoRoutes(router, ctx);
  registerAutomationRoutes(router, ctx);
  registerAutoEqRoutes(router, ctx);
  registerConsoleRoutes(router, ctx);
  registerMonitoringRoutes(router, ctx);
  registerWritesRoutes(router, ctx);
  registerScenesPresetsRoutes(router, ctx);
  registerBridgeRoutes(router, ctx);
  registerSyncRoutes(router, ctx);
}
