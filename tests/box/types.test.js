// harness/box/index.d.ts against a real mongodb Collection (docs/phase-2b.md §8): type-checks tests/box/types/fixture.ts
// with the TypeScript compiler API under both module resolutions.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const FIXTURE = fileURLToPath(new URL('./types/fixture.ts', import.meta.url));

function check(module, moduleResolution) {
  const program = ts.createProgram([FIXTURE], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module,
    moduleResolution,
    skipLibCheck: true,
    types: [],
  });
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const where = d.file ? `${d.file.fileName.split(/[\\/]/).slice(-2).join('/')}:${d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}` : '';
    return `${where} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
}

describe('the box client types', () => {
  test('nodenext: the fixture type-checks, every @ts-expect-error holds', () => {
    assert.deepEqual(check(ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext), []);
  });

  test('bundler: the same', () => {
    assert.deepEqual(check(ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler), []);
  });
});
