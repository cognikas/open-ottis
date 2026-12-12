// The events the tools insert themselves, sealed (seal.ts). On a duplicate dedupe key the event there counts only with a valid seal.insert;
// anything else is overwritten with the sealed document and audited as refused-insert (docs/phase-2b.md §13).
import type { Db } from 'mongodb';
import type { AuditWriter } from '../audit.ts';
import { EVENTS } from './model.ts';
import type { EventDoc } from './model.ts';
import { hasInsertSeal, INSERT_PROJECTION, sealedForInsert } from './seal.ts';

export type ToolEvent = Omit<EventDoc, 'seal'>;

/** The event that now stands for the key, and whether this call wrote it (made) or found it (sealed, by the tools). */
export interface ToolInsert {
  id: string;
  made: boolean;
}

/** Inserts one of the tools' own events, sealed. A sealed duplicate key is returned (made: false), an unsealed one replaced; other errors throw. */
export async function insertToolEvent(db: Db, audit: AuditWriter, key: Buffer, doc: ToolEvent, now: Date): Promise<ToolInsert> {
  const events = db.collection<EventDoc>(EVENTS);
  try {
    await events.insertOne(sealedForInsert(key, doc));
    return { id: doc._id, made: true };
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err;
    const there = await events.findOne({ dedupeKey: doc.dedupeKey }, { projection: INSERT_PROJECTION });
    if (!there) throw err;
    if (hasInsertSeal(key, there)) return { id: there._id, made: false };
    // Squatted: ours goes in its place, and nothing of the squatter's survives (a replace, not a $set).
    const r = await events.replaceOne({ _id: there._id, dedupeKey: doc.dedupeKey }, sealedForInsert(key, { ...doc, _id: there._id }));
    if (r.modifiedCount !== 1) throw err;
    console.error(`ottis-tools: event ${there._id} held a tools' key without a seal; replaced`);
    await audit({ at: now, type: 'event.refused', eventId: there._id, code: 'refused-insert', where: 'insert' });
    return { id: there._id, made: true };
  }
}
