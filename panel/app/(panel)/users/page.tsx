import { headers } from 'next/headers';
import { auth } from '../../../lib/server/auth-next.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { listUsers } from '../../../lib/server/users.ts';
import { CreateUser, UserTable } from '../../../components/Users.tsx';
import { PageHeader } from '../../../components/ui.tsx';

export default async function UsersPage() {
  const viewer = await requirePage('users:manage');
  await liveDb();
  const users = await listUsers(auth(), new Headers(await headers()));
  return (
    <>
      <PageHeader title="Users">
        Panel users (sign-up is closed). Every change here needs a fresh authenticator code and is recorded. A banned or demoted user&rsquo;s tokens stop working at their next use.
      </PageHeader>
      <div className="grid gap-6 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <UserTable users={users} self={viewer.userId} />
        </div>
        <CreateUser />
      </div>
    </>
  );
}
