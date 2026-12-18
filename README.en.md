# dsh-bambu-studio

**A Bambu Studio agent plugin for DeepSeek Harness.** Let an AI inspect the local Bambu Studio installation, choose exact slicing profiles, run the installed Bambu Studio CLI in the background, review 3MF statistics and plate previews, and hand the result to the desktop app for the user to print.

[中文](README.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

![An agent prompt flows through a slicer into a layered 3D print preview on a build plate](docs/preview.svg)

> Community project. Not affiliated with or endorsed by Bambu Lab. Bambu Studio and Bambu Lab are trademarks of their respective owners.

## What it does

- **Inspect the environment** — finds the local Bambu Studio executable, version, running state, currently selected machine/process/filament, and recent projects.
- **Discover profiles** — lists system and user presets, filters process/filament profiles by printer compatibility, and flattens `inherits` / `include` chains into the full JSON the CLI expects.
- **Slice in the background** — runs the installed Bambu Studio CLI on STL, STEP, STP, OBJ, AMF, or 3MF input. Supports auto-arrange, auto-orient, X/Y/Z rotation, plate selection, explicit presets, status/wait/log/cancel, and asynchronous jobs.
- **Inspect results** — reads project settings, `slice_info.config`, per-plate time/weight/materials, and objects directly from a 3MF archive. Extracts plate PNGs for `read_image` self-review.
- **Hand off to the GUI** — asks Bambu Studio to open a model, project, or finished `.gcode.3mf`. The user decides whether to print.
- **Zero dependencies** — a Host-only ESM plugin. No npm install, extra server, or network requests.

It does **not** upload models, contact a printer, start/pause a print, or overwrite original projects. It does **not** automate arbitrary GUI clicks (drag/drop, painting, support painting, per-object editing). Geometry transforms are limited to auto-arrange, auto-orient, and X/Y/Z rotation.

## How it works

Bambu Studio has no general third-party scripting/plugin API. This is a **DeepSeek Harness Host plugin** that wraps Bambu Studio's CLI, 3MF project files, and desktop launcher as DSH tools. Slicing is headless and reproducible; the final print decision stays with the user.

```text
user → DSH Agent → bambu_* tools → DSH Host plugin
                                      ├─ installed Bambu Studio CLI (headless slicing)
                                      ├─ system/user profiles (BBL) flattening
                                      ├─ read-only 3MF inspection + preview extraction
                                      └─ launch the Bambu Studio desktop app
outputs: <workspace>/bambu-studio-jobs/<job-id>/
         ├─ job.json           status, summary, command, exit code
         ├─ run.log            captured CLI output
         ├─ presets/*.json     flattened presets for this job
         ├─ previews/          plate PNGs
         └─ *.gcode.3mf        sliced project (geometry retained)
```

## Requirements

- DeepSeek Harness `0.3.0-rc.3` (tested; `engines.dsh` is `^0.3.0-rc.3`).
- **Bambu Studio** installed and launched at least once so its user configuration and current profile selection exist.
- Verified on Windows with Bambu Studio `02.09.02.65`. macOS/Linux auto-detection exists but is untested.
- Node.js 20+ is only needed for development/tests; the plugin has no npm dependencies.

## Installation

```bash
git clone https://github.com/Auka114514/dsh-bambu-studio.git
```

In DeepSeek Harness open **Plugins → Add plugin**, select the cloned `dsh-bambu-studio` directory, and enable **Bambu Studio agent**. Start a new session so the tools are loaded into the model context.

The repository directory can also be passed directly to DSH `plugin_manager` `install_bundle`. No build or dependency installation is required.

Try this first:

> Inspect my Bambu Studio environment and list the high-quality process profiles available for the current printer.

## Quick start

| Goal | Example request |
| --- | --- |
| See environment and current selection | “Inspect Bambu Studio. Which printer, process, and filament are selected?” |
| Slice with automatic profile choice | “Slice `models/bracket.stl` with the current Bambu Studio setup, then summarize time, weight, and previews.” |
| Choose exact profiles | “Use the P1S 0.4 nozzle with 0.16mm High Quality and Bambu PLA Basic. Auto-arrange it; do not print or upload.” |
| Inspect a 3MF only | “Inspect the embedded settings, plates, objects, estimates, and previews of `downloads/model.3mf`.” |
| Keep a 3MF's own settings | “Slice this 3MF using its embedded profiles, then open the `.gcode.3mf` in Bambu Studio for me to confirm.” |
| Check or cancel a job | “Is that slice job done? Wait 60 seconds if it is still running.” |

Typical tool chain:

1. `bambu_status` → confirm `found: true`, inspect `selection` and `jobDir`.
2. `bambu_presets` → get exact names, filtered with `printer`.
3. `bambu_slice` → starts the job and waits 20 seconds by default. If still running, call `bambu_job(action="status", jobId=…, waitSeconds=60)`.
4. On success read `summary`, `inspection.settings`, and `inspection.previews[].path`; use `read_image` to inspect plate images.
5. `bambu_open(path=artifacts.sliced3mf)` → hand the result to Bambu Studio; the user presses Print.

## Tool reference

Every tool returns a JSON object, plus a rendered JSON text block for the model.

| Tool | Purpose | Important parameters |
| --- | --- | --- |
| `bambu_status` | Environment, version, running state, selected profiles, recent projects, job directory | none |
| `bambu_presets` | List/filter profiles and return exact names | `kind`: `printer` / `process` / `filament`; `query`; `printer`; `compatibleOnly`; `limit` (1–100) |
| `bambu_slice` | Start a background slice and return its job record | `inputs`; `printer`/`process`/`filament`; `orient`; `arrange`; `rotateX`/`rotateY`/`rotateZ`; `plate`; `allowNewerFile`; `outputName`; `waitSeconds` (0–90) |
| `bambu_job` | Status/wait, list, log tail, cancel | `action`: `status` / `list` / `log` / `cancel`; `jobId`; `waitSeconds`; `lines`; `limit` |
| `bambu_inspect` | Read-only 3MF inspection and preview extraction | `path` |
| `bambu_open` | Open a file in the Bambu Studio desktop app | `path` |

Relative paths resolve against the current DSH session workspace. `inputs` accepts one 3MF or 1–32 mesh files (STL/STEP/STP/OBJ/AMF); do not mix a 3MF with other inputs in one job.

### Profile selection rules

- **Meshes (STL/STEP/…):** omitted profiles come from Bambu Studio's current selection. If only the printer is changed and the current process/filament is incompatible, the plugin falls back to that machine's `default_print_profile` / `default_filament_profile`. Explicit profiles must exist and be compatible; otherwise the call fails with suggestions.
- **3MF with embedded Bambu settings:** omit `printer`, `process`, and `filament` together to keep the embedded settings (no `--load-settings` is passed); pass all three to override them. Partial overrides are rejected.
- User profiles override same-name system profiles. `inherits` and `include` are expanded recursively. The plugin never writes back to your presets.
- Raw meshes get one filament slot. Multi-material setups are preserved only through a 3MF's embedded settings.
- Defaults: `plate=0` (all plates), `allowNewerFile=true`, `orient=false`, `arrange=true` for meshes and `false` for 3MF, `bambu_slice.waitSeconds=20`, `bambu_job.waitSeconds=0`.
- `rotateX` / `rotateY` / `rotateZ` accept -360…360; `plate` is 0 or a positive integer.

### Job states and artifacts

`bambu_slice` and `bambu_job(action="status")` return the same job object. Main fields:

- `id`, `status`: `running` / `succeeded` / `failed` / `cancelled`; `stillRunning` is a convenience flag.
- `artifacts.jobDir`, `artifacts.logPath`, `artifacts.sliced3mf`, `artifacts.previews`.
- `summary` (seconds, grams, meters): `plateCount`, `objectCount`, `predictionSeconds`, `weightGrams`, `usedMeters`, `filaments`.
- `inspection.settings`: printer/process/filament names, material types and colors, layer height, bed type. `inspection.slice.plates` contains per-plate estimates, material usage, and objects. `inspection.previews` lists extracted `plate_N.png` files; `warnings` holds parse or slice warnings.
- `command`, `presets`, `options`, `exitCode`: reproducibility and debugging details. On failure, `error` includes the exit code and captured CLI output when available.

Failures never masquerade as success: a non-zero exit code, or exit code 0 without a non-empty `.gcode.3mf`, marks the job `failed`. On Windows the CLI may be silent on success; the job record and log path still exist. `bambu_job(action="cancel")` terminates the job process (using `taskkill` for the process tree when needed). Unfinished jobs left by a plugin restart/unload are marked failed/cancelled instead of staying `running`.

Each slice gets a fresh `<jobDir>/<new job id>/`; nothing is overwritten. The default `jobDir` is `<current DSH session workspace>/bambu-studio-jobs`. Geometry is retained (the plugin does not pass `--min-save`), so a finished `.gcode.3mf` can be inspected, previewed, and used as a 3MF project again. `bambu_inspect` extracts previews to `bambu-studio-jobs/_previews/<fingerprint>/` and never edits the source archive.

## Configuration

No configuration is normally required. Optional fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `studioPath` | auto-detect | Absolute path to the Bambu Studio executable (or its install directory) |
| `jobDir` | `<current session workspace>/bambu-studio-jobs` | Jobs, logs, and previews; relative paths resolve from the current session workspace |

Auto-detection checks `BAMBU_STUDIO_PATH` and the platform's usual install locations. Explicit `studioPath` settings win over the environment variable. To override the inserted `bambu-studio-agent` row in a DSH profile patch:

```yaml
- id: bambu-studio-agent
  config:
    jobDir: D:\bambu-agent-jobs
```

For a custom installation path, the simplest option is setting `BAMBU_STUDIO_PATH` (for example `C:\Program Files\Bambu Studio\bambu-studio.exe`) and reloading the plugin.

## Security and privacy

- **Local only.** The plugin only touches local files, child processes, and the Bambu Studio executable. It imports no network module and uploads nothing.
- **Never prints.** It sends nothing to a printer, MQTT, the cloud, or a print queue. `bambu_open` only opens a file in the desktop app; pressing Print is up to the user.
- **No overwrites.** Inputs and system/user presets are read-only. New files only go to the job directory and `_previews`. Cancel/unload stops processes started by this plugin.
- **Minimal reading of Bambu Studio settings.** `BambuStudio.conf` is parsed in memory and the rest discarded; only version, language, current profile selection, and recent-project paths are retained. Printer access codes (`access_code`), account tokens, and similar fields are never returned, logged, or sent.
- **Local traces.** Job folders, logs, and previews remain until you remove them. `run.log` contains the full command line, including input/output paths.

## Limitations and verified scope

- Verified on Windows with DeepSeek Harness `0.3.0-rc.3` and Bambu Studio `02.09.02.65`: tool registration/calls, profile flattening, a real STL slice, re-slicing the exported 3MF with embedded settings, preview extraction, and 3MF inspection.
- macOS/Linux path detection is untested; CLI flag behavior can differ between DSH or Bambu Studio releases.
- No arbitrary GUI automation: no drag/drop, scaling, support painting, color painting, per-object editing, or saving presets. Edit those in Bambu Studio first; then let the agent continue with `bambu_inspect` / `bambu_slice`.
- No printer communication: no live print progress, send/pause/cancel, or AMS management.
- Auto-arrange/orient is performed by Bambu Studio itself. The plugin does not check collisions or printability, and slice estimates are only as accurate as Bambu Studio's predictions.

## Development and tests

```bash
npm test          # 25 tests (unit + live test skipped by default)
npm run check     # tests + package/assets/locale validation

# Real CLI slicing test on a machine with Bambu Studio:
# PowerShell:
$env:BAMBU_STUDIO_TEST='1'; npm run test:studio
# macOS / Linux:
BAMBU_STUDIO_TEST=1 npm run test:studio
```

Tests have no third-party dependencies. Default tests cover ZIP/3MF parsing, profile inheritance/compatibility, CLI arguments, job success/failure/cancel/restart recovery, and DSH tool wiring. The live test invokes the local Bambu Studio CLI without opening the GUI or printing. GitHub Actions runs `npm run check` on Ubuntu and Windows with Node 20 and 22.

```text
index.js                 DSH Host entry: registers six bambu_* tools
lib/studio.js            installation detection, safe preference extraction, process list
lib/presets.js           profile index, inheritance/include flattening, compatibility filter
lib/archive.js           read-only ZIP, 3MF inspection, slice_info parser
lib/jobs.js              background jobs, processes, logs, output inspection
cordis.patch.yml         DSH bundle patch
locale/                  English/Chinese plugin metadata
docs/                    plugin detail documents and feature illustration
test/                    unit tests, fixtures, optional live test
```

## License

[MIT](LICENSE). Bambu Studio itself and its bundled profiles/presets are not included in this repository and remain under their own licenses.
