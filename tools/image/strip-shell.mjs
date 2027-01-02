// The last step of tools/Dockerfile's runtime stage (docs/phase-2b.md §2): removes busybox and every applet that runs it,
// then deletes itself; fails the build if a shell or applet is left. Run in exec form, as node, with no arguments.
// The root is where this file really sits: / for the image's copy only, else this file's own folder, which must be
// inside the OS temp folder, as must every folder it works in, links followed (the tests run a copy in a temporary
// tree). Any other copy, such as the repo's, is refused, and so is a run from stdin or -e.
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE_COPY = '/usr/local/lib/ottis-strip-shell.mjs';
if (process.argv.length > 2) {
  console.error('strip-shell: takes no arguments; the root is where this file sits');
  process.exit(1);
}
let SELF;
try {
  SELF = realpathSync(fileURLToPath(import.meta.url));
} catch {
  console.error('strip-shell: run it as a file, not from stdin or -e');
  process.exit(1);
}
const IN_IMAGE = SELF === IMAGE_COPY;
const root = IN_IMAGE ? '/' : dirname(SELF);
const DIRS = ['bin', 'sbin', 'usr/bin', 'usr/sbin', 'usr/local/bin', 'usr/local/sbin'];
const BUSYBOX = join(root, 'bin/busybox');

if (!IN_IMAGE) {
  const TMP = realpathSync(tmpdir()) + sep;
  if (!root.startsWith(TMP)) {
    console.error(`strip-shell: refusing to run from ${root}: only the image's copy (${IMAGE_COPY}) or a copy inside ${TMP}`);
    process.exit(1);
  }
  const outside = [BUSYBOX, ...DIRS.map((d) => join(root, d))].find((p) => existsSync(p) && !(realpathSync(p) + sep).startsWith(root + sep));
  if (outside) {
    console.error(`strip-shell: refusing: ${outside} leads outside ${root}`);
    process.exit(1);
  }
}

if (!existsSync(BUSYBOX)) {
  console.error(`strip-shell: no busybox at ${BUSYBOX} (has the base image changed?)`);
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
unlinkSync(SELF);
console.log(`strip-shell: busybox and ${removed} applet link(s) removed; no shell left`);
