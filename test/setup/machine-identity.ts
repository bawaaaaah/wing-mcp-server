/**
 * The tests' "this machine" (see setMachineIdentity in wing-config.ts): loopback only, a host name
 * no test uses. The suite then judges a console's address the same way on every machine, whatever
 * its own interfaces (a developer's LAN address may be one the tests use for a remote console).
 */
import { setMachineIdentity, type MachineIdentity } from "../../src/plugins/wing/wing-config.js";

export const TEST_MACHINE: MachineIdentity = { addresses: () => ["127.0.0.1", "::1"], hostname: () => "wing-test-machine.invalid" };

setMachineIdentity(TEST_MACHINE);
