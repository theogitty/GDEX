import { createHash } from 'node:crypto';
import { gunzipSync, inflateSync, inflateRawSync } from 'node:zlib';

export const PREFLIGHT_VERSION = '1.0.0';
export const MAX_INPUT_BYTES = 10 * 1024 * 1024;
export const MAX_DECODED_BYTES = 64 * 1024 * 1024;

export class PreflightError extends Error {
  constructor(message, code = 'INPUT_INVALID', status = 400) {
    super(message);
    this.name = 'PreflightError';
    this.code = code;
    this.status = status;
  }
}

const FIELD_NAMES = {
  1: 'objectId', 2: 'x', 3: 'y', 4: 'horizontalFlip', 5: 'verticalFlip',
  6: 'rotation', 10: 'duration', 11: 'touchTriggered', 13: 'checked',
  17: 'blending', 20: 'editorLayer', 21: 'groupParent', 22: 'color1',
  23: 'color2', 24: 'targetGroup', 25: 'zOrder', 28: 'moveX', 29: 'moveY',
  30: 'easing', 32: 'scale', 35: 'opacity', 36: 'activeTrigger',
  41: 'hsvAdjusted', 43: 'hsv', 44: 'detailColor', 45: 'fadeIn',
  46: 'fadeOut', 51: 'targetType', 56: 'activateGroup', 57: 'groups',
  62: 'spawnTriggered', 63: 'spawnDelay', 64: 'dontFade', 67: 'dontEnter',
  69: 'exclusive', 70: 'multiTrigger', 71: 'groupId', 72: 'lockRotation',
  80: 'itemId', 95: 'hideGround', 103: 'highDetail', 104: 'count', 108: 'targetPositionGroup',
};

const HEADER_NAMES = {
  kA1: 'audioTrack', kA2: 'gamemode', kA3: 'mini', kA4: 'speed',
  kA6: 'background', kA7: 'ground', kA8: 'dual', kA9: 'startOffset',
  kA10: 'twoPlayer', kA11: 'flipGravity', kA13: 'songOffset',
  kA14: 'guidelines', kA15: 'fadeIn', kA16: 'fadeOut',
  kA17: 'groundLine', kA18: 'font', kS38: 'colors', kS39: 'colors2',
};

function addDiagnostic(list, code, severity, title, message, objectIndex = null) {
  list.push({ code, severity, title, message, objectIndex });
}

function safeDecodeUtf8(buffer, context) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new PreflightError(`${context} is not valid UTF-8 text.`, 'TEXT_ENCODING_INVALID');
  }
}

function decompressBuffer(buffer, context = 'Compressed data') {
  const attempts = [
    () => gunzipSync(buffer, { maxOutputLength: MAX_DECODED_BYTES }),
    () => inflateSync(buffer, { maxOutputLength: MAX_DECODED_BYTES }),
    () => inflateRawSync(buffer, { maxOutputLength: MAX_DECODED_BYTES }),
  ];
  for (const decompress of attempts) {
    try {
      return decompress();
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new PreflightError(`${context} expands beyond the ${MAX_DECODED_BYTES / 1024 / 1024} MB safety limit.`, 'DECOMPRESSED_TOO_LARGE', 413);
      }
    }
  }
  return null;
}

function decodeBase64Strict(value, context = 'Base64 data') {
  const compact = value.replace(/\s+/g, '');
  if (!compact || compact.length < 4 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new PreflightError(`${context} is not valid Base64.`, 'BASE64_INVALID');
  }
  const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (!decoded.length) throw new PreflightError(`${context} decoded to an empty buffer.`, 'BASE64_EMPTY');
  return decoded;
}

function decodeContainerText(text, context) {
  const bytes = decodeBase64Strict(text, context);
  const decompressed = decompressBuffer(bytes, context);
  if (decompressed) return safeDecodeUtf8(decompressed, context);
  return safeDecodeUtf8(bytes, context);
}

