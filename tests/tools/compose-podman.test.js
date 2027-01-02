// docker-compose.podman.yml, the override for rootless Podman, read as text with docker-compose.yml under it:
// the loop's way to the box only through the relay, the relay's hardening, image names and restart policies.
// Nothing is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { readBoxConfig } from '../../harness/box/config.js';
import { readConfig as readLoopConfig } from '../../harness/loop/main.js';
import { GRACE_MS, readConfig as readRelayConfig } from '../../harness/relay/main.js';
import { anchorsOf, resolveAliases } from './compose-text.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const BASE = resolveAliases(read('docker-compose.yml'));
/** The override as written, and as Compose reads it (aliases resolved), which the tests below check. */
const OVERRIDE_TEXT = read('docker-compose.podman.yml');
const OVERRIDE = resolveAliases(OVERRIDE_TEXT);
const example = read('.env.example');

/** One top-level section of a compose text. */
function section(text, name) {
  const start = text.indexOf(`\n${name}:\n`);
  assert.ok(start >= 0, `section ${name}`);
  const rest = text.slice(start + name.length + 3);
  const end = rest.search(/\n[a-z]/);
  return `\n${end === -1 ? rest : rest.slice(0, end)}`;
}

/** The lines of one entry of a section, comment lines left out; [] when absent. */
function entry(text, sectionName, name) {
  const body = section(text, sectionName);
  const start = body.indexOf(`\n  ${name}:`);
  if (start < 0) return [];
  const rest = body.slice(start + 1);
  const end = rest.slice(1).search(/\n {0,2}[^ \n]/);
  return (end === -1 ? rest : rest.slice(0, end + 1)).split('\n').filter((l) => !l.trim().startsWith('#'));
}

/** The indented lines under one key of a service (the key may carry a tag such as !override). */
function under(lines, key) {
  const i = lines.findIndex((l) => l === `    ${key}:` || l.startsWith(`    ${key}: !`));
  if (i < 0) return [];
  const out = [];
  for (const line of lines.slice(i + 1)) {
    if (!line.startsWith('      ')) break;
    out.push(line.slice(6));
  }
  return out;
}

const listOf = (lines, key) => under(lines, key).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/^source: /, ''));
const value = (lines, key) => lines.find((l) => l.startsWith(`    ${key}: `))?.slice(key.length + 6);
const fill = (v, vars) => v.replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name, op, arg) => vars[name] || (op === '-' ? arg : ''));
const unquote = (v) => (/^'.*'$/.test(v) ? v.slice(1, -1) : v);
const environment = (lines, vars = {}) => Object.fromEntries(
  under(lines, 'environment').map((l) => [l.slice(0, l.indexOf(':')), unquote(fill(l.slice(l.indexOf(':') + 2), vars))]),
);
const serviceNames = (text) => [...section(text, 'services').matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1]);
/** A network's own internal flag in one file: true, false, or undefined when that file does not set it. */
const internalIn = (text, name) => {
  const line = entry(text, 'networks', name).find((l) => l.startsWith('    internal: '));
  return line === undefined ? undefined : line === '    internal: true';
};
/** Internal once merged: the override's flag where it sets one, else the base's. */
const internal = (name) => (internalIn(OVERRIDE, name) ?? internalIn(BASE, name)) === true;
/** A service's networks, in list or map form. */
const networksOf = (lines) => under(lines, 'networks').filter((l) => !l.startsWith(' ')).map((l) => (l.startsWith('- ') ? l.slice(2) : l.slice(0, l.indexOf(':'))));
/** The top-level networks a file defines. */
const definedNetworks = (text) => [...section(text, 'networks').matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);

/** The relay's target as .env.example writes it (commented out). */
const exampleTarget = () => /^# OTTIS_RELAY_TARGET=(\S+)$/m.exec(example)?.[1];

