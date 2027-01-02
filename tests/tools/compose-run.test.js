// docker-compose.yml's listener and loop (docs/phase-3.md §7), read as text: profile, hardening, networks,
// secrets, binds, and an environment their own config readers accept. Nothing is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readBoxConfig } from '../../harness/box/config.js';
import { readConfig as readListenConfig } from '../../harness/listener/main.js';
import { readConfig as readLoopConfig } from '../../harness/loop/main.js';
import { DEFAULT_TEST_FAKE_PORT, DEFAULT_TEST_TOOLS_PORT } from '../../scripts/loop-2b.mjs';
import { anchorsOf, resolveAliases } from './compose-text.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
/** docker-compose.yml as written, and as Compose reads it (aliases resolved), which the tests below check. */
const composeText = read('docker-compose.yml');
const compose = resolveAliases(composeText);
const example = read('.env.example');

/** One top-level section (services, networks, secrets, volumes). */
function section(name) {
  const start = compose.indexOf(`\n${name}:\n`);
  assert.ok(start >= 0, `section ${name}`);
  const rest = compose.slice(start + name.length + 3);
  const end = rest.search(/\n[a-z]/);
  return `\n${end === -1 ? rest : rest.slice(0, end)}`;
}

/** The lines of one entry of a section, comment lines left out. */
function entry(sectionName, name) {
  const text = section(sectionName);
  const start = text.indexOf(`\n  ${name}:`);
  assert.ok(start >= 0, `${sectionName}.${name}`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n {0,2}[^ \n]/);
  return (end === -1 ? rest : rest.slice(0, end + 1)).split('\n').filter((l) => !l.trim().startsWith('#'));
}

/** The indented lines under one key of a service. */
function under(lines, key) {
  const i = lines.indexOf(`    ${key}:`);
  if (i < 0) return [];
  const out = [];
  for (const line of lines.slice(i + 1)) {
    if (!line.startsWith('      ')) break;
    out.push(line.slice(6));
  }
  return out;
}

const listOf = (lines, key) => under(lines, key).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/^source: /, ''));

/** ${VAR}, ${VAR:-default} and ${VAR:?message}, as compose fills them. */
const fill = (value, vars) => value.replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name, op, arg) => vars[name] || (op === '-' ? arg : ''));
const environment = (lines, vars = {}) => Object.fromEntries(
  under(lines, 'environment').map((l) => [l.slice(0, l.indexOf(':')), fill(l.slice(l.indexOf(':') + 2), vars)]),
);

const RUN = {
  'ottis-listener': { script: 'harness/listener/main.js', networks: ['db_listen', 'wa_listen'], secrets: ['mongo_listen_password', 'openwa_listen_key'] },
  'ottis-loop': { script: 'harness/loop/main.js', networks: ['db_loop', 'tools', 'loop_edge'], secrets: ['mongo_loop_password', 'loop_token', 'box_key', 'ottis_soul'] },
};
const serviceNames = () => [...section('services').matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1]);
/** The services on one network. */
const members = (network) => serviceNames().filter((s) => listOf(entry('services', s), 'networks').includes(network)).sort();

for (const [name, want] of Object.entries(RUN)) {
  test(`${name}: behind the profile "run", hardened as ottis-tools, on the image ottis-tools builds`, () => {
    const lines = entry('services', name);
    for (const line of [
      '    profiles: [run]',
      '    image: ottis-app-image',
      '    pull_policy: never',
      '    restart: unless-stopped',
      `    command: ['node', '${want.script}']`,
      '    user: node',
      '    pids_limit: 128',
    ]) assert.ok(lines.includes(line), line);
    assert.ok(lines.some((l) => /^ {4}mem_limit: \d+m$/.test(l)), 'a memory limit');
    assert.deepEqual(listOf(lines, 'cap_drop'), ['ALL']);
    assert.deepEqual(listOf(lines, 'security_opt'), ["'no-new-privileges:true'"]);
    assert.ok(under(lines, 'tmpfs')[0].startsWith('- /tmp:') && under(lines, 'tmpfs')[0].includes('noexec'));
    for (const key of ['ports', 'volumes', 'cap_add', 'build', 'network_mode', 'privileged', 'healthcheck']) {
      assert.ok(!lines.some((l) => l.startsWith(`    ${key}:`)), `no ${key}`);
    }
  });

  test(`${name}: only its networks and its secrets, and every secret file it names is mounted`, () => {
    const lines = entry('services', name);
    assert.deepEqual(listOf(lines, 'networks'), want.networks);
    assert.deepEqual(listOf(lines, 'secrets'), want.secrets);
    for (const s of want.secrets) entry('secrets', s);
    for (const [key, value] of Object.entries(environment(lines))) {
      if (key.endsWith('_FILE')) assert.ok(want.secrets.includes(value.replace('/run/secrets/', '')), `${key} is a mounted secret`);
      assert.ok(!/PASSWORD$|TOKEN$|KEY$/.test(key), `${key}: no secret in the environment`);
    }
  });
}

test('ottis-tools builds that image and mounts the box key', () => {
  const lines = entry('services', 'ottis-tools');
  assert.ok(lines.includes('    image: ottis-app-image'));
  assert.ok(lines.includes('      dockerfile: tools/Dockerfile'));
  assert.ok(listOf(lines, 'secrets').includes('box_key'));
});

