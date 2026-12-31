// Checks the merged compose project on the Podman box (docker-compose.podman.yml):  node scripts/podman-check.mjs
// Runs `docker compose --profile tools --profile run config --format json` in the repo, so .env's COMPOSE_FILE and
// OTTIS_RELAY_TARGET apply. The JSON stays in memory; it is never written or printed, nor is compose's error output.
// Prints one `name: true|false` line per check, never a value. Exit 0: all true; 1: a check is false;
// 2: compose gave no project (a banner line before the JSON is skipped).
import { execFile } from 'node:child_process';
import net from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBoxConfig } from '../harness/box/config.js';
import { readConfig as readRelayConfig } from '../harness/relay/main.js';

export const LOOP = 'ottis-loop';
export const RELAY = 'ottis-box-relay';
/** The relay's and the loop's fixed addresses on loop_box, as docker-compose.podman.yml sets them. */
export const RELAY_ADDRESS = '172.30.2.10';
export const LOOP_ADDRESS = '172.30.2.11';
const RELAY_NETWORKS = ['loop_box', 'relay_edge'];
/** The names the relay's target may use: both must be pinned to the host gateway. */
const HOST_NAMES = ['host.docker.internal', 'host.containers.internal'];
const LONG_RUNNING = ['mongo', 'mongot', 'openwa', 'panel', 'ottis-tools', 'ottis-listener', LOOP, RELAY];
/** The services on the images built here. */
const APP = ['panel', 'ottis-tools', 'ottis-listener', LOOP, RELAY];
const LOCAL_IMAGE = /^localhost\/[a-z0-9][a-z0-9._-]*:latest$/;
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The names of a list or the keys of a map. */
const names = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v) : []);
/** Code-unit order, as the default sort. */
const byCode = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
/** Two lists hold the same names. */
const same = (a, b) => {
  if (a.length !== b.length) return false;
  const sortedB = [...b].sort(byCode);
  return [...a].sort(byCode).every((x, i) => x === sortedB[i]);
};
/** extra_hosts as [name, value] pairs, from a list ("name=value" or "name:value") or a map. */
function hostEntries(v) {
  if (Array.isArray(v)) {
    return v.map((e) => {
      const i = e.search(/[=:]/);
      return [e.slice(0, i), e.slice(i + 1)];
    });
  }
  return v && typeof v === 'object' ? Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? x.join(',') : String(x)]) : [];
}
/** An IPv4 address inside a CIDR range; a bad range throws. */
function inRange(address, cidr) {
  const [base, bits] = cidr.split('/');
  const list = new net.BlockList();
  list.addSubnet(base, Number(bits), 'ipv4');
  return list.check(address, 'ipv4');
}
/** True only when f returns true; a throw is false. */
const holds = (f) => {
  try {
    return f() === true;
  } catch {
    return false;
  }
};

/**
 * Each check's name and result, from the merged project (compose's JSON).
 * @param {any} project
 * @returns {[string, boolean][]}
 */
