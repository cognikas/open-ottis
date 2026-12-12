import { viewerIsCarlos } from '../../../lib/server/carlos-guard.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { readStopSwitch } from '../../../lib/server/stop-switch.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { StopSwitchControl } from '../../../components/CarlosActions.tsx';
import { Badge, Card, PageHeader } from '../../../components/ui.tsx';

// The Stop switch (docs/phase-2b.md §7): critical, audited and alerted.
export default async function StopSwitchPage() {
  const viewer = await requirePage('tokens:kill-switch');
  const tz = await panelTimeZone();
  const s = await readStopSwitch(await liveDb());
  const canStart = await viewerIsCarlos(viewer);
  return (
    <>
      <PageHeader title="Stop switch">
        Off, Ottis sends nothing of its own and passes nothing on: every send and relay is held, and no approval is run. Messages are still read and
        logged. Any superadmin may stop it; only the Carlos user may let it run again. Either way needs an authenticator code from the last 10
        minutes, and raises an alert.
      </PageHeader>
      <Card>
        <p className="mb-4 flex items-center gap-2 text-sm">
          <Badge tone={s.running ? 'green' : 'red'}>{s.running ? 'running' : 'stopped'}</Badge>
          {s.present ? (s.at ? <span className="text-slate-500">since {fmtTime(s.at, tz)}</span> : null) : <span>The state document is missing: Ottis reads as stopped.</span>}
        </p>
        <StopSwitchControl running={s.running} present={s.present} canStart={canStart} />
      </Card>
    </>
  );
}
