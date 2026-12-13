// The last step of tools/Dockerfile's runtime stage (docs/phase-2b.md §2): removes busybox and every applet that runs it,
// then deletes itself; fails the build if a shell or applet is left. Run in exec form, as node.
//   node strip-shell.mjs [root]   (root defaults to /; the tests pass a temporary tree)
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

const root = resolve(process.argv[2] ?? '/');
// Only the image root, or a test tree in the OS temp folder: a stray argument never points it at real files.
const TMP = resolve(tmpdir()) + sep;
if (root !== resolve('/') && !root.startsWith(TMP)) {
  console.error(`strip-shell: refusing root ${root}: only / or a folder inside ${TMP}`);
  process.exit(1);
}
const DIRS = ['bin', 'sbin', 'usr/bin', 'usr/sbin', 'usr/local/bin', 'usr/local/sbin'];
const BUSYBOX = join(root, 'bin/busybox');

if (!existsSync(BUSYBOX)) {
  console.error('strip-shell: no busybox at /bin/busybox (has the base image changed?)');
  process.exit(1);
}
const target = statSync(BUSYBOX);

/** Where a symlink points, inside `root`. */
const linkTarget = (dir, link) => {
  const to = readlinkSync(link);
  return isAbsolute(to) ? join(root, to) : resolve(dir, to);
};

let removed = 0;
for (const rel of DIRS) {
  const dir = join(root, rel);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    const st = lstatSync(file);
    const runsBusybox = st.isSymbolicLink()
      ? (() => {
          const to = linkTarget(dir, file);
          return to === BUSYBOX || /(^|\/)busybox$/.test(readlinkSync(file));
        })()
      : st.isFile() && st.ino === target.ino && st.dev === target.dev;
    if (runsBusybox && file !== BUSYBOX) {
      unlinkSync(file);
      removed += 1;
    }
  }
}
unlinkSync(BUSYBOX);

const left = [];
for (const rel of DIRS) {
  const dir = join(root, rel);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) if (name === 'sh' || name === 'ash' || name === 'busybox') left.push(join(rel, name));
}
if (left.length > 0) {
  console.error(`strip-shell: still here: ${left.join(', ')}`);
  process.exit(1);
}
unlinkSync(process.argv[1]);
console.log(`strip-shell: busybox and ${removed} applet link(s) removed; no shell left`);
