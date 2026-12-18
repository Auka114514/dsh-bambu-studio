import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { inspect3mf, zipHasEntry } from './lib/archive.js';
import { JobManager } from './lib/jobs.js';
import { PresetCatalog, PresetError } from './lib/presets.js';
import {
  StudioNotFoundError,
  expandHome,
  listStudioProcesses,
  locateStudio,
  profileDirectories,
  readStudioPreferences,
} from './lib/studio.js';

export const name = 'bambu-studio-agent';
export const inject = ['tools'];

const MESH_EXTENSIONS = new Set(['.stl', '.step', '.stp', '.obj', '.amf']);
const ALLOWED_INPUT_EXTENSIONS = new Set([...MESH_EXTENSIONS, '.3mf']);
const OPEN_EXTENSIONS = new Set([...ALLOWED_INPUT_EXTENSIONS, '.gcode']);

function jsonValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function textContent(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function defineBambuTool({ name: toolName, description, properties = {}, required = [], execute, timeoutMs }) {
  const definition = {
    name: toolName,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => textContent(value),
    },
    async execute(args, exec) {
      return jsonValue(await execute(args ?? {}, exec));
    },
  };
  if (timeoutMs !== undefined) definition.timeoutMs = timeoutMs;
  return definition;
}

function ensureInteger(value, label, minimum, maximum, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value)) throw new Error(`${label} must be an integer.`);
  if (value < minimum || value > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function ensureNumber(value, label, minimum, maximum) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
  if (value < minimum || value > maximum) throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  return value;
}