export function checkProject(project) {
  const services = project?.services ?? {};
  const networks = project?.networks ?? {};
  const loop = services[LOOP];
  const relay = services[RELAY];
  const internal = (n) => networks[n]?.internal === true;
  const members = (n) => Object.entries(services).filter(([, s]) => names(s?.networks).includes(n)).map(([name]) => name);
  return [
    ['services-present', holds(() => LONG_RUNNING.every((s) => services[s] && typeof services[s] === 'object'))],
    ['loop-networks-internal', holds(() => names(loop.networks).length > 0 && names(loop.networks).every(internal))],
    ['loop-no-extra-hosts', holds(() => names(loop.extra_hosts).length === 0)],
    // what the containment rests on: no capability back, no host network, port, volume (a runtime socket), pid or user namespace
    ['loop-hardened', holds(() => (
      names(loop.cap_drop).includes('ALL') && names(loop.cap_add).length === 0 && loop.privileged !== true
      && loop.network_mode === undefined && names(loop.ports).length === 0 && names(loop.volumes).length === 0
      && loop.pid === undefined && loop.userns_mode !== 'host'
    ))],
    ['loop-address', holds(() => loop.networks.loop_box.ipv4_address === LOOP_ADDRESS)],
    ['loop-calls-relay', holds(() => {
      const { addresses } = readBoxConfig(loop.environment ?? {});
      const { listenPort } = readRelayConfig(relay.environment ?? {});
      return addresses.length === 1 && addresses[0].hostname === RELAY && addresses[0].port === listenPort;
    })],
    ['relay-networks', holds(() => {
      const on = names(relay.networks).sort(byCode);
      return on.length === RELAY_NETWORKS.length && on.every((n, i) => n === RELAY_NETWORKS[i]) && internal('loop_box');
    })],
    ['relay-address', holds(() => relay.networks.loop_box.ipv4_address === RELAY_ADDRESS && relay.environment.OTTIS_RELAY_LISTEN_HOST === RELAY_ADDRESS)],
    ['relay-allows-loop-only', holds(() => (
      relay.environment.OTTIS_RELAY_ALLOW_FROM === loop.networks.loop_box.ipv4_address
      && readRelayConfig(relay.environment).allowFrom === LOOP_ADDRESS
    ))],
    ['relay-hosts-pinned', holds(() => {
      const entries = hostEntries(relay.extra_hosts);
      return HOST_NAMES.every((h) => entries.some(([name, value]) => name === h && value === 'host-gateway'));
    })],
    ['relay-target', holds(() => readRelayConfig(relay.environment ?? {}) !== null)],
    // the fixed addresses inside loop_box's subnet and outside the range Podman hands out
    ['loop-box-addresses', holds(() => {
      const config = networks.loop_box.ipam.config;
      if (config.length !== 1 || !config[0].ip_range) return false;
      const fixed = [loop.networks.loop_box.ipv4_address, relay.networks.loop_box.ipv4_address];
      return fixed.every((a) => inRange(a, config[0].subnet) && !inRange(a, config[0].ip_range));
    })],
    ['network-members', holds(() => (
      same(members('loop_box'), [LOOP, RELAY]) && same(members('relay_edge'), [RELAY]) && members('loop_edge').length === 0
    ))],
    ['restart-always', holds(() => (
      LONG_RUNNING.every((s) => services[s].restart === 'always')
      && Object.values(services).every((s) => s.restart === undefined || s.restart === 'no' || s.restart === 'always')
    ))],
    ['app-images-local', holds(() => (
      [...APP.map((s) => services[s]), ...Object.values(services).filter((s) => s.build || s.pull_policy === 'never')]
        .every((s) => LOCAL_IMAGE.test(s.image ?? ''))
    ))],
  ];
}

/** The lines to print: names and booleans only. @param {[string, boolean][]} checks */
export const report = (checks) => checks.map(([name, ok]) => `${name}: ${ok === true}`);

/**
 * The project from compose's stdout: the JSON object from the first line that starts with "{" (a provider may print
 * a banner first). Null when there is none or it does not parse.
 * @param {string} stdout
 */
export function parseConfigOutput(stdout) {
  const start = typeof stdout === 'string' ? stdout.search(/^\{/m) : -1;
  if (start < 0) return null;
  try {
    const project = JSON.parse(stdout.slice(start));
    return project && typeof project === 'object' && !Array.isArray(project) ? project : null;
  } catch {
    return null;
  }
}

function composeConfig() {
  return new Promise((done) => {
    execFile(
      'docker',
      ['compose', '--profile', 'tools', '--profile', 'run', 'config', '--format', 'json'],
      { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout) => done(err ? null : parseConfigOutput(stdout)),
    );
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const project = await composeConfig();
  if (!project) {
    console.log('compose-config: false');
    console.error('podman-check: docker compose gave no project; `docker compose config --quiet` says why');
    process.exit(2);
  }
  const checks = checkProject(project);
  for (const line of report(checks)) console.log(line);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}
