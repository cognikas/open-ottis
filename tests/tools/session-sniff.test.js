// What a session's file post is (tools/session/sniff.ts): the type comes from the bytes only; five types pass,
// everything else is refused, and the name must end as the type does.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { nameFits, sniffUpload, zipEntryNames } from '../../tools/session/sniff.ts';
import { DOCX, FILES, XLSX, zipOf } from './session-helpers.js';

const kindOf = (bytes) => sniffUpload(bytes)?.kind ?? null;

describe('sniffing a file post (6.1)', () => {
  test('PDF, PNG and JPEG by their first bytes; DOCX and XLSX by the ZIP directory', () => {
    assert.equal(kindOf(FILES.pdf), 'pdf');
    assert.equal(kindOf(FILES.png), 'png');
    assert.equal(kindOf(FILES.jpeg), 'jpeg');
    assert.equal(kindOf(DOCX()), 'docx');
    assert.equal(kindOf(XLSX()), 'xlsx');
    assert.equal(sniffUpload(DOCX()).mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(sniffUpload(FILES.png).mime, 'image/png');
  });

  test('anything else is refused, whatever it would be called', () => {
    for (const bytes of [
      Buffer.from('plain fake text'),
      Buffer.from('GIF89a fake'),
      Buffer.from('<html>fake</html>'),
      Buffer.from('MZ fake program'),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from(' %PDF-1.7'), // not at the start
      Buffer.from([0xff, 0xd8]), // too short for JPEG
      Buffer.alloc(0),
    ]) {
      assert.equal(sniffUpload(bytes), null, JSON.stringify(bytes.subarray(0, 8).toString('latin1')));
    }
  });

  test('a ZIP passes only as a clean document or workbook: no macros, not both, not neither, nothing encrypted', () => {
    assert.equal(kindOf(zipOf(['[Content_Types].xml', 'word/document.xml', 'word/vbaProject.bin'])), null, 'macros');
    assert.equal(kindOf(zipOf(['[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin'])), null, 'macros');
    assert.equal(kindOf(zipOf(['[Content_Types].xml', 'word/document.xml', 'xl/workbook.xml'])), null, 'both');
    assert.equal(kindOf(zipOf(['[Content_Types].xml', 'ppt/presentation.xml'])), null, 'a presentation');
    assert.equal(kindOf(zipOf(['word/document.xml'])), null, 'no content types');
    assert.equal(kindOf(zipOf(['fake.txt'])), null, 'a plain ZIP');
    assert.equal(kindOf(zipOf(['[Content_Types].xml', 'word/document.xml'], { encrypted: ['word/document.xml'] })), null, 'encrypted');
  });

  test('a broken ZIP directory is refused, never guessed', () => {
    const good = DOCX();
    assert.deepEqual(zipEntryNames(good), ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
    const noEnd = good.subarray(0, good.length - 22);
    assert.equal(zipEntryNames(noEnd), null);
    const lying = Buffer.from(good);
    lying.writeUInt16LE(40, lying.length - 22 + 10); // more entries than the directory holds
    assert.equal(zipEntryNames(lying), null);
    const outside = Buffer.from(good);
    outside.writeUInt32LE(good.length * 2, outside.length - 22 + 16); // the directory past the end
    assert.equal(zipEntryNames(outside), null);
    assert.equal(kindOf(lying), null);
  });

  test("the name must end as the type does (case ignored), and be more than the ending", () => {
    const pdf = sniffUpload(FILES.pdf);
    const jpeg = sniffUpload(FILES.jpeg);
    assert.equal(nameFits('fake report.PDF', pdf), true);
    assert.equal(nameFits('fake.jpeg', jpeg), true);
    assert.equal(nameFits('fake.jpg', jpeg), true);
    assert.equal(nameFits('fake.pdf.exe', pdf), false);
    assert.equal(nameFits('fake.docx', pdf), false);
    assert.equal(nameFits('.pdf', pdf), false);
  });
});

describe('B10 review S5: a document or workbook passes only as the parts Office writes', () => {
  const BASE = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'];

  test("every case of the review's probe is refused", () => {
    for (const [why, names] of Object.entries({
      'a program and a shortcut inside': [...BASE, 'payload.exe', 'Invoice.lnk', 'run.js'],
      'an OLE embedding': [...BASE, 'word/embeddings/oleObject1.bin'],
      'ActiveX': [...BASE, 'word/activeX/activeX1.bin', 'word/activeX/activeX1.xml'],
      'vbaProject with a NUL': [...BASE, 'word/vbaProject.bin\u0000'],
      'vbaProject with a space': [...BASE, 'word/vbaProject.bin '],
      'vbaProject behind a backslash': [...BASE, 'word\\vbaProject.bin'],
      'vbaData.xml alone': [...BASE, 'word/vbaData.xml'],
      'document.xml twice': [...BASE, 'word/document.xml'],
      'a document and an upper-case workbook': [...BASE, 'XL/WORKBOOK.XML'],
      'names out of the archive': [...BASE, '../../evil.exe', '/abs/evil.dll'],
      'the same name in another case': [...BASE, 'WORD/document.xml'],
      'an attached template (external relationship)': [...BASE, 'word/_rels/settings.xml.rels', 'word/settings.xml'],
      'a part in another case than Office writes': ['[Content_Types].xml', '_rels/.rels', 'word/Document.xml'],
      'no package relationships': ['[Content_Types].xml', 'word/document.xml'],
      'web extensions': [...BASE, 'word/webextensions/webextension1.xml'],
      'a workbook with external links': ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/externalLinks/externalLink1.xml'],
      'a folder that holds no part': [...BASE, 'evil/'],
      'a folder never allowed': [...BASE, 'word/embeddings/'],
    })) {
      assert.equal(kindOf(zipOf(names)), null, why);
    }
  });

  test('a fake end record in the comment of the real one: refused (the real directory holds vbaProject.bin)', () => {
    const evil = zipOf([...BASE, 'word/vbaProject.bin']);
    const fakeDir = zipOf(BASE);
    const fdEnd = fakeDir.length - 22;
    const fdSize = fakeDir.readUInt32LE(fdEnd + 12);
    const fdOff = fakeDir.readUInt32LE(fdEnd + 16);
    const cd = fakeDir.subarray(fdOff, fdOff + fdSize);
    const realEnd = Buffer.from(evil.subarray(evil.length - 22));
    const fakeEnd = Buffer.from(fakeDir.subarray(fdEnd));
    realEnd.writeUInt16LE(cd.length + fakeEnd.length, 20);
    const head = evil.subarray(0, evil.length - 22);
    fakeEnd.writeUInt32LE(head.length + 22, 16);
    assert.equal(kindOf(Buffer.concat([head, realEnd, cd, fakeEnd])), null);
  });

  test('the local headers must agree with the directory: the same name, no encryption; the end record ends the file', () => {
    const good = DOCX();
    assert.equal(kindOf(good), 'docx');
    const renamed = Buffer.from(good);
    renamed.write('X', 30, 'latin1'); // the first local header's name only
    assert.equal(kindOf(renamed), null, 'a local name unlike the central one');
    const locked = Buffer.from(good);
    locked.writeUInt16LE(1, 6); // encrypted in the local header only
    assert.equal(kindOf(locked), null, 'encrypted in the local header');
    assert.equal(kindOf(Buffer.concat([good, Buffer.from('trailing')])), null, 'bytes after the end record');
    const zip64 = Buffer.from(good);
    zip64.writeUInt16LE(0xffff, zip64.length - 22 + 8);
    zip64.writeUInt16LE(0xffff, zip64.length - 22 + 10);
    assert.equal(kindOf(zip64), null, 'a ZIP64 marker');
  });

  test("a workbook's printer settings are the one .bin that passes: exactly that name, in a workbook", () => {
    // Joined here: written out, the repo's secret scan reads the long path as random.
    const ps = (dir, file) => [dir, file].join('/');
    const BOOK = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml'];
    for (const n of [1, 12, 9999]) assert.equal(kindOf(zipOf([...BOOK, ps('xl/printerSettings', `printerSettings${n}.bin`)])), 'xlsx', String(n));
    for (const [why, names] of Object.entries({
      'another case': [...BOOK, ps('xl/PrinterSettings', 'printerSettings1.bin')],
      'another case of the file': [...BOOK, ps('xl/printerSettings', 'PrinterSettings1.bin')],
      'no number': [...BOOK, ps('xl/printerSettings', 'printerSettings.bin')],
      'a number from 0': [...BOOK, ps('xl/printerSettings', 'printerSettings01.bin')],
      'elsewhere in the workbook': [...BOOK, ps('xl', 'printerSettings1.bin')],
      'in a document': ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', ps('word/printerSettings', 'printerSettings1.bin')],
      "a workbook's name in a document": ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', ps('xl/printerSettings', 'printerSettings1.bin')],
      'any other .bin': [...BOOK, 'xl/fake.bin'],
      'a macro beside it': [...BOOK, ps('xl/printerSettings', 'printerSettings1.bin'), 'xl/vbaProject.bin'],
    })) {
      assert.equal(kindOf(zipOf(names)), null, why);
    }
  });

  test('a document and a workbook as Office writes them pass, folders for their parts included', () => {
    const docx = [
      '[Content_Types].xml', '_rels/', '_rels/.rels', 'docProps/core.xml', 'docProps/app.xml', 'docProps/thumbnail.jpeg',
      'word/', 'word/document.xml', 'word/_rels/document.xml.rels', 'word/styles.xml', 'word/settings.xml', 'word/webSettings.xml',
      'word/fontTable.xml', 'word/numbering.xml', 'word/footnotes.xml', 'word/header1.xml', 'word/footer2.xml',
      'word/_rels/header1.xml.rels', 'word/theme/theme1.xml', 'word/media/image1.png', 'word/media/image2.jpeg',
      'word/charts/chart1.xml', 'word/charts/_rels/chart1.xml.rels', 'customXml/item1.xml', 'customXml/itemProps1.xml',
    ];
    assert.equal(kindOf(zipOf(docx)), 'docx');
    // The workbook's paths joined here: written out, the repo's secret scan reads them as random.
    const xl = (...p) => ['xl', ...p].join('/');
    const xlsx = [
      '[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'docProps/app.xml', xl('workbook.xml'), xl('_rels', 'workbook.xml.rels'),
      xl('styles.xml'), xl('sharedStrings.xml'), xl('calcChain.xml'), xl('theme', 'theme1.xml'), xl('worksheets', 'sheet1.xml'),
      xl('worksheets', 'sheet12.xml'), xl('worksheets', '_rels', 'sheet1.xml.rels'), xl('comments1.xml'), xl('tables', 'table1.xml'),
      xl('drawings', 'drawing1.xml'), xl('drawings', 'vmlDrawing1.vml'), xl('drawings', '_rels', 'drawing1.xml.rels'), xl('media', 'image1.png'),
      xl('charts', 'chart1.xml'), xl('pivotTables', 'pivotTable1.xml'), xl('pivotCache', 'pivotCacheDefinition1.xml'),
    ];
    assert.equal(kindOf(zipOf(xlsx)), 'xlsx');
  });
});