function normaliseConfig(config) {
  const input = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const studioPath = input.studioPath ?? '';
  const jobDir = input.jobDir ?? '';
  if (typeof studioPath !== 'string') throw new Error('Plugin config.studioPath must be a string.');
  if (typeof jobDir !== 'string') throw new Error('Plugin config.jobDir must be a string.');
  return { studioPath: studioPath.trim(), jobDir: jobDir.trim() };
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function validateFileArgument(filePath, extensions, label = 'path') {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error(`${label} must be a non-empty string.`);
  if (!fileExists(filePath)) throw new Error(`${label} does not exist or is not a file: ${filePath}`);
  const extension = path.extname(filePath).toLowerCase();
  if (!extensions.has(extension)) {
    const allowed = [...extensions].join(', ');
    throw new Error(`Unsupported file extension for ${label}: ${extension || '(none)'}. Supported: ${allowed}.`);
  }
  if (fs.statSync(filePath).size === 0) throw new Error(`${label} is empty: ${filePath}`);
  return extension;
}

function preferredNames(preferences) {
  const presets = preferences?.presets ?? {};
  return {
    printer: presets.machine ? [presets.machine] : [],
    process: presets.process ? [presets.process] : [],
    filament: Array.isArray(presets.filaments) ? presets.filaments : [],
  };
}

function buildCatalog(location, preferences) {
  const directories = profileDirectories(location);
  return new PresetCatalog({
    systemDir: directories.system,
    userDirs: directories.user,
    preferred: preferredNames(preferences),
  });
}

function firstString(value) {
  if (Array.isArray(value)) return value.find((item) => typeof item === 'string') ?? null;
  return typeof value === 'string' ? value : null;
}

function chooseSlicePresets({ catalog, preferences, explicit, embedded }) {
  const provided = ['printer', 'process', 'filament'].filter((kind) => typeof explicit[kind] === 'string' && explicit[kind].trim());
  if (embedded) {
    if (provided.length === 0) return null;
    if (provided.length !== 3) {
      throw new Error(
        'This 3MF carries its own Bambu Studio settings. Omit printer, process, and filament together to keep them, '
          + 'or pass all three preset names to override them.',
      );
    }
  }
  const names = {};
  names.printer = explicit.printer?.trim() || preferences.presets.machine || null;
  if (!names.printer) {
    throw new Error(
      'No printer preset was supplied and Bambu Studio has no current printer selection. '
        + 'Call bambu_presets with kind="printer" and pass printer, process, and filament explicitly.',
    );
  }
  const machine = catalog.resolve('printer', names.printer);

  if (explicit.process?.trim()) {
    names.process = explicit.process.trim();
  } else {
    const configured = preferences.presets.process;
    if (
      configured
      && catalog.has('process', configured)
      && catalog.isCompatible('process', configured, names.printer)
    ) {
      names.process = configured;
    } else {
      names.process = firstString(machine.default_print_profile);
    }
  }
  if (!names.process) {
    throw new Error(
      `No process preset was supplied and printer "${names.printer}" has no default process profile. `
        + 'Call bambu_presets with kind="process" and printer=... to choose one.',
    );
  }

  if (explicit.filament?.trim()) {
    names.filament = explicit.filament.trim();
  } else {
    const configured = (preferences.presets.filaments ?? []).find(
      (name) => catalog.has('filament', name) && catalog.isCompatible('filament', name, names.printer),
    );
    names.filament = configured ?? firstString(machine.default_filament_profile);
  }
  if (!names.filament) {
    throw new Error(
      `No filament preset was supplied and printer "${names.printer}" has no default filament profile. `
        + 'Call bambu_presets with kind="filament" and printer=... to choose one.',
    );
  }

  for (const kind of ['process', 'filament']) {
    const resolved = catalog.resolve(kind, names[kind]);
    if (!catalog.isCompatible(kind, names[kind], names.printer)) {
      const compatible = catalog.compatiblePrinters(kind, names[kind]).slice(0, 6).join('; ');
      throw new PresetError(
        `${kind === 'process' ? 'Process' : 'Filament'} preset "${names[kind]}" is not compatible with printer `
          + `"${names.printer}". Compatible printers: ${compatible || 'not listed'}. `
          + `Call bambu_presets with kind="${kind}" and printer="${names.printer}".`,
        'BAMBU_PRESET_INCOMPATIBLE',
      );
    }
    // Resolve now so inheritance/include and missing-base errors surface before a job starts.
    void resolved;
  }
  return {
    names,
    resolved: {
      machine,
      process: catalog.resolve('process', names.process),
      filament: catalog.resolve('filament', names.filament),
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const config = normaliseConfig(rawConfig);
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined;
  const defaultDirectory = workingDirectory?.defaultDirectory || process.cwd();
  const configuredJobDir = config.jobDir ? expandHome(config.jobDir) : '';
  const managers = new Map();

  const sessionDirectory = (exec) => {
    try {
      if (workingDirectory && exec?.agent?.session) {
        const directory = workingDirectory.get(exec.agent.session);
        if (typeof directory === 'string' && directory.length > 0) return directory;
      }
    } catch {
      // Fall back to the deployment directory when the session directory is unavailable.
    }
    return defaultDirectory;
  };

  const jobDirFor = (exec) => {
    const base = sessionDirectory(exec);
    return configuredJobDir
      ? (path.isAbsolute(configuredJobDir) ? configuredJobDir : path.resolve(base, configuredJobDir))
      : path.join(base, 'bambu-studio-jobs');
  };

  const getManager = (exec) => {
    const jobDir = jobDirFor(exec);
    let manager = managers.get(jobDir);
    if (!manager) {
      manager = new JobManager({ jobDir });
      managers.set(jobDir, manager);
    }
    return { manager, jobDir };
  };

  ctx.effect(() => () => {
    for (const manager of managers.values()) {
      manager.dispose();
    }
    managers.clear();
  });

  const locate = () => locateStudio({ studioPath: config.studioPath });

  const resolveUserPath = (rawPath, exec) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('A non-empty file path is required.');
    const expanded = expandHome(rawPath.trim());
    if (path.isAbsolute(expanded)) return path.normalize(expanded);
    return path.resolve(sessionDirectory(exec), expanded);
  };

  const register = (definition) => {
    ctx.effect(() => ctx.tools.register(definition));
  };

  register(defineBambuTool({
    name: 'bambu_status',
    description:
      'Inspect the local Bambu Studio installation, version, running state, current preset selection, recent projects, '
      + 'and the agent job directory. Start here before slicing. This plugin slices with the installed CLI and opens '
      + 'files in the GUI; it never starts a printer job.',
    async execute(_args, exec) {
      const jobDir = jobDirFor(exec);
      let location;
      try {
        location = locate();
      } catch (error) {
        if (!(error instanceof StudioNotFoundError)) throw error;
        return {
          found: false,
          error: error.message,
          searched: error.searched,
          jobDir,
          guidance:
            'Install Bambu Studio or set config.studioPath (or BAMBU_STUDIO_PATH) to its executable, then call bambu_status again.',
        };
      }
      const preferences = readStudioPreferences(location);
      const processes = await listStudioProcesses(location);
      const recent = preferences.recentProjects.map((projectPath) => ({
        path: projectPath,
        exists: fileExists(projectPath),
      }));
      const warnings = [];
      if (preferences.error) warnings.push(`Could not parse BambuStudio.conf: ${preferences.error}`);
      if (!location.resourcesDir) {
        warnings.push('Bambu Studio resources/profiles were not found next to the executable.');
      }
      return {
        found: true,
        studio: {
          executable: location.executable,
          detectedBy: location.source,
          version: preferences.version,
          versionSource: preferences.version ? 'BambuStudio.conf' : null,
          resourcesDir: location.resourcesDir,
          configPath: location.configPath,
          configFound: preferences.exists,
        },
        running: {
          known: processes.known,
          processIds: processes.processes.map((process) => process.pid),
        },
        selection: {
          printer: preferences.presets.machine,
          process: preferences.presets.process,
          filaments: preferences.presets.filaments,
        },
        recentProjects: recent,
        jobDir,
        warnings,
        behavior: {
          slicing: 'installed Bambu Studio CLI',
          opensGui: true,
          startsPrints: false,
          usesNetwork: false,
        },
      };
    },
  }));

  register(defineBambuTool({
    name: 'bambu_presets',
    description:
      'List installed Bambu Studio presets and return exact names for bambu_slice. With a printer selected, process '
      + 'and filament results are filtered to compatible profiles. When printer is omitted, the printer currently '
      + 'selected in Bambu Studio is used for that filter if available. User presets override system presets of the '
      + 'same name.',
    properties: {
      kind: {
        type: 'string',
        enum: ['printer', 'process', 'filament'],
        description: 'Preset type: printer (machine/nozzle), process (print quality), or filament.',
      },
      query: {
        type: 'string',
        description: 'Case-insensitive text to find in preset names.',
      },
      printer: {
        type: 'string',
        description: 'Exact printer preset name used for compatibility filtering; ignored for kind="printer".',
      },
      compatibleOnly: {
        type: 'boolean',
        default: true,
        description: 'When false, skip the printer compatibility filter.',
      },
      limit: {
        type: 'integer',
        default: 30,
        description: 'Maximum results to return, from 1 to 100.',
      },
    },
    required: ['kind'],
    async execute(args) {
      const location = locate();
      const preferences = readStudioPreferences(location);
      const catalog = buildCatalog(location, preferences);
      const limit = ensureInteger(args.limit, 'limit', 1, 100, 30);
      const kind = args.kind;
      if (!['printer', 'process', 'filament'].includes(kind)) {
        throw new Error('kind must be printer, process, or filament.');
      }
      let printer = '';
      const compatibleOnly = args.compatibleOnly !== false;
      if (kind !== 'printer' && compatibleOnly) {
        printer = typeof args.printer === 'string' && args.printer.trim()
          ? args.printer.trim()
          : preferences.presets.machine || '';
        if (printer) {
          try {
            catalog.resolve('printer', printer);
          } catch (error) {
            if (kind && args.printer?.trim()) throw error;
            printer = '';
          }
        }
      }
      let preferred = undefined;
      if (kind === 'process' && preferences.presets.process) preferred = [preferences.presets.process];
      if (kind === 'filament' && preferences.presets.filaments.length) preferred = preferences.presets.filaments;
      const result = catalog.list(kind, {
        query: typeof args.query === 'string' ? args.query : '',
        printer,
        compatibleOnly,
        limit,
        preferred,
      });
      if (catalog.warnings.length) result.warnings = catalog.warnings.slice(0, 5);
      return result;
    },
  }));

  register(defineBambuTool({
    name: 'bambu_slice',
    description:
      'Start a Bambu Studio CLI slice as a background job and return its job id, status, and (when finished) slice '
      + 'statistics plus plate preview paths. Accepts one 3MF project or one or more STL/STEP/STP/OBJ/AMF meshes. For '
      + 'a Bambu 3MF, omit all three presets to keep embedded settings, or pass all three to override them; raw meshes '
      + 'use Studio\'s currently selected presets when omitted. Outputs go to the job directory only. This never '
      + 'uploads a file or starts a print. Poll with bambu_job, then use bambu_open to load the result in Studio.',
    properties: {
      inputs: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Absolute or session-relative paths: one 3MF project, or one or more mesh files. Do not mix a 3MF with other inputs.',
      },
      printer: {
        type: 'string',
        description: 'Exact printer preset name. Omit for raw meshes to use Studio\'s current printer.',
      },
      process: {
        type: 'string',
        description: 'Exact process preset name. Omit for raw meshes to use Studio\'s current process when compatible.',
      },
      filament: {
        type: 'string',
        description:
          'Exact filament preset name. Raw meshes use this as the only filament slot; multi-filament setups are kept '
          + 'only from a 3MF\'s embedded settings.',
      },
      orient: {
        type: 'boolean',
        default: false,
        description: 'Let Bambu Studio auto-orient objects before slicing.',
      },
      arrange: {
        type: 'boolean',
        description: 'Auto-arrange objects on the bed. Defaults to true for meshes and false for a 3MF project.',
      },
      rotateZ: { type: 'number', description: 'Rotate mesh objects around Z by this many degrees (-360 to 360).' },
      rotateX: { type: 'number', description: 'Rotate mesh objects around X by this many degrees (-360 to 360).' },
      rotateY: { type: 'number', description: 'Rotate mesh objects around Y by this many degrees (-360 to 360).' },
      plate: {
        type: 'integer',
        default: 0,
        description: 'Plate index to slice: 0 for all plates (default), or a positive plate number.',
      },
      allowNewerFile: {
        type: 'boolean',
        default: true,
        description: 'Allow slicing a 3MF saved by a newer Bambu Studio version.',
      },
      outputName: {
        type: 'string',
        description: 'Name stem for the sliced 3MF. It is always written inside a fresh job directory.',
      },
      waitSeconds: {
        type: 'integer',
        default: 20,
        description: 'Seconds to wait inside this call (0-90). If still running, poll using bambu_job.',
      },
    },
    required: ['inputs'],
    timeoutMs: 120000,
    async execute(args, exec) {
      if (!Array.isArray(args.inputs) || args.inputs.length === 0) {
        throw new Error('inputs must contain at least one file path.');
      }
      if (args.inputs.length > 32) throw new Error('inputs can contain at most 32 files per job.');
      const inputs = args.inputs.map((value) => resolveUserPath(value, exec));
      const extensions = inputs.map((filePath, index) => validateFileArgument(
        filePath,
        ALLOWED_INPUT_EXTENSIONS,
        `inputs[${index}]`,
      ));
      if (inputs.some((filePath) => fs.statSync(filePath).size > 2 * 1024 * 1024 * 1024)) {
        throw new Error('Each input file must be smaller than 2 GiB.');
      }
      const count3mf = extensions.filter((extension) => extension === '.3mf').length;
      if (count3mf > 1) throw new Error('Pass only one 3MF project per job.');
      if (count3mf === 1 && inputs.length > 1) {
        throw new Error('Do not mix a 3MF project with other inputs. Slice the 3MF by itself, or pass only mesh files.');
      }
      const location = locate();
      if (!location.resourcesDir) {
        throw new Error(
          `Bambu Studio profiles were not found under ${path.dirname(location.executable)}. `
            + 'Reinstall Bambu Studio or set config.studioPath to the correct executable.',
        );
      }
      let embedded = false;
      if (count3mf === 1) {
        try {
          embedded = zipHasEntry(inputs[0], 'Metadata/project_settings.config');
        } catch (error) {
          throw new Error(`Input is not a readable 3MF archive: ${inputs[0]} (${String(error?.message ?? error)})`);
        }
      }
      const preferences = readStudioPreferences(location);
      const catalog = buildCatalog(location, preferences);
      const explicit = {
        printer: typeof args.printer === 'string' ? args.printer : '',
        process: typeof args.process === 'string' ? args.process : '',
        filament: typeof args.filament === 'string' ? args.filament : '',
      };
      const presets = chooseSlicePresets({ catalog, preferences, explicit, embedded });
      const plate = ensureInteger(args.plate, 'plate', 0, 999, 0);
      const waitSeconds = ensureInteger(args.waitSeconds, 'waitSeconds', 0, 90, 20);
      const rotateZ = ensureNumber(args.rotateZ, 'rotateZ', -360, 360);
      const rotateX = ensureNumber(args.rotateX, 'rotateX', -360, 360);
      const rotateY = ensureNumber(args.rotateY, 'rotateY', -360, 360);
      const options = {
        plate,
        arrange: typeof args.arrange === 'boolean' ? args.arrange : count3mf !== 1,
        orient: args.orient === true,
        rotateZ,
        rotateX,
        rotateY,
        allowNewerFile: args.allowNewerFile !== false,
        outputName: typeof args.outputName === 'string' ? args.outputName : '',
      };
      const { manager: sliceManager } = getManager(exec);
      const started = sliceManager.startSlice({
        executable: location.executable,
        inputs,
        presets,
        options,
      });
      const view = await sliceManager.waitForJob(started.id, waitSeconds, exec?.signal);
      view.stillRunning = view.status === 'running';
      if (view.stillRunning) {
        view.nextStep = `Call bambu_job with action="status", jobId="${started.id}", and waitSeconds up to 90.`;
      }
      return view;
    },
  }));

  register(defineBambuTool({
    name: 'bambu_job',
    description:
      'Inspect, list, read logs from, or cancel Bambu Studio slice jobs. status with waitSeconds blocks until the '
      + 'job finishes or the wait expires. A completed job includes slice statistics and preview PNG paths that '
      + 'can be opened with read_image.',
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'list', 'log', 'cancel'],
        description: 'status: one job (or wait for it); list: recent jobs; log: CLI log tail; cancel: stop a running job.',
      },
      jobId: {
        type: 'string',
        description: 'Job id returned by bambu_slice. Required for status, log, and cancel.',
      },
      waitSeconds: {
        type: 'integer',
        default: 0,
        description: 'For action="status", wait up to this many seconds (0-90) for a terminal state.',
      },
      lines: {
        type: 'integer',
        default: 60,
        description: 'For action="log", return this many trailing lines (1-200).',
      },
      limit: {
        type: 'integer',
        default: 20,
        description: 'For action="list", return at most this many recent jobs (1-50).',
      },
    },
    required: ['action'],
    timeoutMs: 110000,
    async execute(args, exec) {
      const { manager: sliceManager, jobDir } = getManager(exec);
      const requireJobId = () => {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) {
          throw new Error(`jobId is required for action="${args.action}".`);
        }
        return args.jobId.trim();
      };
      switch (args.action) {
        case 'list': {
          const limit = ensureInteger(args.limit, 'limit', 1, 50, 20);
          return { jobDir, jobs: sliceManager.listJobs(limit) };
        }
        case 'status': {
          const id = requireJobId();
          const waitSeconds = ensureInteger(args.waitSeconds, 'waitSeconds', 0, 90, 0);
          const view = await sliceManager.waitForJob(id, waitSeconds, exec?.signal);
          view.stillRunning = view.status === 'running';
          if (view.stillRunning) {
            view.nextStep = `Call bambu_job with action="status", jobId="${id}", and waitSeconds up to 90.`;
          }
          return view;
        }
        case 'log': {
          const id = requireJobId();
          const lines = ensureInteger(args.lines, 'lines', 1, 200, 60);
          return sliceManager.readLog(id, lines);
        }
        case 'cancel': {
          const id = requireJobId();
          const view = sliceManager.cancelJob(id);
          view.stillRunning = false;
          return view;
        }
        default:
          throw new Error('action must be status, list, log, or cancel.');
      }
    },
  }));

  register(defineBambuTool({
    name: 'bambu_inspect',
    description:
      'Inspect a 3MF file without slicing: embedded printer, process, and filament profiles; plates; object names; '
      + 'time and material estimates; and primary plate previews extracted as PNG files for read_image. Also reports '
      + 'whether a 3MF carries Bambu Studio project settings.',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or session-relative path to a .3mf file.',
      },
    },
    required: ['path'],
    async execute(args, exec) {
      const filePath = resolveUserPath(args.path, exec);
      validateFileArgument(filePath, new Set(['.3mf']), 'path');
      const stat = fs.statSync(filePath);
      const fingerprint = crypto
        .createHash('sha1')
        .update(`${filePath}\u0000${stat.size}\u0000${stat.mtimeMs}`)
        .digest('hex')
        .slice(0, 16);
      const jobDir = jobDirFor(exec);
      const previewDir = path.join(jobDir, '_previews', fingerprint);
      return inspect3mf(filePath, { previewDir });
    },
  }));

  register(defineBambuTool({
    name: 'bambu_open',
    description:
      'Open a model, project 3MF, sliced .gcode.3mf, or .gcode file in the local Bambu Studio desktop GUI. Use this '
      + 'after slicing so the user can review the plate or print it themselves. Opening a file does not press Print.',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or session-relative path to a supported model/project file.',
      },
    },
    required: ['path'],
    async execute(args, exec) {
      const filePath = resolveUserPath(args.path, exec);
      validateFileArgument(filePath, OPEN_EXTENSIONS, 'path');
      const location = locate();
      const before = await listStudioProcesses(location);
      await new Promise((resolve, reject) => {
        let settled = false;
        const child = spawn(location.executable, [filePath], {
          cwd: path.dirname(filePath),
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.once('error', (error) => {
          if (!settled) {
            settled = true;
            reject(new Error(`Could not open Bambu Studio: ${error.message}`));
          }
        });
        child.once('spawn', () => {
          if (settled) return;
          settled = true;
          child.unref();
          resolve();
        });
      });
      return {
        opened: filePath,
        executable: location.executable,
        studioWasRunning: before.known ? before.processes.length > 0 : null,
        note: 'Bambu Studio was asked to open the file in its desktop GUI. No print was started.',
      };
    },
  }));
}
