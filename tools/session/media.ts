// The tools' media store (docs/phase-2b.md §2, §5.6, §6): files under /data/media, each written once under a random name with mode 0600 and only ever handled as bytes (never opened, parsed or run).
// Downloads (relayed media, keyed chatId + messageKey) are kept 14 days; uploads (a session's file post) are kept while the post may still go out, then deleted by the route or the sweep.
// Sessions see media:<24 hex> ids; a file is served only by its record, as a plain file whose size and SHA-256 match.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, unlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import { ACTIONS, DAY_MS } from '../events/model.ts';
import { MEDIA_DIR, MEDIA_FILE_MODE } from '../http.ts';
import { MAX_MEDIA } from '../openwa/types.ts';
import type { OpenWa } from '../openwa/types.ts';

export { MEDIA_DIR };
export const MEDIA: string = list.tools.media;
/** Files and their records are kept 14 days (docs/phase-2b.md §14). */
export const MEDIA_KEEP_MS = 14 * DAY_MS;
/** The sweep runs this often. */
export const MEDIA_SWEEP_MS = 10 * 60 * 1000;
/** How long an upload is expected to be kept at most; only the 64 MiB cap's Retry-After reads it. The sweep keeps every upload whose post still waits, whatever its age. */
export const UPLOAD_KEEP_MS = 25 * 60 * 60 * 1000;
/** The action of a session's post (tools/session/requests.ts, POST_ROW). */
const POST_ROW = 'session-post';
/** A post in these may still send its file: it waits, or it is being decided or sent now. */
const UPLOAD_NEEDED = ['claimed', 'checking', 'asking', 'held', 'asked', 'awaiting-approval', 'sending'];
/** A post row still `claimed` this long after it was made was left by a crash: its upload is not needed. */
export const CLAIMED_STALE_MS = 60 * 60 * 1000;
/** Uploads looked at per sweep pass. */
const UPLOAD_BATCH = 200;
/** A media id as sessions see it. */
export const MEDIA_ID = '^media:[0-9a-f]{24}$';
const IS_MEDIA_ID = new RegExp(MEDIA_ID);
/** A stored file's name: the store's own shape, nothing a caller chose. */
const FILE_NAME = /^[0-9a-f]{32}$/;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export interface MediaDoc {
  _id: string;
  chatId: string;
  messageKey: string;
  mime: string;
  size: number;
  sha256: string;
  at: Date;
  file: string;
  kind: 'download' | 'upload';
  /** The file name to show (a received document's, or the session's upload name), when there is one fit to show. */
  name: string | null;
  sessionId?: string;
  eventId?: string;
  /** When the file was deleted before its record expired. */
  gone?: Date;
  /** Shadow mode: the upload of a drafted post, kept for review until its 14 days (keepDraft). */
  draft?: true;
}

/** Where the store lives: the database and the directory (MEDIA_DIR in the service; a temporary one in tests). */
export interface MediaStore {
  db: Db;
  dir: string;
}

