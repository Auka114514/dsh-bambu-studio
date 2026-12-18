# dsh-bambu-studio

**DeepSeek Harness 的 Bambu Studio（拓竹 Studio）智能体插件。** 让 AI 在本机查看拓竹环境、查找切片预设、调用已安装的 Bambu Studio 命令行后台切片、检查 3MF 统计和板图，并把切片结果交给 Bambu Studio 桌面端。

[English](README.en.md) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

![智能体的指令经过切片，变成打印平台上逐层堆叠的立体预览](docs/preview.svg)

> 社区项目，与 Bambu Lab（拓竹）没有关联，也不是官方插件。Bambu Studio、Bambu Lab 是其各自权利人的商标。

## 它能做什么

- **查看环境** — 找到本机的 Bambu Studio、版本、运行状态，以及 Bambu Studio 当前选择的打印机、工艺、耗材和最近工程。
- **查找预设** — 列出系统/用户预设，自动过滤不兼容的工艺和耗材，并把 `inherits` / `include` 继承链展开成 CLI 接受完整 JSON。
- **后台切片** — 用本机已安装的 Bambu Studio CLI 切片 STL、STEP、STP、OBJ、AMF 或 3MF。支持自动摆盘、自动定向、X/Y/Z 旋转、选择板、指定打印机/工艺/耗材，以及任务状态、等待、日志和取消。
- **检查结果** — 直接读取 3MF（ZIP）里的工程设置、`slice_info.config`、每板耗时/重量/耗材和对象，并提取每板 PNG 预览，让模型用 `read_image` 自查。
- **交接桌面端** — 在 Bambu Studio 中打开模型、工程或切好的 `.gcode.3mf`，由用户确认并自行点击打印。
- **零依赖** — Host 插件用原生 ESM 写成，不安装 npm 包，不启动额外服务，不发起网络请求。

它**不会**上传模型、连接打印机、开始/暂停打印或覆盖原始工程；也**不会**模拟任意 GUI 点击（选择模型、拖拽、涂色、画支撑等操作不在范围内）。几何变换只有自动摆盘、自动定向和 X/Y/Z 旋转。

## 工作方式

Bambu Studio 没有面向第三方插件的通用脚本 API。本项目是一个 **DeepSeek Harness Host 插件**：它把 Bambu Studio 已公开的 CLI、3MF 文件和桌面端启动能力包装成 DSH 工具。切片是无界面的、可重复的；需要人工判断的最终打印确认仍留给用户。

```text
用户 → DSH Agent → bambu_* 工具 → DSH Host 插件
                                      ├─ 本机 Bambu Studio CLI（无界面切片）
                                      ├─ 系统/用户预设展开（BBL）
                                      ├─ 3MF 只读检查 + 板图提取
                                      └─ 启动 Bambu Studio 桌面端预览
产物：<工作区>/bambu-studio-jobs/<job-id>/
      ├─ job.json          状态、摘要、命令、退出码
      ├─ run.log           CLI 输出
      ├─ presets/*.json    本任务展开后的预设
      ├─ previews/         板图 PNG
      └─ *.gcode.3mf       切好的工程（保留模型几何）
```

## 环境要求

- DeepSeek Harness `0.3.0-rc.3`（已在 0.3.0-rc.3 实测；插件 `engines.dsh` 声明 `^0.3.0-rc.3`）。
- 已安装 **Bambu Studio**，并至少启动过一次，让用户配置和当前预设选择存在。
- 已在 Windows + Bambu Studio `02.09.02.65` 上完成真实切片验证。macOS / Linux 有自动探测逻辑，但未实测。
- 运行插件不需要安装 Node 包；开发测试需要 Node.js 20+。

## 安装

```bash
git clone https://github.com/Auka114514/dsh-bambu-studio.git
```

在 DeepSeek Harness 中打开 **Plugins / 插件 → Add plugin / 添加插件**，选择克隆下来的 `dsh-bambu-studio` 目录；安装完成后启用 **Bambu Studio 智能体**。建议新开一个会话让工具出现在模型上下文中。

也可以把仓库目录直接交给本机 DSH 的 `plugin_manager` `install_bundle`。这是本地目录安装：插件不需要构建步骤，也不需要安装依赖。

第一次使用可以先对 AI 说：

> 检查我的 Bambu Studio 环境，列出当前打印机和可用的高质量工艺预设。

## 快速上手

| 你想做什么 | 可以这样说 |
| --- | --- |
| 看环境与当前选择 | “检查我的 Bambu Studio 环境，当前选的是哪台打印机、哪个工艺和耗材？” |
| 让 AI 自动选配置并切片 | “用当前 Bambu Studio 配置切片 `models/bracket.stl`，汇总耗时、重量和预览图。” |
| 明确指定打印机与材料 | “用 P1S 0.4 喷嘴、0.16mm High Quality、Bambu PLA Basic 切这个 STL，自动摆盘，不要打印或上传。” |
| 只检查一个 3MF | “检查 `downloads/model.3mf` 的嵌入设置、分板、对象、耗时和耗材，并给我每板预览。” |
| 保留 3MF 自带设置再切 | “用这个 3MF 内嵌的打印机/工艺/耗材设置直接切片，然后把 `.gcode.3mf` 在 Bambu Studio 里打开给我确认。” |
| 查看、等待或取消任务 | “刚才那个切片任务完成了吗？如果还在运行就等 60 秒。” |

