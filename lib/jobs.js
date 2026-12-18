import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { inspect3mf } from './archive.js';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const JOB_ID_PATTERN = /^slice-\d{8}-\d{6}-[0-9a-f]{4}$/;

export class JobError extends Error {
  constructor(message, code = 'BAMBU_JOB_ERROR') {
    super(message);
    this.name = 'JobError';
    this.code = code;
  }
}

export function isTerminalStatus(status) {
  return TERMINAL.has(status);
}

function compactIdentifier(date = new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
}

export function sanitizeOutputStem(requested, inputs = []) {
  let stem = typeof requested === 'string' ? requested.trim() : '';
  if (!stem) {
    stem = inputs.length === 1 ? path.basename(inputs[0]) : 'slice';
  }
  stem = stem.replace(/\.gcode\.3mf$/i, '').replace(/\.(3mf|stl|step|stp|obj|amf)$/i, '');
  stem = [...stem].map((character) => (character.codePointAt(0) < 0x20 || '<>:"/\\|?*'.includes(character) ? '-' : character)).join('');
  stem = stem.replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim().slice(0, 80);
  if (!stem) stem = 'slice';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(stem)) stem = `_${stem}`;
  return stem;
}

function quotedArgument(value) {
  const text = String(value);
  return /[\s"&|<>^]/.test(text) ? JSON.stringify(text) : text;
}

export function signedExitCode(code) {
  if (typeof code !== 'number') return code;
  return code > 0x7fffffff ? code - 0x100000000 : code;
}

export function buildSliceArgs({ inputs, outputName, workingDir, presetPaths = null, options = {} }) {
  const plate = Number.isInteger(options.plate) ? options.plate : 0;
  const args = ['--slice', String(plate)];
  if (presetPaths) {
    args.push(
      '--load-settings',
      `${presetPaths.machine};${presetPaths.process}`,
      '--load-filaments',
      presetPaths.filament,
    );
  }
  if (options.arrange !== undefined && options.arrange !== null) {
    args.push('--arrange', options.arrange ? '1' : '0');
  }
  if (options.orient === true) args.push('--orient=1');
  if (options.rotateZ !== undefined && options.rotateZ !== null) args.push('--rotate', String(options.rotateZ));
  if (options.rotateX !== undefined && options.rotateX !== null) args.push('--rotate-x', String(options.rotateX));
  if (options.rotateY !== undefined && options.rotateY !== null) args.push('--rotate-y', String(options.rotateY));
  if (options.allowNewerFile !== false) args.push('--allow-newer-file');
  args.push(
    '--skip-useless-pick',
    '--export-3mf',
    outputName,
    '--outputdir',
    workingDir,
    '--debug',
    '3',
    ...inputs,
  );
  return args;
}

function exitDescription(code, signal, stderrTail, stdoutTail) {
  let message;
  if (typeof code !== 'number') {
    message = signal
      ? `Bambu Studio CLI was terminated by signal ${signal}.`
      : 'Bambu Studio CLI did not report an exit code.';
  } else {
    const signed = signedExitCode(code);
    const hex = `0x${(code >>> 0).toString(16).toUpperCase()}`;
    message = `Bambu Studio CLI exited with code ${signed} (${hex}).`;
    if (signed === -2) {
      message += ' It rejected the invocation or a setting value.';
    } else if ((code >>> 0) === 0xc0000005) {
      message += ' The slicer crashed while loading or processing the model; try the input again without optional transforms.';
    } else if (signed === -100) {
      message += ' The slicer reported an error while applying settings or processing the model.';
    }
  }
  const output = [stderrTail, stdoutTail].map((text) => text.trim()).filter(Boolean).join('\n');
  if (output) message += ` CLI output: ${output.slice(-1200)}`;
  return message;
}

function safeClone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Owns slice jobs, their child processes, persisted records, and artifacts.
 * All writes go to one directory per job; no user project is overwritten.
 */
export class JobManager {
  constructor({ jobDir, spawnProcess = spawn, platform = process.platform }) {
    this.jobDir = path.resolve(jobDir);
    this._spawnProcess = spawnProcess;
    this._platform = platform;
    this._jobs = new Map();
    this._children = new Map();
    this._loaded = false;
    this._disposed = false;
  }

  _ensureLoaded() {
    if (this._loaded) return;
    this._loaded = true;
    fs.mkdirSync(this.jobDir, { recursive: true });
    let entries;
    try {
      entries = fs.readdirSync(this.jobDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
      const directory = path.join(this.jobDir, entry.name);
      const file = path.join(directory, 'job.json');
      let record;
      try {
        record = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      if (!record || record.id !== entry.name) continue;
      record.artifacts ??= { jobDir: directory, logPath: path.join(directory, 'run.log'), previews: [] };
      if (!isTerminalStatus(record.status)) {
        record.status = 'failed';
        record.finishedAt = Date.now();
        record.durationMs = record.finishedAt - (record.startedAt ?? record.createdAt ?? record.finishedAt);
        record.error = 'The DeepSeek Harness plugin was restarted or unloaded before this slice job finished.';
        this._saveSync(record);
      }
      this._jobs.set(record.id, record);
    }
  }

  _newId(now) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `slice-${compactIdentifier(new Date(now))}-${crypto.randomBytes(2).toString('hex')}`;
      if (!this._jobs.has(id) && !fs.existsSync(path.join(this.jobDir, id))) return id;
    }
    throw new JobError('Could not allocate a unique slice job id');
  }

  _saveSync(record) {
    const directory = path.join(this.jobDir, record.id);
    fs.mkdirSync(directory, { recursive: true });
    const target = path.join(directory, 'job.json');
    const temporary = `${target}.tmp`;
    const text = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.writeFileSync(temporary, text, 'utf8');
      fs.renameSync(temporary, target);
    } catch {
      fs.writeFileSync(target, text, 'utf8');
    }
  }

  _appendLog(directory, chunk) {
    try {
      fs.appendFileSync(path.join(directory, 'run.log'), chunk);
    } catch {
      // A log write failure must not change the job outcome.
    }
  }

  _finishFromChild(id, { code = null, signal = null, spawnError = null, stdoutTail = '', stderrTail = '' } = {}) {
    const active = this._children.get(id);
    if (!active || active.settled) return;
    active.settled = true;
    if (active.timer) clearTimeout(active.timer);
    this._children.delete(id);
    const record = this._jobs.get(id);
    if (!record) return;
    if (record.status === 'cancelled') return;

    record.finishedAt = Date.now();
    record.durationMs = record.finishedAt - (record.startedAt ?? record.createdAt ?? record.finishedAt);
    record.exitCode = typeof code === 'number' ? signedExitCode(code) : null;
    record.signal = signal ?? null;

    const outputName = record.outputName;
    const outputPath = path.join(record.artifacts.jobDir, outputName);
    if (!spawnError && code === 0) {
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
        record.artifacts.sliced3mf = outputPath;
        record.status = 'succeeded';
        try {
          record.inspection = inspect3mf(outputPath, {
            previewDir: record.artifacts.previewDir,
          });
          record.summary = record.inspection.slice?.summary ?? null;
          record.artifacts.previews = record.inspection.previews;
        } catch (error) {
          record.warning = `The sliced file exists, but it could not be inspected: ${String(error?.message ?? error)}`;
        }
      } else {
        record.status = 'failed';
        record.error = 'Bambu Studio CLI exited with code 0 but did not create a non-empty sliced 3MF.';
      }
    } else {
      record.status = 'failed';
      record.error = spawnError
        ? `Could not start Bambu Studio CLI: ${String(spawnError?.message ?? spawnError)}`
        : exitDescription(code, signal, stderrTail, stdoutTail);
    }
    this._saveSync(record);
  }

  /**
   * Starts a slice. presets is null (keep a 3MF's embedded settings) or
   * { names: {printer, process, filament}, resolved: {printer, process, filament} }.
   */
  startSlice({ executable, inputs, presets = null, options = {} }) {
    if (this._disposed) throw new JobError('The Bambu Studio agent plugin has been unloaded.', 'BAMBU_PLUGIN_DISPOSED');
    this._ensureLoaded();
    if (!executable) throw new JobError('No Bambu Studio executable was provided');
    const now = Date.now();
    const id = this._newId(now);
    const directory = path.join(this.jobDir, id);
    const previewDir = path.join(directory, 'previews');
    fs.mkdirSync(previewDir, { recursive: true });
    const presetDir = path.join(directory, 'presets');
    let presetPaths = null;
    let presetNames = null;
    if (presets) {
      fs.mkdirSync(presetDir, { recursive: true });
      const files = {
        machine: path.join(presetDir, 'machine.json'),
        process: path.join(presetDir, 'process.json'),
        filament: path.join(presetDir, 'filament.json'),
      };
      for (const [key, value] of Object.entries(files)) {
        fs.writeFileSync(value, `${JSON.stringify(presets.resolved[key], null, 2)}\n`, 'utf8');
      }
      presetPaths = files;
      presetNames = presets.names;
    }
    const outputName = `${sanitizeOutputStem(options.outputName, inputs)}.gcode.3mf`;
    const args = buildSliceArgs({ inputs, outputName, workingDir: directory, presetPaths, options });
    const logPath = path.join(directory, 'run.log');
    fs.writeFileSync(logPath, `$ ${quotedArgument(executable)} ${args.map(quotedArgument).join(' ')}\n\n`, 'utf8');
    const record = {
      id,
      kind: 'slice',
      status: 'running',
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      durationMs: null,
      inputs,
      presets: presetNames,
      options,
      outputName,
      pid: null,
      exitCode: null,
      signal: null,
      error: null,
      warning: null,
      summary: null,
      inspection: null,
      command: { executable, args, cwd: directory },
      artifacts: {
        jobDir: directory,
        logPath,
        previewDir,
        sliced3mf: null,
        presetFiles: presetPaths,
        previews: [],
      },
    };
    this._jobs.set(id, record);
    this._saveSync(record);

    let child;
    try {
      child = this._spawnProcess(executable, args, {
        cwd: directory,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      this._finishFromChild(id, { spawnError: error });
      return safeClone(record);
    }
    const active = { child, settled: false, timer: null, stdoutTail: '', stderrTail: '' };
    this._children.set(id, active);
    record.pid = typeof child.pid === 'number' ? child.pid : null;
    this._saveSync(record);
    const collect = (stream, key) => {
      if (!stream) return;
      stream.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        active[key] = `${active[key]}${text}`.slice(-4000);
        this._appendLog(directory, chunk);
      });
    };
    collect(child.stdout, 'stdoutTail');
    collect(child.stderr, 'stderrTail');
    child.on('error', (error) => {
      this._finishFromChild(id, {
        spawnError: error,
        stdoutTail: active.stdoutTail,
        stderrTail: active.stderrTail,
      });
    });
    child.on('close', (code, signal) => {
      this._finishFromChild(id, {
        code,
        signal,
        stdoutTail: active.stdoutTail,
        stderrTail: active.stderrTail,
      });
    });
    return safeClone(record);
  }

  getJob(id) {
    this._ensureLoaded();
    const record = this._jobs.get(String(id));
    if (!record) {
      throw new JobError(`Slice job "${id}" was not found. Call bambu_job with action "list" to see recent jobs.`, 'BAMBU_JOB_NOT_FOUND');
    }
    return record;
  }

  getJobView(id) {
    return safeClone(this.getJob(id));
  }

  listJobs(limit = 20) {
    this._ensureLoaded();
    return [...this._jobs.values()]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, limit)
      .map((record) => ({
        id: record.id,
        status: record.status,
        createdAt: record.createdAt,
        finishedAt: record.finishedAt,
        durationMs: record.durationMs,
        outputName: record.outputName,
        inputs: record.inputs,
        weightGrams: record.summary?.weightGrams ?? null,
        predictionSeconds: record.summary?.predictionSeconds ?? null,
        sliced3mf: record.artifacts?.sliced3mf ?? null,
        error: record.error ?? null,
      }));
  }

  async waitForJob(id, waitSeconds = 0, signal = undefined) {
    let record = this.getJob(id);
    const deadline = Date.now() + Math.max(0, Math.min(90, Number(waitSeconds) || 0)) * 1000;
    while (!isTerminalStatus(record.status) && Date.now() < deadline) {
      if (signal?.aborted) {
        const error = new Error('Stopped waiting for the slice job; the job itself is still running.');
        error.name = 'AbortError';
        throw error;
      }
      const pause = Math.max(10, Math.min(200, deadline - Date.now()));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, pause);
        const onAbort = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const error = new Error('Stopped waiting for the slice job; the job itself is still running.');
          error.name = 'AbortError';
          reject(error);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      record = this.getJob(id);
    }
    return this.getJobView(id);
  }

  cancelJob(id) {
    const record = this.getJob(id);
    if (isTerminalStatus(record.status)) return safeClone(record);
    record.status = 'cancelled';
    record.cancelReason = 'Cancelled by request.';
    record.finishedAt = Date.now();
    record.durationMs = record.finishedAt - (record.startedAt ?? record.createdAt ?? record.finishedAt);
    this._saveSync(record);
    const active = this._children.get(id);
    if (active) {
      active.cancelled = true;
      try {
        active.child.kill();
      } catch {
        // A fallback below handles a process that is still alive.
      }
      active.timer = setTimeout(() => {
        const current = this._children.get(id);
        if (!current || current.child.exitCode !== null) return;
        if (this._platform === 'win32') {
          try {
            spawnSync('taskkill', ['/PID', String(current.child.pid), '/T', '/F'], {
              timeout: 5000,
              windowsHide: true,
              stdio: 'ignore',
            });
          } catch {
            // Best-effort fallback only.
          }
        } else {
          try {
            current.child.kill('SIGKILL');
          } catch {
            // Best-effort fallback only.
          }
        }
      }, 1500);
      if (typeof active.timer.unref === 'function') active.timer.unref();
    }
    return safeClone(record);
  }

  readLog(id, lines = 80) {
    const record = this.getJob(id);
    const logPath = record.artifacts?.logPath ?? path.join(this.jobDir, record.id, 'run.log');
    let text;
    try {
      text = fs.readFileSync(logPath, 'utf8');
    } catch {
      text = '';
    }
    const maximumLines = Math.max(1, Math.min(200, Number(lines) || 80));
    const all = text.split(/\r?\n/);
    const selected = all.slice(-maximumLines).join('\n');
    return {
      id: record.id,
      status: record.status,
      logPath,
      lines: selected.length > 40_000 ? selected.slice(-40_000) : selected,
      truncated: all.length > maximumLines || selected.length > 40_000,
      note: selected.trim()
        ? undefined
        : 'No CLI output was captured. On Windows the Bambu Studio CLI often exits silently; use status and error for the result.',
    };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (const [id, active] of this._children) {
      if (active.timer) clearTimeout(active.timer);
      const record = this._jobs.get(id);
      if (record && !isTerminalStatus(record.status)) {
        record.status = 'cancelled';
        record.cancelReason = 'The Bambu Studio agent plugin was unloaded.';
        record.finishedAt = Date.now();
        record.durationMs = record.finishedAt - (record.startedAt ?? record.createdAt ?? record.finishedAt);
        try {
          this._saveSync(record);
        } catch {
          // Disposal is best-effort.
        }
      }
      active.settled = true;
      try {
        active.child.kill();
      } catch {
        // The process may already have exited.
      }
    }
    this._children.clear();
  }
}
