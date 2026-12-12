import { requireCarlosPage } from '../../../lib/server/carlos-guard.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { readStopSwitch } from '../../../lib/server/stop-switch.ts';
import { talkThread } from '../../../lib/server/talk.ts';
import { StoppedNotice, TalkThread } from '../../../components/Carlos.tsx';
import { LivePage, TalkComposer } from '../../../components/CarlosActions.tsx';
import { Card, PageHeader } from '../../../components/ui.tsx';

// Talk to Ottis (docs/phase-2b.md §7): the owner only.
export default async function TalkPage() {
  const viewer = await requireCarlosPage('talk');
  const tz = await panelTimeZone();
  const db = await liveDb();
  const [lines, stop] = await Promise.all([talkThread(db, viewer.userId), readStopSwitch(db)]);
  return (
    <>
      <LivePage refreshMs={5_000} />
      <PageHeader title="Talk to Ottis">
        You, in session: Ottis reads each line as yours and answers here. While this page is open, Ottis knows you are here. Sending needs an
        authenticator code from the last 10 minutes.
      </PageHeader>
      <StoppedNotice running={stop.running} present={stop.present} what="your lines are still read, but nothing Ottis would send goes out." />
      <Card className="mb-4">
        <TalkThread lines={lines} tz={tz} />
      </Card>
      <Card>
        <TalkComposer />
      </Card>
    </>
  );
}