test('the override only changes services and adds networks: no secret, volume or port of its own', () => {
  assert.deepEqual([...OVERRIDE.matchAll(/^([a-z_]+):/gm)].map((m) => m[1]), ['services', 'networks']);
  for (const key of ['secrets', 'volumes', 'ports', 'cap_add', 'privileged', 'network_mode', 'build']) {
    assert.ok(!new RegExp(`^ +${key}:`, 'm').test(OVERRIDE), `no ${key}`);
  }
  for (const name of serviceNames(OVERRIDE)) {
    assert.ok(name === 'ottis-box-relay' || serviceNames(BASE).includes(name), `${name} is a base service`);
  }
});

test('ottis-loop: only internal networks, no host entries, and the relay as its box', () => {
  const lines = entry(OVERRIDE, 'services', 'ottis-loop');
  assert.ok(lines.includes('    networks: !override'), 'the list is replaced, not merged');
  const networks = networksOf(lines);
  assert.deepEqual(networks, ['db_loop', 'tools', 'loop_box']);
  assert.deepEqual(under(lines, 'networks'), ['db_loop: {}', 'tools: {}', 'loop_box:', '  ipv4_address: 172.30.2.11']);
  for (const n of networks) assert.ok(internal(n), `${n} is internal`);
  assert.ok(lines.includes('    extra_hosts: !reset []'));
  assert.deepEqual(under(lines, 'depends_on'), ['ottis-box-relay:', '  condition: service_started']);
  // the base's secrets stay, box_key among them: the model server checks the key
  assert.ok(!lines.some((l) => l.startsWith('    secrets:')));
  assert.ok(listOf(entry(BASE, 'services', 'ottis-loop'), 'secrets').includes('box_key'));
});

test('ottis-loop: the merged environment passes the loop’s and the box client’s config readers', () => {
  // the box addresses .env may hold for the tools, all replaced for the loop
  const vars = { OTTIS_BOX_LAN_URL: 'https://box.fake:8443', OTTIS_BOX_TAILSCALE_URL: 'http://100.64.0.1:8080', OTTIS_BOX_ALLOW_PLAIN_HTTP: '0' };
  const env = { ...environment(entry(BASE, 'services', 'ottis-loop'), vars), ...environment(entry(OVERRIDE, 'services', 'ottis-loop'), vars) };
  assert.equal(readLoopConfig(env).db, 'ottis');
  const box = readBoxConfig(env);
  assert.deepEqual(box.addresses, [{ label: 'lan', protocol: 'http:', hostname: 'ottis-box-relay', port: 8081 }]);
  assert.equal(box.keyFile, '/run/secrets/box_key');
  // the relay listens where the loop calls: on its own default port, as the override sets none
  const relay = environment(entry(OVERRIDE, 'services', 'ottis-box-relay'), { OTTIS_RELAY_TARGET: exampleTarget() });
  assert.equal(relay.OTTIS_RELAY_LISTEN_PORT, undefined);
  assert.equal(readRelayConfig(relay).listenPort, box.addresses[0].port);
});

