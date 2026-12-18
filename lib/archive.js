import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_CENTRAL_DIRECTORY = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024;

function readExact(fd, target, offset, length, position) {
  let done = 0;
  while (done < length) {
    const count = fs.readSync(fd, target, offset + done, length - done, position + done);
    if (count === 0) throw new Error('Unexpected end of ZIP file');
    done += count;
  }
}

/**
 * A small read-only ZIP reader, sufficient for 3MF archives. It supports stored
 * and deflated entries and deliberately does not implement ZIP writing.
 */
export class ZipArchive {
  constructor(filePath, fd, entries) {
    this.filePath = filePath;
    this.fd = fd;
    this.entries = entries;
  }

  static open(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (stat.size < 22) throw new Error('File is too small to be a ZIP/3MF archive');
      const tailLength = Math.min(stat.size, 65_557);
      const tail = Buffer.alloc(tailLength);
      readExact(fd, tail, 0, tailLength, stat.size - tailLength);
      let eocd = -1;
      for (let i = tailLength - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
        const commentLength = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLength <= tailLength) {
          eocd = i;
          break;
        }
      }
      if (eocd < 0) throw new Error('ZIP end-of-central-directory record was not found');
      const entryCount = tail.readUInt16LE(eocd + 10);
      const centralSize = tail.readUInt32LE(eocd + 12);
      const centralOffset = tail.readUInt32LE(eocd + 16);
      if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
        throw new Error('ZIP64 archives are not supported');
      }
      if (centralSize > MAX_CENTRAL_DIRECTORY) throw new Error('ZIP central directory is too large');
      if (centralOffset + centralSize > stat.size) throw new Error('ZIP central directory is out of bounds');
      const central = Buffer.alloc(centralSize);
      readExact(fd, central, 0, centralSize, centralOffset);
      const entries = new Map();
      let cursor = 0;
      for (let index = 0; index < entryCount; index += 1) {
        if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
          throw new Error('ZIP central directory is malformed');
        }
        const flags = central.readUInt16LE(cursor + 8);
        const method = central.readUInt16LE(cursor + 10);
        const compressedSize = central.readUInt32LE(cursor + 20);
        const uncompressedSize = central.readUInt32LE(cursor + 24);
        const nameLength = central.readUInt16LE(cursor + 28);
        const extraLength = central.readUInt16LE(cursor + 30);
        const commentLength = central.readUInt16LE(cursor + 32);
        const localOffset = central.readUInt32LE(cursor + 42);
        const end = cursor + 46 + nameLength + extraLength + commentLength;
        if (end > central.length) throw new Error('ZIP central directory entry is truncated');
        const nameBytes = central.subarray(cursor + 46, cursor + 46 + nameLength);
        const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'utf8');
        entries.set(name, { name, flags, method, compressedSize, uncompressedSize, localOffset });
        cursor = end;
      }
      return new ZipArchive(filePath, fd, entries);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  names() {
    return [...this.entries.keys()];
  }

  has(name) {
    return this.entries.has(name);
  }

  read(name, { maxBytes = DEFAULT_MAX_ENTRY_BYTES } = {}) {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.uncompressedSize > maxBytes) {
      throw new Error(`ZIP entry ${name} is too large (${entry.uncompressedSize} bytes)`);
    }
    const header = Buffer.alloc(30);
    readExact(this.fd, header, 0, header.length, entry.localOffset);
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
      throw new Error(`ZIP local header is malformed for ${name}`);
    }
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
    if (dataOffset + entry.compressedSize > fs.fstatSync(this.fd).size) {
      throw new Error(`ZIP entry ${name} is out of bounds`);
    }
    const compressed = Buffer.alloc(entry.compressedSize);
    readExact(this.fd, compressed, 0, compressed.length, dataOffset);
    let result;
    if (entry.method === 0) {
      result = compressed;
    } else if (entry.method === 8) {
      result = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
    }
    if (result.length !== entry.uncompressedSize) {
      throw new Error(`ZIP entry ${name} has an unexpected uncompressed size`);
    }
    return result;
  }

  close() {
    if (this.fd === null) return;
    fs.closeSync(this.fd);
    this.fd = null;
  }
}

export function decodeXml(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function attributes(text) {
  const result = {};
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    result[match[1]] = decodeXml(match[2]);
  }
  return result;
}