典型工具链：

1. `bambu_status` 确认 `found: true`，看 `selection` 和 `jobDir`。
2. `bambu_presets` 按 `printer` 过滤，取得精确的 `process` / `filament` 名称。
3. `bambu_slice` 启动任务并默认等待 20 秒；未完成则用 `bambu_job(action="status", jobId=…, waitSeconds=60)` 继续等。
4. 成功后读取返回的 `summary`、`inspection.settings`、`inspection.previews[].path`，用 `read_image` 检查板图。
5. `bambu_open(path=artifacts.sliced3mf)` 把成品交给 Bambu Studio 桌面端，由用户自己确认打印。

## 工具参考

所有工具的输出都是 JSON 对象，模型可直接读取字段；每个工具结果同时带有格式化 JSON 文本。

| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `bambu_status` | 环境、版本、进程、当前预设、最近工程、任务目录 | 无 |
| `bambu_presets` | 列出并过滤预设，返回精确名称 | `kind`: `printer` / `process` / `filament`；`query`；`printer`；`compatibleOnly`；`limit` (1–100) |
| `bambu_slice` | 启动后台切片并返回任务记录 | `inputs`；`printer`/`process`/`filament`；`orient`；`arrange`；`rotateX`/`rotateY`/`rotateZ`；`plate`；`allowNewerFile`；`outputName`；`waitSeconds` (0–90) |
| `bambu_job` | 查询、等待、列日志、取消任务 | `action`: `status` / `list` / `log` / `cancel`；`jobId`；`waitSeconds`；`lines`；`limit` |
| `bambu_inspect` | 只读检查 3MF 并提取板图 | `path` |
| `bambu_open` | 用 Bambu Studio 桌面端打开文件 | `path` |

所有相对路径相对于当前 DSH 会话工作区解析。`inputs` 支持 1 个 3MF，或 1–32 个网格文件（STL/STEP/STP/OBJ/AMF）；不要在一次任务里混用 3MF 和其他文件。

### 预设选择规则

- **网格文件（STL/STEP/…）**：未指定的预设从 Bambu Studio 当前选择继承。例如只换打印机时，若当前工艺/耗材与该打印机不兼容，会回退到打印机配置里的 `default_print_profile` / `default_filament_profile`。显式传入的预设必须存在且兼容，否则立即报错并提示可用名称。
- **带 Bambu 设置的 3MF**：`printer`、`process`、`filament` **三个都不传** → 保持工程内嵌设置，不向 CLI 传 `--load-settings`；**三个都传** → 用指定的三个预设覆盖；只传一部分会被拒绝。
- 用户预设会覆盖同名系统预设；`inherits` 和 `include` 会递归展开。不会把任何预设写回你的 Bambu Studio 配置。
- 一次只给原始网格一个耗材槽位；多色/多材料只有通过 3MF 内嵌设置保留。
- 默认值：`plate=0`（全部板）、`allowNewerFile=true`、`orient=false`、网格 `arrange=true`、3MF `arrange=false`、`bambu_slice.waitSeconds=20`、`bambu_job.waitSeconds=0`。
- `rotateX` / `rotateY` / `rotateZ` 取值 -360…360；`plate` 为 0 或正整数。

### 任务状态与产物

`bambu_slice` 与 `bambu_job(action="status")` 返回同一结构，主要字段：

- `id`, `status`：`running` / `succeeded` / `failed` / `cancelled`；`stillRunning` 是便捷布尔值。
- `artifacts.jobDir`, `artifacts.logPath`, `artifacts.sliced3mf`, `artifacts.previews`。
- `summary`（秒、克、米为单位）：`plateCount`, `objectCount`, `predictionSeconds`, `weightGrams`, `usedMeters`, `filaments`。
- `inspection.settings`：打印机、工艺、耗材名称/类型/颜色、层高、热床类型。`inspection.slice.plates` 包含每板预测时间、重量、耗材用量和对象；`inspection.previews` 是提取的 `plate_N.png`；`warnings` 是解析或切片警告。
- `command`、`presets`、`options`、`exitCode`：便于复现与排错。`error` 在失败时有退出码和已捕获的 CLI 输出（如有）。

任务失败不会伪装成成功：退出码非 0，或退出码为 0 但没有生成非空 `.gcode.3mf`，都会被标为 `failed`。Windows 下 CLI 成功时可能没有任何输出；日志路径和状态仍会保留。`bambu_job(action="cancel")` 会终止由插件启动的该任务进程（必要时用 `taskkill` 清理进程树）。插件重启或卸载时，未结束的任务会被标为失败/取消，而不会一直显示 `running`。

