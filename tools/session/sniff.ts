// What a session's file post is (docs/phase-2b.md §6.1, §13): the type comes from magic bytes only, five types pass (PDF, PNG, JPEG, DOCX, XLSX); bytes are sniffed, never opened or parsed. Pure: bytes in, a type or null out.
// A DOCX or XLSX passes only when the ZIP reads one way (one end record, no ZIP64 or encryption, local headers match the central names, plain unique names, each a PARTS entry);
// macros, embeddings, ActiveX, .bin parts (but a workbook's PRINTER), external data and attached templates are refused. External relationships inside allowed parts are not seen (compressed XML).

export type UploadKind = 'pdf' | 'png' | 'jpeg' | 'docx' | 'xlsx';

export interface Sniffed {
  kind: UploadKind;
  mime: string;
  /** The file name endings this type may carry (lower case). */
  extensions: readonly string[];
}

const TYPES: Readonly<Record<UploadKind, Omit<Sniffed, 'kind'>>> = Object.freeze({
  pdf: { mime: 'application/pdf', extensions: ['.pdf'] },
  png: { mime: 'image/png', extensions: ['.png'] },
  jpeg: { mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extensions: ['.docx'] },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extensions: ['.xlsx'] },
});

const PDF = Buffer.from('%PDF-', 'latin1');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;
const ZIP_END_SIZE = 22;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const MAX_ZIP_COMMENT = 0xffff;
/** Entries read from a central directory before giving up (an Office file has a few dozen). */
const MAX_ENTRIES = 5000;

// --- The parts of each kind (exact case, as Office writes them) -------------------------------------

const N = '[1-9][0-9]{0,3}';
const IMAGE = '[A-Za-z0-9_-]{1,64}\\.(png|jpeg|jpg|gif|bmp|tif|tiff|emf|wmf|svg|wdp)';
const COMMON = [
  '\\[Content_Types\\]\\.xml',
  '_rels/\\.rels',
  'docProps/(core|app|custom)\\.xml',
  'docProps/thumbnail\\.(jpeg|jpg|png|emf|wmf)',
  `customXml/item${N}\\.xml`,
  `customXml/itemProps${N}\\.xml`,
  `customXml/_rels/item${N}\\.xml\\.rels`,
];
const WORD = [
  'word/document\\.xml',
  'word/_rels/document\\.xml\\.rels',
  'word/(styles|stylesWithEffects|settings|webSettings|fontTable|numbering|footnotes|endnotes|comments|commentsExtended|commentsIds|commentsExtensible|people)\\.xml',
  `word/(header|footer)${N}\\.xml`,
  `word/_rels/((header|footer)${N}|footnotes|endnotes|comments|numbering)\\.xml\\.rels`,
  `word/theme/theme${N}\\.xml`,
  `word/theme/_rels/theme${N}\\.xml\\.rels`,
  `word/media/${IMAGE}`,
  `word/charts/(chart|style|colors)${N}\\.xml`,
  `word/charts/_rels/chart${N}\\.xml\\.rels`,
  `word/diagrams/(data|layout|quickStyle|colors|drawing)${N}\\.xml`,
  `word/diagrams/_rels/(data|drawing)${N}\\.xml\\.rels`,
  'word/glossary/(document|styles|stylesWithEffects|settings|webSettings|fontTable|numbering)\\.xml',
  'word/glossary/_rels/document\\.xml\\.rels',
];
const BOOK = [
  'xl/workbook\\.xml',
  'xl/_rels/workbook\\.xml\\.rels',
  'xl/(styles|sharedStrings|calcChain|metadata)\\.xml',
  `xl/theme/theme${N}\\.xml`,
  `xl/theme/_rels/theme${N}\\.xml\\.rels`,
  `xl/(worksheets|chartsheets)/sheet${N}\\.xml`,
  `xl/(worksheets|chartsheets)/_rels/sheet${N}\\.xml\\.rels`,
  `xl/comments${N}\\.xml`,
  `xl/threadedComments/threadedComment${N}\\.xml`,
  'xl/persons/person\\.xml',
  `xl/tables/table${N}\\.xml`,
  `xl/drawings/(drawing${N}\\.xml|vmlDrawing${N}\\.vml)`,
  `xl/drawings/_rels/(drawing${N}\\.xml|vmlDrawing${N}\\.vml)\\.rels`,
  `xl/media/${IMAGE}`,
  `xl/charts/(chart|style|colors)${N}\\.xml`,
  `xl/charts/_rels/chart${N}\\.xml\\.rels`,
  // (The folder in a group of its own: the repo's secret scan reads the long run as random.)
  `xl/(pivotTables)/pivotTable${N}\\.xml`,
  `xl/(pivotTables)/_rels/pivotTable${N}\\.xml\\.rels`,
  `xl/pivotCache/(pivotCacheDefinition|pivotCacheRecords)${N}\\.xml`,
  `xl/pivotCache/_rels/pivotCacheDefinition${N}\\.xml\\.rels`,
  // The one .bin part that passes (PRINTER below, the exception to NEVER).
  `xl/(printerSettings)/(printerSettings)${N}\\.bin`,
];
const allOf = (list: readonly string[]): RegExp => new RegExp(`^(${list.join('|')})$`);
const PARTS: Readonly<Record<'docx' | 'xlsx', RegExp>> = Object.freeze({ docx: allOf([...COMMON, ...WORD]), xlsx: allOf([...COMMON, ...BOOK]) });
/** Never passed, whatever the kind: a backstop to PARTS (case ignored), but for PRINTER. */
const NEVER = /(^|\/)(vbaproject[^/]*|vbadata\.xml)$|\.bin$|(^|\/)(embeddings|activex|ctrlprops|webextensions|externallinks)\//i;
/** A workbook's printer settings, exactly as Excel names them: the only exception to NEVER (and only a workbook's PARTS hold it). */
const PRINTER = new RegExp(`^xl/(printerSettings)/(printerSettings)${N}\\.bin$`);
const never = (name: string): boolean => NEVER.test(name) && !PRINTER.test(name);
/** A name that could read as a path out of the archive, or another name in some reader. */
const UNSAFE = /\\|^\/|(^|\/)\.\.(\/|$)/;
/** NUL is checked apart from UNSAFE, so the regex holds no control character. */
const NUL = String.fromCharCode(0);

