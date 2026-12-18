import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class StudioNotFoundError extends Error {
  constructor(message, searched = []) {
    super(message);
    this.name = 'StudioNotFoundError';
    this.code = 'BAMBU_STUDIO_NOT_FOUND';
    this.searched = searched;
  }
}

export function expandHome(value, homedir = os.homedir()) {
  if (typeof value !== 'string') return value;
  if (value === '~') return homedir;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2));
  return value;
}

function firstExisting(candidates) {
  const seen = new Set();
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {
      // Try the next location.
    }
  }
  return null;
}

function normaliseExplicit(candidate, platform) {
  const expanded = expandHome(candidate);
  try {
    if (fs.statSync(expanded).isDirectory()) {
      if (platform === 'darwin') {
        const insideApp = path.join(expanded, 'Contents', 'MacOS', 'BambuStudio');
        if (fs.existsSync(insideApp)) return insideApp;
        return path.join(expanded, 'MacOS', 'BambuStudio');
      }
      const name = platform === 'win32' ? 'bambu-studio.exe' : 'bambu-studio';
      return path.join(expanded, name);
    }
  } catch {
    // The explicit path will be reported as missing below.
  }
  return expanded;
}

function platformCandidates(platform, env, homedir) {
  const candidates = [];
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    candidates.push(
      path.join(programFiles, 'Bambu Studio', 'bambu-studio.exe'),
      path.join(localAppData, 'Programs', 'Bambu Studio', 'bambu-studio.exe'),
      path.join(programFilesX86, 'Bambu Studio', 'bambu-studio.exe'),
      path.join(programFiles, 'BambuStudio', 'bambu-studio.exe'),
    );
    for (const entry of (env.PATH || env.Path || '').split(path.delimiter)) {
      if (!entry) continue;
      candidates.push(path.join(entry.replace(/^"|"$/g, ''), 'bambu-studio.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio',
      '/Applications/Bambu Studio.app/Contents/MacOS/BambuStudio',
      path.join(homedir, 'Applications', 'BambuStudio.app', 'Contents', 'MacOS', 'BambuStudio'),
      path.join(homedir, 'Applications', 'Bambu Studio.app', 'Contents', 'MacOS', 'BambuStudio'),
    );
  } else {
    candidates.push(
      '/usr/bin/bambu-studio',
      '/usr/local/bin/bambu-studio',
      '/opt/BambuStudio/bin/bambu-studio',
      '/opt/bambu-studio/bambu-studio',
      '/opt/bambu-studio/BambuStudio.AppImage',
      '/usr/local/bin/BambuStudio',
      path.join(homedir, '.local', 'bin', 'bambu-studio'),
    );
    for (const entry of (env.PATH || '').split(path.delimiter)) {
      if (!entry) continue;
      candidates.push(
        path.join(entry, 'bambu-studio'),
        path.join(entry, 'BambuStudio'),
        path.join(entry, 'bambu-studio.AppImage'),
      );
    }
  }
  return candidates;
}

export function userDataDir({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'BambuStudio');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'BambuStudio');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'BambuStudio');
}

export function findResourcesDir(executable, { platform = process.platform, env = process.env } = {}) {
  const dir = path.dirname(executable);
  const candidates = [
    path.join(dir, 'resources'),
    path.join(dir, '..', 'Resources'),
    path.join(dir, '..', 'share', 'BambuStudio', 'resources'),
    '/usr/share/BambuStudio/resources',
    '/usr/local/share/BambuStudio/resources',
    path.join(env.LOCALAPPDATA || '', 'Programs', 'Bambu Studio', 'resources'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, 'profiles'))) return path.resolve(candidate);
    } catch {
      // Try the next location.
    }
  }
  return null;
}

/**
 * Locates the Bambu Studio installation. Explicit configuration wins over the
 * environment variable, which wins over the platform's usual install paths.
 */
