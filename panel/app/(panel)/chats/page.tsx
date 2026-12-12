import { roleHas } from '../../../lib/server/access.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { chatsView, loadSnapshot } from '../../../lib/server/policy.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { Reveal } from '../../../components/Reveal.tsx';
import { Badge, Empty, Mono, PageHeader, StatusBadge, Table, Td } from '../../../components/ui.tsx';

const MODE_TONE = { off: 'slate', 'address-gated': 'blue', 'pass-all': 'amber', carlos: 'violet' } as const;

export default async function ChatsPage() {
  const viewer = await requirePage('policy:read');
  const tz = await panelTimeZone();
  const chats = chatsView(await loadSnapshot(await liveDb()));
  const canReveal = roleHas(viewer.role, 'phone:reveal');
  return (
    <>
      <PageHeader title="Chats">
        Monitoring mode, trust of the linked person, the grant that allows monitoring and its expiry, rate caps and guidance. WhatsApp ids are masked.
      </PageHeader>
      {chats.length === 0 ? (
        <Empty>No chats.</Empty>
      ) : (
        <Table head={['Chat', 'Monitoring', 'Person', 'Grant', 'Caps', 'Replies', 'WhatsApp ids', 'Guidance']}>
          {chats.map((c) => (
            <tr key={c.id}>
              <Td>
                <p className="font-medium">{c.name}</p>
                <Mono>{c.id}</Mono>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {c.type}
                  {c.kind ? ` · ${c.kind}` : ''}
                </p>
              </Td>
              <Td>
                <div className="flex flex-wrap gap-1">
                  <Badge tone={MODE_TONE[c.mode as keyof typeof MODE_TONE] ?? 'slate'}>{c.mode}</Badge>
                  {c.watchOnly ? <Badge tone="amber">watch-only</Badge> : null}
                </div>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">triage: {c.triage}</p>
              </Td>
              <Td>
                {c.person ? (
                  <>
                    <Mono>{c.person.id}</Mono>
                    <p className="mt-1">{c.person.excluded ? <Badge tone="red">excluded</Badge> : <Badge>{c.person.trust ?? 'unknown'}</Badge>}</p>
                  </>
                ) : (
                  <span className="text-slate-400">—</span>
                )}
              </Td>
              <Td>
                {c.grant ? (
                  <>
                    <StatusBadge status={c.grant.status} />
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{c.grant.validUntil ? `until ${fmtTime(c.grant.validUntil, tz)}` : 'no end date'}</p>
                    <Mono>{c.grant.id}</Mono>
                  </>
                ) : (
                  <span className="text-slate-400">none</span>
                )}
              </Td>
              <Td className="text-xs">
                {c.rateCap ? (
                  <ul className="space-y-0.5">
                    <li>chat {c.rateCap.chatMax} / {c.rateCap.windowSec}s</li>
                    <li>sender {c.rateCap.senderMax} / {c.rateCap.windowSec}s</li>
                    {c.rateCap.exemptFromGlobal ? <li>exempt from global</li> : null}
                  </ul>
                ) : (
                  <span className="text-slate-400">defaults</span>
                )}
              </Td>
              <Td className="text-xs">
                <p>{c.replyPolicy ?? '—'}</p>
                {c.noLeak ? <Badge tone="blue">no-leak</Badge> : null}
              </Td>
              <Td>
                <ul className="space-y-1">
                  {c.waIds.map((w, i) => (
                    <li key={`${c.id}-${i}`}>{canReveal && !c.person?.excluded ? <Reveal id={c.id} field="waIds" index={i} masked={w} /> : <Mono>{w}</Mono>}</li>
                  ))}
                </ul>
              </Td>
              <Td className="max-w-sm text-xs">
                {c.guidance.length === 0 ? (
                  <span className="text-slate-400">—</span>
                ) : (
                  <ul className="list-disc space-y-1 pl-4">
                    {c.guidance.map((g, i) => (
                      <li key={`${c.id}-g${i}`} className="whitespace-pre-wrap break-words">
                        {g}
                      </li>
                    ))}
                  </ul>
                )}
              </Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
