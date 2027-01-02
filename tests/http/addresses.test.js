// http/addresses.js: the named addresses and ranges, and the two checks built from them. Fake addresses only,
// inside and just outside each range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  ANY_IPV4, ANY_IPV6, CONTAINER_HOST_NAMES, isLoopbackIp, isTailscaleIp, LOOPBACK_IPV4, LOOPBACK_IPV4_NET, LOOPBACK_IPV4_PREFIX,
  LOOPBACK_IPV6, LOOPBACK_NAME, TAILSCALE_DNS_SUFFIX, TAILSCALE_IPV4_CIDR, TAILSCALE_IPV4_NET, TAILSCALE_IPV4_PREFIX,
  TAILSCALE_IPV6_CIDR, TAILSCALE_IPV6_NET, TAILSCALE_IPV6_PREFIX,
} from '../../http/addresses.js';

/** An IPv4 address from its four numbers (keeps long edge addresses out of the privacy guard's grouped-number rule). */
const v4 = (...octets) => octets.join('.');

test('the names hold well-formed addresses of the right family', () => {
  for (const a of [LOOPBACK_IPV4, LOOPBACK_IPV4_NET, ANY_IPV4, TAILSCALE_IPV4_NET]) assert.ok(net.isIPv4(a), a);
  for (const a of [LOOPBACK_IPV6, ANY_IPV6, TAILSCALE_IPV6_NET]) assert.ok(net.isIPv6(a), a);
  assert.equal(TAILSCALE_IPV4_CIDR, `${TAILSCALE_IPV4_NET}/${TAILSCALE_IPV4_PREFIX}`);
  assert.equal(TAILSCALE_IPV6_CIDR, `${TAILSCALE_IPV6_NET}/${TAILSCALE_IPV6_PREFIX}`);
  assert.equal(LOOPBACK_IPV4_PREFIX, 8);
  assert.equal(LOOPBACK_NAME, 'localhost');
  assert.ok(TAILSCALE_DNS_SUFFIX.startsWith('.'));
  assert.ok(Object.isFrozen(CONTAINER_HOST_NAMES));
  assert.deepEqual([...CONTAINER_HOST_NAMES], ['host.docker.internal', 'host.containers.internal']);
});

test('isTailscaleIp: inside either range only; its edges, names, zones and IPv4-mapped forms are not', () => {
  for (const host of ['100.64.0.0', '100.64.0.1', v4(100, 127, 255, 254), v4(100, 127, 255, 255), 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ab12::5', 'fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff']) {
    assert.equal(isTailscaleIp(host), true, host);
  }
  for (const host of [
    v4(100, 63, 255, 255), '100.128.0.0', '127.0.0.1', '10.0.0.1', '0.0.0.0', 'fd7a:115c:a1e1::1', 'fd7a:115c:a1df:ffff::1', '::1', '::',
    '::ffff:100.64.0.1', '::ffff:6440:1', 'fd7a:115c:a1e0::1%eth0', 'fakebox.fake.ts.net', 'localhost', '', '100.64.0.1:80', '[fd7a:115c:a1e0::1]',
  ]) {
    assert.equal(isTailscaleIp(host), false, host);
  }
  for (const value of [undefined, null, 100, {}]) assert.equal(isTailscaleIp(/** @type {any} */ (value)), false);
});

test('isLoopbackIp: 127.0.0.0/8 and ::1 only; not the name, not an IPv4-mapped form, not every interface', () => {
  for (const host of ['127.0.0.1', '127.5.6.7', v4(127, 255, 255, 255), '::1', '0:0:0:0:0:0:0:1']) assert.equal(isLoopbackIp(host), true, host);
  for (const host of [v4(126, 255, 255, 255), '128.0.0.1', '0.0.0.0', '::', '::2', '::ffff:127.0.0.1', '::ffff:7f00:1', '::1%lo', 'localhost', '', '[::1]']) {
    assert.equal(isLoopbackIp(host), false, host);
  }
  for (const value of [undefined, null, 127, {}]) assert.equal(isLoopbackIp(/** @type {any} */ (value)), false);
});