export function locateStudio({
  studioPath = '',
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const configPath = typeof studioPath === 'string' ? studioPath.trim() : '';
  const envPath = typeof env.BAMBU_STUDIO_PATH === 'string' ? env.BAMBU_STUDIO_PATH.trim() : '';
  let executable = null;
  let source = null;
  const searched = [];
  if (configPath) {
    const candidate = normaliseExplicit(configPath, platform);
    searched.push(candidate);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      executable = path.resolve(candidate);
      source = 'config';
    } else {
      throw new StudioNotFoundError(
        `Configured studioPath does not exist or is not a file: ${candidate}. `
          + 'Set studioPath to the Bambu Studio executable in the plugin config.',
        searched,
      );
    }
  } else if (envPath) {
    const candidate = normaliseExplicit(envPath, platform);
    searched.push(candidate);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      executable = path.resolve(candidate);
      source = 'environment';
    } else {
      throw new StudioNotFoundError(
        `BAMBU_STUDIO_PATH does not exist or is not a file: ${candidate}.`,
        searched,
      );
    }
  } else {
    const candidates = platformCandidates(platform, env, homedir);
    searched.push(...candidates.map((candidate) => path.resolve(candidate)));
    executable = firstExisting(candidates);
    source = 'auto';
  }
  if (!executable) {
    throw new StudioNotFoundError(
      'Bambu Studio was not found. Install Bambu Studio, or pass config.studioPath '
        + '(or set BAMBU_STUDIO_PATH) to its executable.',
      searched,
    );
  }
  const appDir = path.dirname(executable);
  const resourcesDir = findResourcesDir(executable, { platform, env });
  const profileDir = userDataDir({ platform, env, homedir });
  return {
    executable,
    appDir,
    resourcesDir,
    profileDir,
    configPath: path.join(profileDir, 'BambuStudio.conf'),
    source,
  };
}

/**
 * Extracts only non-sensitive UI preferences. The rest of the configuration
 * (including printer access codes) is discarded immediately and never returned.
 */
export function readStudioPreferences(location) {
  const empty = {
    exists: false,
    version: null,
    language: null,
    presets: { machine: null, process: null, filaments: [] },
    recentProjects: [],
    error: null,
  };
  if (!location?.configPath) return empty;
  let text;
  try {
    text = fs.readFileSync(location.configPath, 'utf8');
  } catch {
    return empty;
  }
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('Configuration is not a JSON object');
    const raw = JSON.parse(text.slice(start, end + 1));
    const presets = raw && typeof raw.presets === 'object' && raw.presets !== null ? raw.presets : {};
    const rawFilaments = presets.filaments;
    const filaments = Array.isArray(rawFilaments)
      ? rawFilaments.filter((value) => typeof value === 'string' && value.length > 0)
      : typeof rawFilaments === 'string' && rawFilaments
        ? [rawFilaments]
        : [];
    const recent = raw && typeof raw.recent_projects === 'object' && raw.recent_projects !== null
      ? Object.values(raw.recent_projects).filter((value) => typeof value === 'string' && value.length > 0)
      : [];
    return {
      exists: true,
      version: typeof raw.app?.version === 'string'
        ? raw.app.version
        : typeof raw.version === 'string'
          ? raw.version
          : null,
      language: typeof raw.language === 'string' ? raw.language : null,
      presets: {
        machine: typeof presets.machine === 'string' ? presets.machine : null,
        process: typeof presets.process === 'string' ? presets.process : null,
        filaments,
      },
      recentProjects: recent.slice(0, 5),
      error: null,
    };
  } catch (error) {
    return { ...empty, exists: true, error: String(error?.message ?? error) };
  }
}

export function profileDirectories(location) {
  const system = location?.resourcesDir
    ? path.join(location.resourcesDir, 'profiles', 'BBL')
    : null;
  const userRoot = location?.profileDir ? path.join(location.profileDir, 'user') : null;
  let user = [];
  if (userRoot) {
    try {
      user = fs.readdirSync(userRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(userRoot, entry.name))
        .sort((a, b) => {
          // 'default' is the fallback folder; named profile folders are more current.
          const aDefault = path.basename(a) === 'default' ? 0 : 1;
          const bDefault = path.basename(b) === 'default' ? 0 : 1;
          return aDefault - bDefault || a.localeCompare(b);
        });
    } catch {
      user = [];
    }
  }
  return { system, user };
}

function parseTasklistCsv(stdout) {
  const result = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('"')) continue;
    const cells = [];
    const pattern = /"((?:[^"]|"")*)"/g;
    let match;
    while ((match = pattern.exec(line)) !== null) cells.push(match[1].replace(/""/g, '"'));
    if (cells.length >= 2 && /^\d+$/.test(cells[1])) result.push({ name: cells[0], pid: Number(cells[1]) });
  }
  return result;
}

/** Returns running Studio processes, or known:false when process listing fails. */
export async function listStudioProcesses(location) {
  try {
    if (process.platform === 'win32') {
      const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
      const { stdout } = await execFileAsync(
        tasklist,
        ['/FI', `IMAGENAME eq ${path.basename(location.executable)}`, '/FO', 'CSV', '/NH'],
        { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 },
      );
      return { known: true, processes: parseTasklistCsv(stdout) };
    }
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,comm=,args='], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const processes = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const command = match[3];
      if (!/bambu[-_ ]?studio/i.test(`${match[2]} ${command}`)) continue;
      if (command.includes(location.executable)) processes.push({ name: match[2], pid: Number(match[1]) });
    }
    return { known: true, processes };
  } catch {
    return { known: false, processes: [] };
  }
}