function finiteNumber(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function parseSliceInfo(xml) {
  const plates = [];
  const platePattern = /<plate(?:\s[^>]*)?>([\s\S]*?)<\/plate>/g;
  let match;
  while ((match = platePattern.exec(xml)) !== null) {
    const body = match[1];
    const metadata = {};
    const metaPattern = /<metadata\b([^>]*?)\/?>/g;
    let metaMatch;
    while ((metaMatch = metaPattern.exec(body)) !== null) {
      const fields = attributes(metaMatch[1]);
      if (fields.key !== undefined) metadata[fields.key] = fields.value ?? '';
    }
    const objects = [];
    const objectPattern = /<object\b([^>]*?)\/?>/g;
    while ((match = objectPattern.exec(body)) !== null) {
      const fields = attributes(match[1]);
      objects.push({
        id: finiteNumber(fields.identify_id),
        name: fields.name ?? '',
        skipped: fields.skipped === 'true',
      });
    }
    const filaments = [];
    const filamentPattern = /<filament\b([^>]*?)\/?>/g;
    while ((match = filamentPattern.exec(body)) !== null) {
      const fields = attributes(match[1]);
      filaments.push({
        id: finiteNumber(fields.id),
        type: fields.type ?? '',
        color: fields.color ?? '',
        usedMeters: finiteNumber(fields.used_m, 0),
        usedGrams: finiteNumber(fields.used_g, 0),
        usedForObject: fields.used_for_object === 'true',
        usedForSupport: fields.used_for_support === 'true',
      });
    }
    plates.push({
      index: finiteNumber(metadata.index, plates.length + 1),
      predictionSeconds: finiteNumber(metadata.prediction),
      weightGrams: finiteNumber(metadata.weight),
      outside: metadata.outside === 'true',
      supportUsed: metadata.support_used === 'true',
      pauseCount: finiteNumber(metadata.pause_count, 0),
      objects,
      filaments,
    });
  }
  plates.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const totalByType = new Map();
  let totalGrams = 0;
  let totalMeters = 0;
  let skipped = 0;
  for (const plate of plates) {
    for (const object of plate.objects) if (object.skipped) skipped += 1;
    for (const filament of plate.filaments) {
      const type = filament.type || 'Unknown';
      const current = totalByType.get(type) ?? { type, grams: 0, meters: 0 };
      current.grams += filament.usedGrams ?? 0;
      current.meters += filament.usedMeters ?? 0;
      totalByType.set(type, current);
      totalGrams += filament.usedGrams ?? 0;
      totalMeters += filament.usedMeters ?? 0;
    }
  }
  const warnings = [];
  const warningPattern = /<warning>([\s\S]*?)<\/warning>/g;
  while ((match = warningPattern.exec(xml)) !== null) {
    const text = decodeXml(match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (text) warnings.push(text.slice(0, 500));
  }
  const totalPrediction = plates.reduce((sum, plate) => sum + (plate.predictionSeconds ?? 0), 0);
  return {
    plates,
    warnings,
    summary: {
      plateCount: plates.length,
      objectCount: plates.reduce((sum, plate) => sum + plate.objects.length, 0),
      skippedObjectCount: skipped,
      predictionSeconds: round(totalPrediction),
      weightGrams: round(totalGrams),
      usedMeters: round(totalMeters),
      filaments: [...totalByType.values()].map((item) => ({
        type: item.type,
        grams: round(item.grams),
        meters: round(item.meters),
      })),
    },
  };
}

function scalar(value) {
  if (Array.isArray(value)) return value.length > 0 ? value[0] : null;
  return value ?? null;
}

function list(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

export function parseProjectSettings(value) {
  const settings = typeof value === 'string' ? JSON.parse(value) : value;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('Project settings are not a JSON object');
  }
  const filamentNames = list(settings.filament_settings_id);
  const types = list(settings.filament_type);
  const colors = list(settings.filament_colour);
  const vendors = list(settings.filament_vendor);
  return {
    printer: scalar(settings.printer_settings_id) ?? scalar(settings.printer_model),
    printerModel: scalar(settings.printer_model),
    printerVariant: scalar(settings.printer_variant),
    nozzle: scalar(settings.nozzle_diameter),
    process: scalar(settings.print_settings_id),
    filaments: filamentNames.map((name, index) => ({
      name: name ?? null,
      type: types[index] ?? null,
      color: colors[index] ?? null,
      vendor: vendors[index] ?? null,
    })),
    layerHeight: finiteNumber(settings.layer_height),
    initialLayerHeight: finiteNumber(settings.initial_layer_print_height),
    bedType: scalar(settings.curr_bed_type),
  };
}

function parseObjectCount(xml) {
  let count = 0;
  const pattern = /<object\b[^>]*\bid\s*=\s*"[^"]+"/g;
  while (pattern.exec(xml) !== null) count += 1;
  return count;
}

function primaryPreviewNames(names) {
  const result = new Map();
  for (const name of names) {
    const match = /^Metadata\/plate_(\d+)\.png$/.exec(name);
    if (match) result.set(Number(match[1]), name);
  }
  for (const name of names) {
    const match = /^Metadata\/plate_no_light_(\d+)\.png$/.exec(name);
    if (match && !result.has(Number(match[1]))) result.set(Number(match[1]), name);
  }
  return [...result.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * Reads a 3MF archive and returns a compact, model-friendly description of it.
 * When previewDir is provided, primary plate thumbnails are extracted there.
 */
export function inspect3mf(filePath, { previewDir = null, previewLimit = 16 } = {}) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
  const archive = ZipArchive.open(filePath);
  const warnings = [];
  try {
    const names = archive.names();
    if (!names.some((name) => name.startsWith('3D/'))) {
      throw new Error('This ZIP is not a 3MF package (no 3D/ entries)');
    }
    let settings = null;
    let projectSettingsError = null;
    const hasProjectSettings = archive.has('Metadata/project_settings.config');
    if (hasProjectSettings) {
      try {
        const raw = archive.read('Metadata/project_settings.config', { maxBytes: 8 * 1024 * 1024 });
        settings = parseProjectSettings(raw.toString('utf8'));
      } catch (error) {
        projectSettingsError = String(error?.message ?? error);
        warnings.push(`Could not read project settings: ${projectSettingsError}`);
      }
    }
    let slice = null;
    let sliceError = null;
    if (archive.has('Metadata/slice_info.config')) {
      try {
        const raw = archive.read('Metadata/slice_info.config', { maxBytes: 4 * 1024 * 1024 });
        slice = parseSliceInfo(raw.toString('utf8'));
      } catch (error) {
        sliceError = String(error?.message ?? error);
        warnings.push(`Could not read slice information: ${sliceError}`);
      }
    }
    let objectCount = null;
    if (archive.has('Metadata/model_settings.config')) {
      try {
        const raw = archive.read('Metadata/model_settings.config', { maxBytes: 8 * 1024 * 1024 });
        objectCount = parseObjectCount(raw.toString('utf8'));
      } catch (error) {
        warnings.push(`Could not read model settings: ${String(error?.message ?? error)}`);
      }
    }
    const previews = [];
    if (previewDir) {
      const candidates = primaryPreviewNames(names).slice(0, previewLimit);
      if (candidates.length > 0) fs.mkdirSync(previewDir, { recursive: true });
      for (const [plate, entryName] of candidates) {
        try {
          const data = archive.read(entryName, { maxBytes: 12 * 1024 * 1024 });
          const target = path.join(previewDir, `plate_${plate}.png`);
          fs.writeFileSync(target, data);
          previews.push({ plate, path: target });
        } catch (error) {
          warnings.push(`Could not extract preview for plate ${plate}: ${String(error?.message ?? error)}`);
        }
      }
    }
    return {
      path: filePath,
      fileName: path.basename(filePath),
      sizeBytes: stat.size,
      hasProjectSettings,
      hasSliceData: Boolean(slice) && names.some((name) => /^Metadata\/plate_\d+\.gcode$/.test(name)),
      objectCount,
      settings,
      slice,
      previews,
      warnings,
    };
  } finally {
    archive.close();
  }
}

export function zipHasEntry(filePath, entryName) {
  const archive = ZipArchive.open(filePath);
  try {
    return archive.has(entryName);
  } finally {
    archive.close();
  }
}

export function previewNamesForTest(names) {
  return primaryPreviewNames(names);
}