test('ottis-box-relay: behind "run", on the app image, hardened, read-only, no secret, port or volume', () => {
  const lines = entry(OVERRIDE, 'services', 'ottis-box-relay');
  for (const line of [
    '    profiles: [run]',
    '    image: localhost/ottis-app-image:latest',
    '    pull_policy: never',
    '    container_name: ottis-box-relay',
    '    restart: always',
    "    command: ['node', 'harness/relay/main.js']",
    '    read_only: true',
    '    user: node',
  ]) assert.ok(lines.includes(line), line);
  assert.deepEqual(listOf(lines, 'cap_drop'), ['ALL']);
  assert.deepEqual(listOf(lines, 'security_opt'), ["'no-new-privileges:true'"]);
  assert.ok(Number(value(lines, 'pids_limit')) <= 64, 'a small pids limit');
  assert.match(value(lines, 'mem_limit'), /^\d+m$/);
  for (const key of ['secrets', 'ports', 'volumes', 'build', 'cap_add', 'privileged', 'network_mode', 'depends_on']) {
    assert.ok(!lines.some((l) => l.startsWith(`    ${key}:`)), `no ${key}`);
  }
  assert.deepEqual(networksOf(lines), ['loop_box', 'relay_edge']);
  assert.deepEqual(under(lines, 'networks'), ['loop_box:', '  ipv4_address: 172.30.2.10', 'relay_edge: {}']);
  // both names a target may use, pinned: never looked up in DNS
  assert.deepEqual(listOf(lines, 'extra_hosts'), ["'host.docker.internal:host-gateway'", "'host.containers.internal:host-gateway'"]);
  // stopped no sooner than its own grace ends
  const grace = /^(\d+)m$/.exec(value(lines, 'stop_grace_period'));
  assert.ok(grace && Number(grace[1]) * 60_000 >= GRACE_MS, 'stop_grace_period covers the grace');
});

test('ottis-box-relay: its environment, with the target .env.example shows, passes its config reader', () => {
  const env = environment(entry(OVERRIDE, 'services', 'ottis-box-relay'), { OTTIS_RELAY_TARGET: exampleTarget() });
  assert.deepEqual(Object.keys(env).sort(), ['OTTIS_RELAY_ALLOW_FROM', 'OTTIS_RELAY_LISTEN_HOST', 'OTTIS_RELAY_TARGET', 'TZ']);
  assert.deepEqual(readRelayConfig(env), { targetHost: 'host.docker.internal', targetPort: 8081, listenHost: '172.30.2.10', listenPort: 8081, allowFrom: '172.30.2.11' });
  // required: no default
  assert.ok(under(entry(OVERRIDE, 'services', 'ottis-box-relay'), 'environment').includes('OTTIS_RELAY_TARGET: ${OTTIS_RELAY_TARGET:?set OTTIS_RELAY_TARGET in .env (see .env.example)}'));
});

test('the override’s networks: loop_box and relay_edge of its own, and the base’s loop_edge made internal; none set non-internal', () => {
  assert.deepEqual(definedNetworks(OVERRIDE), ['loop_box', 'relay_edge', 'loop_edge']);
  assert.equal(internalIn(OVERRIDE, 'loop_edge'), true);
  assert.equal(internal('loop_edge'), true, 'even if a Compose kept the loop on it');
  assert.ok(!/^ +internal: false/m.test(OVERRIDE));
  for (const n of definedNetworks(OVERRIDE)) assert.notEqual(internalIn(OVERRIDE, n), false, n);
});

test('the relay and the loop have fixed loop_box addresses, outside the range Podman hands out; the relay serves the loop’s only', () => {
  const relay = entry(OVERRIDE, 'services', 'ottis-box-relay');
  const loop = entry(OVERRIDE, 'services', 'ottis-loop');
  const addressOn = (lines) => under(lines, 'networks').find((l) => l.startsWith('  ipv4_address: '))?.slice(16);
  assert.equal(addressOn(relay), '172.30.2.10');
  assert.equal(addressOn(loop), '172.30.2.11');
  assert.equal(environment(relay).OTTIS_RELAY_LISTEN_HOST, addressOn(relay));
  assert.equal(environment(relay).OTTIS_RELAY_ALLOW_FROM, addressOn(loop));
  assert.match(entry(OVERRIDE, 'networks', 'loop_box').join('\n'), /ipam:\n {6}config:\n {8}- subnet: 172\.30\.2\.0\/24\n {10}ip_range: 172\.30\.2\.64\/26$/);
  const range = (base, bits) => { const b = new net.BlockList(); b.addSubnet(base, bits, 'ipv4'); return b; };
  for (const address of [addressOn(relay), addressOn(loop)]) {
    assert.ok(range('172.30.2.0', 24).check(address, 'ipv4'), `${address} in the subnet`);
    assert.ok(!range('172.30.2.64', 26).check(address, 'ipv4'), `${address} outside ip_range`);
  }
  // not the base's loop_edge subnet
  assert.match(entry(BASE, 'networks', 'loop_edge').join('\n'), /- subnet: 172\.30\.250\.0\/24/);
});

