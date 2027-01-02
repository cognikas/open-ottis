// The network addresses and ranges the code checks against, each named once (docs/phase-3.md §9): loopback, every
// interface, Tailscale's ranges and the container runtimes' names for the host. Shared by the panel, the tools
// service, the harness and the scripts. Pure: no I/O.
import net from 'node:net';

/** Loopback: the address a process on this host (or in this container) listens on by default. */
export const LOOPBACK_IPV4 = '127.0.0.1';
export const LOOPBACK_IPV6 = '::1';
/** The name every system resolves to loopback. */
export const LOOPBACK_NAME = 'localhost';
/** The whole IPv4 loopback network, 127.0.0.0/8. */
export const LOOPBACK_IPV4_NET = '127.0.0.0';
export const LOOPBACK_IPV4_PREFIX = 8;

/** Every interface (the unspecified address): a listen address only, never a peer or a target. */
export const ANY_IPV4 = '0.0.0.0';
export const ANY_IPV6 = '::';

/** Tailscale's IPv4 range (its CGNAT block), 100.64.0.0/10. */
export const TAILSCALE_IPV4_NET = '100.64.0.0';
export const TAILSCALE_IPV4_PREFIX = 10;
export const TAILSCALE_IPV4_CIDR = `${TAILSCALE_IPV4_NET}/${TAILSCALE_IPV4_PREFIX}`;
/** Tailscale's IPv6 range (its ULA block), fd7a:115c:a1e0::/48. */
export const TAILSCALE_IPV6_NET = 'fd7a:115c:a1e0::';
export const TAILSCALE_IPV6_PREFIX = 48;
export const TAILSCALE_IPV6_CIDR = `${TAILSCALE_IPV6_NET}/${TAILSCALE_IPV6_PREFIX}`;
/** Tailscale's MagicDNS names end with this. */
export const TAILSCALE_DNS_SUFFIX = '.ts.net';

/** Docker's and Podman's names for the host, from inside a container. */
export const CONTAINER_HOST_NAMES = Object.freeze(['host.docker.internal', 'host.containers.internal']);

// One list per family: an IPv4 rule also matches an IPv4-mapped IPv6 address (::ffff:a.b.c.d), and neither check
// below may accept one.
const LOOPBACK_V4 = new net.BlockList();
LOOPBACK_V4.addSubnet(LOOPBACK_IPV4_NET, LOOPBACK_IPV4_PREFIX, 'ipv4');
const LOOPBACK_V6 = new net.BlockList();
LOOPBACK_V6.addAddress(LOOPBACK_IPV6, 'ipv6');
const TAILSCALE_V4 = new net.BlockList();
TAILSCALE_V4.addSubnet(TAILSCALE_IPV4_NET, TAILSCALE_IPV4_PREFIX, 'ipv4');
const TAILSCALE_V6 = new net.BlockList();
TAILSCALE_V6.addSubnet(TAILSCALE_IPV6_NET, TAILSCALE_IPV6_PREFIX, 'ipv6');

/**
 * An IP literal checked against one list per family; a name, a zone or an IPv4-mapped IPv6 address is not in either.
 * @param {string} host  without IPv6 brackets
 * @param {net.BlockList} v4
 * @param {net.BlockList} v6
 */
function inFamilyList(host, v4, v6) {
  if (typeof host !== 'string' || host.includes('%')) return false;
  if (net.isIPv4(host)) return v4.check(host, 'ipv4');
  if (net.isIPv6(host)) return v6.check(host, 'ipv6');
  return false;
}

/** 127.0.0.0/8 or ::1. @param {string} host  an IP literal, without IPv6 brackets */
export const isLoopbackIp = (host) => inFamilyList(host, LOOPBACK_V4, LOOPBACK_V6);

/** In Tailscale's IPv4 or IPv6 range. @param {string} host  an IP literal, without IPv6 brackets */
export const isTailscaleIp = (host) => inFamilyList(host, TAILSCALE_V4, TAILSCALE_V6);
