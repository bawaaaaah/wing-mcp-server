// Console A's address, as show mode's gates and the bridge's record compare it.

import { consoleHost } from "../wing-console-address.js";

/** Console A's address, as the gates compare it (and read it: ConfigGate.inputs). */
export interface ConsoleAAddress {
  host: string;
  oscPort: number;
}
export const consoleAAddress = (config: ConsoleAAddress): ConsoleAAddress => ({ host: consoleHost(config.host), oscPort: config.oscPort });
