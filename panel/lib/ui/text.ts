// Client-safe (no server imports): text shown for a decision, with every character that would not
// show made visible (bidi override, zero-width, tag, control, carriage return, filler). Line feeds,
// tabs and emoji stay (a selector after a visible character, a joiner between pictographs); the
// tools strip the same set (tools/events/view.ts withoutHidden; a parity test checks).

// Hidden: controls but tab and line feed, format, private-use, lone surrogates, unassigned,
// default-ignorables, line and paragraph separators, the Braille blank.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u;
/** What a presentation selector may follow: not a space, separator, control, format character or mark. */
const VISIBLE_BASE = /[^\s\p{Z}\p{C}\p{M}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SKIN_TONE = /\p{Emoji_Modifier}/u;

/** One code point as [U+XXXX]. */
const marker = (ch: string): string => `[U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`;

/** Whether the code point at `i` of `cps` belongs to the text as shown (emoji's own selectors and joiners do). */
export function keptAt(cps: readonly string[], i: number): boolean {
  const c = cps[i] as string;
  if (c === '\t' || c === '\n' || !HIDDEN.test(c)) return true;
  if (c === '\uFE0E' || c === '\uFE0F') return i > 0 && VISIBLE_BASE.test(cps[i - 1] as string);
  if (c === '\u200D') {
    let before = i - 1;
    if (before > 0 && (cps[before] === '\uFE0F' || SKIN_TONE.test(cps[before] as string))) before -= 1;
    return before >= 0 && PICTOGRAPH.test(cps[before] as string) && i + 1 < cps.length && PICTOGRAPH.test(cps[i + 1] as string);
  }
  return false;
}

/** The text with every hidden character shown as [U+XXXX]; `hidden` counts them. */
export function visibleText(text: string): { text: string; hidden: number } {
  const cps = Array.from(text);
  let hidden = 0;
  let out = '';
  for (let i = 0; i < cps.length; i += 1) {
    if (keptAt(cps, i)) out += cps[i];
    else {
      hidden += 1;
      out += marker(cps[i] as string);
    }
  }
  return { text: out, hidden };
}
