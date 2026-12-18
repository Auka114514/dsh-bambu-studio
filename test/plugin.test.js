import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../index.js';
import { write3mf } from './helpers/3mf.js';

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-plugin-'));
  const studioRoot = path.join(root, 'studio');
  const executable = path.join(studioRoot, 'bambu-studio.exe');
  fs.mkdirSync(studioRoot, { recursive: true });
  fs.writeFileSync(executable, 'fake executable only for detection');
  const profiles = path.join(studioRoot, 'resources', 'profiles', 'BBL');
  writeJson(path.join(profiles, 'machine', 'Test Printer.json'), {
    type: 'machine', name: 'Test Printer', instantiation: 'true', nozzle_diameter: ['0.4'],
    default_print_profile: 'Test Process', default_filament_profile: ['Test PLA'],
  });
  writeJson(path.join(profiles, 'process', 'Test Process.json'), {
    type: 'process', name: 'Test Process', instantiation: 'true', layer_height: '0.16',
    compatible_printers: ['Test Printer'], description: 'A test process profile.',
  });
  writeJson(path.join(profiles, 'process', 'Other Process.json'), {
    type: 'process', name: 'Other Process', instantiation: 'true', compatible_printers: ['Other Printer'],
  });
  writeJson(path.join(profiles, 'filament', 'Test PLA.json'), {
    type: 'filament', name: 'Test PLA', instantiation: 'true', compatible_printers: ['Test Printer'],
    filament_type: ['PLA'], filament_vendor: 'Test',
  });
  writeJson(path.join(profiles, 'filament', 'Other PLA.json'), {
    type: 'filament', name: 'Other PLA', instantiation: 'true', compatible_printers: ['Other Printer'],
    filament_type: ['PLA'],
  });

  const appData = path.join(root, 'appdata');
  const profileDir = path.join(appData, 'BambuStudio');
  const recentProject = path.join(root, 'recent.stl');
  fs.writeFileSync(recentProject, 'solid empty\nendsolid empty\n');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'BambuStudio.conf'), JSON.stringify({
    version: '02.09.02.65',
    language: 'zh_CN',
    presets: { machine: 'Test Printer', process: 'Test Process', filaments: ['Test PLA'] },
    recent_projects: { '001': recentProject },
    access_code: { SERIAL_SHOULD_NOT_LEAK: 'ACCESS_CODE_SHOULD_NOT_LEAK' },
  }) + '\n# MD5 checksum 00000000000000000000000000000000\n');
  const input = path.join(root, 'model.3mf');
  write3mf(input);
  write3mf(path.join(root, 'unsliced.3mf'), { sliced: false });
  return { root, executable, appData, recentProject, input };
}

function createHarness(defaultDirectory, sessionDirectory = defaultDirectory) {
  const definitions = new Map();
  const cleanups = [];
  const ctx = {
    get(service) {
      if (service === 'workingDirectory') {
        return { defaultDirectory, get: () => sessionDirectory };
      }
      return undefined;
    },
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition);
        return () => definitions.delete(definition.name);
      },
    },
  };
  return {
    ctx,
    definitions,
    dispose() {
      while (cleanups.length) {
        const cleanup = cleanups.pop();
        try {
          cleanup();
        } catch {
          // Test cleanup should not mask the assertion failure.
        }
      }
    },
  };
}

function collectKeywords(schema, result = new Set()) {
  if (!schema || typeof schema !== 'object') return result;
  for (const [key, value] of Object.entries(schema)) {
    result.add(key);
    if (key === 'properties') {
      for (const child of Object.values(value)) collectKeywords(child, result);
    } else if (key === 'items' || key === 'oneOf') {
      if (Array.isArray(value)) value.forEach((child) => collectKeywords(child, result));
      else collectKeywords(value, result);
    }
  }
  return result;
}

