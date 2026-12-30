// ottis-tools, the tools service (docs/phase-2b.md §2): the HTTP API through which Ottis's loop and Claude sessions act.
// Plain node:http, run by Node directly (type stripping):
//   node tools/server.ts                  (OTTIS_TOOLS_PORT, and .env outside Docker)
//   node tools/server.ts --import-check   (the image build: every module resolves)
// Missing or unsafe configuration stops it before it listens. It stops on SIGTERM, SIGINT or a 'shutdown' IPC message:
// no new connections, up to 10 s for the calls in flight, then Mongo is closed and the process exits.
import { createServer } from 'node:http';
import toolsCollections from 'ottis/db/tools-collections.json' with { type: 'json' };

const importCheck = process.argv.includes('--import-check');

const { MongoClient } = await import('mongodb');
const { alertRaiser } = await import('./alerts.ts');
const { createToolsApp } = await import('./app.ts');
const { auditWriter } = await import('./audit.ts');
const { auditKey, ConfigError, loadToolsConfig, mongoPassword, openWaApiKey, processSources } = await import('./config.ts');
const { createOpenWa, describeOpenWa } = await import('./openwa/index.ts');
const { liveSendsApproved } = await import('./state.ts');
const { DRAIN_MS, stopServer, trackInFlight } = await import('./lifecycle.ts');
const { createPolicyHolder, POLICY_POLL_MS } = await import('./policy.ts');
const { createTokenGate } = await import('./tokens.ts');
const { createEvents } = await import('./events/index.ts');
const { createHandlers } = await import('./handlers/index.ts');
const { createSendSweep } = await import('./handlers/outcome.ts');
const { createAsks } = await import('./handlers/ask.ts');
const { createScheduler } = await import('./scheduler.ts');
const { noticeCarlos } = await import('./handlers/send.ts');
const { BoxConfigError, createBoxClient } = await import('ottis/harness/box');
const { sealKeyFrom } = await import('./events/index.ts');
// The session API (ask-carlos, post, post-file, inbox, ack, media) and the media store's sweep.
const { createSessionApi } = await import('./session/routes.ts');

if (importCheck) {
  console.log('import check: ok');
  process.exit(0);
}

const EXPIRY_CHECK_MS = 60 * 60 * 1000;
const DENIED_FLUSH_MS = 60 * 1000;

const sources = processSources();
let cfg: ReturnType<typeof loadToolsConfig>;
let password: string;
try {
  cfg = loadToolsConfig(sources);
  password = mongoPassword(sources);
  auditKey(sources); // fail closed: no audit key, no start
  if (cfg.openwa.mode !== 'fake') openWaApiKey(sources); // the same for OpenWA's key, shadow and live
} catch (err) {
  console.error(`ottis-tools: refusing to start: ${err instanceof ConfigError ? err.message : 'configuration could not be read'}`);
  process.exit(1);
}

const client = new MongoClient(cfg.mongo.url, {
  auth: { username: cfg.mongo.username, password },
  authSource: 'admin',
  appName: 'ottis-tools',
  serverSelectionTimeoutMS: 3000,
  connectTimeoutMS: 3000,
  socketTimeoutMS: 15000,
  maxPoolSize: 20,
  retryWrites: true,
});
password = '';
const db = () => client.db(cfg.mongo.dbName);

