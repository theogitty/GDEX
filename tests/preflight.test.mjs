import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, deflateSync, deflateRawSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  analyzeLevel,
  compareAnalyses,
  reportToMarkdown,
  reportToSarif,
  PreflightError,
  MAX_INPUT_BYTES,
  MAX_DECODED_BYTES,
} from '../lib/preflight.mjs';

const HEADER = 'kA1,0,kA2,0,kA4,0,kA6,0';
const OBJECT = (id = 1, x = 0, y = 15, extra = '') => `1,${id},2,${x},3,${y}${extra ? `,${extra}` : ''}`;
const VALID_LEVEL = `${HEADER};${OBJECT(1, 0, 15, '57,1')};${OBJECT(2, 30, 30, '57,2')};`;
const b64 = (value) => Buffer.from(value).toString('base64');
const packed = (value, compressor = gzipSync) => b64(compressor(Buffer.from(value)));
const plist = (inner, metadata = {}) => {
  const fields = { k1: '123456', k2: 'Preflight Fixture', k5: 'Test Creator', k6: '42', k7: '4', k8: '0', k16: '3', k17: '22', ...metadata };
  const meta = Object.entries(fields).map(([key, value]) => `<key>${key}</key><string>${String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${meta}<key>k4</key><string>${packed(inner)}</string></dict></plist>`;
};
const expectCode = (input, code, options = {}) => {
  assert.throws(() => analyzeLevel(input, options), (error) => error instanceof PreflightError && error.code === code);
};

// A clean parse baseline is reused in all independent tests.
test('01 parses a valid plain inner level string', () => {
  const report = analyzeLevel(VALID_LEVEL);
  assert.equal(report.status, 'PASS');
  assert.equal(report.stats.objects, 2);
  assert.equal(report.stats.uniqueObjectIds, 2);
  assert.equal(report.stats.bounds.width, 30);
  assert.equal(report.input.format, 'plain-level-string');
});

test('02 emits a stable top-level report schema', () => {
  const report = analyzeLevel(VALID_LEVEL);
  for (const key of ['schemaVersion', 'preflightVersion', 'generatedAt', 'status', 'hygieneScore', 'counts', 'input', 'metadata', 'stats', 'diagnostics', 'limitations']) assert.ok(Object.hasOwn(report, key), key);
});

test('03 hashes the exact inner level string deterministically', () => {
  assert.equal(analyzeLevel(VALID_LEVEL).input.sha256, analyzeLevel(VALID_LEVEL).input.sha256);
});

test('04 exposes known Geometry Dash level metadata from a plist', () => {
  const report = analyzeLevel(plist(VALID_LEVEL), { filename: 'fixture.gmd' });
  assert.equal(report.metadata.levelId, '123456');
  assert.equal(report.metadata.name, 'Preflight Fixture');
  assert.equal(report.metadata.creator, 'Test Creator');
  assert.equal(report.metadata.creatorId, '42');
  assert.equal(report.metadata.levelVersion, '3');
  assert.equal(report.input.format, 'gmd-xml');
});

test('05 parses plist metadata with XML entity escaping', () => {
  const report = analyzeLevel(plist(VALID_LEVEL, { k2: 'Rock & Roll' }));
  // The fixture helper escapes literal ampersands; a pre-escaped ampersand becomes a valid entity.
  assert.equal(report.metadata.name, 'Rock & Roll');
});

test('06 accepts an LLM_01-prefixed GMD plist', () => {
  const report = analyzeLevel(`LLM_01${plist(VALID_LEVEL)}`, { filename: 'gdshare.gmd' });
  assert.equal(report.stats.objects, 2);
});

test('07 accepts a binary GZip-wrapped GDLVL plist', () => {
  const report = analyzeLevel(gzipSync(Buffer.from(plist(VALID_LEVEL))), { filename: 'fixture.gdlvl' });
  assert.equal(report.input.format, 'gdlvl-xml');
  assert.equal(report.stats.objects, 2);
});

test('08 accepts Base64(GZip(plist XML)) GDLVL payloads', () => {
  const report = analyzeLevel(packed(plist(VALID_LEVEL)), { filename: 'fixture.gdlvl' });
  assert.equal(report.input.format, 'gdlvl-base64-gzip');
  assert.equal(report.metadata.levelId, '123456');
});

test('09 accepts Base64(GZip(level string)) payloads', () => {
  const report = analyzeLevel(packed(VALID_LEVEL));
  assert.equal(report.input.format, 'base64-compressed-level-string');
  assert.equal(report.stats.objects, 2);
});

test('10 accepts zlib-compressed Base64 payloads', () => {
  const report = analyzeLevel(packed(VALID_LEVEL, deflateSync));
  assert.equal(report.stats.objects, 2);
});

test('11 accepts raw-deflate Base64 payloads', () => {
  const report = analyzeLevel(packed(VALID_LEVEL, deflateRawSync));
  assert.equal(report.stats.objects, 2);
});

test('12 accepts URL-safe Base64 and omitted padding', () => {
  const value = packed(VALID_LEVEL).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  assert.equal(analyzeLevel(value).stats.objects, 2);
});

test('13 accepts UTF-8 BOM and surrounding whitespace', () => {
  assert.equal(analyzeLevel(`\uFEFF  ${VALID_LEVEL}  `).stats.objects, 2);
});

test('14 keeps unknown object properties for forward compatibility', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2, '999,abc')};`);
  assert.equal(report.status, 'PASS');
});

test('15 reports an unpaired trailing property key', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2)},999;`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD002'));
});

