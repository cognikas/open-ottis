import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { chatsView, loadSnapshot, peopleView } from '../../../lib/server/policy.ts';
import { EngineForm } from '../../../components/EngineForm.tsx';
import type { Option } from '../../../components/EngineForm.tsx';
import { PageHeader } from '../../../components/ui.tsx';

export default async function EnginePage() {
  await requirePage('engine:ask');
  const snap = await loadSnapshot(await liveDb());
  const { persons, sessions } = peopleView(snap);
  const chats: Option[] = chatsView(snap).map((c) => ({ id: c.id, label: `${c.name} (${c.type}, ${c.mode})` }));
  const actors: Option[] = [
    { id: 'special:carlos-session', label: 'Carlos, typing in Ottis’s session' },
    { id: 'special:system', label: 'Ottis’s own jobs (system)' },
    { id: 'special:file', label: 'Something read from a file' },
    { id: 'special:unknown', label: 'An unknown WhatsApp sender' },
    ...persons.map((p) => ({ id: p.id, label: p.excluded ? `${p.id} (excluded)` : `${p.name} · ${p.trust} (${p.id})` })),
    ...sessions.map((s) => ({ id: s.id, label: `session ${s.name} · ${s.trust} (${s.id})` })),
  ];
  return (
    <>
      <PageHeader title="Ask the engine">
        Build a request from the current policy and see what the engine decides, which rule decides it and why. Nothing is sent and nothing is written. Message text is capped at 500 characters and never shown back.
      </PageHeader>
      <EngineForm actors={actors} chats={chats} sessions={sessions.map((s) => ({ id: s.id, label: `${s.name} (${s.id})` }))} />
    </>
  );
}