test('apply registers six DSH tools with schemas inside the supported subset', (t) => {
  const fixture = createFixture(t);
  const harness = createHarness(fixture.root);
  t.after(() => {
    harness.dispose();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  apply(harness.ctx, { studioPath: fixture.executable });
  assert.deepEqual([...harness.definitions.keys()].sort(), [
    'bambu_inspect', 'bambu_job', 'bambu_open', 'bambu_presets', 'bambu_slice', 'bambu_status',
  ]);
  const allowed = new Set([
    'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description', 'default', 'title', 'oneOf',
  ]);
  for (const [name, definition] of harness.definitions) {
    assert.equal(definition.name, name);
    assert.equal(definition.parameters.type, 'object');
    assert.equal(definition.parameters.additionalProperties, false);
    assert.deepEqual([...collectKeywords(definition.parameters)].filter((keyword) => !allowed.has(keyword)), []);
    assert.equal(definition.output.schema.type, 'object');
    const content = definition.output.render({}, { ok: true });
    assert.equal(content[0].type, 'text');
    assert.deepEqual(JSON.parse(content[0].text), { ok: true });
  }
  harness.dispose();
  assert.equal(harness.definitions.size, 0);
});

test('tool wiring exercises status, preset listing, inspection, and job listing', async (t) => {
  const fixture = createFixture(t);
  const previous = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.APPDATA = fixture.appData;
  process.env.XDG_CONFIG_HOME = fixture.appData;
  const harness = createHarness(path.join(fixture.root, 'unused-deployment-default'), fixture.root);
  t.after(() => {
    harness.dispose();
    if (previous.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous.APPDATA;
    if (previous.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.XDG_CONFIG_HOME;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  apply(harness.ctx, { studioPath: fixture.executable, jobDir: 'custom-jobs' });
  const signal = new AbortController().signal;
  const exec = { signal, agent: { session: { id: 'test-session' } } };
  const statusTool = harness.definitions.get('bambu_status');
  const status = await statusTool.execute({}, exec);
  assert.equal(status.found, true);
  assert.equal(status.studio.version, '02.09.02.65');
  assert.equal(status.studio.executable, fixture.executable);
  assert.equal(status.selection.printer, 'Test Printer');
  assert.equal(status.jobDir, path.join(fixture.root, 'custom-jobs'));
  assert.equal(status.jobDir.startsWith(fixture.root), true);
  assert.equal(status.recentProjects[0].exists, true);
  assert.equal(status.behavior.startsPrints, false);
  assert.equal(JSON.stringify(status).includes('ACCESS_CODE_SHOULD_NOT_LEAK'), false);
  assert.equal(JSON.stringify(status).includes('SERIAL_SHOULD_NOT_LEAK'), false);

  const presetsTool = harness.definitions.get('bambu_presets');
  const processes = await presetsTool.execute({ kind: 'process' }, exec);
  assert.equal(processes.printer, 'Test Printer');
  assert.deepEqual(processes.items.map((item) => item.name), ['Test Process']);
  assert.equal(processes.items[0].configuredDefault, true);
  const all = await presetsTool.execute({ kind: 'process', compatibleOnly: false }, exec);
  assert.ok(all.items.some((item) => item.name === 'Other Process'));
  const filaments = await presetsTool.execute({ kind: 'filament', query: 'pla' }, exec);
  assert.deepEqual(filaments.items.map((item) => item.name), ['Test PLA']);
  await assert.rejects(() => presetsTool.execute({ kind: 'process', printer: 'Missing Printer' }, exec), /Unknown printer preset/);

  const inspectTool = harness.definitions.get('bambu_inspect');
  const inspection = await inspectTool.execute({ path: 'model.3mf' }, exec);
  assert.equal(inspection.settings.printer, 'Bambu Lab P1S 0.4 nozzle');
  assert.equal(inspection.slice.summary.plateCount, 2);
  assert.equal(inspection.previews.length, 2);
  assert.ok(inspection.previews.every((preview) => fs.existsSync(preview.path)));
  assert.ok(inspection.previews[0].path.startsWith(path.join(fixture.root, 'custom-jobs')));

  const jobTool = harness.definitions.get('bambu_job');
  const jobs = await jobTool.execute({ action: 'list' }, exec);
  assert.equal(jobs.jobs.length, 0);
  assert.equal(jobs.jobDir, path.join(fixture.root, 'custom-jobs'));
  await assert.rejects(() => jobTool.execute({ action: 'status', jobId: 'slice-19700101-000000-dead' }, exec), /was not found/);

  const sliceTool = harness.definitions.get('bambu_slice');
  await assert.rejects(() => sliceTool.execute({ inputs: ['missing.stl'] }, exec), /does not exist/);
  await assert.rejects(
    () => sliceTool.execute({ inputs: ['unsliced.3mf'], printer: 'Test Printer' }, exec),
    /Omit printer, process, and filament together/,
  );
  await assert.rejects(() => sliceTool.execute({ inputs: ['unsliced.3mf'], waitSeconds: 100 }, exec), /between 0 and 90/);
  await assert.rejects(() => sliceTool.execute({ inputs: ['unsliced.3mf'], plate: -1 }, exec), /between 0 and 999/);
  await assert.rejects(() => harness.definitions.get('bambu_open').execute({ path: 'missing.3mf' }, exec), /does not exist/);
});

test('status reports a missing installation as data with guidance', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-missing-'));
  const harness = createHarness(root);
  t.after(() => {
    harness.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  apply(harness.ctx, { studioPath: path.join(root, 'missing-bambu-studio.exe') });
  const status = await harness.definitions.get('bambu_status').execute({}, { signal: new AbortController().signal });
  assert.equal(status.found, false);
  assert.match(status.error, /studioPath does not exist/);
  assert.match(status.guidance, /config\.studioPath/);
  await assert.rejects(
    () => harness.definitions.get('bambu_presets').execute({ kind: 'printer' }, { signal: new AbortController().signal }),
    /studioPath does not exist/,
  );
});