test('the listener and the loop accept the environment compose gives them', () => {
  const listener = readListenConfig(environment(entry('services', 'ottis-listener')));
  assert.equal(listener.db, 'ottis');
  assert.equal(listener.openwaUrl, 'http://openwa:2785');
  const env = environment(entry('services', 'ottis-loop'), { OTTIS_BOX_TAILSCALE_URL: 'http://100.64.0.1:8080' });
  const loop = readLoopConfig(env);
  assert.equal(loop.db, 'ottis');
  assert.equal(loop.toolsUrl, 'http://ottis-tools:4785');
  assert.equal(loop.soulFile, '/run/secrets/ottis_soul');
  // no key file in the environment: the box client reads the secret
  assert.equal(readBoxConfig(env).keyFile, '/run/secrets/box_key');
});

test('the internal networks stay internal', () => {
  for (const name of ['db', 'db_listen', 'db_loop', 'tools', 'wa_listen']) assert.ok(entry('networks', name).includes('    internal: true'), name);
});

test('each new client has its own network to mongo and to OpenWA', () => {
  assert.deepEqual(members('db_listen'), ['mongo', 'ottis-listener']);
  assert.deepEqual(members('db_loop'), ['mongo', 'ottis-loop']);
  assert.deepEqual(members('wa_listen'), ['openwa', 'ottis-listener']);
  assert.deepEqual(members('tools'), ['ottis-loop', 'ottis-tools']);
  assert.deepEqual(members('loop_edge'), ['ottis-loop']);
  // so the listener has no route out, and neither reaches the panel or mongot
  for (const network of listOf(entry('services', 'ottis-listener'), 'networks')) assert.ok(entry('networks', network).includes('    internal: true'), network);
});

test('the loop’s way out has a fixed subnet, for the host’s firewall', () => {
  assert.match(entry('networks', 'loop_edge').join('\n'), /ipam:\n {6}config:\n {8}- subnet: 172\.30\.250\.0\/24/);
});

test('the listener has its own OpenWA key', () => {
  assert.ok(entry('secrets', 'openwa_listen_key').includes('    environment: OTTIS_OPENWA_LISTEN_KEY'));
  assert.ok(!listOf(entry('services', 'ottis-listener'), 'secrets').includes('openwa_api_key'));
  assert.equal(environment(entry('services', 'ottis-listener')).OTTIS_LISTEN_OPENWA_KEY_FILE, '/run/secrets/openwa_listen_key');
});

test('the box can be this host, for the services that call it', () => {
  for (const name of ['ottis-tools', 'ottis-loop']) {
    assert.deepEqual(listOf(entry('services', name), 'extra_hosts'), ["'host.docker.internal:host-gateway'"], name);
  }
});

test('no published port binds every interface, and the template binds loopback', () => {
  const published = serviceNames().flatMap((s) => listOf(entry('services', s), 'ports'));
  assert.ok(published.length >= 6, `found ${published.length}`);
  for (const port of published) assert.match(port, /^'(\$\{OTTIS_BIND:\?|\$\{OTTIS_TOOLS_BIND:-127\.0\.0\.1\}|127\.0\.0\.1:)/);
  assert.match(example, /^OTTIS_BIND=127\.0\.0\.1$/m);
  assert.match(example, /^OTTIS_TOOLS_BIND=127\.0\.0\.1$/m);
});

test('a secret from a host file cannot resolve to an empty path (which would mount the repo)', () => {
  const files = section('secrets').split('\n').filter((l) => l.startsWith('    file:'));
  assert.equal(files.length, 2);
  for (const line of files) assert.match(line, /^ {4}file: \$\{[A-Z_]+:[?-][^}]+\}$/);
  assert.ok(entry('secrets', 'box_key').some((l) => l.includes('${OTTIS_BOX_KEY_FILE:?')));
});

test('.env.example names every variable compose reads, with no value for a secret', () => {
  const body = compose.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const names = new Set([...body.matchAll(/(?<!\$)\$\{([A-Z0-9_]+)/g)].map((m) => m[1]));
  for (const m of body.matchAll(/^ {4}environment: (OTTIS_[A-Z_]+)$/gm)) names.add(m[1]);
  for (const name of names) assert.match(example, new RegExp(`^(# )?${name}=`, 'm'), name);
  assert.match(example, /^OTTIS_LOOP_TOKEN=$/m);
  assert.match(example, /^OTTIS_BOX_KEY_FILE=$/m);
});

test('Mongo’s URL inside the network and the tools’ healthcheck are written once each, as anchors', () => {
  assert.deepEqual([...anchorsOf(composeText).keys()].sort(), ['mongo-url', 'tools-healthcheck']);
  for (const value of anchorsOf(composeText).values()) assert.equal(composeText.split(value).length - 1, 1, value);
  assert.equal(composeText.split('*mongo-url\n').length - 1, 4, 'the tools, the listener, the loop and the test tools');
  assert.equal(composeText.split('test: *tools-healthcheck\n').length - 1, 1, 'the test tools');
});

test('the test ports compose defaults to are the ones scripts/loop-2b.mjs calls', () => {
  const defaults = (name) => [...new Set([...composeText.matchAll(new RegExp(`\\$\\{${name}:-(\\d+)\\}`, 'g'))].map((m) => Number(m[1])))];
  assert.deepEqual(defaults('OTTIS_TEST_TOOLS_PORT'), [DEFAULT_TEST_TOOLS_PORT]);
  assert.deepEqual(defaults('OTTIS_TEST_FAKE_PORT'), [DEFAULT_TEST_FAKE_PORT]);
});
