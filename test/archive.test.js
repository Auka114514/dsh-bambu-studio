import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ZipArchive,
  inspect3mf,
  parseProjectSettings,
  parseSliceInfo,
  zipHasEntry,
} from '../lib/archive.js';
import { sample3mf, sampleProjectSettings, sampleSliceInfo, write3mf } from './helpers/3mf.js';
import { makeZip } from './helpers/zip.js';

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-archive-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('ZipArchive reads stored and deflated entries', (t) => {
  const directory = temporaryDirectory(t);
  const archivePath = path.join(directory, 'sample.zip');
  fs.writeFileSync(archivePath, makeZip({ 'a.txt': 'hello', 'nested/b.json': '{"x":1}' }));
  const archive = ZipArchive.open(archivePath);
  try {
    assert.equal(archive.read('a.txt').toString('utf8'), 'hello');
    assert.equal(archive.read('nested/b.json').toString('utf8'), '{"x":1}');
    assert.equal(archive.read('missing'), null);
    assert.throws(() => archive.read('a.txt', { maxBytes: 2 }), /too large/);
  } finally {
    archive.close();
  }
});

test('parseSliceInfo extracts plates, objects, materials, totals, and warnings', () => {
  const parsed = parseSliceInfo(sampleSliceInfo());
  assert.equal(parsed.plates.length, 2);
  assert.equal(parsed.plates[0].index, 1);
  assert.equal(parsed.plates[0].objects[0].name, 'cube & lid.stl');
  assert.equal(parsed.plates[0].objects[1].skipped, true);
  assert.equal(parsed.plates[0].filaments[1].usedForSupport, true);
  assert.equal(parsed.summary.plateCount, 2);
  assert.equal(parsed.summary.objectCount, 3);
  assert.equal(parsed.summary.skippedObjectCount, 1);
  assert.equal(parsed.summary.predictionSeconds, 1800);
  assert.equal(parsed.summary.weightGrams, 7.5);
  assert.deepEqual(parsed.summary.filaments, [
    { type: 'PLA', grams: 5, meters: 1.75 },
    { type: 'PETG', grams: 2.5, meters: 0.8 },
  ]);
  assert.deepEqual(parsed.warnings, ['Thin walls detected']);
});

test('parseProjectSettings selects only safe, compact profile fields', () => {
  const parsed = parseProjectSettings(sampleProjectSettings());
  assert.equal(parsed.printer, 'Bambu Lab P1S 0.4 nozzle');
  assert.equal(parsed.printerModel, 'Bambu Lab P1S');
  assert.equal(parsed.process, '0.16mm High Quality @BBL X1C');
  assert.equal(parsed.layerHeight, 0.16);
  assert.equal(parsed.filaments.length, 2);
  assert.equal(parsed.filaments[1].type, 'PETG');
  assert.ok(!('access_code' in parsed));
});

test('inspect3mf summarizes a sliced project and extracts primary previews', (t) => {
  const directory = temporaryDirectory(t);
  const archivePath = path.join(directory, 'plate.gcode.3mf');
  write3mf(archivePath);
  const previewDir = path.join(directory, 'previews');
  const result = inspect3mf(archivePath, { previewDir });
  assert.equal(result.hasProjectSettings, true);
  assert.equal(result.hasSliceData, true);
  assert.equal(result.objectCount, 2);
  assert.equal(result.settings.printer, 'Bambu Lab P1S 0.4 nozzle');
  assert.equal(result.settings.filaments[0].name, 'Bambu PLA Basic @BBL P1S 0.4 nozzle');
  assert.equal(result.slice.summary.plateCount, 2);
  assert.equal(result.slice.summary.weightGrams, 7.5);
  assert.equal(result.previews.length, 2);
  assert.ok(fs.statSync(result.previews[0].path).size > 0);
  assert.equal(path.basename(result.previews[1].path), 'plate_2.png');
  assert.deepEqual(result.warnings, []);
  assert.equal(zipHasEntry(archivePath, 'Metadata/project_settings.config'), true);
  assert.equal(zipHasEntry(archivePath, 'missing'), false);
});

test('inspect3mf handles an unsliced project without thumbnail data', (t) => {
  const directory = temporaryDirectory(t);
  const archivePath = path.join(directory, 'plain.3mf');
  write3mf(archivePath, { sliced: false });
  const result = inspect3mf(archivePath);
  assert.equal(result.hasProjectSettings, true);
  assert.equal(result.hasSliceData, false);
  assert.equal(result.slice, null);
  assert.deepEqual(result.previews, []);
});

test('inspect3mf rejects non-3MF input and plain ZIP archives', (t) => {
  const directory = temporaryDirectory(t);
  const textPath = path.join(directory, 'not.zip');
  fs.writeFileSync(textPath, 'not a zip');
  assert.throws(() => inspect3mf(textPath), /ZIP|too small|end-of-central/i);
  const zipPath = path.join(directory, 'other.zip');
  fs.writeFileSync(zipPath, makeZip({ 'readme.txt': 'hello' }));
  assert.throws(() => inspect3mf(zipPath), /not a 3MF/i);
});

test('inspect3mf falls back to plate_no_light images when needed', (t) => {
  const directory = temporaryDirectory(t);
  const archivePath = path.join(directory, 'no-light.3mf');
  fs.writeFileSync(archivePath, makeZip({
    '3D/3dmodel.model': '<model/>',
    'Metadata/plate_no_light_1.png': Buffer.from('png'),
    'Metadata/plate_1_small.png': Buffer.from('small'),
  }));
  const previewDir = path.join(directory, 'previews');
  const result = inspect3mf(archivePath, { previewDir });
  assert.equal(result.previews.length, 1);
  assert.equal(path.basename(result.previews[0].path), 'plate_1.png');
  assert.equal(fs.readFileSync(result.previews[0].path).toString(), 'png');
  assert.equal(result.hasProjectSettings, false);
});

test('sample3mf fixture is readable through raw ZIP API', () => {
  const buffer = sample3mf();
  assert.ok(buffer.length > 100);
});
