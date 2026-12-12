// Type fixture for harness/box/index.d.ts, checked by tests/box/types.test.js.
// Each @ts-expect-error line must fail to type-check, or the test fails.
import type { Collection, Document } from 'mongodb';
import { createBoxClient, BOX_KINDS, type BoxClient, type BoxResult, type BoxStateCollection } from 'ottis/harness/box';

declare const collection: Collection<Document>;
declare const typed: Collection<{ _id: string; holder: string | null; callId: string | null; until: Date | null }>;

// A real mongodb Collection fits, typed or not.
export const plain: BoxStateCollection = collection;
export const narrow: BoxStateCollection = typed;

export const client: BoxClient = createBoxClient({ boxState: collection, raiseAlert: () => undefined, holder: 'tools', log: (entry) => void entry });

export async function branch(): Promise<string> {
  const r: BoxResult = await client.call({ kind: BOX_KINDS[0], system: 'fake', messages: [{ role: 'user', content: 'fake' }] });
  if (r.ok) return `${r.stopReason} ${r.content.length} ${r.waitedMs}`;
  return `${r.code} ${r.reason ?? ''} ${r.waitedMs ?? 0}`;
}

export async function health(): Promise<string | null> {
  const s = await client.status();
  return s?.cause ?? null;
}

// The test hooks are not part of the public options.
// @ts-expect-error env is for tests only
createBoxClient({ boxState: collection, raiseAlert: () => undefined, holder: 'tools', env: {} });
// @ts-expect-error lookup is for tests only
createBoxClient({ boxState: collection, raiseAlert: () => undefined, holder: 'tools', lookup: () => undefined });

// Fields the box must not get do not type-check.
// @ts-expect-error thinking is not an input
void client.call({ kind: 'loop', messages: [], thinking: { type: 'disabled' } });
// @ts-expect-error there is no "medium" kind
void client.call({ kind: 'medium', messages: [] });

// Something that is not a collection does not fit.
// @ts-expect-error findOne must be a function
export const wrong: BoxStateCollection = { findOne: 1, findOneAndUpdate: async () => null, updateOne: async () => null };
