import { recentAlerts } from '../../../lib/server/alerts.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { LiveAlerts } from '../../../components/LiveAlerts.tsx';
import { PageHeader } from '../../../components/ui.tsx';

export default async function AlertsPage() {
  await requirePage('alerts:view');
  const alerts = await recentAlerts(await liveDb(), 200);
  return (
    <>
      <PageHeader title="Alerts">
        Failed-login bursts, superadmin sign-ins, tokens created or revoked, the kill switch, role changes, policy load failures, and proposals (new, refused, or applied with wider access). Each alert carries a type, a time and ids only.
      </PageHeader>
      <LiveAlerts initial={alerts} />
    </>
  );
}