test('each fixed address is written once, as an anchor; the relay’s settings and its network entry name them by alias', () => {
  assert.deepEqual(Object.fromEntries(anchorsOf(OVERRIDE_TEXT)), { 'loop-address': '172.30.2.11', 'relay-address': '172.30.2.10' });
  for (const address of anchorsOf(OVERRIDE_TEXT).values()) assert.equal(OVERRIDE_TEXT.split(address).length - 1, 1, `${address} once`);
  assert.ok(under(entry(OVERRIDE_TEXT, 'services', 'ottis-box-relay'), 'environment').includes('OTTIS_RELAY_ALLOW_FROM: *loop-address'));
  assert.ok(under(entry(OVERRIDE_TEXT, 'services', 'ottis-box-relay'), 'networks').includes('  ipv4_address: *relay-address'));
});

test('loop_box is internal and holds the loop and the relay only; relay_edge the relay only', () => {
  assert.ok(entry(OVERRIDE, 'networks', 'loop_box').includes('    internal: true'));
  assert.ok(section(OVERRIDE, 'networks').includes('\n  relay_edge: {}'));
  const members = (network) => serviceNames(OVERRIDE).filter((s) => networksOf(entry(OVERRIDE, 'services', s)).includes(network)).sort();
  assert.deepEqual(members('loop_box'), ['ottis-box-relay', 'ottis-loop']);
  assert.deepEqual(members('relay_edge'), ['ottis-box-relay']);
  for (const n of ['loop_box', 'relay_edge']) assert.ok(!BASE.includes(n), `${n} is the override's own`);
});

test('every image built or used locally is pinned as localhost/<name>:latest', () => {
  const images = [...OVERRIDE.matchAll(/^ {4}image: (.+)$/gm)].map((m) => m[1]);
  assert.ok(images.length >= 5);
  for (const image of images) assert.match(image, /^localhost\/[a-z0-9-]+:latest$/);
  for (const name of serviceNames(BASE)) {
    const base = entry(BASE, 'services', name);
    const baseImage = value(base, 'image');
    const local = base.includes('    build:') || value(base, 'pull_policy') === 'never';
    if (!local) continue;
    const want = `localhost/${baseImage ?? `ottis-${name}`}:latest`;
    assert.equal(value(entry(OVERRIDE, 'services', name), 'image'), want, name);
  }
});

test('every long-running service restarts always, the policy podman-restart.service starts at boot', () => {
  const longRunning = serviceNames(BASE).filter((s) => value(entry(BASE, 'services', s), 'restart') === 'unless-stopped');
  assert.deepEqual(longRunning.sort(), ['mongo', 'mongot', 'openwa', 'ottis-listener', 'ottis-loop', 'ottis-tools', 'panel']);
  for (const name of [...longRunning, 'ottis-box-relay']) assert.equal(value(entry(OVERRIDE, 'services', name), 'restart'), 'always', name);
  assert.ok(!OVERRIDE.includes('unless-stopped'));
});

test('.env.example: the override and the relay target, commented out (the PC runs Docker without it)', () => {
  assert.match(example, /^# COMPOSE_FILE=docker-compose\.yml:docker-compose\.podman\.yml$/m);
  assert.equal(exampleTarget(), 'host.docker.internal:8081');
  assert.ok(!/^COMPOSE_FILE=/m.test(example) && !/^OTTIS_RELAY_TARGET=/m.test(example));
  const body = OVERRIDE.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  for (const m of body.matchAll(/(?<!\$)\$\{([A-Z0-9_]+)/g)) assert.match(example, new RegExp(`^(# )?${m[1]}=`, 'm'), m[1]);
});