test('16 reports empty property keys', () => {
  const report = analyzeLevel(`${HEADER};1,1,,x,2,1,3,2;`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD003'));
});

test('17 reports duplicate property keys and uses the last value', () => {
  const report = analyzeLevel(`${HEADER};1,1,2,1,2,2,3,3;`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD004'));
  assert.equal(report.stats.bounds.xMin, 2);
});

test('18 detects missing level header', () => {
  const report = analyzeLevel(`;${OBJECT(1, 1, 2)};`);
  assert.equal(report.status, 'BLOCKED');
  assert.ok(report.diagnostics.some((item) => item.code === 'GD005'));
});

test('19 rejects missing object ID', () => {
  const report = analyzeLevel(`${HEADER};2,1,3,2;`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD006'));
});

test('20 rejects non-finite coordinate values', () => {
  const report = analyzeLevel(`${HEADER};1,1,2,NaN,3,2;`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD006'));
});

test('21 flags extreme coordinates as review hints', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 2_000_000, 15)};`);
  assert.equal(report.status, 'REVIEW');
  assert.ok(report.diagnostics.some((item) => item.code === 'GD007'));
});

test('22 allows caller to tune coordinate sanity threshold', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 2_000_000, 15)};`, { maxCoordinate: 3_000_000 });
  assert.ok(!report.diagnostics.some((item) => item.code === 'GD007'));
});

test('23 detects exact duplicate objects without treating them as errors', () => {
  const object = OBJECT(1, 10, 15);
  const report = analyzeLevel(`${HEADER};${object};${object};`);
  assert.equal(report.stats.exactDuplicateObjects, 1);
  assert.equal(report.status, 'REVIEW');
  assert.ok(report.diagnostics.some((item) => item.code === 'GD008' && item.severity === 'warning'));
});

test('24 allows intentionally duplicated visual overlays to remain non-blocking', () => {
  const object = OBJECT(1, 10, 15);
  const report = analyzeLevel(`${HEADER};${object};${object};`);
  assert.equal(report.counts.errors, 0);
});

test('25 reports a header-only empty level', () => {
  const report = analyzeLevel(`${HEADER};`);
  assert.equal(report.stats.objects, 0);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD009'));
});

test('26 treats a missing final semicolon as informational', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2)}`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD010' && item.severity === 'note'));
  assert.notEqual(report.status, 'BLOCKED');
});

test('27 warns when a target group has no detected members', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(901, 1, 2, '24,999')};`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD011'));
});