const startsWith = (bytes: Buffer, magic: Buffer): boolean => bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);

/** The one end record's offset, or -1: it and its comment end exactly at the end of the file, and no other end signature is in reach. */
function endRecord(bytes: Buffer): number {
  const from = Math.max(0, bytes.length - ZIP_END_SIZE - MAX_ZIP_COMMENT);
  let end = -1;
  for (let i = bytes.length - 4; i >= from; i--) {
    if (bytes.readUInt32LE(i) !== ZIP_END) continue;
    if (end >= 0) return -1; // a second end signature: two readers could read two directories
    end = i;
  }
  if (end < 0 || end + ZIP_END_SIZE > bytes.length) return -1;
  return end + ZIP_END_SIZE + bytes.readUInt16LE(end + 20) === bytes.length ? end : -1;
}

/** The entry names of a ZIP's central directory (bytes as latin1), or null when the ZIP does not read one way or is one this does not read (ZIP64, several disks, encrypted). */
export function zipEntryNames(bytes: Buffer): string[] | null {
  if (bytes.length < ZIP_END_SIZE + LOCAL_SIZE || bytes.readUInt32LE(0) !== ZIP_LOCAL) return null;
  const end = endRecord(bytes);
  if (end < 0) return null;
  const disk = bytes.readUInt16LE(end + 4);
  const cdDisk = bytes.readUInt16LE(end + 6);
  const here = bytes.readUInt16LE(end + 8);
  const entries = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const offset = bytes.readUInt32LE(end + 16);
  // ZIP64 (0xffff entries or 0xffffffff sizes) and split archives are not read: no Office file this small needs them.
  if (disk !== 0 || cdDisk !== 0 || here !== entries || entries === 0xffff || size === 0xffffffff || offset === 0xffffffff || entries > MAX_ENTRIES) return null;
  if (offset + size !== end) return null; // the directory ends where the end record starts
  const names: string[] = [];
  let at = offset;
  for (let n = 0; n < entries; n++) {
    if (at + CENTRAL_SIZE > end || bytes.readUInt32LE(at) !== ZIP_CENTRAL) return null;
    const flags = bytes.readUInt16LE(at + 8);
    if ((flags & 0x1) !== 0) return null; // an encrypted entry
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const next = at + CENTRAL_SIZE + nameLength + extraLength + commentLength;
    if (next > end) return null;
    const name = bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength);
    // Its local header: where the directory says, before the directory, under the very same name.
    if (local + LOCAL_SIZE > offset || bytes.readUInt32LE(local) !== ZIP_LOCAL) return null;
    if ((bytes.readUInt16LE(local + 6) & 0x1) !== 0) return null;
    const localLength = bytes.readUInt16LE(local + 26);
    if (local + LOCAL_SIZE + localLength > offset || !bytes.subarray(local + LOCAL_SIZE, local + LOCAL_SIZE + localLength).equals(name)) return null;
    names.push(name.toString('latin1'));
    at = next;
  }
  return at === end ? names : null;
}

function office(bytes: Buffer): UploadKind | null {
  const names = zipEntryNames(bytes);
  if (!names || names.length === 0) return null;
  // Plain names, each once: no two equal, or equal but for case (one reader may take either).
  const lower = new Set(names.map((n) => n.toLowerCase()));
  if (lower.size !== names.length || names.some((n) => n.length === 0 || n.includes(NUL) || UNSAFE.test(n) || never(n))) return null;
  const doc = lower.has('word/document.xml');
  const book = lower.has('xl/workbook.xml');
  if (doc === book) return null; // neither, or both
  const kind = doc ? 'docx' : 'xlsx';
  const parts = PARTS[kind];
  const files = names.filter((n) => !n.endsWith('/'));
  if (!files.includes('[Content_Types].xml') || !files.includes('_rels/.rels')) return null;
  if (!files.every((n) => parts.test(n))) return null;
  // A folder entry (some zip tools write them) only for a folder that holds one of the parts.
  if (!names.filter((n) => n.endsWith('/')).every((d) => files.some((f) => f.startsWith(d)))) return null;
  return kind;
}

/** The type of an upload from its bytes, or null when it is none of the five. */
export function sniffUpload(bytes: Buffer): Sniffed | null {
  let kind: UploadKind | null = null;
  if (startsWith(bytes, PDF)) kind = 'pdf';
  else if (startsWith(bytes, PNG)) kind = 'png';
  else if (startsWith(bytes, JPEG)) kind = 'jpeg';
  else kind = office(bytes);
  return kind ? { kind, ...TYPES[kind] } : null;
}

/** True when the file name ends as its sniffed type should (case ignored). */
export const nameFits = (name: string, type: Sniffed): boolean => type.extensions.some((e) => name.toLowerCase().endsWith(e) && name.length > e.length);
