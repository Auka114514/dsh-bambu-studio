import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  JobManager,
  buildSliceArgs,
  sanitizeOutputStem,
  signedExitCode,
} from '../lib/jobs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, 'helpers', 'fake-cli.js');

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bambu-jobs-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fakeSpawn(scenario) {
  return (_executable, args, options) => spawn(process.execPath, [fakeCli, JSON.stringify({ ...scenario, args })], {
    ...options,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}

function fakeManager(t, scenario, jobDir) {
  const directory = jobDir ?? temporaryDirectory(t);
  const manager = new JobManager({ jobDir: directory, spawnProcess: fakeSpawn(scenario) });
  t.after(() => manager.dispose());
  return { manager, directory };
}

function jobInput(root) {
  const input = path.join(root, 'cube.stl');
  fs.writeFileSync(input, 'solid cube\nendsolid cube\n');
  return input;
}

test('sanitizeOutputStem keeps names local and removes recognized extensions', () => {
  assert.equal(sanitizeOutputStem('', ['C:/models/benchy.3mf']), 'benchy');
  assert.equal(sanitizeOutputStem('', ['a.stl', 'b.stl']), 'slice');
  assert.equal(sanitizeOutputStem('cube.gcode.3mf', []), 'cube');
  assert.equal(sanitizeOutputStem('../evil:name', []), '..-evil-name');
  assert.equal(sanitizeOutputStem('CON', []), '_CON');
  assert.equal(sanitizeOutputStem('  my part... ', []), 'my part');
  assert.equal(sanitizeOutputStem('测试模型', []), '测试模型');
});

test('buildSliceArgs emits only tested CLI flags and never bare --orient', () => {
  const args = buildSliceArgs({
    inputs: ['C:\\models\\cube.stl'],
    outputName: 'cube.gcode.3mf',
    workingDir: 'C:\\jobs\\a',
    presetPaths: { machine: 'm.json', process: 'p.json', filament: 'f.json' },
    options: {
      plate: 2, arrange: true, orient: true, rotateZ: 45, rotateX: null, rotateY: 0, allowNewerFile: true,
    },
  });
  assert.deepEqual(args.slice(0, 5), ['--slice', '2', '--load-settings', 'm.json;p.json', '--load-filaments']);
  assert.equal(args.includes('--orient=1'), true);
  assert.equal(args.includes('--orient'), false);
  assert.deepEqual(args.slice(args.indexOf('--rotate'), args.indexOf('--rotate') + 2), ['--rotate', '45']);
  assert.deepEqual(args.slice(args.indexOf('--rotate-y'), args.indexOf('--rotate-y') + 2), ['--rotate-y', '0']);
  assert.equal(args.includes('--rotate-x'), false);
  assert.equal(args.includes('--allow-newer-file'), true);
  assert.equal(args.includes('--min-save'), false, 'geometry must be retained in the exported project');
  assert.deepEqual(args.slice(args.indexOf('--export-3mf'), args.indexOf('--export-3mf') + 2), ['--export-3mf', 'cube.gcode.3mf']);
  assert.equal(args.at(-1), 'C:\\models\\cube.stl');
  assert.equal(args.includes('--export-png'), false);
});

test('signedExitCode converts Windows unsigned process codes', () => {
  assert.equal(signedExitCode(0xffffffff), -1);
  assert.equal(signedExitCode(0xc0000005), -1073741819);
  assert.equal(signedExitCode(0), 0);
});

test('successful background slice is persisted, inspected, and previews are extracted', async (t) => {
  const { manager, directory } = fakeManager(t, { stdout: 'fake stdout\n', stderr: 'fake stderr\n' });
  const input = jobInput(directory);
  const started = manager.startSlice({
    executable: 'fake-bambu-studio.exe',
    inputs: [input],
    options: { plate: 0, arrange: true, orient: false, rotateZ: null, rotateX: null, rotateY: null, allowNewerFile: true, outputName: 'cube' },
  });
  assert.equal(started.id.startsWith('slice-'), true);
  assert.equal(started.status, 'running');
  const done = await manager.waitForJob(started.id, 10);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.exitCode, 0);
  assert.equal(done.outputName, 'cube.gcode.3mf');
  assert.equal(done.artifacts.sliced3mf, path.join(directory, started.id, 'cube.gcode.3mf'));
  assert.ok(fs.statSync(done.artifacts.sliced3mf).size > 100);
  assert.equal(done.summary.plateCount, 2);
  assert.equal(done.summary.weightGrams, 7.5);
  assert.equal(done.inspection.previews.length, 2);
  assert.equal(done.artifacts.previews.length, 2);
  assert.ok(fs.existsSync(done.artifacts.previews[0].path));
  assert.equal(done.inspection.warnings.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, started.id, 'job.json'), 'utf8')).status, 'succeeded');
  assert.match(manager.readLog(started.id).lines, /fake stdout/);
  assert.equal(manager.listJobs()[0].id, started.id);

  const reloaded = new JobManager({ jobDir: directory });
  assert.equal(reloaded.getJob(started.id).status, 'succeeded');
  assert.equal(reloaded.listJobs()[0].summary, undefined);
  reloaded.dispose();
});

