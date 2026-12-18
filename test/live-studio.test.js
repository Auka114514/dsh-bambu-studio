import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cube = path.join(here, 'fixtures', 'cube.stl');
const enabled = process.env.BAMBU_STUDIO_TEST === '1';

function createHarness(defaultDirectory) {
  const definitions = new Map();
  const cleanups = [];
  const ctx = {
    get(service) {
      if (service === 'workingDirectory') return { defaultDirectory, get: () => defaultDirectory };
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
      while (cleanups.length) cleanups.pop()();
    },
  };
}

test('live: installed Bambu Studio slices the cube fixture through the plugin', { skip: !enabled }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-live-'));
  const harness = createHarness(temp);
  t.after(() => {
    harness.dispose();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  apply(harness.ctx, { studioPath: process.env.BAMBU_STUDIO_PATH || '', jobDir: 'jobs' });
  const signal = new AbortController().signal;
  const exec = { signal };

  const status = await harness.definitions.get('bambu_status').execute({}, exec);
  assert.equal(status.found, true, status.error ?? 'Bambu Studio was not found');
  assert.ok(status.studio.version, 'Bambu Studio version should be discoverable from its config');

  const sliceTool = harness.definitions.get('bambu_slice');
  const started = await sliceTool.execute({
    inputs: [cube],
    waitSeconds: 90,
    outputName: 'cube-live-test',
  }, exec);
  assert.equal(started.status, 'succeeded', started.error ?? 'slice failed');
  assert.equal(started.stillRunning, false);
  assert.ok(started.summary.weightGrams > 0);
  assert.ok(started.summary.predictionSeconds > 0);
  assert.ok(fs.statSync(started.artifacts.sliced3mf).size > 1000);
  assert.ok(started.inspection.previews.length >= 1);
  assert.ok(fs.statSync(started.inspection.previews[0].path).size > 100);

  const job = await harness.definitions.get('bambu_job').execute({ action: 'status', jobId: started.id }, exec);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.id, started.id);
  const jobs = await harness.definitions.get('bambu_job').execute({ action: 'list' }, exec);
  assert.equal(jobs.jobs[0].id, started.id);

  // Re-slicing the exported project without explicit profiles must keep its
  // embedded printer/process/filament settings rather than the Studio defaults.
  const embedded = await sliceTool.execute({
    inputs: [started.artifacts.sliced3mf],
    waitSeconds: 90,
    outputName: 'cube-embedded-settings',
  }, exec);
  assert.equal(embedded.status, 'succeeded', embedded.error ?? 'embedded-settings slice failed');
  assert.equal(embedded.presets, null);
  assert.equal(embedded.options.arrange, false);
  assert.ok(embedded.summary.plateCount >= 1);
  assert.equal(
    embedded.inspection.settings.printer,
    started.inspection.settings.printer,
    'omitting presets should keep the 3MF printer profile',
  );

  const inspect = await harness.definitions.get('bambu_inspect').execute({ path: started.artifacts.sliced3mf }, exec);
  assert.equal(inspect.hasProjectSettings, true);
  assert.equal(inspect.hasSliceData, true);
  assert.equal(inspect.settings.printer, started.inspection.settings.printer);
  assert.equal(inspect.slice.summary.plateCount, started.summary.plateCount);
  assert.equal(inspect.previews.length, started.inspection.previews.length);
});
