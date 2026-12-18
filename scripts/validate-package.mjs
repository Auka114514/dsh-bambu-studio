import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const requireValue = (condition, message) => {
  if (!condition) problems.push(message);
};
const readJson = (relative) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
  } catch (error) {
    problems.push(`${relative}: ${error.message}`);
    return null;
  }
};
const readText = (relative) => {
  try {
    return fs.readFileSync(path.join(root, relative), 'utf8');
  } catch (error) {
    problems.push(`${relative}: ${error.message}`);
    return '';
  }
};

const manifest = readJson('package.json');
if (manifest) {
  requireValue(manifest.name === 'dsh-bambu-studio', 'package.json name must be dsh-bambu-studio');
  requireValue(manifest.type === 'module', 'package.json type must be module');
  requireValue(manifest.engines?.dsh === '^0.3.0-rc.3', 'engines.dsh must declare the tested DSH range');
  requireValue(manifest.engines?.node === '>=20', 'engines.node must be >=20');
  requireValue(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must point at cordis.patch.yml');
  requireValue(manifest.exports?.['.'] === './index.js', 'exports["."] must point at index.js');
  requireValue(manifest.exports?.['./icon'] === './icon.svg', 'exports["./icon"] must point at icon.svg');
  requireValue(manifest.exports?.['./locale/*.json'] === './locale/*.json', 'locale JSON export is missing');
  requireValue(Array.isArray(manifest.files), 'package.json files array is missing');
  for (const requiredFile of ['index.js', 'cordis.patch.yml', 'locale', 'docs', 'icon.svg', 'README.md', 'LICENSE']) {
    requireValue(manifest.files?.some((entry) => entry === requiredFile || entry.startsWith(`${requiredFile}/`)), `files must include ${requiredFile}`);
  }
  requireValue(!fs.readFileSync(path.join(root, 'index.js'), 'utf8').includes("from '@deepseek-ai/"), 'runtime files must not import Harness client packages');
  for (const file of ['index.js', 'cordis.patch.yml', 'icon.svg', 'docs/preview.svg']) {
    requireValue(fs.existsSync(path.join(root, file)), `missing required file ${file}`);
  }
}

const patch = readText('cordis.patch.yml');
requireValue(patch.includes('- insert:'), 'cordis.patch.yml must insert the plugin row');
requireValue(patch.includes('id: bambu-studio-agent'), 'cordis.patch.yml must use id bambu-studio-agent');
requireValue(patch.includes('name: dsh-bambu-studio'), 'cordis.patch.yml must mount dsh-bambu-studio');

const locales = fs.readdirSync(path.join(root, 'locale')).filter((name) => name.endsWith('.json'));
for (const fileName of locales) {
  const locale = readJson(`locale/${fileName}`);
  if (!locale) continue;
  requireValue(typeof locale.meta?.title === 'string' && locale.meta.title.trim().length > 0, `locale/${fileName}: meta.title is missing`);
  requireValue(typeof locale.meta?.description === 'string' && locale.meta.description.length > 80, `locale/${fileName}: meta.description is too short`);
  if (locale.meta?.detail) {
    const detailPath = path.join(root, locale.meta.detail);
    requireValue(fs.existsSync(detailPath), `locale/${fileName}: detail document ${locale.meta.detail} is missing`);
    const lines = fs.readFileSync(detailPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    requireValue(lines.length === 1, `${locale.meta.detail}: detail document must contain exactly one image line`);
    const image = /^!\[[^\]]+\]\(([^)]+)\)$/.exec(lines[0] ?? '');
    requireValue(Boolean(image), `${locale.meta.detail}: line must be a markdown image with alt text`);
    if (image) {
      const imagePath = path.resolve(path.dirname(detailPath), image[1]);
      requireValue(fs.existsSync(imagePath), `${locale.meta.detail}: image ${image[1]} does not exist`);
      requireValue(path.relative(root, imagePath).split(path.sep).join('/').startsWith('docs/'), `${locale.meta.detail}: image must stay in docs/`);
    }
  }
}
for (const fileName of ['en.json', 'zh.json']) {
  requireValue(locales.includes(fileName), `missing locale/${fileName}`);
}

const icon = readText('icon.svg');
requireValue(icon.includes('width="36" height="36" viewBox="0 0 36 36"'), 'icon.svg must use the 36x36 viewBox');
requireValue(icon.length < 256 * 1024, 'icon.svg exceeds 256 KiB');
const feature = readText('docs/preview.svg');
requireValue(feature.includes('width="640" height="300" viewBox="0 0 640 300"'), 'preview.svg must use the 640x300 viewBox');
for (const [label, svg] of [['icon.svg', icon], ['docs/preview.svg', feature]]) {
  requireValue(!/<(script|foreignObject|text|style)\b/i.test(svg), `${label} must not contain scripts, text, styles, or foreignObject`);
  requireValue(!/\son[a-z]+\s*=/i.test(svg), `${label} must not contain event handlers`);
  requireValue(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(svg.replace(/xmlns(?::[a-z]+)?="[^"]+"/gi, '')), `${label} must be self-contained`);
  requireValue(!/<image\b/i.test(svg), `${label} must use vector geometry only`);
}

if (problems.length > 0) {
  console.error('Package validation failed:');
  for (const problem of problems) console.error(` - ${problem}`);
  process.exit(1);
}
console.log(`Package validation passed: ${manifest.files.length} manifest entries, ${locales.length} locales, icon and feature image present.`);