test('28 records group memberships and target references', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2, '57,10')};${OBJECT(901, 5, 2, '24,10')};`);
  assert.equal(report.stats.groups.assigned, 1);
  assert.equal(report.stats.groups.referenced, 1);
  assert.deepEqual(report.stats.groups.danglingTargets, []);
});

test('29 notes group assignments with no recognised target', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2, '57,10')};`);
  assert.ok(report.diagnostics.some((item) => item.code === 'GD012'));
});

test('30 emits high object count warning only above configured threshold', () => {
  const report = analyzeLevel(`${HEADER};${Array.from({ length: 11 }, (_, i) => OBJECT(1, i, 5)).join(';')};`, { maxObjects: 10 });
  assert.ok(report.diagnostics.some((item) => item.code === 'GD013'));
});
test('31 computes object-type frequency ordering', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 0, 1)};${OBJECT(2, 1, 1)};${OBJECT(1, 2, 1)};`);
  assert.deepEqual(report.stats.objectTypes.slice(0, 2), [{ id: 1, count: 2 }, { id: 2, count: 1 }]);
});

test('32 counts absent X and Y coordinate values separately', () => {
  const report = analyzeLevel(`${HEADER};1,1,2,1;`);
  assert.equal(report.stats.missingCoordinates, 1);
});

test('33 computes negative coordinate bounds safely', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, -20, -5)};${OBJECT(2, 10, 15)};`);
  assert.deepEqual(report.stats.bounds, { xMin: -20, xMax: 10, yMin: -5, yMax: 15, width: 30, height: 20 });
});

test('34 accepts exponent-form numeric coordinates', () => {
  const report = analyzeLevel(`${HEADER};1,1,2,1e2,3,1.5e1;`);
  assert.equal(report.stats.bounds.xMax, 100);
  assert.equal(report.stats.bounds.yMax, 15);
});

test('35 does not crash on large object arrays that exceed argument-spread limits', () => {
  const body = Array.from({ length: 140_000 }, (_, i) => OBJECT(1 + (i % 5), i, (i % 20) - 10)).join(';');
  const report = analyzeLevel(`${HEADER};${body};`);
  assert.equal(report.stats.objects, 140_000);
  assert.equal(report.stats.bounds.xMax, 139_999);
});

test('36 compares object count and changed type buckets', () => {
  const before = analyzeLevel(`${HEADER};${OBJECT(1, 0, 1)};`);
  const after = analyzeLevel(`${HEADER};${OBJECT(1, 0, 1)};${OBJECT(2, 1, 1)};`);
  const result = compareAnalyses(before, after);
  assert.equal(result.changed, true);
  assert.equal(result.objects.delta, 1);
  assert.equal(result.objectTypesChanged, 1);
});

test('37 reports unchanged content for equal analyses', () => {
  const report = analyzeLevel(VALID_LEVEL);
  const comparison = compareAnalyses(report, analyzeLevel(VALID_LEVEL));
  assert.equal(comparison.changed, false);
  assert.equal(comparison.objects.delta, 0);
});

test('38 rejects comparisons without valid report structures', () => {
  assert.throws(() => compareAnalyses({}, {}), (error) => error instanceof PreflightError && error.code === 'COMPARE_INPUT_INVALID');
});

test('39 Markdown report includes score and scope caveat', () => {
  const markdown = reportToMarkdown(analyzeLevel(VALID_LEVEL));
  assert.match(markdown, /Hygiene score/);
  assert.match(markdown, /does not simulate physics/);
});