function decodeInput(input, filename = '') {
  let text;
  let bytes;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    bytes = Buffer.from(input);
    if (bytes.length > MAX_INPUT_BYTES) throw new PreflightError(`Input exceeds ${MAX_INPUT_BYTES / 1024 / 1024} MB.`, 'INPUT_TOO_LARGE', 413);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const inflated = decompressBuffer(bytes, 'Uploaded GZip file');
      if (!inflated) throw new PreflightError('The uploaded GZip file could not be decompressed.', 'GZIP_INVALID');
      text = safeDecodeUtf8(inflated, 'Decompressed file');
    } else {
      text = safeDecodeUtf8(bytes, 'Uploaded file');
    }
  } else if (typeof input === 'string') {
    text = input;
    if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new PreflightError(`Input exceeds ${MAX_INPUT_BYTES / 1024 / 1024} MB.`, 'INPUT_TOO_LARGE', 413);
  } else {
    throw new PreflightError('Provide a level string or a .gmd/.gdlvl file.', 'INPUT_MISSING');
  }

  text = text.replace(/^\uFEFF/, '').trim();
  if (!text) throw new PreflightError('The supplied file is empty.', 'INPUT_EMPTY');

  // GDEX/GDShare exports may carry this marker before a plist document.
  if (text.startsWith('LLM_01')) text = text.slice(6).trim();

  if (text.startsWith('<')) return { text, format: filename.toLowerCase().endsWith('.gdlvl') ? 'gdlvl-xml' : 'gmd-xml' };
  if (text.includes(';') && text.includes(',')) return { text, format: 'plain-level-string' };

  // .gdlvl files are Base64(GZip(plist XML)); share strings and k4 are Base64(GZip(level string)).
  const decoded = decodeContainerText(text, filename.toLowerCase().endsWith('.gdlvl') ? 'GDLVL payload' : 'Level payload').trim();
  if (decoded.startsWith('<')) return { text: decoded, format: 'gdlvl-base64-gzip' };
  if (decoded.includes(';') && decoded.includes(',')) return { text: decoded, format: 'base64-compressed-level-string' };

  // A few exports store a second encoded layer. Permit one additional, bounded pass.
  if (/^[A-Za-z0-9+/_=\-\s]+$/.test(decoded) && decoded.length >= 8) {
    try {
      const second = decodeContainerText(decoded, 'Nested level payload').trim();
      if (second.startsWith('<')) return { text: second, format: 'nested-compressed-plist' };
      if (second.includes(';') && second.includes(',')) return { text: second, format: 'nested-compressed-level-string' };
    } catch (error) {
      // Nested decoding is an optional compatibility fallback. Do not replace a useful
      // unsupported-format error with a misleading Base64/UTF-8 error from this probe.
      if (error?.code === 'DECOMPRESSED_TOO_LARGE') throw error;
    }
  }
  throw new PreflightError('The input decoded, but it is not a recognised Geometry Dash level string or plist export.', 'LEVEL_FORMAT_UNKNOWN');
}