const raise = alertRaiser(db);
const audit = auditWriter(db);
const policy = createPolicyHolder({ db, raise });
const gate = createTokenGate({ db, audit, raise });
// The OpenWA adapter for the mode; its health() answers /healthz.
const openwa = createOpenWa(cfg.openwa, { apiKey: () => openWaApiKey(sources) });
// Passed with it: in shadow new work is stamped, and in another mode work stamped in shadow never goes out.
const mode = cfg.openwa.mode;
// Questions to the owner and panel approvals, the owner's answers at intake, their 24 h expiry.
const asks = createAsks({ db, openwa, mode, raise, audit, policy, hashKey: () => auditKey(sources) });
// The event step of /call, the loop's event endpoints, and intake (started after the first policy load), which reads a
// listener's Carlos message back from OpenWA before it gets his trust.
const events = createEvents({ db, policy, raise, audit, hashKey: () => auditKey(sources), matchQuestion: asks.matchQuestion, mode, openwa });
// The model tools' handlers: each call gets the policy its policy step read.
// The box client for brief and catch_up; without addresses there is none and they show full text.
let box: ReturnType<typeof createBoxClient> | undefined;
try {
  box = createBoxClient({
    boxState: db().collection(toolsCollections.shared.boxState),
    raiseAlert: (type, ids) => raise(type, ids),
    holder: 'tools',
    log: (entry) => console.log(`ottis-tools: box ${JSON.stringify(entry)}`),
  });
} catch (err) {
  console.error(`ottis-tools: no model box for summaries (${err instanceof BoxConfigError ? err.message : 'setup failed'}); they will show full text`);
}
const handlers = createHandlers({ db, openwa, mode, raise, onAsk: asks.onAsk, ...(box ? { box } : {}) });
// The one check of each send whose outcome was unknown, every 10 s; it never sends again (in shadow it reads nothing).
const sweep = createSendSweep({ db, openwa, mode, raise, directory: () => policy.state().snapshot?.directory ?? null });
// Reminders, the morning brief, held sends and their expiry.
const sendDeps = { db, openwa, mode, raise, onAsk: asks.onAsk };
const scheduler = createScheduler({
  db,
  policy,
  audit,
  raise,
  sealKey: sealKeyFrom(() => auditKey(sources)),
  send: sendDeps,
  notifyExpired: async (a) => {
    const d = await noticeCarlos(sendDeps, { action: a.action, template: 'A held message to {chat} expired; it was not sent.', vars: { chat: a.chatName }, policy: a.policy, now: a.now });
    if (d.status !== 'sent' && d.status !== 'drafted' && d.status !== 'posted') throw new Error(d.status);
  },
});
// The session API; its routes join the loop's event routes.
const sessions = createSessionApi({ db, openwa, mode, policy, audit, raise, hashKey: () => auditKey(sources), onAsk: asks.onAsk, recheck: (a, need) => gate.check(a, need, { count: false }) });
const app = createToolsApp({ hosts: cfg.hosts, db, policy, gate, audit, raise, hashKey: () => auditKey(sources), openwa, events: events.hooks, routes: [...events.routes, ...sessions.routes], handlers });

const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 30_000, headersTimeout: 15_000 }, app.handle);
const inFlight = trackInFlight(server);
const timers: NodeJS.Timeout[] = [];

let stopping = false;
async function stop(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`ottis-tools: ${reason}, stopping`);
  for (const t of timers) clearInterval(t);
  sessions.stopReads(); // open inbox long polls answer now instead of holding the drain
  const { cut } = server.listening ? await stopServer(server, inFlight, DRAIN_MS) : { cut: 0 };
  if (cut > 0) console.error(`ottis-tools: ${cut} request(s) still running after ${DRAIN_MS / 1000} s were cut`);
  await events.intake.stop();
  await sweep.stop();
  await sessions.stop(); // the media sweep, and the held relays being released
  await asks.sweep.stop();
  await scheduler.stop();
  box?.close();
  await gate.flushDenied(Number.POSITIVE_INFINITY);
  await client.close().catch(() => undefined);
  console.log('ottis-tools: stopped');
  process.exit(0);
}
// Registered before anything slow, so a stop during the first policy load is honoured.
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
if (process.send) process.on('message', (m) => m === 'shutdown' && void stop('shutdown'));

server.on('error', (err) => {
  console.error(`ottis-tools: the server failed (${(err as NodeJS.ErrnoException).code ?? err.name})`);
  process.exit(1);
});

// Live sends need the owner's go (ottistools_state), which only phase 4 records: without it, no start.
if (cfg.openwa.mode === 'live' && !(await liveSendsApproved(db)) && !stopping) {
  console.error('ottis-tools: refusing to start: OTTIS_OPENWA_MODE=live needs ottistools_state.liveSendsApprovedAt (phase 4)');
  await client.close().catch(() => undefined);
  process.exit(1);
}

await policy.start();
if (!stopping) {
  timers.push(setInterval(() => void policy.poll(), POLICY_POLL_MS));
  void gate.checkExpiring();
  timers.push(setInterval(() => void gate.checkExpiring(), EXPIRY_CHECK_MS));
  timers.push(setInterval(() => void gate.flushDenied(), DENIED_FLUSH_MS));
  for (const t of timers) t.unref();
  events.intake.start();
  sweep.start();
  sessions.start(); // the media sweep
  asks.sweep.start();
  scheduler.start();
  server.listen(cfg.port, cfg.listen, () => {
    console.log(`ottis-tools: listening on ${cfg.listen}:${cfg.port}; policy ${policy.state().ok ? 'loaded' : 'unavailable'}; ${describeOpenWa(cfg.openwa)}`);
  });
}
