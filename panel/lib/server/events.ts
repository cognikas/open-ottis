// In-process events between the Next bundle and the custom server: a revoked token or changed user
// closes its sockets at once.
import { EventEmitter } from 'node:events';

export interface PanelEvents {
  'token.revoked': { tokenId: string };
  'token.killswitch': Record<string, never>;
  'user.changed': { userId: string };
  'alert.raised': Record<string, never>;
}

const KEY = Symbol.for('ottis.panel.events');
const emitter: EventEmitter = ((globalThis as Record<symbol, unknown>)[KEY] ??= new EventEmitter()) as EventEmitter;
emitter.setMaxListeners(20);

export function emit<K extends keyof PanelEvents>(name: K, payload: PanelEvents[K]): void {
  emitter.emit(name, payload);
}

export function on<K extends keyof PanelEvents>(name: K, fn: (payload: PanelEvents[K]) => void): () => void {
  emitter.on(name, fn);
  return () => emitter.off(name, fn);
}