test('40 Markdown report sanitises pipes, backticks, and embedded newlines', () => {
  const report = analyzeLevel(`${HEADER};${OBJECT(1, 1, 2)};`);
  report.metadata.name = 'bad|name`\nnext line';
  const markdown = reportToMarkdown(report);
  assert.doesNotMatch(markdown.split('\n')[0], /\nnext line/);
  assert.match(markdown, /bad\\\|name\\` next line/);
});

test('41 SARIF output is valid JSON with required version and results', () => {
  const sarif = reportToSarif(analyzeLevel(`${HEADER};1,1,2,NaN,3,2;`), 'levels/fixture.gmd');
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'levels/fixture.gmd');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(sarif)));
});

test('42 preserves input filename in report', () => {
  const report = analyzeLevel(VALID_LEVEL, { filename: 'my-level.gmd' });
  assert.equal(report.input.filename, 'my-level.gmd');
});

test('43 rejects empty input cleanly', () => expectCode('   ', 'INPUT_EMPTY'));
test('44 rejects unsupported input types cleanly', () => expectCode(42, 'INPUT_MISSING'));
test('45 rejects malformed base64 before attempting decompression', () => expectCode('@@@###', 'BASE64_INVALID'));
test('46 rejects one-character Base64 tails', () => expectCode('abcde', 'BASE64_INVALID'));
test('47 rejects malformed XML plist', () => expectCode('<root><wrong/></root>', 'PLIST_INVALID'));
test('48 rejects plist without k4', () => expectCode('<plist><dict><key>k2</key><string>Missing</string></dict></plist>', 'PLIST_LEVEL_DATA_MISSING'));
test('49 rejects plist k4 which is not a level string', () => expectCode('<plist><dict><key>k4</key><string>bm90LWEtbGV2ZWw=</string></dict></plist>', 'LEVEL_STRING_INVALID'));
test('50 rejects short/corrupt plist nested Base64', () => expectCode('<plist><dict><key>k4</key><string>?</string></dict></plist>', 'BASE64_INVALID'));
test('51 rejects raw file buffers containing invalid UTF-8', () => expectCode(Buffer.from([0xc3, 0x28]), 'TEXT_ENCODING_INVALID'));
test('52 enforces the raw input size limit', () => expectCode(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x41), 'INPUT_TOO_LARGE'));
test('53 enforces the decoded/decompression size limit', () => {
  const bomb = gzipSync(Buffer.alloc(MAX_DECODED_BYTES + 1024, 0x41));
  expectCode(bomb, 'DECOMPRESSED_TOO_LARGE');
});
test('54 input that decodes to unsupported text is rejected', () => expectCode(b64('just plain text'), 'LEVEL_FORMAT_UNKNOWN'));

test('55 CLI scans nested level exports and emits JSON, SARIF, and summary', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'gd-preflight-'));
  const source = path.join(tmp, 'levels');
  const reportDir = path.join(tmp, 'report');
  await mkdir(path.join(source, 'nested'), { recursive: true });
  await writeFile(path.join(source, 'clean.gmd'), plist(VALID_LEVEL));
  await writeFile(path.join(source, 'nested', 'clean.gdlvl'), gzipSync(Buffer.from(plist(VALID_LEVEL))));
  const result = spawnSync(process.execPath, [path.resolve('scripts/gd-preflight.mjs'), source], {
    cwd: path.resolve('.'),
    env: { ...process.env, GD_PREFLIGHT_REPORT_DIR: reportDir },
    encoding: 'utf8',
  });
  try {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(await readFile(path.join(reportDir, 'report.json'), 'utf8'));
    const sarif = JSON.parse(await readFile(path.join(reportDir, 'report.sarif'), 'utf8'));
    const summary = await readFile(path.join(reportDir, 'summary.md'), 'utf8');
    assert.equal(payload.filesScanned, 2);
    assert.equal(payload.files.length, 2);
    assert.equal(sarif.version, '2.1.0');
    assert.match(summary, /Files scanned: \*\*2\*\*/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('56 CLI fails at error severity but continues to emit report artifacts', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'gd-preflight-fail-'));
  const source = path.join(tmp, 'levels');
  const reportDir = path.join(tmp, 'report');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'broken.gmd'), '<plist><dict></dict></plist>');
  const result = spawnSync(process.execPath, [path.resolve('scripts/gd-preflight.mjs'), source], {
    cwd: path.resolve('.'),
    env: { ...process.env, GD_PREFLIGHT_REPORT_DIR: reportDir },
    encoding: 'utf8',
  });
  try {
    assert.equal(result.status, 1);
    const payload = JSON.parse(await readFile(path.join(reportDir, 'report.json'), 'utf8'));
    assert.equal(payload.filesScanned, 1);
    assert.equal(payload.diagnostics[0].code, 'PLIST_LEVEL_DATA_MISSING');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
