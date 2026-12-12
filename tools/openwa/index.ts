// The OpenWA adapter, by mode (docs/phase-2b.md §11; OTTIS_OPENWA_MODE, checked in config.ts):
// - fake: a fake WhatsApp, in process or behind HTTP at OTTIS_OPENWA_FAKE_URL (the real adapter runs against it with the fake's key and
//   marker); OTTIS_OPENWA_URL is not used.
// - shadow never gets here: config.ts refuses it.
// - live: the real OpenWA at OTTIS_OPENWA_URL with the openwa_api_key secret, on the ottis database only; server.ts checks
//   ottistools_state.liveSendsApprovedAt before it listens.
import { createOpenWaClient } from './client.ts';
import { createFakeOpenWa, createFakeWhatsApp, FAKE_API_KEY } from './fake.ts';
import type { OpenWa } from './types.ts';

export type { OpenWa, SendResult, WaChat, WaMedia, WaMessage, OutgoingFile } from './types.ts';
export { OpenWaError } from './types.ts';

export interface OpenWaConfig {
  mode: 'fake' | 'live';
  /** fake: the fake behind HTTP, or null for the one in process; live: the real OpenWA. */
  url: string | null;
  session: string;
}

/** The adapter for a mode. `apiKey` reads the real key (live only), on every call. */
export function createOpenWa(cfg: OpenWaConfig, deps: { apiKey: () => string }): OpenWa {
  if (cfg.mode === 'fake') {
    if (cfg.url === null) return createFakeOpenWa(createFakeWhatsApp());
    return createOpenWaClient({ baseUrl: cfg.url, session: cfg.session, apiKey: () => FAKE_API_KEY, requireFakeMarker: true });
  }
  if (cfg.url === null) throw new TypeError('openwa: live mode needs the OpenWA URL');
  return createOpenWaClient({ baseUrl: cfg.url, session: cfg.session, apiKey: deps.apiKey, requireFakeMarker: false });
}

/** How the service names its mode in its start line. */
export function describeOpenWa(cfg: OpenWaConfig): string {
  return cfg.mode === 'live' ? 'OpenWA live' : cfg.url === null ? 'OpenWA fake (in process)' : 'OpenWA fake (over HTTP)';
}