test('CLI failure retains the exit code and captured output', async (t) => {
  const { manager, directory } = fakeManager(t, {
    exitCode: 3, stdout: 'out line\n', stderr: 'something failed\n',
  });
  const started = manager.startSlice({
    executable: 'fake-bambu-studio.exe', inputs: [jobInput(directory)], options: { outputName: 'bad' },
  });
  const done = await manager.waitForJob(started.id, 10);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitCode, 3);
  assert.match(done.error, /exited with code 3 \(0x3\)/);
  assert.match(done.error, /something failed/);
  assert.equal(done.artifacts.sliced3mf, null);
  assert.match(manager.readLog(started.id).lines, /out line/);
  assert.equal(manager.listJobs()[0].error, done.error);
});

test('exit 0 without an output file is reported as a failure', async (t) => {
  const { manager, directory } = fakeManager(t, { writeOutput: false });
  const started = manager.startSlice({
    executable: 'fake-bambu-studio.exe', inputs: [jobInput(directory)], options: { outputName: 'missing' },
  });
  const done = await manager.waitForJob(started.id, 10);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /did not create a non-empty sliced 3MF/);
});

test('cancel marks a running job as cancelled and stops it', async (t) => {
  const { manager, directory } = fakeManager(t, { sleepMs: 30_000 });
  const started = manager.startSlice({
    executable: 'fake-bambu-studio.exe', inputs: [jobInput(directory)], options: { outputName: 'slow' },
  });
  for (let attempt = 0; attempt < 50 && manager.getJob(started.id).pid === null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const cancelled = manager.cancelJob(started.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelReason, 'Cancelled by request.');
  for (let attempt = 0; attempt < 100 && manager._children.has(started.id); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(manager.getJob(started.id).status, 'cancelled');
  assert.equal(manager._children.has(started.id), false);
  assert.equal(manager.listJobs()[0].status, 'cancelled');
});

test('unfinished jobs loaded after a plugin restart are marked failed, not left running', (t) => {
  const directory = temporaryDirectory(t);
  const id = 'slice-20260101-000000-abcd';
  const jobDirectory = path.join(directory, id);
  fs.mkdirSync(jobDirectory, { recursive: true });
  fs.writeFileSync(path.join(jobDirectory, 'job.json'), JSON.stringify({
    id, status: 'running', createdAt: 1, startedAt: 1, inputs: [], outputName: 'x.gcode.3mf', artifacts: {}, error: null,
  }));
  const manager = new JobManager({ jobDir: directory });
  const loaded = manager.getJob(id);
  assert.equal(loaded.status, 'failed');
  assert.match(loaded.error, /restarted or unloaded/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobDirectory, 'job.json'), 'utf8')).status, 'failed');
  manager.dispose();
});

test('waitForJob does not wait forever when the job is already terminal', async (t) => {
  const { manager } = fakeManager(t, { writeOutput: false });
  const started = manager.startSlice({ executable: 'fake', inputs: ['x.stl'], options: { outputName: 'x' } });
  const done = await manager.waitForJob(started.id, 5);
  assert.equal(done.status, 'failed');
  assert.throws(() => manager.getJob('slice-19700101-000000-dead'), /was not found/);
});
