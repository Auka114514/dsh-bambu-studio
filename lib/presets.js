import fs from 'node:fs';
import path from 'node:path';

export const PRESET_KINDS = ['printer', 'process', 'filament'];

const FOLDERS = {
  printer: 'machine',
  process: 'process',
  filament: 'filament',
};

export class PresetError extends Error {
  constructor(message, code = 'BAMBU_PRESET_ERROR') {
    super(message);
    this.name = 'PresetError';
    this.code = code;
  }
}

function isInstantiable(entry) {
  const value = entry.data.instantiation;
  return value === undefined || value === null || !(value === false || value === 'false' || value === '0');
}

function normaliseList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  if (typeof value === 'string' && value.length > 0) return [value];
  return [];
}

function editDistance(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const old = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = old;
    }
  }
  return previous[b.length];
}

function suggestionsFor(names, wanted) {
  const lower = wanted.toLowerCase();
  const ranked = names
    .map((name) => ({
      name,
      score: name.toLowerCase() === lower
        ? -1
        : Math.min(editDistance(name.toLowerCase(), lower), name.toLowerCase().includes(lower) ? 2 : Infinity),
    }))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return ranked.slice(0, 5).map((item) => item.name);
}

/**
 * Indexes installed system and user Bambu Studio presets and resolves their
 * inheritance/include chain into the full JSON documents the CLI expects.
 */
export class PresetCatalog {
  constructor({ systemDir = null, userDirs = [], preferred = {} } = {}) {
    this.systemDir = systemDir;
    this.userDirs = userDirs;
    this.preferred = preferred;
    this.index = Object.fromEntries(PRESET_KINDS.map((kind) => [kind, new Map()]));
    this.cache = new Map();
    this.loaded = false;
    this.warnings = [];
  }

  load() {
    if (this.loaded) return this;
    this.loaded = true;
    if (this.systemDir) {
      for (const kind of PRESET_KINDS) {
        this.#loadFolder(path.join(this.systemDir, FOLDERS[kind]), kind, 'system');
      }
    }
    for (const userDir of this.userDirs) {
      for (const kind of PRESET_KINDS) {
        this.#loadFolder(path.join(userDir, FOLDERS[kind]), kind, 'user');
      }
    }
    return this;
  }

