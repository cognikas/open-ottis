import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { loadSnapshot, routeMap } from '../../../lib/server/policy.ts';
import { RouteMapClient } from '../../../components/RouteMapClient.tsx';
import { Empty, Mono, PageHeader, StatusBadge, Table, Td } from '../../../components/ui.tsx';

export default async function RoutesPage() {
  await requirePage('policy:read');
  const map = routeMap(await loadSnapshot(await liveDb()));
  return (
    <>
      <PageHeader title="Route map">Chats on the left, sessions on the right; each edge is a route with its direction and what it lets in or out.</PageHeader>
      {map.routes.length === 0 ? (
        <Empty>No routes.</Empty>
      ) : (
        <>
          <div className="h-[70vh] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <RouteMapClient map={map} />
          </div>
          <h2 className="mt-8 mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Routes</h2>
          <Table head={['Route', 'Direction', 'In', 'Out', 'Status', 'Grant']}>
            {map.routes.map((r) => (
              <tr key={r.id}>
                <Td>
                  <Mono>{r.id}</Mono>
                </Td>
                <Td>{r.direction}</Td>
                <Td className="max-w-xs text-xs">{r.in ?? '—'}</Td>
                <Td className="max-w-xs text-xs">{r.out ?? '—'}</Td>
                <Td>
                  <StatusBadge status={r.status} />
                </Td>
                <Td>
                  <StatusBadge status={r.grant} />
                </Td>
              </tr>
            ))}
          </Table>
        </>
      )}
    </>
  );
}