function decodeXmlText(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function plistValue(xml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*(<(?:string|integer|real|data)>[\\s\\S]*?<\\/(?:string|integer|real|data)>|<true\\s*\\/?>|<false\\s*\\/?>)`));
  if (!match) return undefined;
  const token = match[1];
  if (token.startsWith('<true')) return true;
  if (token.startsWith('<false')) return false;
  const content = token.replace(/^<[^>]+>/, '').replace(/<\/[a-z]+>$/i, '');
  return decodeXmlText(content).trim();
}

function parsePlist(xml, diagnostics) {
  if (!/<plist\b|<dict\b/i.test(xml)) {
    addDiagnostic(diagnostics, 'GD001', 'error', 'Malformed plist', 'The file looks like XML, but does not contain a recognised plist/dictionary structure.');
    throw new PreflightError('The XML file is not a recognised Geometry Dash plist export.', 'PLIST_INVALID');
  }
  const levelData = plistValue(xml, 'k4');
  if (typeof levelData !== 'string' || !levelData.trim()) {
    throw new PreflightError('The plist does not contain a playable level-data field (k4).', 'PLIST_LEVEL_DATA_MISSING');
  }
  const fields = {};
  for (const key of ['k1', 'k2', 'k5', 'k6', 'k7', 'k8', 'k16', 'k17', 'k45', 'k46']) {
    const value = plistValue(xml, key);
    if (value !== undefined) fields[key] = value;
  }
  return { levelData, fields };
}

function parsePairs(raw, names, diagnostics, context, objectIndex = null) {
  const tokens = raw.split(',');
  const pairs = {};
  let oddToken = false;
  if (tokens.length % 2 !== 0) {
    oddToken = true;
    addDiagnostic(diagnostics, 'GD002', 'warning', 'Unpaired property value', `${context} ends with a property key that has no value.`, objectIndex);
  }
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const key = tokens[i].trim();
    const value = tokens[i + 1].trim();
    if (!key) {
      addDiagnostic(diagnostics, 'GD003', 'warning', 'Empty property key', `${context} contains an empty property key.`, objectIndex);
      continue;
    }
    if (Object.hasOwn(pairs, key)) {
      addDiagnostic(diagnostics, 'GD004', 'warning', 'Duplicate property key', `${context} repeats property ${key}; the last value is used for analysis.`, objectIndex);
    }
    pairs[key] = value;
  }
  const named = {};
  for (const [key, value] of Object.entries(pairs)) named[names[key] || `property_${key}`] = value;
  return { pairs, named, oddToken };
}

function toFiniteNumber(value) {
  if (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function groupIds(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  return [...new Set(value.split('.').map((part) => Number(part.trim())).filter((id) => Number.isInteger(id) && id > 0))];
}

function parseLevelString(levelString, metadata, options = {}) {
  const diagnostics = [];
  const parts = levelString.split(';');
  const headerRaw = (parts.shift() ?? '').trim();
  if (!headerRaw) addDiagnostic(diagnostics, 'GD005', 'error', 'Missing level header', 'The inner level string has no start/header object.');
  const headerResult = parsePairs(headerRaw, HEADER_NAMES, diagnostics, 'Level header');
  const header = headerResult.named;
  const objects = [];
  const signatures = new Map();
  const signatureFirstIndex = new Map();

  for (let index = 0; index < parts.length; index += 1) {
    const raw = parts[index].trim();
    if (!raw) continue;
    const parsed = parsePairs(raw, FIELD_NAMES, diagnostics, `Object ${index + 1}`, index + 1);
    const p = parsed.pairs;
    const id = toFiniteNumber(p['1']);
    const x = toFiniteNumber(p['2']);
    const y = toFiniteNumber(p['3']);
    if (id === null || x === null || y === null) {
      const missing = [p['1'] === undefined ? 'object ID' : null, p['2'] === undefined ? 'X coordinate' : null, p['3'] === undefined ? 'Y coordinate' : null].filter(Boolean);
      const invalid = [p['1'] !== undefined && id === null ? 'object ID' : null, p['2'] !== undefined && x === null ? 'X coordinate' : null, p['3'] !== undefined && y === null ? 'Y coordinate' : null].filter(Boolean);
      addDiagnostic(diagnostics, 'GD006', 'error', 'Invalid object core fields', `Object ${index + 1} has ${[...missing, ...invalid].join(' and ')} missing or invalid.`, index + 1);
    }
    const object = { index: index + 1, id, x, y, fields: p, named: parsed.named };
    objects.push(object);

    const signature = Object.entries(p).sort(([a], [b]) => Number(a) - Number(b)).map(([key, value]) => `${key}=${value}`).join('|');
    if (signatures.has(signature)) {
      signatures.set(signature, signatures.get(signature) + 1);
    } else {
      signatures.set(signature, 1);
      signatureFirstIndex.set(signature, object.index);
    }

    if ((x !== null && Math.abs(x) > (options.maxCoordinate ?? 1_000_000)) || (y !== null && Math.abs(y) > (options.maxCoordinate ?? 1_000_000))) {
      addDiagnostic(diagnostics, 'GD007', 'warning', 'Extreme object coordinate', `Object ${index + 1} is outside the default ±${options.maxCoordinate ?? 1_000_000} coordinate sanity range. Confirm this is intentional.`, index + 1);
    }
  }

  for (const [signature, count] of signatures) {
    if (count > 1) {
      addDiagnostic(diagnostics, 'GD008', 'warning', 'Identical objects', `${count} objects have identical property data. Intentional overlays are common, so this is a review hint rather than an error.`, signatureFirstIndex.get(signature) ?? null);
    }
  }

  if (objects.length === 0) addDiagnostic(diagnostics, 'GD009', 'warning', 'No level objects', 'No object records were found after the level header.');
  if (!levelString.endsWith(';')) addDiagnostic(diagnostics, 'GD010', 'note', 'Missing trailing delimiter', 'The level string does not end with a semicolon. This can be valid in some exports, but is worth checking.');

  const memberships = new Map();
  const targets = new Map();
  const allX = [];
  const allY = [];
  const typeCounts = new Map();
  let coordinateMissing = 0;
  let groupedObjects = 0;
  let triggerLikeObjects = 0;

  for (const object of objects) {
    if (object.x !== null) allX.push(object.x);
    else coordinateMissing += 1;
    if (object.y !== null) allY.push(object.y);
    else coordinateMissing += 1;
    if (object.id !== null) typeCounts.set(object.id, (typeCounts.get(object.id) ?? 0) + 1);
    const ownGroups = groupIds(object.fields['57']);
    if (ownGroups.length) groupedObjects += 1;
    for (const group of ownGroups) memberships.set(group, (memberships.get(group) ?? 0) + 1);
    const targetGroups = [...groupIds(object.fields['24']), ...groupIds(object.fields['56'])];
    if (targetGroups.length || object.fields['62'] === '1') triggerLikeObjects += 1;
    for (const group of targetGroups) targets.set(group, (targets.get(group) ?? 0) + 1);
  }

  const danglingTargets = [...targets.keys()].filter((group) => !memberships.has(group));
  if (danglingTargets.length) {
    addDiagnostic(diagnostics, 'GD011', 'warning', 'Group target without members', `${danglingTargets.length} referenced group(s) have no object membership: ${danglingTargets.slice(0, 12).join(', ')}${danglingTargets.length > 12 ? ', …' : ''}. Group field semantics vary by trigger type; review these references manually.`);
  }
  const unusedGroups = [...memberships.keys()].filter((group) => !targets.has(group));
  if (unusedGroups.length) {
    addDiagnostic(diagnostics, 'GD012', 'note', 'Groups with no detected target', `${unusedGroups.length} group(s) are assigned to objects but are not referenced by the recognised target fields. This can be intentional.`);
  }

  const maxObjects = Number.isInteger(options.maxObjects) && options.maxObjects > 0 ? options.maxObjects : 80_000;
  if (objects.length > maxObjects) addDiagnostic(diagnostics, 'GD013', 'warning', 'High object count', `The level has ${objects.length.toLocaleString('en-US')} objects, above the configured review threshold of ${maxObjects.toLocaleString('en-US')}. Runtime performance still depends on devices, detail, and gameplay.`);

  const min = (values) => values.reduce((best, value) => value < best ? value : best, values.length ? Number.POSITIVE_INFINITY : 0);
  const max = (values) => values.reduce((best, value) => value > best ? value : best, values.length ? Number.NEGATIVE_INFINITY : 0);
  const xMin = min(allX), xMax = max(allX), yMin = min(allY), yMax = max(allY);
  const width = xMax - xMin;
  const height = yMax - yMin;
  const objectTypes = [...typeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([id, count]) => ({ id, count }));
  const exactDuplicateCount = [...signatures.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  const groups = {
    assigned: memberships.size,
    referenced: targets.size,
    danglingTargets,
    unreferencedMemberships: unusedGroups,
    objectsWithGroups: groupedObjects,
  };
  const stats = {
    objects: objects.length,
    uniqueObjectIds: typeCounts.size,
    exactDuplicateObjects: exactDuplicateCount,
    objectTypes,
    bounds: { xMin, xMax, yMin, yMax, width, height },
    densityPer1000X: width > 0 ? Math.round((objects.length / width) * 1000 * 100) / 100 : null,
    groups,
    triggerLikeObjects,
    missingCoordinates: coordinateMissing,
  };

  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length;
  const notes = diagnostics.filter((d) => d.severity === 'note').length;
  const score = Math.max(0, Math.min(100, 100 - errors * 18 - warnings * 5 - notes));
  const metadataSummary = {
    levelId: metadata.k1 ? String(metadata.k1) : null,
    name: metadata.k2 ? String(metadata.k2) : null,
    creator: metadata.k5 ? String(metadata.k5) : null,
    creatorId: metadata.k6 ? String(metadata.k6) : null,
    difficulty: metadata.k7 ? String(metadata.k7) : null,
    officialSongId: metadata.k8 ? String(metadata.k8) : header.audioTrack ?? null,
    levelVersion: metadata.k16 ? String(metadata.k16) : null,
    gameVersion: metadata.k17 ? String(metadata.k17) : null,
    customSongId: metadata.k45 ? String(metadata.k45) : null,
  };

  return {
    schemaVersion: 1,
    preflightVersion: PREFLIGHT_VERSION,
    generatedAt: new Date().toISOString(),
    status: errors ? 'BLOCKED' : warnings ? 'REVIEW' : 'PASS',
    hygieneScore: score,
    counts: { errors, warnings, notes },
    input: {
      format: metadata.inputFormat,
      filename: metadata.inputFilename || null,
      bytes: metadata.inputBytes,
      sha256: createHash('sha256').update(levelString, 'utf8').digest('hex'),
      levelId: metadataSummary.levelId,
      name: metadataSummary.name,
      creator: metadataSummary.creator,
    },
    metadata: metadataSummary,
    stats,
    diagnostics,
    limitations: [
      'Static inspection only: this does not simulate physics, prove beatability, validate sync by playing audio, or certify Demonlist/moderation eligibility.',
      'Group-reference findings are heuristic because multiple Geometry Dash trigger types interpret group fields differently.',
      'Identical object records can be intentional visual overlays; they are review hints, not automatic defects.',
    ],
  };
}

export function analyzeLevel(input, options = {}) {
  const filename = typeof options.filename === 'string' ? options.filename : '';
  const unpacked = decodeInput(input, filename);
  let levelString = unpacked.text;
  let metadata = {};
  if (levelString.startsWith('<')) {
    const plist = parsePlist(levelString, []);
    metadata = plist.fields;
    const inner = decodeContainerText(plist.levelData, 'plist k4 level data').trim();
    if (inner.startsWith('<')) throw new PreflightError('The k4 field decoded to another plist document instead of a level string.', 'PLIST_NESTED_INVALID');
    levelString = inner;
  }
  if (!(levelString.includes(';') && levelString.includes(','))) {
    throw new PreflightError('The decoded data is not a recognisable Geometry Dash inner level string.', 'LEVEL_STRING_INVALID');
  }
  metadata.inputFormat = unpacked.format;
  metadata.inputBytes = Buffer.isBuffer(input) || input instanceof Uint8Array ? input.byteLength : Buffer.byteLength(input, 'utf8');
  metadata.inputFilename = filename || null;
  return parseLevelString(levelString, metadata, options);
}

export function compareAnalyses(before, after) {
  if (!before || !after || !before.stats || !after.stats) throw new PreflightError('Both valid preflight reports are required for comparison.', 'COMPARE_INPUT_INVALID');
  const change = (beforeCount, afterCount) => afterCount - beforeCount;
  const beforeTypes = new Map((before.stats.objectTypes ?? []).map((item) => [item.id, item.count]));
  const afterTypes = new Map((after.stats.objectTypes ?? []).map((item) => [item.id, item.count]));
  const ids = new Set([...beforeTypes.keys(), ...afterTypes.keys()]);
  const typeChanges = [...ids].map((id) => ({ id, before: beforeTypes.get(id) ?? 0, after: afterTypes.get(id) ?? 0, delta: change(beforeTypes.get(id) ?? 0, afterTypes.get(id) ?? 0) })).filter((item) => item.delta !== 0).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return {
    beforeSha256: before.input.sha256,
    afterSha256: after.input.sha256,
    changed: before.input.sha256 !== after.input.sha256,
    objects: { before: before.stats.objects, after: after.stats.objects, delta: change(before.stats.objects, after.stats.objects) },
    objectTypesChanged: typeChanges.length,
    typeChanges: typeChanges.slice(0, 20),
    duplicateObjects: { before: before.stats.exactDuplicateObjects, after: after.stats.exactDuplicateObjects, delta: change(before.stats.exactDuplicateObjects, after.stats.exactDuplicateObjects) },
    groupCounts: { before: before.stats.groups.assigned, after: after.stats.groups.assigned, delta: change(before.stats.groups.assigned, after.stats.groups.assigned) },
  };
}

function markdownEscape(value) {
  return String(value ?? '—').replace(/[|`]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

/** @param {ReturnType<typeof compareAnalyses> | null} [comparison=null] */
export function reportToMarkdown(report, comparison = null) {
  const lines = [
    `# Geometry Dash Preflight: ${markdownEscape(report.metadata.name || report.input.name || 'Untitled level')}`,
    '',
    `**Status:** ${report.status} · **Hygiene score:** ${report.hygieneScore}/100`,
    `**Level ID:** ${markdownEscape(report.metadata.levelId || 'Local file')} · **Creator:** ${markdownEscape(report.metadata.creator || 'Unknown')}`,
    `**SHA-256:** \`${report.input.sha256}\``,
    '',
    '## Summary',
    `- Objects: ${report.stats.objects.toLocaleString('en-US')}`,
    `- Object types: ${report.stats.uniqueObjectIds}`,
    `- Groups assigned / referenced: ${report.stats.groups.assigned} / ${report.stats.groups.referenced}`,
    `- Exact duplicate records: ${report.stats.exactDuplicateObjects}`,
    `- Diagnostics: ${report.counts.errors} errors, ${report.counts.warnings} warnings, ${report.counts.notes} notes`,
    '',
    '## Diagnostics',
  ];
  if (!report.diagnostics.length) lines.push('No static issues were detected by the current rule set.');
  for (const item of report.diagnostics) lines.push(`- **${item.severity.toUpperCase()} ${item.code} — ${markdownEscape(item.title)}:** ${markdownEscape(item.message)}`);
  if (comparison) {
    lines.push('', '## Version comparison', `- Object count: ${comparison.objects.before} → ${comparison.objects.after} (${comparison.objects.delta >= 0 ? '+' : ''}${comparison.objects.delta})`, `- Object-type buckets changed: ${comparison.objectTypesChanged}`);
  }
  lines.push('', '## Scope and limitations', ...report.limitations.map((item) => `- ${item}`), '', `Generated by GDEX Preflight ${report.preflightVersion}.`);
  return lines.join('\n');
}

export function reportToSarif(report, uri = report.input.filename || 'level.gmd') {
  const rules = new Map();
  for (const item of report.diagnostics) rules.set(item.code, { id: item.code, name: item.title, shortDescription: { text: item.title }, help: { text: item.message } });
  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: { driver: { name: 'GDEX Preflight', version: PREFLIGHT_VERSION, informationUri: 'https://github.com/theogitty/GDEX', rules: [...rules.values()] } },
      results: report.diagnostics.map((item) => ({
        ruleId: item.code,
        level: item.severity === 'error' ? 'error' : item.severity === 'warning' ? 'warning' : 'note',
        message: { text: item.message },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
        properties: { title: item.title, objectIndex: item.objectIndex },
      })),
      properties: { levelSha256: report.input.sha256, status: report.status },
    }],
  };
}
