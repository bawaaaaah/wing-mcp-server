import dgram from "node:dgram";
import net from "node:net";
import type { AddressInfo } from "node:net";

/** Whether `port` can be bound on UDP loopback: the bridge's discovery answers on the native port's number. */
async function udpFree(port: number): Promise<boolean> {
  const socket = dgram.createSocket("udp4");
  const free = await new Promise<boolean>((resolve) => {
    socket.once("error", () => resolve(false));
    socket.bind(port, "127.0.0.1", () => resolve(true));
  });
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return free;
}

/**
 * A loopback port for the native bridge, free on TCP (it listens there) and on UDP (its discovery does).
 * One found free on UDP alone may be held on TCP by a connection just closed, and the listener then fails.
 */
export async function freeNativePort(): Promise<number> {
  for (;;) {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const free = await udpFree(port);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (free) {
      return port;
    }
  }
}
