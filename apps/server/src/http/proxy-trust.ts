/**
 * Which peers may set X-Forwarded-For (and -Proto/-Host) in enterprise mode's
 * default "auto" setting: loopback, and private addresses that are not agent
 * containers. Agent containers reach the server directly on the agents'
 * Docker network, so trusting them would let an agent pick its own client IP
 * (and slip past the sign-in rate limits).
 *
 * The runtime module reports the agents' network subnets once Docker has been
 * looked for; until then only loopback is trusted.
 */
import { BlockList, isIPv4, isIPv6 } from "node:net";

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** "::ffff:10.0.0.1" -> "10.0.0.1". */
function normalize(address: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return m ? m[1]! : address;
}

function family(address: string): "ipv4" | "ipv6" | null {
  return isIPv4(address) ? "ipv4" : isIPv6(address) ? "ipv6" : null;
}

export class ProxyTrust {
  private readonly agents = new BlockList();
  private known = false;

  /** Subnets of the Docker networks agent containers use (an empty list: Docker has been looked for, none yet). */
  addAgentNetworks(subnets: string[]): void {
    for (const subnet of subnets) {
      const [base, bits] = subnet.split("/");
      const type = base ? family(base) : null;
      const prefix = Number(bits);
      if (type && Number.isInteger(prefix)) this.agents.addSubnet(base!, prefix, type);
    }
    this.known = true;
  }

  /** Whether a peer at this address may act as a reverse proxy. */
  trusts(address: string): boolean {
    const addr = normalize(address);
    const type = family(addr);
    if (!type) return false;
    if (LOOPBACK.check(addr, type)) return true;
    return this.known && PRIVATE.check(addr, type) && !this.agents.check(addr, type);
  }
}
