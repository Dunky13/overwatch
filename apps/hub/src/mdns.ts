import { networkInterfaces } from "node:os";
import { Bonjour } from "bonjour-service";

// Advertises _overwatch._tcp so daemons on the LAN can locate the hub. Never throws: discovery is optional.
export function advertiseHub(
  opts: { port: number; publicUrl: string; warn: (msg: string) => void },
  listInterfaces: () => unknown = networkInterfaces,
): () => void {
  // multicast-dns enumerates interfaces from a socket event, where a failure (e.g. a sandbox without
  // AF_NETLINK: errno 97) escapes any try/catch and kills the process. Probe once up front instead.
  try {
    listInterfaces();
  } catch (e) {
    opts.warn(
      `mDNS advertisement disabled: cannot list network interfaces (${e instanceof Error ? e.message : String(e)})`,
    );
    return () => {};
  }
  try {
    const bonjour = new Bonjour(undefined, (e: unknown) =>
      opts.warn(`mDNS error: ${e instanceof Error ? e.message : String(e)}`),
    );
    bonjour.publish({
      name: "Overwatch hub",
      type: "overwatch",
      protocol: "tcp",
      port: opts.port,
      txt: { url: opts.publicUrl, v: "1" },
    });
    return () => bonjour.destroy();
  } catch (e) {
    opts.warn(`mDNS advertisement disabled: ${e instanceof Error ? e.message : String(e)}`);
    return () => {};
  }
}
