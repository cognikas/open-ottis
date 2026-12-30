// Read-only views (docs/phase-3.md §6), each granted in place of the collection under it (infra/mongo/init.js):
//   listen_sent_actions  Ottis's sent actions, for the listener's sent keys and follow-up window
//   listen_events        WhatsApp messages' fields the follow-up rule reads (tools/events/view.ts isFollowUp), for the listener
//   loop_names           the names the loop's system prompt lists (harness/prompts/system.js), for the loop
// Frozen; names must equal db/tools-collections.json's views. A name held by a collection that is not a view stops the run.
// db/migrate.js puts these definitions back on every run (assertViews).
const ACTIONS = 'ottistools_actions';
const EVENTS = 'events';
const PERSONS = 'persons';

const VIEWS = {
  listen_sent_actions: {
    viewOn: ACTIONS,
    pipeline: [{ $match: { status: 'sent' } }, { $project: { _id: 0, chatId: 1, eventId: 1, sentKeys: 1, sentAt: 1, status: 1 } }],
  },
  listen_events: {
    viewOn: EVENTS,
    pipeline: [{ $match: { kind: 'wa-message' } }, { $project: { _id: 1, chatId: 1, 'raw.sender': 1, addressed: 1, at: 1 } }],
  },
  loop_names: {
    viewOn: PERSONS,
    pipeline: [{ $match: { excluded: false, trust: { $ne: 'carlos-whatsapp' }, name: { $type: 'string' } } }, { $project: { _id: 0, name: 1 } }],
  },
};

export default {
  id: '0009-read-views',
  views: VIEWS,
  async up(db) {
    // nameOnly still gives each name's type: collection or view
    const existing = new Map((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => [c.name, c.type]));
    for (const [name, { viewOn, pipeline }] of Object.entries(VIEWS)) {
      const type = existing.get(name);
      if (type === undefined) await db.createCollection(name, { viewOn, pipeline });
      else if (type === 'view') await db.command({ collMod: name, viewOn, pipeline });
      else throw new Error(`migration 0009-read-views: ${name} exists and is not a view`);
    }
  },
};
