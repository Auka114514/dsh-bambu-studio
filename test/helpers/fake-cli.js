import fs from 'node:fs';
import path from 'node:path';
import { sample3mf } from './3mf.js';

const scenario = JSON.parse(process.argv[2] ?? '{}');
const args = Array.isArray(scenario.args) ? scenario.args : [];
const readOption = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};

if (scenario.stdout) process.stdout.write(scenario.stdout);
if (scenario.stderr) process.stderr.write(scenario.stderr);
if (scenario.sleepMs) await new Promise((resolve) => setTimeout(resolve, scenario.sleepMs));
if (scenario.exitCode && scenario.exitCode !== 0) process.exit(scenario.exitCode);

if (scenario.writeOutput !== false) {
  const outputDir = readOption('--outputdir') ?? scenario.cwd ?? process.cwd();
  const outputName = readOption('--export-3mf') ?? 'output.gcode.3mf';
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, outputName), sample3mf());
}
process.exit(scenario.exitCode ?? 0);
