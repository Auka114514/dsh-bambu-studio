import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PresetCatalog, PresetError } from '../lib/presets.js';

function writePreset(root, kind, name, data) {
  const folder = path.join(root, kind);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.json`), JSON.stringify({ name, ...data }, null, 2));
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-presets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const system = path.join(root, 'system');
  const user = path.join(root, 'user');

  writePreset(system, 'machine', 'Base Machine', {
    type: 'machine', instantiation: 'false', nozzle_diameter: ['0.4'], printable_area: ['0x0', '256x256'],
  });
  writePreset(system, 'machine', 'M1 Template', { instantiation: 'false', machine_start_gcode: 'G28\n' });
  writePreset(system, 'machine', 'M1', {
    type: 'machine', instantiation: 'true', inherits: 'Base Machine', include: ['M1 Template'],
    default_print_profile: 'P1 Standard', default_filament_profile: ['PLA Basic'],
  });
  writePreset(system, 'machine', 'M2', {
    type: 'machine', instantiation: 'true', inherits: 'Base Machine', include: ['M1 Template'],
    default_print_profile: 'P2 Standard', default_filament_profile: ['PETG Basic'], nozzle_diameter: ['0.6'],
  });

  writePreset(system, 'process', 'Process Base', {
    type: 'process', instantiation: 'false', layer_height: '0.2', sparse_infill_density: '15%',
  });
  writePreset(system, 'process', 'P1 Standard', {
    type: 'process', instantiation: 'true', inherits: 'Process Base', layer_height: '0.16',
    compatible_printers: ['M1'], description: 'A  fine   default profile.',
  });
  writePreset(system, 'process', 'P2 Standard', {
    type: 'process', instantiation: 'true', inherits: 'Process Base', compatible_printers: ['M2'],
  });
  writePreset(system, 'process', 'Cycle A', { type: 'process', instantiation: 'false', inherits: 'Cycle B' });
  writePreset(system, 'process', 'Cycle B', { type: 'process', instantiation: 'false', inherits: 'Cycle A' });
  writePreset(system, 'process', 'Broken', { type: 'process', instantiation: 'false', inherits: 'No Such Parent' });

  writePreset(system, 'filament', 'Filament Base', {
    type: 'filament', instantiation: 'false', filament_vendor: 'Test', filament_type: ['PLA'],
    nozzle_temperature: ['210'], filament_density: '1.24',
  });
  writePreset(system, 'filament', 'F Template', { instantiation: 'false', filament_retraction_length: ['0.8'] });
  writePreset(system, 'filament', 'PLA Basic', {
    type: 'filament', instantiation: 'true', inherits: 'Filament Base', include: ['F Template'],
    compatible_printers: ['M1'], nozzle_temperature: ['220'],
  });
  writePreset(system, 'filament', 'PETG Basic', {
    type: 'filament', instantiation: 'true', inherits: 'Filament Base', include: ['F Template'],
    compatible_printers: ['M2'], filament_type: ['PETG'], nozzle_temperature: ['245'],
  });
  writePreset(system, 'filament', 'Not For M1', {
    type: 'filament', instantiation: 'true', inherits: 'Filament Base', compatible_printers: ['M2'],
  });

  writePreset(user, 'filament', 'PLA Basic', {
    type: 'filament', instantiation: 'true', inherits: 'Filament Base', include: ['F Template'],
    compatible_printers: ['M1'], nozzle_temperature: ['230'], from: 'user',
  });
  return { system, user };
}

test('resolves inheritance and includes, with user entries overriding system entries', (t) => {
  const { system, user } = createFixture(t);
  const catalog = new PresetCatalog({ systemDir: system, userDirs: [user] }).load();
  assert.deepEqual(catalog.visibleNames('printer').sort(), ['M1', 'M2']);
  const machine = catalog.resolve('printer', 'M1');
  assert.deepEqual(machine.nozzle_diameter, ['0.4']);
  assert.equal(machine.machine_start_gcode, 'G28\n');
  assert.equal(machine.inherits, undefined);
  assert.equal(machine.include, undefined);

  assert.equal(catalog.entry('filament', 'PLA Basic').source, 'user');
  const filament = catalog.resolve('filament', 'PLA Basic');
  assert.equal(filament.filament_vendor, 'Test');
  assert.deepEqual(filament.nozzle_temperature, ['230']);
  assert.deepEqual(filament.filament_retraction_length, ['0.8']);
  assert.equal(filament.filament_density, '1.24');
});

test('lists only instantiable presets, with compact descriptors and compatibility filtering', (t) => {
  const { system, user } = createFixture(t);
  const catalog = new PresetCatalog({ systemDir: system, userDirs: [user] }).load();
  const printers = catalog.list('printer', { preferred: ['M2'] });
  assert.equal(printers.totalVisible, 2);
  assert.deepEqual(printers.items.map((item) => item.name), ['M2', 'M1']);
  assert.equal(printers.items[0].nozzle, '0.6');
  assert.equal(printers.items[0].defaultProcess, 'P2 Standard');
  assert.deepEqual(printers.items[0].defaultFilaments, ['PETG Basic']);
  assert.equal(printers.items[0].configuredDefault, true);

  const processes = catalog.list('process', { printer: 'M1' });
  assert.equal(processes.matched, 1);
  assert.equal(processes.items[0].name, 'P1 Standard');
  assert.equal(processes.items[0].layerHeight, '0.16');
  assert.equal(processes.items[0].description, 'A fine default profile.');
  assert.equal(processes.items[0].configuredDefault, undefined);

  const allProcesses = catalog.list('process', { printer: 'M1', compatibleOnly: false });
  assert.ok(allProcesses.items.some((item) => item.name === 'P2 Standard'));
  assert.ok(!allProcesses.items.some((item) => item.name === 'Process Base'));

  const filaments = catalog.list('filament', { printer: 'M1', query: 'basic', limit: 10 });
  assert.equal(filaments.matched, 1);
  assert.equal(filaments.items[0].name, 'PLA Basic');
  assert.equal(filaments.items[0].material, 'PLA');
  assert.equal(filaments.items[0].vendor, 'Test');

  const paged = catalog.list('filament', { printer: 'M1', compatibleOnly: false, limit: 1 });
  assert.equal(paged.items.length, 1);
  assert.equal(paged.truncated, true);
  assert.ok(paged.matched >= 3);
});

test('missing and incompatible presets produce actionable PresetError messages', (t) => {
  const { system, user } = createFixture(t);
  const catalog = new PresetCatalog({ systemDir: system, userDirs: [user] }).load();
  assert.throws(
    () => catalog.resolve('process', 'P1 Standrd'),
    (error) => error instanceof PresetError
      && error.code === 'BAMBU_PRESET_NOT_FOUND'
      && /Similar installed presets: P1 Standard/.test(error.message),
  );
  assert.equal(catalog.isCompatible('process', 'P2 Standard', 'M1'), false);
  assert.equal(catalog.isCompatible('process', 'P1 Standard', 'M1'), true);
  assert.equal(catalog.isCompatible('filament', 'PLA Basic', 'M1'), true);
  assert.throws(() => catalog.resolve('process', 'Broken'), /Unknown process preset "No Such Parent"/);
  assert.throws(
    () => catalog.resolve('process', 'Cycle A'),
    (error) => error instanceof PresetError
      && error.code === 'BAMBU_PRESET_CYCLE'
      && /Cycle A -> Cycle B -> Cycle A/.test(error.message),
  );
});

test('catalog skips malformed profile JSON instead of failing entirely', (t) => {
  const { system } = createFixture(t);
  fs.writeFileSync(path.join(system, 'machine', 'broken.json'), '{ nope');
  const catalog = new PresetCatalog({ systemDir: system }).load();
  assert.ok(catalog.visibleNames('printer').includes('M1'));
  assert.equal(catalog.warnings.length, 1);
  assert.match(catalog.warnings[0], /Skipped unreadable preset/);
});