  #loadFolder(folder, kind, source) {
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
      const filePath = path.join(folder, entry.name);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (error) {
        this.warnings.push(`Skipped unreadable preset ${filePath}: ${String(error?.message ?? error)}`);
        continue;
      }
      if (!data || typeof data !== 'object' || typeof data.name !== 'string' || data.name.length === 0) continue;
      this.index[kind].set(data.name, {
        name: data.name,
        kind,
        data,
        source,
        filePath,
      });
    }
  }

  names(kind) {
    this.load();
    this.#assertKind(kind);
    return [...this.index[kind].keys()];
  }

  visibleNames(kind) {
    return this.names(kind).filter((name) => isInstantiable(this.index[kind].get(name)));
  }

  has(kind, name) {
    this.load();
    this.#assertKind(kind);
    return this.index[kind].has(name);
  }

  entry(kind, name) {
    this.load();
    this.#assertKind(kind);
    const entry = this.index[kind].get(name);
    if (!entry) {
      const suggestions = suggestionsFor(this.visibleNames(kind), String(name));
      throw new PresetError(
        `Unknown ${kind} preset "${name}".${suggestions.length ? ` Similar installed presets: ${suggestions.join('; ')}` : ''} `
          + `Call bambu_presets with kind="${kind}" to list exact names.`,
        'BAMBU_PRESET_NOT_FOUND',
      );
    }
    return entry;
  }

  resolve(kind, name, stack = []) {
    this.load();
    this.#assertKind(kind);
    const cacheKey = `${kind}\u0000${name}`;
    if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);
    if (stack.includes(name)) {
      throw new PresetError(
        `Circular preset inheritance: ${[...stack, name].join(' -> ')}`,
        'BAMBU_PRESET_CYCLE',
      );
    }
    const entry = this.entry(kind, name);
    const nextStack = [...stack, name];
    let merged = {};
    if (entry.data.inherits) {
      merged = { ...merged, ...this.resolve(kind, entry.data.inherits, nextStack) };
    }
    for (const include of normaliseList(entry.data.include)) {
      merged = { ...merged, ...this.resolve(kind, include, nextStack) };
    }
    for (const [key, value] of Object.entries(entry.data)) {
      if (key === 'inherits' || key === 'include') continue;
      merged[key] = value;
    }
    this.cache.set(cacheKey, merged);
    return merged;
  }

  compatiblePrinters(kind, name, resolved = null) {
    const entry = this.entry(kind, name);
    let printers = normaliseList(entry.data.compatible_printers);
    if (printers.length === 0) {
      printers = normaliseList(this.resolve(kind, name).compatible_printers);
    }
    return printers;
  }

  isCompatible(kind, name, printerName) {
    if (!printerName || kind === 'printer') return true;
    const printers = this.compatiblePrinters(kind, name);
    if (printers.length === 0) return true;
    return printers.includes('*') || printers.includes(printerName);
  }

  list(kind, { query = '', printer = '', compatibleOnly = true, limit = 30, preferred = null } = {}) {
    this.load();
    this.#assertKind(kind);
    const preferredNames = preferred ?? this.preferred[kind] ?? [];
    const preferIndex = new Map(preferredNames.map((name, index) => [name, index]));
    const queryText = String(query ?? '').trim().toLowerCase();
    const visible = this.visibleNames(kind);
    let names = visible;
    if (queryText) names = names.filter((name) => name.toLowerCase().includes(queryText));
    if (printer && compatibleOnly && kind !== 'printer') {
      names = names.filter((name) => this.isCompatible(kind, name, printer));
    }
    names = [...names].sort((a, b) => {
      if (queryText) {
        const aExact = a.toLowerCase() === queryText ? 0 : 1;
        const bExact = b.toLowerCase() === queryText ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
      } else {
        const aPreferred = preferIndex.has(a) ? preferIndex.get(a) : Number.MAX_SAFE_INTEGER;
        const bPreferred = preferIndex.has(b) ? preferIndex.get(b) : Number.MAX_SAFE_INTEGER;
        if (aPreferred !== bPreferred) return aPreferred - bPreferred;
      }
      return a.localeCompare(b, 'en');
    });
    const returnedNames = names.slice(0, limit);
    const items = returnedNames.map((name) => {
      const entry = this.entry(kind, name);
      const item = { name, source: entry.source };
      if (entry.data.description) {
        item.description = String(entry.data.description).replace(/\s+/g, ' ').trim().slice(0, 240);
      }
      if (preferredNames.includes(name)) item.configuredDefault = true;
      if (kind === 'printer') {
        const resolved = this.resolve(kind, name);
        const defaultFilaments = normaliseList(resolved.default_filament_profile);
        if (defaultFilaments.length) item.defaultFilaments = defaultFilaments.slice(0, 3);
        if (resolved.default_print_profile) item.defaultProcess = resolved.default_print_profile;
        if (resolved.nozzle_diameter !== undefined) {
          const nozzle = normaliseList(resolved.nozzle_diameter);
          if (nozzle.length) item.nozzle = nozzle[0];
        }
      } else if (kind === 'process') {
        const layerHeight = this.resolve(kind, name).layer_height;
        if (layerHeight !== undefined && layerHeight !== null) item.layerHeight = String(layerHeight);
      } else {
        const resolved = this.resolve(kind, name);
        const types = normaliseList(resolved.filament_type);
        if (types.length) item.material = types[0];
        const vendors = normaliseList(resolved.filament_vendor);
        if (vendors.length) item.vendor = vendors[0];
      }
      return item;
    });
    return {
      kind,
      query: queryText || null,
      printer: printer || null,
      compatibleOnly: Boolean(printer) && compatibleOnly && kind !== 'printer',
      totalVisible: visible.length,
      matched: names.length,
      returned: items.length,
      truncated: names.length > items.length,
      items,
    };
  }

  #assertKind(kind) {
    if (!PRESET_KINDS.includes(kind)) {
      throw new PresetError(`Unknown preset kind "${kind}". Expected printer, process, or filament.`);
    }
  }
}
