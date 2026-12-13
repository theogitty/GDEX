#!/usr/bin/env node
import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { analyzeLevel, reportToMarkdown, reportToSarif, PreflightError } from '../lib/preflight.mjs';

const root = path.resolve(process.argv[2] || '.');
const reportDir = path.resolve(process.env.GD_PREFLIGHT_REPORT_DIR || '.gd-preflight');
const failOn = process.env.GD_PREFLIGHT_FAIL_ON || 'error';
const extensions = new Set(['.gmd', '.gdlvl', '.gdlevel']);

async function walk(directory) {
  const found = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || ['node_modules', '.next', 'dist', 'build', '.gd-preflight'].includes(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await walk(full));
    else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) found.push(full);
  }
  return found;
}

const files = await walk(root);
const reports = [];
const diagnostics = [];
for (const file of files) {
  const relative = path.relative(root, file).split(path.sep).join('/');
  try {
    const info = await stat(file);
    if (info.size > 10 * 1024 * 1024) throw new PreflightError(`${relative} exceeds 10 MB.`, 'INPUT_TOO_LARGE', 413);
    const data = await readFile(file);
    const report = analyzeLevel(data, { filename: path.basename(file), maxObjects: 80_000 });
    reports.push({ file: relative, report });
    for (const item of report.diagnostics) diagnostics.push({ ...item, file: relative });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown parser error';
    diagnostics.push({ code: error?.code || 'GD999', severity: 'error', title: `Could not parse ${relative}`, message, file: relative, objectIndex: null });
  }
}

await mkdir(reportDir, { recursive: true });
const sarifRules = new Map();
const sarifResults = [];
for (const item of diagnostics) {
  sarifRules.set(item.code, { id: item.code, name: item.title, shortDescription: { text: item.title } });
  sarifResults.push({
    ruleId: item.code,
    level: item.severity === 'error' ? 'error' : item.severity === 'warning' ? 'warning' : 'note',
    message: { text: item.message },
    locations: [{ physicalLocation: { artifactLocation: { uri: item.file }, region: { startLine: 1 } } }],
    properties: { title: item.title, objectIndex: item.objectIndex },
  });
}
const sarif = {
  version: '2.1.0',
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  runs: [{ tool: { driver: { name: 'GDEX Preflight', version: '1.0.0', informationUri: 'https://github.com/theogitty/GDEX', rules: [...sarifRules.values()] } }, results: sarifResults }],
};
const payload = { generatedAt: new Date().toISOString(), filesScanned: files.length, files: reports.map(({ file, report }) => ({ file, report })), diagnostics };
const summary = [
  '# GDEX Preflight CI',
  '',
  `Files scanned: **${files.length}**`,
  `Diagnostics: **${diagnostics.filter((d) => d.severity === 'error').length} errors**, **${diagnostics.filter((d) => d.severity === 'warning').length} warnings**, **${diagnostics.filter((d) => d.severity === 'note').length} notes**`,
  '',
  ...(files.length ? reports.flatMap(({ file, report }) => [`## ${file}`, `Status: **${report.status}** · Objects: ${report.stats.objects.toLocaleString('en-US')}`, ...report.diagnostics.map((d) => `- **${d.severity.toUpperCase()} ${d.code} — ${d.title}:** ${d.message}`), '']) : ['No committed .gmd/.gdlvl/.gdlevel files were found.']),
  '',
  'This is a static structural scan. It does not prove playability, physics correctness, song sync or moderation eligibility.',
].join('\n');

await Promise.all([
  writeFile(path.join(reportDir, 'report.json'), JSON.stringify(payload, null, 2)),
  writeFile(path.join(reportDir, 'report.sarif'), JSON.stringify(sarif, null, 2)),
  writeFile(path.join(reportDir, 'summary.md'), summary),
]);
if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(summary);

const errors = diagnostics.filter((item) => item.severity === 'error').length;
const warnings = diagnostics.filter((item) => item.severity === 'warning').length;
if (failOn === 'warning' ? errors + warnings > 0 : errors > 0) process.exitCode = 1;