每次切片都写入 `<jobDir>/<新任务 ID>/`，不覆盖已有输出。默认 `jobDir` 是 `<当前 DSH 会话工作区>/bambu-studio-jobs`。保留模型几何（不使用 `--min-save`），所以切好的 `.gcode.3mf` 仍可再次检查、预览和作为 3MF 工程交给后续任务。`bambu_inspect` 的预览写到 `bambu-studio-jobs/_previews/<指纹>/`，不修改原文件。

## 配置

通常无需配置。可选项：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `studioPath` | 自动探测 | Bambu Studio 可执行文件的绝对路径（或安装目录） |
| `jobDir` | `<当前会话工作区>/bambu-studio-jobs` | 任务、日志与预览目录；相对路径相对当前会话工作区 |

自动探测会依次检查环境变量 `BAMBU_STUDIO_PATH` 和平台常见安装位置。`studioPath` 配置优先于环境变量。需要在 DSH 的 profile 补丁里覆盖时，针对已插入的 `bambu-studio-agent` 行设置 `config`：

```yaml
- id: bambu-studio-agent
  config:
    jobDir: D:\bambu-agent-jobs
```

自定义安装路径最简单的方式是设置环境变量 `BAMBU_STUDIO_PATH`（例如 `C:\Program Files\Bambu Studio\bambu-studio.exe`），然后重新加载插件。

## 安全与隐私

- **纯本地。** 插件只使用本机文件、子进程和 Bambu Studio 可执行文件；不引入网络模块，不上传任何数据。
- **不启动打印。** 没有发送到打印机、MQTT、云端或切片的网络调用。`bambu_open` 只是启动桌面端打开文件，是否点 Print 完全由用户决定。
- **不覆盖工程或预设。** 输入文件与 Bambu Studio 系统/用户预设只读；新文件只写入任务目录和 `_previews`。取消/卸载时终止由插件启动的进程。
- **最小化读取 Bambu Studio 设置。** `BambuStudio.conf` 只在内存中解析，并立即丢弃其余字段；插件仅保留版本、语言、当前预设选择、最近工程路径。打印机访问码（`access_code`）、账户令牌等不会返回、写入日志或发送。
- **会留在本机的痕迹。** 任务目录、CLI 日志和预览会保留到用户自己清理；`run.log` 含完整命令行（包括输入/输出路径）。

## 限制与已验证范围

- 本仓库在 Windows、DeepSeek Harness `0.3.0-rc.3`、Bambu Studio `02.09.02.65` 上完成了 6 个工具的注册/调用、预设展开、真实 STL 切片、再次切片 3MF 内嵌设置、板图提取和 3MF 检查。
- macOS / Linux 路径探测逻辑未实测；其他 DSH 或 Bambu Studio 版本的 CLI 参数行为可能变化。
- 不操作任意 GUI 控件，不提供拖拽、缩放、支撑绘制、涂色、逐对象编辑、修改预设保存等操作。需要这些时，请先在 Bambu Studio 桌面端编辑项目，再让 AI 用 `bambu_inspect` / `bambu_slice` 接续。
- 不直接与打印机通信：不监控打印进度、不发送/暂停任务、不管理 AMS。
- 自动摆盘/定向由 Bambu Studio 自己完成；插件不评估碰撞或可打印性，也不保证切片预测时间准确。

## 开发与测试

```bash
npm test          # 25 个测试（单元 + 实机测试默认跳过）
npm run check     # 测试 + 包/资源/本地化校验

# 在已安装 Bambu Studio 的机器上运行真实 CLI 切片（Windows 示例）：
$env:BAMBU_STUDIO_TEST='1'; npm run test:studio
# macOS / Linux：
BAMBU_STUDIO_TEST=1 npm run test:studio
```

测试不依赖第三方包。默认测试覆盖 ZIP/3MF 解析、继承链和兼容性过滤、CLI 参数、任务成功/失败/取消/重启恢复、DSH 工具接线。实机测试会调用本机 Bambu Studio CLI，但不会打开 GUI 或打印。GitHub Actions 在 Ubuntu/Windows 的 Node 20、22 上运行 `npm run check`。

```text
index.js                 DSH Host 入口：注册 6 个 bambu_* 工具
lib/studio.js            安装探测、配置读取（只提取安全字段）、进程列表
lib/presets.js           预设索引、继承/包含展开、兼容性过滤
lib/archive.js           只读 ZIP、3MF 检查、slice_info 解析
lib/jobs.js              后台任务、进程管理、日志、3MF 产物检查
cordis.patch.yml         DSH bundle 补丁
locale/                  中英文插件元数据
docs/                    插件详情文档与配图
test/                    单元测试、测试夹具、可选实机测试
```

## License

[MIT](LICENSE)。Bambu Studio 本体及其配置/预设不包含在此仓库中，遵循它们各自的许可。