/** What a session is told about saved media (an inbox item's `media`). */
export interface SavedMedia {
  id: string;
  mime: string;
  size: number;
  name: string | null;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const isMediaId = (v: unknown): v is string => typeof v === 'string' && IS_MEDIA_ID.test(v);
const newMediaId = (): string => `media:${randomBytes(12).toString('hex')}`;
const saved = (d: Pick<MediaDoc, '_id' | 'mime' | 'size' | 'name'>): SavedMedia => ({ id: d._id, mime: d.mime, size: d.size, name: d.name ?? null });

/** Writes the bytes to a new file of their own (never over another), mode 0600. Its name. */
async function writeNew(dir: string, bytes: Uint8Array): Promise<string> {
  const name = randomBytes(16).toString('hex');
  const path = join(dir, name);
  const fh = await open(path, 'wx', MEDIA_FILE_MODE);
  try {
    await fh.writeFile(bytes);
  } catch (err) {
    await fh.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    throw err;
  }
  await fh.close();
  return name;
}

/** Deletes a stored file by its name; a name of another shape is never touched. */
async function removeFile(dir: string, file: unknown): Promise<void> {
  if (typeof file === 'string' && FILE_NAME.test(file)) await unlink(join(dir, file)).catch(() => undefined);
}

/** True when the record's file is still there as it was written (a plain file of its size). */
async function present(dir: string, d: Pick<MediaDoc, 'file' | 'size'>): Promise<boolean> {
  if (typeof d.file !== 'string' || !FILE_NAME.test(d.file)) return false;
  try {
    const st = await lstat(join(dir, d.file));
    return st.isFile() && st.size === d.size;
  } catch {
    return false;
  }
}

/**
 * Saves the media of a relayed message (or finds it saved): the store's record and what the
 * session is told. Throws when it cannot be downloaded or written (nothing is relayed then).
 */
export async function saveDownload(s: MediaStore, openwa: OpenWa, m: { chatId: string; waId: string; key: string; name: string | null; now: Date }): Promise<SavedMedia> {
  const media = s.db.collection<MediaDoc>(MEDIA);
  const there = await media.findOne({ chatId: m.chatId, messageKey: m.key });
  if (there && there.gone === undefined && (await present(s.dir, there))) {
    // Kept 14 days from this relay: the record and the file both.
    await media.updateOne({ _id: there._id }, { $set: { at: m.now } });
    await utimes(join(s.dir, there.file), m.now, m.now).catch(() => undefined);
    return saved(there);
  }
  const got = await openwa.downloadMedia(m.waId, m.key);
  if (!(got.bytes instanceof Uint8Array) || got.bytes.byteLength === 0 || got.bytes.byteLength > MAX_MEDIA) throw new Error('media: empty or too large');
  const file = await writeNew(s.dir, got.bytes);
  // The declared type is only a label (the file is served as octet-stream); one past the record's 100 characters is no type.
  const mime = typeof got.mime === 'string' && got.mime.length > 0 && got.mime.length <= 100 ? got.mime : 'application/octet-stream';
  const fields = { mime, size: got.bytes.byteLength, sha256: sha256(got.bytes), at: m.now, file, kind: 'download' as const, name: m.name };
  if (there) {
    // Its file was deleted (or changed): this download takes its place under the same id.
    await media.updateOne({ _id: there._id }, { $set: fields, $unset: { gone: '' } });
    if (there.file !== file) await removeFile(s.dir, there.file);
    return saved({ _id: there._id, ...fields });
  }
  const doc: MediaDoc = { _id: newMediaId(), chatId: m.chatId, messageKey: m.key, ...fields };
  try {
    await media.insertOne(doc);
  } catch (err) {
    await removeFile(s.dir, file);
    if ((err as { code?: unknown }).code !== 11000) throw err;
    // The same message saved at the same moment by another relay: that one stands.
    const first = await media.findOne({ chatId: m.chatId, messageKey: m.key });
    if (!first) throw err;
    return saved(first);
  }
  return saved(doc);
}

/** Stores a session's upload under its post's event. Throws when it cannot be written. */
export async function saveUpload(s: MediaStore, u: { sessionId: string; eventId: string; chatId: string; bytes: Buffer; mime: string; name: string; now: Date }): Promise<SavedMedia> {
  if (u.bytes.byteLength === 0 || u.bytes.byteLength > MAX_MEDIA) throw new Error('media: empty or too large');
  const file = await writeNew(s.dir, u.bytes);
  const doc: MediaDoc = {
    _id: newMediaId(),
    chatId: u.chatId,
    messageKey: `upload:${u.eventId}`,
    mime: u.mime,
    size: u.bytes.byteLength,
    sha256: sha256(u.bytes),
    at: u.now,
    file,
    kind: 'upload',
    name: u.name,
    sessionId: u.sessionId,
    eventId: u.eventId,
  };
  try {
    await s.db.collection<MediaDoc>(MEDIA).insertOne(doc);
  } catch (err) {
    await removeFile(s.dir, file);
    throw err;
  }
  return saved(doc);
}

/** A stored file's record and bytes, checked against the record; null when it is not there as recorded. */
export async function readMedia(s: MediaStore, id: string, filter: Record<string, unknown> = {}): Promise<{ doc: MediaDoc; bytes: Buffer } | null> {
  if (!isMediaId(id)) return null;
  const doc = await s.db.collection<MediaDoc>(MEDIA).findOne({ ...filter, _id: id });
  if (!doc || doc.gone !== undefined || typeof doc.file !== 'string' || !FILE_NAME.test(doc.file) || !Number.isSafeInteger(doc.size) || doc.size > MAX_MEDIA) return null;
  let fh;
  try {
    fh = await open(join(s.dir, doc.file), constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size !== doc.size) return null;
    const bytes = await fh.readFile();
    return bytes.byteLength === doc.size && sha256(bytes) === doc.sha256 ? { doc, bytes } : null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Deletes an upload's file once its post no longer needs it, and marks its record gone. Never throws. */
export async function forgetUpload(s: MediaStore, id: string, now: Date): Promise<void> {
  try {
    const doc = await s.db.collection<MediaDoc>(MEDIA).findOne({ _id: id, kind: 'upload' });
    if (!doc || doc.gone !== undefined) return;
    await removeFile(s.dir, doc.file);
    await s.db.collection<MediaDoc>(MEDIA).updateOne({ _id: id }, { $set: { gone: now } });
  } catch {
    console.error('ottis-tools: an upload could not be forgotten; the sweep deletes it in 14 days');
  }
}

/** Kept drafts' files hold at most this in all (shadow mode). */
export const DRAFT_KEEP_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Shadow mode: keeps a drafted post's upload for review; the upload sweep and the waiting cap pass it by, and it goes
 * with its 14 days. One that would take the kept drafts past DRAFT_KEEP_MAX_BYTES is deleted as any other. True when
 * kept. Never throws.
 */
export async function keepDraft(s: MediaStore, id: string, now: Date): Promise<boolean> {
  try {
    const media = s.db.collection<MediaDoc>(MEDIA);
    const doc = await media.findOne({ _id: id, kind: 'upload', gone: { $exists: false } } as never, { projection: { size: 1 } });
    if (!doc) return false;
    let kept = 0;
    for (const d of await media.find({ kind: 'upload', draft: true, gone: { $exists: false } } as never, { projection: { size: 1 } }).toArray()) kept += d.size;
    if (kept + doc.size > DRAFT_KEEP_MAX_BYTES) {
      await forgetUpload(s, id, now);
      return false;
    }
    const r = await media.updateOne({ _id: id, kind: 'upload', gone: { $exists: false } } as never, { $set: { draft: true } });
    return r.modifiedCount === 1;
  } catch {
    console.error('ottis-tools: a drafted upload could not be marked; the sweep deletes it');
    return false;
  }
}

/** Deletes and marks gone the uploads whose post no longer needs them (stopped waiting, not there, or `claimed` an hour on after a crash); one whose post still waits is kept whatever its age. How many; throws what the database threw. */
export async function sweepUploads(s: MediaStore, now: Date): Promise<number> {
  const media = s.db.collection<MediaDoc>(MEDIA);
  let removed = 0;
  // In pages by id, so uploads still needed at the front never hide the ones after them.
  for (let after: string | null = null; ; ) {
    const live: Pick<MediaDoc, '_id' | 'eventId' | 'at'>[] = await media
      .find({ kind: 'upload', gone: { $exists: false }, draft: { $exists: false }, ...(after !== null ? { _id: { $gt: after } } : {}) } as never, { projection: { _id: 1, eventId: 1, at: 1 } })
      .sort({ _id: 1 })
      .limit(UPLOAD_BATCH)
      .toArray();
    for (const u of live) {
      const action = typeof u.eventId !== 'string' ? null : await s.db.collection(ACTIONS).findOne({ eventId: u.eventId, toolUseId: POST_ROW }, { projection: { status: 1, at: 1 } });
      // A row still claimed an hour on was left by a crash (a post leaves claimed within moments).
      const crashed = action?.status === 'claimed' && (!(action.at instanceof Date) || action.at.getTime() <= now.getTime() - CLAIMED_STALE_MS);
      if (action && !crashed && UPLOAD_NEEDED.includes(String(action.status))) continue;
      await forgetUpload(s, u._id, now);
      removed += 1;
    }
    if (live.length < UPLOAD_BATCH) return removed;
    after = (live.at(-1) as { _id: string })._id;
  }
}

export interface MediaSweepDeps {
  dir: string;
  /** The database, for the uploads (none: files only, by age). */
  db?: () => Db;
  now?: () => Date;
  everyMs?: number;
}

/**
 * The sweep of the volume: files of the store's shape older than 14 days are deleted, and the
 * uploads no post needs any more (sweepUploads).
 */
export function createMediaSweep(deps: MediaSweepDeps) {
  const now = deps.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let logged = false;

  async function pass(): Promise<number> {
    const cutoff = now().getTime() - MEDIA_KEEP_MS;
    let removed = deps.db ? await sweepUploads({ db: deps.db(), dir: deps.dir }, now()) : 0;
    for (const name of await readdir(deps.dir)) {
      if (!FILE_NAME.test(name)) continue;
      const path = join(deps.dir, name);
      try {
        const st = await lstat(path);
        if (!st.isFile() || st.mtimeMs >= cutoff) continue;
        await unlink(path);
        removed += 1;
      } catch {
        // Gone in between, or not ours to delete: the next pass looks again.
      }
    }
    return removed;
  }

  /** One pass; how many files it deleted. Never throws. */
  function runOnce(): Promise<number> {
    running ??= pass()
      .then((n) => {
        logged = false;
        return n;
      })
      .catch((err: unknown) => {
        if (!logged) console.error(`ottis-tools: the media sweep failed (${err instanceof Error ? err.name : 'unknown'})`);
        logged = true;
        return 0;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    runOnce,
    start(): void {
      if (timer) return;
      void runOnce();
      timer = setInterval(() => void runOnce(), deps.everyMs ?? MEDIA_SWEEP_MS);
      timer.unref();
    },
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}
