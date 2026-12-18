// The OpenWA adapter, by mode (docs/phase-2b.md §11; OTTIS_OPENWA_MODE, checked in config.ts):
// - fake: a fake WhatsApp, in process or behind HTTP at OTTIS_OPENWA_FAKE_URL (the real adapter runs against it with the fake's key and
//   marker); OTTIS_OPENWA_URL is not used.
// - shadow: live reads, sends drafted (docs/phase-3.md §4).
// - live: the real OpenWA at OTTIS_OPENWA_URL with the openwa_api_key secret, on the ottis database only; server.ts checks
//   ottistools_state.liveSendsApprovedAt before it listens.
// Shadow and live never send the key while /api/health shows the fake's marker.
import { createOpenWaClient } from './client.ts';
import { createFakeOpenWa, createFakeWhatsApp, FAKE_API_KEY } from './fake.ts';
import { checkFile, checkForward, checkText, DRAFTED, failed } from './types.ts';
import type { OpenWa, OpenWaMode, SendFailCode, SendResult } from './types.ts';

export type { OpenWa, OpenWaMode, SendResult, WaChat, WaMedia, WaMessage, OutgoingFile } from './types.ts';
export { OpenWaError } from './types.ts';

export interface OpenWaConfig {
  mode: OpenWaMode;
  /** fake: the fake behind HTTP, or null for the one in process; shadow and live: the real OpenWA. */
  url: string | null;
  session: string;
}

const draftOf = (bad: SendFailCode | null): SendResult => (bad ? failed(bad) : DRAFTED);

/** Shadow mode's first layer: reads go to `reads`; a send is checked as the adapter checks it, then drafted, and never reaches `reads`. */
export function shadowOpenWa(reads: OpenWa): OpenWa {
  const shadow: OpenWa = {
    sendText: async (chat, text, o) => draftOf(checkText(chat, text, o?.quoteKey)),
    sendFile: async (chat, file, o) => draftOf(checkFile(chat, file, o?.name, o?.caption)),
    forward: async (o) => draftOf(checkForward(o)),
    messages: (chat, o) => reads.messages(chat, o),
    chats: (o) => reads.chats(o),
    downloadMedia: (chat, key) => reads.downloadMedia(chat, key),
    health: () => reads.health(),
  };
  return Object.freeze(shadow);
}

/** The adapter for a mode. `apiKey` reads the real key (shadow and live only), on every call. */
export function createOpenWa(cfg: OpenWaConfig, deps: { apiKey: () => string }): OpenWa {
  if (cfg.mode === 'fake') {
    if (cfg.url === null) return createFakeOpenWa(createFakeWhatsApp());
    return createOpenWaClient({ baseUrl: cfg.url, session: cfg.session, apiKey: () => FAKE_API_KEY, requireFakeMarker: true });
  }
  if (cfg.mode !== 'shadow' && cfg.mode !== 'live') throw new TypeError('openwa: the mode must be fake, shadow or live');
  if (cfg.url === null) throw new TypeError(`openwa: ${cfg.mode} mode needs the OpenWA URL`);
  const real = { baseUrl: cfg.url, session: cfg.session, apiKey: deps.apiKey, requireFakeMarker: false, refuseFakeMarker: true };
  return cfg.mode === 'shadow' ? shadowOpenWa(createOpenWaClient({ ...real, sendsOff: true })) : createOpenWaClient(real);
}

/** How the service names its mode in its start line. */
export function describeOpenWa(cfg: OpenWaConfig): string {
  if (cfg.mode === 'live') return 'OpenWA live';
  if (cfg.mode === 'shadow') return 'OpenWA shadow (live reads, sends drafted)';
  return cfg.url === null ? 'OpenWA fake (in process)' : 'OpenWA fake (over HTTP)';
}
