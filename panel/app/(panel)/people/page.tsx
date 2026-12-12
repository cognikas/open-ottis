import { roleHas } from '../../../lib/server/access.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { loadSnapshot, peopleView } from '../../../lib/server/policy.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { Reveal } from '../../../components/Reveal.tsx';
import { Badge, Empty, Mono, PageHeader, Table, Td } from '../../../components/ui.tsx';

const TRUST_TONE = { 'carlos-whatsapp': 'violet', 'allowlisted-person': 'green', external: 'slate', 'internal-session': 'blue' } as const;
const tone = (t: string | undefined) => TRUST_TONE[(t ?? '') as keyof typeof TRUST_TONE] ?? 'slate';

export default async function PeoplePage() {
  const viewer = await requirePage('policy:read');
  const tz = await panelTimeZone();
  const { persons, sessions } = peopleView(await loadSnapshot(await liveDb()));
  const canReveal = roleHas(viewer.role, 'phone:reveal');
  return (
    <>
      <PageHeader title="People and sessions">
        Trust levels as the engine sees them. Excluded people show only their id. Numbers are masked{canReveal ? '; revealing one needs a fresh code and is recorded' : ''}.
      </PageHeader>
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">People</h2>
      {persons.length === 0 ? (
        <Empty>No people.</Empty>
      ) : (
        <Table head={['Person', 'Trust', 'Role', 'Phones', 'WhatsApp ids', 'Flags']}>
          {persons.map((p) =>
            p.excluded ? (
              <tr key={p.id}>
                <Td>
                  <Mono>{p.id}</Mono>
                </Td>
                <Td>
                  <Badge tone="red">excluded</Badge>
                </Td>
                <Td>
                  <span className="text-slate-400">—</span>
                </Td>
                <Td>
                  <span className="text-slate-400">—</span>
                </Td>
                <Td>
                  <span className="text-slate-400">—</span>
                </Td>
                <Td>
                  <span className="text-slate-400">—</span>
                </Td>
              </tr>
            ) : (
              <tr key={p.id}>
                <Td>
                  <p className="font-medium">{p.name}</p>
                  <Mono>{p.id}</Mono>
                </Td>
                <Td>
                  <Badge tone={tone(p.trust)}>{p.trust ?? 'unknown'}</Badge>
                </Td>
                <Td className="text-xs">{p.role ?? '—'}</Td>
                <Td>
                  <ul className="space-y-1">
                    {(p.phones ?? []).map((ph, i) => (
                      <li key={`${p.id}-p${i}`}>{canReveal ? <Reveal id={p.id} field="phones" index={i} masked={ph} /> : <Mono>{ph}</Mono>}</li>
                    ))}
                  </ul>
                </Td>
                <Td>
                  <ul className="space-y-1">
                    {(p.waIds ?? []).map((w, i) => (
                      <li key={`${p.id}-w${i}`}>{canReveal ? <Reveal id={p.id} field="waIds" index={i} masked={w} /> : <Mono>{w}</Mono>}</li>
                    ))}
                  </ul>
                </Td>
                <Td>
                  <div className="flex flex-wrap gap-1">
                    {p.verified ? <Badge tone="green">verified</Badge> : null}
                    {p.doNotContact ? <Badge tone="red">do not contact</Badge> : null}
                  </div>
                </Td>
              </tr>
            ),
          )}
        </Table>
      )}
      <h2 className="mt-10 mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Sessions</h2>
      {sessions.length === 0 ? (
        <Empty>No sessions.</Empty>
      ) : (
        <Table head={['Session', 'Kind', 'Trust', 'Aliases', 'Verified', 'Last seen']}>
          {sessions.map((s) => (
            <tr key={s.id}>
              <Td>
                <p className="font-medium">{s.name}</p>
                <Mono>{s.id}</Mono>
              </Td>
              <Td>{s.kind}</Td>
              <Td>
                <Badge tone={tone(s.trust)}>{s.trust}</Badge>
              </Td>
              <Td className="text-xs">{s.aliases.length ? s.aliases.join(', ') : '—'}</Td>
              <Td>{s.verified ? <Badge tone="green">verified</Badge> : <Badge>no</Badge>}</Td>
              <Td className="text-xs">{fmtTime(s.lastSeenAt, tz)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
