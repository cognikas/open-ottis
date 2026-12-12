// Partial indexes for the session API's reads, on ottistools_actions and ottistools_media (docs/phase-2b.md §14):
//   sessionId_toolUse_at, session_noticeKeys   (tools/session/requests.ts, hidden.ts)
//   uploads_id, uploads_sessionId              (tools/session/media.ts, routes.ts)
const ACTIONS = 'ottistools_actions';
const MEDIA = 'ottistools_media';
const SESSION_ROWS = { sessionId: { $exists: true } };
const UPLOADS = { kind: 'upload' };

const INDEXES = {
  [ACTIONS]: [
    { name: 'sessionId_toolUse_at', key: { sessionId: 1, toolUseId: 1, at: 1 }, partialFilterExpression: SESSION_ROWS },
    { name: 'session_noticeKeys', key: { 'notices.sends.key': 1 }, partialFilterExpression: SESSION_ROWS },
  ],
  [MEDIA]: [
    { name: 'uploads_id', key: { kind: 1, _id: 1 }, partialFilterExpression: UPLOADS },
    { name: 'uploads_sessionId', key: { sessionId: 1, kind: 1 }, partialFilterExpression: UPLOADS },
  ],
};

export default {
  id: '0008-session-indexes',
  indexes: INDEXES,
  async up(db) {
    for (const [name, specs] of Object.entries(INDEXES)) {
      for (const { key, ...opts } of specs) await db.collection(name).createIndex(key, opts);
    }
  },
};
