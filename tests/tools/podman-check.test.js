// scripts/podman-check.mjs, its pure part: the checks on a merged project shaped as `docker compose config
// --format json` gives it, here a fake one. Compose is not run. The fixed addresses are the override's; others are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkProject, parseConfigOutput, report } from '../../scripts/podman-check.mjs';
import { anchorsOf } from './compose-text.js';

/** The fixed addresses as docker-compose.podman.yml writes them (its anchors). */
const OVERRIDE = readFileSync(new URL('../../docker-compose.podman.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const { 'loop-address': LOOP_IP, 'relay-address': RELAY_IP } = Object.fromEntries(anchorsOf(OVERRIDE));

/** An IPv4 address from its four numbers (keeps 9-digit addresses out of the privacy guard's grouped-number rule). */
const v4 = (...octets) => octets.join('.');

const app = (extra) => ({ image: 'localhost/ottis-app-image:latest', pull_policy: 'never', restart: 'always', ...extra });

/** A merged project that passes every check. */
function good() {
  return {
    name: 'ottis',
    services: {
      mongo: { image: 'mongo:8.3.17', restart: 'always', networks: { db: null, db_loop: null, edge: null } },
      'mongo-init': { image: 'mongo:8.3.17', restart: 'no', networks: { db: null } },
      mongot: { image: 'mongodb/mongodb-community-search:1.79.1', restart: 'always', networks: { db: null } },
      openwa: { image: 'ghcr.io/rmyndharis/openwa:0.23.7', pull_policy: 'missing', restart: 'always', networks: { wa: null } },
      panel: { build: { context: '.' }, image: 'localhost/ottis-panel:latest', restart: 'always', networks: { db: null, panel_edge: null } },
      'ottis-tools': {
        build: { context: '.' }, image: 'localhost/ottis-app-image:latest', restart: 'always',
        networks: { db: null, tools: null, tools_edge: null, wa: null },
        extra_hosts: ['host.docker.internal=host-gateway'],
        environment: { OTTIS_BOX_LAN_URL: 'https://box.fake:8443' },
      },
      'ottis-listener': app({ networks: { db_listen: null, wa_listen: null } }),
      'ottis-loop': app({
        networks: { db_loop: {}, tools: {}, loop_box: { ipv4_address: LOOP_IP } },
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        user: 'node',
        environment: { OTTIS_BOX_LAN_URL: 'http://ottis-box-relay:8081', OTTIS_BOX_TAILSCALE_URL: '', OTTIS_BOX_ALLOW_PLAIN_HTTP: '1', OTTIS_LOOP_DB: 'ottis' },
        depends_on: { mongo: { condition: 'service_healthy' }, 'ottis-box-relay': { condition: 'service_started' } },
      }),
      'ottis-box-relay': app({
        networks: { loop_box: { ipv4_address: RELAY_IP }, relay_edge: {} },
        extra_hosts: ['host.containers.internal=host-gateway', 'host.docker.internal=host-gateway'],
        environment: {
          OTTIS_RELAY_TARGET: 'host.docker.internal:8081', OTTIS_RELAY_LISTEN_HOST: RELAY_IP,
          OTTIS_RELAY_ALLOW_FROM: LOOP_IP, TZ: 'UTC',
        },
      }),
    },
    networks: {
      db: { internal: true }, db_listen: { internal: true }, db_loop: { internal: true }, edge: {}, wa: {}, wa_listen: { internal: true },
      panel_edge: {}, tools: { internal: true }, tools_edge: {}, loop_box: { internal: true, ipam: { config: [{ subnet: '172.30.2.0/24', ip_range: '172.30.2.64/26' }] } },
      relay_edge: {},
    },
  };
}

const NAMES = [
  'services-present', 'loop-networks-internal', 'loop-no-extra-hosts', 'loop-hardened', 'loop-address', 'loop-calls-relay', 'relay-networks',
  'relay-address', 'relay-allows-loop-only', 'relay-hosts-pinned', 'relay-target', 'loop-box-addresses', 'network-members', 'restart-always',
  'app-images-local',
];
const failing = (project) => checkProject(project).filter(([, ok]) => !ok).map(([name]) => name);

test('a project as the override makes it passes every check', () => {
  const checks = checkProject(good());
  assert.deepEqual(checks.map(([name]) => name), NAMES);
  assert.deepEqual(failing(good()), []);
});

for (const [what, change, expected] of [
  ['the loop on the base’s loop_edge (a way out)', (p) => {
    p.services['ottis-loop'].networks.loop_edge = null;
    p.networks.loop_edge = { ipam: { config: [{ subnet: '172.30.250.0/24' }] } };
  }, ['loop-networks-internal', 'network-members']],
  ['the loop on loop_edge made internal', (p) => {
    p.services['ottis-loop'].networks.loop_edge = null;
    p.networks.loop_edge = { internal: true };
  }, ['network-members']],
  ['the loop given a capability back', (p) => { p.services['ottis-loop'].cap_add = ['NET_RAW']; }, ['loop-hardened']],
  ['the loop without cap_drop ALL', (p) => { p.services['ottis-loop'].cap_drop = ['NET_RAW']; }, ['loop-hardened']],
  ['the loop privileged', (p) => { p.services['ottis-loop'].privileged = true; }, ['loop-hardened']],
  ['the loop on the host network', (p) => { p.services['ottis-loop'].network_mode = 'host'; }, ['loop-hardened']],
  ['the loop publishing a port', (p) => { p.services['ottis-loop'].ports = [{ target: 8081, published: '8081', host_ip: '127.0.0.1' }]; }, ['loop-hardened']],
  ['the runtime’s socket mounted in the loop', (p) => {
    p.services['ottis-loop'].volumes = [{ type: 'bind', source: '/run/user/1000/podman/podman.sock', target: '/var/run/docker.sock' }];
  }, ['loop-hardened']],
  ['a named volume on the loop', (p) => { p.services['ottis-loop'].volumes = [{ type: 'volume', source: 'fake-volume', target: '/data' }]; }, ['loop-hardened']],
  ['the loop in the host’s pid namespace', (p) => { p.services['ottis-loop'].pid = 'host'; }, ['loop-hardened']],
  ['the loop in another service’s pid namespace', (p) => { p.services['ottis-loop'].pid = 'service:ottis-tools'; }, ['loop-hardened']],
  ['the loop in the host’s user namespace', (p) => { p.services['ottis-loop'].userns_mode = 'host'; }, ['loop-hardened']],
  ['the loop with a user namespace of its own', (p) => { p.services['ottis-loop'].userns_mode = 'keep-id'; }, []],
  ['the loop at another address', (p) => { p.services['ottis-loop'].networks.loop_box.ipv4_address = '172.30.2.12'; }, ['relay-allows-loop-only']],
  ['the loop at a name, not an address', (p) => { p.services['ottis-loop'].networks.loop_box.ipv4_address = 'ottis-loop'; }, ['loop-address', 'relay-allows-loop-only', 'loop-box-addresses']],
  ['the loop with no fixed address', (p) => { p.services['ottis-loop'].networks.loop_box = {}; }, ['loop-address', 'relay-allows-loop-only', 'loop-box-addresses']],
  ['the relay serving another peer', (p) => { p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM = '172.30.2.12'; }, ['relay-allows-loop-only']],
  ['the relay with no peer set', (p) => { delete p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM; }, ['loop-calls-relay', 'relay-allows-loop-only', 'relay-target']],
  ['host.containers.internal left to DNS', (p) => { p.services['ottis-box-relay'].extra_hosts = ['host.docker.internal=host-gateway']; }, ['relay-hosts-pinned']],
  ['a host name pinned to another address', (p) => { p.services['ottis-box-relay'].extra_hosts = ['host.docker.internal=100.64.0.9', 'host.containers.internal=host-gateway']; }, ['relay-hosts-pinned']],
  ['host entries as a map', (p) => {
    p.services['ottis-box-relay'].extra_hosts = { 'host.docker.internal': ['host-gateway'], 'host.containers.internal': 'host-gateway' };
  }, []],
  ['no ip_range on loop_box', (p) => { p.networks.loop_box.ipam.config = [{ subnet: '172.30.2.0/24' }]; }, ['loop-box-addresses']],
  ['a fixed address inside the ip_range', (p) => { p.networks.loop_box.ipam.config[0].ip_range = '172.30.2.0/26'; }, ['loop-box-addresses']],
  ['a fixed address outside the subnet', (p) => { p.networks.loop_box.ipam.config[0].subnet = '172.30.9.0/24'; }, ['loop-box-addresses']],
  ['the loop at the gateway Podman picks (the first host)', (p) => {
    p.services['ottis-loop'].networks.loop_box.ipv4_address = '172.30.2.1';
    p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM = '172.30.2.1';
  }, ['loop-box-addresses']],
  ['the relay at the network’s own address', (p) => {
    p.services['ottis-box-relay'].networks.loop_box.ipv4_address = '172.30.2.0';
    p.services['ottis-box-relay'].environment.OTTIS_RELAY_LISTEN_HOST = '172.30.2.0';
  }, ['loop-box-addresses']],
  ['the loop at the broadcast address', (p) => {
    p.services['ottis-loop'].networks.loop_box.ipv4_address = v4(172, 30, 2, 255);
    p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM = v4(172, 30, 2, 255);
  }, ['loop-box-addresses']],
  ['the relay at a gateway set on loop_box', (p) => { p.networks.loop_box.ipam.config[0].gateway = RELAY_IP; }, ['loop-box-addresses']],
  ['a gateway set elsewhere frees the first host', (p) => {
    p.networks.loop_box.ipam.config[0].gateway = v4(172, 30, 2, 254);
    p.services['ottis-loop'].networks.loop_box.ipv4_address = '172.30.2.1';
    p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM = '172.30.2.1';
  }, []],
  ['a third service on loop_box', (p) => { p.services['ottis-tools'].networks.loop_box = null; }, ['network-members']],
  ['another service on relay_edge', (p) => { p.services['ottis-tools'].networks.relay_edge = null; }, ['network-members']],
  ['a service on loop_edge', (p) => { p.services['ottis-tools'].networks.loop_edge = null; }, ['network-members']],
  ['the loop on a network the project does not define', (p) => { p.services['ottis-loop'].networks.other = null; }, ['loop-networks-internal']],
  ['the loop with no network', (p) => { p.services['ottis-loop'].networks = {}; }, ['loop-networks-internal', 'loop-address', 'relay-allows-loop-only', 'loop-box-addresses', 'network-members']],
  ['the loop with a host entry', (p) => { p.services['ottis-loop'].extra_hosts = ['host.docker.internal=host-gateway']; }, ['loop-no-extra-hosts']],
  ['the loop with host entries as a map', (p) => { p.services['ottis-loop'].extra_hosts = { 'host.docker.internal': 'host-gateway' }; }, ['loop-no-extra-hosts']],
  ['the loop calling the box directly', (p) => { p.services['ottis-loop'].environment.OTTIS_BOX_LAN_URL = 'http://100.64.0.1:8081'; }, ['loop-calls-relay']],
  ['the loop with a Tailscale fallback too', (p) => { p.services['ottis-loop'].environment.OTTIS_BOX_TAILSCALE_URL = 'http://100.64.0.1:8081'; }, ['loop-calls-relay']],
  ['the loop without the plain-http opt-in', (p) => { p.services['ottis-loop'].environment.OTTIS_BOX_ALLOW_PLAIN_HTTP = ''; }, ['loop-calls-relay']],
  ['the relay on a third network', (p) => { p.services['ottis-box-relay'].networks.wa = null; }, ['relay-networks']],
  ['the relay on loop_box only', (p) => { delete p.services['ottis-box-relay'].networks.relay_edge; }, ['relay-networks', 'network-members']],
  ['loop_box not internal', (p) => { p.networks.loop_box.internal = false; }, ['loop-networks-internal', 'relay-networks']],
  ['the relay at another address', (p) => { p.services['ottis-box-relay'].networks.loop_box.ipv4_address = '172.30.2.12'; }, ['relay-address']],
  ['the relay at the loop’s address', (p) => {
    p.services['ottis-box-relay'].networks.loop_box.ipv4_address = LOOP_IP;
    p.services['ottis-box-relay'].environment.OTTIS_RELAY_LISTEN_HOST = LOOP_IP;
  }, ['relay-address']],
  ['the relay listening on every interface', (p) => { p.services['ottis-box-relay'].environment.OTTIS_RELAY_LISTEN_HOST = '0.0.0.0'; }, ['loop-calls-relay', 'relay-address', 'relay-allows-loop-only', 'relay-target']],
  ['a LAN target', (p) => { p.services['ottis-box-relay'].environment.OTTIS_RELAY_TARGET = '192.168.0.1:8081'; }, ['loop-calls-relay', 'relay-allows-loop-only', 'relay-target']],
  ['a loopback target', (p) => { p.services['ottis-box-relay'].environment.OTTIS_RELAY_TARGET = '127.0.0.1:8081'; }, ['loop-calls-relay', 'relay-allows-loop-only', 'relay-target']],
  ['a relay on another port than the loop calls', (p) => { p.services['ottis-box-relay'].environment.OTTIS_RELAY_LISTEN_PORT = '9000'; }, ['loop-calls-relay']],
  ['unless-stopped left on a service', (p) => { p.services.mongot.restart = 'unless-stopped'; }, ['restart-always']],
  ['on-failure on a one-shot', (p) => { p.services['mongo-init'].restart = 'on-failure'; }, ['restart-always']],
  ['an app image by its short name', (p) => { p.services['ottis-listener'].image = 'ottis-app-image'; }, ['app-images-local']],
  ['a built image without the localhost name', (p) => { p.services.panel.image = 'ottis-panel'; }, ['app-images-local']],
  ['no relay at all', (p) => { delete p.services['ottis-box-relay']; }, [
    'services-present', 'loop-calls-relay', 'relay-networks', 'relay-address', 'relay-allows-loop-only', 'relay-hosts-pinned', 'relay-target',
    'loop-box-addresses', 'network-members', 'restart-always', 'app-images-local',
  ]],
]) {
  test(`a check fails on ${what}`, () => {
    const p = good();
    change(p);
    assert.deepEqual(failing(p), expected);
  });
}

test('anything but a project fails every check, without a throw', () => {
  for (const p of [null, undefined, {}, [], 'x', { services: null }, { services: { 'ottis-loop': null } }]) {
    assert.deepEqual(failing(p), NAMES, JSON.stringify(p));
  }
});

test('the report says names and booleans only, never a value', () => {
  const p = good();
  p.services['ottis-box-relay'].environment.OTTIS_RELAY_TARGET = '192.168.0.5:8081';
  const lines = report(checkProject(p));
  assert.equal(lines.length, NAMES.length);
  for (const line of lines) assert.match(line, /^[a-z-]+: (true|false)$/);
  assert.ok(!lines.join('\n').includes('192.168'));
});

test('the checks hold the fixed addresses to each other, not to set values: another matching pair passes', () => {
  const p = good();
  p.services['ottis-loop'].networks.loop_box.ipv4_address = '172.30.2.21';
  p.services['ottis-box-relay'].environment.OTTIS_RELAY_ALLOW_FROM = '172.30.2.21';
  p.services['ottis-box-relay'].networks.loop_box.ipv4_address = '172.30.2.20';
  p.services['ottis-box-relay'].environment.OTTIS_RELAY_LISTEN_HOST = '172.30.2.20';
  assert.deepEqual(failing(p), []);
});

test('compose’s stdout: the JSON from the first line that starts with "{", a banner before it skipped; anything else is null', () => {
  const json = JSON.stringify(good());
  assert.deepEqual(parseConfigOutput(json), good());
  assert.deepEqual(parseConfigOutput(`Emulate Docker CLI using podman. Create /etc/containers/nodocker to quiet msg.\n${json}\n`), good());
  assert.deepEqual(parseConfigOutput(`banner\r\n${JSON.stringify(good(), null, 2)}\r\n`), good());
  for (const out of ['', 'banner only\n', `banner\n${json}\ntrailing text`, '[1, 2]', '{ not json', 'x {"services": {}}', undefined]) {
    assert.equal(parseConfigOutput(out), null, String(out).slice(0, 30));
  }
});
