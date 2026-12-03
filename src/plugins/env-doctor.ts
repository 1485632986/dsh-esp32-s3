/**
 * `esp32s3_check_env` tool + `/esp32s3-doctor` command + embedded skill.
 *
 * The doctor is strictly read-only: it probes the machine and returns fix
 * commands for the current OS, and never installs or modifies system state.
 * KiCad file work belongs to the `LuYanFCP/dsh-kicad` base plugin; this module
 * only detects whether that base (or its KiCad tools) is activated.
 *
 * This module intentionally imports NO DSH runtime packages (types only), so
 * `runEnvDoctor()` also runs standalone via plain Node for verification.
 * @module dsh-esp32-s3/plugins/env-doctor
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DshAdapter } from '../dsh.js'
import { originOf, pluginRoot, resolveTool, venvExecutable } from './env-paths.js'

// ---------------------------------------------------------------------------
// Report types (structured JSON contract of the doctor)
// ---------------------------------------------------------------------------

export type OsFamily = 'windows' | 'darwin' | 'linux'

/** One best-effort probe of the dsh-kicad base. `positive: null` means "not probed". */
export interface BaseEvidence {
  source: string
  positive: boolean | null
  detail: string
}

/** Current-OS fix commands; alternatives (e.g. ESP-IDF vs PlatformIO) are separate. */
export interface Fix {
  commands: string[]
  alternative?: string[]
  note?: string
}

export interface CheckResult {
  id: string
  label: string
  status: 'ok' | 'missing' | 'error'
  detail: string
  version?: string
  fix?: Fix
}

export interface MirrorResult {
  id: string
  label: string
  url: string
  status: 'reachable' | 'unreachable'
  latencyMs?: number
  detail?: string
  fix?: Fix
}

export interface BaseReport {
  status: 'ready' | 'missing_base'
  detected: boolean
  evidence: BaseEvidence[]
  guidance?: { install: string[]; note: string }
}

export interface ActionItem {
  id: string
  reason: string
  commands: string[]
}

export interface DoctorReport {
  schema: 'esp32s3-env-doctor/1'
  generatedAt: string
  os: { platform: string; arch: string; family: OsFamily }
  overall: 'ready' | 'degraded' | 'blocked_missing_base'
  base: BaseReport
  environment: CheckResult[]
  mirrors: MirrorResult[]
  actions: ActionItem[]
  notes: string[]
}

// ---------------------------------------------------------------------------
// Registration specs (structurally typed; the adapter feeds them to DSH)
// ---------------------------------------------------------------------------

export interface ToolBlock {
  type: 'text'
  text: string
}

export interface DoctorToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render?: (args: Record<string, unknown>, value: DoctorReport) => ToolBlock[]
  }
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal; agent?: unknown }) => Promise<DoctorReport>
}

export interface CommandSpec {
  name: string
  description: string
  input?: { hint?: string; attachments?: boolean }
  handler: (invocation: {
    agent?: unknown
    rawInput: string
    attachments?: readonly unknown[]
  }) => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success' | 'error'; text?: string }>
}

export interface SkillResourceBase {
  kind: 'directory' | 'url' | 'opaque'
  path?: string
  url?: string
  description?: string
}

export interface SkillSpec {
  name: string
  description: string
  whenToUse?: string
  content: string
  source?: string
  /** Absolute instruction file path shown by discovery consumers. */
  path?: string
  /** Base used by the skill body to resolve relative resources. */
  resourceBase?: SkillResourceBase
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Exact install guidance required for the missing base. */
const DSH_KICAD_INSTALL = 'dsh plugin --profile web add github:LuYanFCP/dsh-kicad'
const KICAD_INSTALL_COMMAND = '/kicad-install'

const SPAWN_TIMEOUT_MS = 5000
const MIRROR_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// Low-level probes
// ---------------------------------------------------------------------------

interface ProbeOutcome {
  ok: boolean
  output: string
}

/**
 * Run one read-only command probe with a hard timeout.
 * @param argv - command and arguments (constant strings only).
 * @returns whether it succeeded and its combined trimmed output.
 */
function probe(argv: string[]): ProbeOutcome {
  try {
    // Windows console shims (py/uv/pio) resolve through cmd.exe; build one
    // command line there to avoid Node's shell+args concatenation warning.
    const windows = process.platform === 'win32'
    const commandLine = argv.map(part => (/\s/.test(part) ? `"${part}"` : part)).join(' ')
    // Pin Python stdio encoding for child probes (sidecar/doctor.py, python
    // introspection): zh-CN Windows defaults to cp936 and garbles UTF-8 JSON.
    // Same child env as env-setup: UTF-8 output, plugin-local temp and
    // PlatformIO core dir (user-profile folder protection blocks ~/.platformio).
    const tmpRoot = path.join(pluginRoot(), '.tmp')
    mkdirSync(tmpRoot, { recursive: true })
    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PLATFORMIO_CORE_DIR: path.join(pluginRoot(), '.platformio'),
      PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'No',
    }
    const result = windows
      ? spawnSync(commandLine, { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
      : spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
    return { ok: result.status === 0 && result.error === undefined, output }
  } catch (error) {
    return { ok: false, output: String(error) }
  }
}

/** First non-empty output line, or a short marker. */
function firstLine(output: string): string {
  return output.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? '(no output)'
}

export function currentOsFamily(): OsFamily {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

// ---------------------------------------------------------------------------
// Base detection (non-runtime evidence; the adapter adds live registry probes)
// ---------------------------------------------------------------------------

/**
 * Collect base evidence that needs no live DSH context: the profile's installed
 * packages and a `kicad-cli` on PATH (informational only — PATH presence is not
 * proof that the dsh-kicad base plugin is activated).
 * @returns evidence rows for the report.
 */
export function collectStandaloneBaseEvidence(): BaseEvidence[] {
  const evidence: BaseEvidence[] = []
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir) {
    try {
      const entries = readdirSync(path.join(profileDir, 'node_modules'), { withFileTypes: true })
        .filter(entry => /kicad/i.test(entry.name))
        .map(entry => entry.name)
      evidence.push({
        source: 'profile-packages',
        positive: entries.length > 0 ? true : false,
        detail: entries.length > 0
          ? `profile node_modules contains: ${entries.join(', ')} (installed; activation not confirmed)`
          : 'no *kicad* package in profile node_modules',
      })
    } catch (error) {
      evidence.push({ source: 'profile-packages', positive: null, detail: `cannot list profile node_modules: ${String(error)}` })
    }
  } else {
    evidence.push({ source: 'profile-packages', positive: null, detail: 'DSH_PROFILE_DIR is not set (standalone run?)' })
  }
  const cli = probe(['kicad-cli', 'version'])
  evidence.push({
    source: 'kicad-cli-path',
    positive: cli.ok ? true : false,
    detail: cli.ok
      ? `kicad-cli found on PATH: ${firstLine(cli.output)} (informational)`
      : 'kicad-cli not found on PATH (informational; not required when the base is remote/absent)',
  })
  return evidence
}

/**
 * Build the base section of the report from probe evidence.
 * @param evidence - rows from the runtime adapter and standalone probes.
 * @returns the structured base status with exact guidance when missing.
 */
export function buildBaseReport(evidence: BaseEvidence[]): BaseReport {
  const registryRow = evidence.find(row => row.source === 'cordis-registry')
  const runtimeRow = evidence.find(row => row.source === 'runtime-tools')
  const registryState = registryRow?.positive ?? null
  const runtimeState = runtimeRow?.positive ?? null

  // Contradiction between the two primary probes: one reports a kicad surface
  // while the other explicitly reports none.
  const contradiction =
    (registryState === true && runtimeState === false) ||
    (registryState === false && runtimeState === true)

  // A successful cordis-registry enumeration with no kicad row is the
  // authoritative verdict: the base cannot be active, and a single
  // runtime-tools hit must never override it.
  const registryNegated = registryState === false

  const anyPositive = evidence.some(row =>
    (row.source === 'runtime-tools' || row.source === 'cordis-registry') && row.positive === true)
  const detected = anyPositive && !registryNegated && !contradiction

  const installedHint = evidence.some(row => row.source === 'profile-packages' && row.positive === true)
  if (detected) {
    return { status: 'ready', detected: true, evidence }
  }

  // Annotate the conflicting rows so the report explains the downgrade.
  let annotated = evidence
  if (contradiction) {
    const reason = 'runtime-tools 与 cordis-registry 判定矛盾（一方阳性、另一方阴性），按保守规则强制 missing_base'
    annotated = evidence.map(row => {
      const other = row.source === 'runtime-tools'
        ? registryState
        : row.source === 'cordis-registry'
          ? runtimeState
          : null
      return row.positive === true && other === false
        ? { ...row, detail: `${row.detail}；⚠ ${reason}` }
        : row
    })
  }

  const profileName = process.env.DSH_PROFILE
  const noteParts = [
    '底座未检测到激活：请执行第一条命令安装 dsh-kicad 底座，然后在输入框运行 /kicad-install 完成 KiCad 安装。',
  ]
  if (contradiction) {
    noteParts.unshift('检测证据存在矛盾（runtime-tools 与 cordis-registry 判定不一致），已强制按 missing_base 处理。')
  }
  if (registryNegated) {
    noteParts.push('cordis-registry 枚举成功但无任何 kicad 条目，此为权威判定。')
  }
  if (profileName && profileName !== 'web') {
    noteParts.push(`本机当前 profile 为 "${profileName}"，如命令无效请把 --profile web 替换为 --profile ${profileName}。`)
  }
  if (installedHint) {
    noteParts.push('profile 中已存在 *kicad* 相关包但未确认激活，可在插件管理（Plugins）中检查其启用状态。')
  }
  noteParts.push('本插件只读检测，不会代为执行任何安装或修改。')
  return {
    status: 'missing_base',
    detected: false,
    evidence: annotated,
    guidance: {
      install: [DSH_KICAD_INSTALL, KICAD_INSTALL_COMMAND],
      note: noteParts.join(' '),
    },
  }
}

// ---------------------------------------------------------------------------
// Fix commands (current OS only)
// ---------------------------------------------------------------------------

function pythonFix(family: OsFamily): Fix {
  switch (family) {
    case 'windows':
      return { commands: ['winget install -e --id Python.Python.3.12'] }
    case 'darwin':
      return { commands: ['brew install python3'] }
    default:
      return { commands: ['sudo apt-get update && sudo apt-get install -y python3 python3-venv python3-pip'] }
  }
}

function uvFix(family: OsFamily): Fix {
  switch (family) {
    case 'windows':
      return { commands: ['powershell -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"'] }
    default:
      return { commands: ['curl -LsSf https://astral.sh/uv/install.sh | sh'] }
  }
}

function esptoolFix(family: OsFamily, pythonPrefix: string[]): Fix {
  const python = pythonPrefix.length > 0 ? pythonPrefix.join(' ') : family === 'windows' ? 'python' : 'python3'
  return {
    commands: [`${python} -m pip install -U esptool`],
    note: '推荐直接执行 /esp32s3-setup 一键补齐（esptool 装入插件私有 python/.venv，不污染全局环境）；手动安装也可用 `uv tool install esptool`。',
  }
}

function frameworkFix(family: OsFamily, pythonPrefix: string[]): Fix {
  const python = pythonPrefix.length > 0 ? pythonPrefix.join(' ') : family === 'windows' ? 'python' : 'python3'
  return {
    commands: [`${python} -m pip install -U platformio`],
    alternative: family === 'windows'
      ? ['git clone -b v5.3 --recursive https://github.com/espressif/esp-idf.git', 'cd esp-idf && install.bat esp32s3']
      : ['git clone -b v5.3 --recursive https://github.com/espressif/esp-idf.git', 'cd esp-idf && ./install.sh esp32s3'],
    note: '推荐直接执行 /esp32s3-setup 一键补齐（PlatformIO 装入插件私有 python/.venv）；PlatformIO 与 ESP-IDF 任选其一，alternative 为 ESP-IDF 手动命令。',
  }
}

function mirrorFix(id: string, family: OsFamily): Fix {
  const win = family === 'windows'
  switch (id) {
    case 'pypi':
      return {
        commands: [win
          ? '$env:PIP_INDEX_URL="https://pypi.tuna.tsinghua.edu.cn/simple"'
          : 'export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple'],
        note: '示例为清华镜像；可换成任意可信 PyPI 镜像。',
      }
    case 'npm':
      return {
        commands: [win
          ? '$env:npm_config_registry="https://registry.npmmirror.com"'
          : 'export npm_config_registry=https://registry.npmmirror.com'],
        note: '示例为 npmmirror；只设置当前会话环境变量，不写 npm 全局配置。',
      }
    case 'espressif':
      return {
        commands: [win
          ? '$env:ESP_IDF_GITHUB_ASSETS="dl.espressif.com/github_assets"'
          : 'export ESP_IDF_GITHUB_ASSETS=dl.espressif.com/github_assets'],
        note: 'ESP-IDF/乐鑫官方下载镜像开关（dl.espressif.com）。',
      }
    default:
      return { commands: [] }
  }
}

// ---------------------------------------------------------------------------
// Environment checks
// ---------------------------------------------------------------------------

interface FoundCli {
  prefix: string[]
  version: string
}

/**
 * Try candidate command lines in order and return the first that succeeds.
 * @param candidates - argv candidates (each a constant command line).
 * @returns the matched argv prefix and first output line, or null.
 */
function findCli(candidates: string[][]): FoundCli | null {
  for (const argv of candidates) {
    const result = probe(argv)
    if (result.ok) return { prefix: argv.slice(0, argv.length - 1), version: firstLine(result.output) }
  }
  return null
}

/**
 * Human-readable probe hit including its bundled/global origin label.
 * @param found - matched CLI from `findCli`.
 * @returns `via ... (bundled: 插件私有 .venv)` or `via ... (global)`.
 */
function viaDetail(found: FoundCli): string {
  const origin = originOf(found.prefix[0] ?? '')
  return `via \`${found.prefix.join(' ')}\` (${origin === 'bundled' ? 'bundled: 插件私有 .venv' : 'global'})`
}

/**
 * Run the bundled read-only Python sidecar for Python-side facts.
 * @param pythonPrefix - argv prefix of the discovered Python interpreter.
 * @returns a check row; `error` only when the sidecar itself misbehaves.
 */
function runPythonSidecar(pythonPrefix: string[]): CheckResult {
  const id = 'python-sidecar'
  const label = 'Python sidecar (read-only introspection)'
  if (pythonPrefix.length === 0) {
    return { id, label, status: 'missing', detail: 'skipped: no Python interpreter found' }
  }
  const sidecarPath = fileURLToPath(new URL('../../sidecar/doctor.py', import.meta.url))
  const result = probe([...pythonPrefix, sidecarPath])
  if (!result.ok) {
    return { id, label, status: 'error', detail: `sidecar failed: ${firstLine(result.output)}` }
  }
  try {
    const report = JSON.parse(firstLine(result.output)) as Record<string, unknown>
    return { id, label, status: 'ok', version: typeof report.pythonVersion === 'string' ? report.pythonVersion : undefined, detail: `sidecar: ${JSON.stringify(report)}` }
  } catch (error) {
    return { id, label, status: 'error', detail: `sidecar returned non-JSON output: ${String(error)}` }
  }
}

/**
 * Collect the incremental toolchain checks for the current machine.
 * @param family - current OS family (fix commands are generated for it only).
 * @returns python/uv/esptool/framework/sidecar check rows.
 */
function collectEnvironmentChecks(family: OsFamily): CheckResult[] {
  const checks: CheckResult[] = []
  // The plugin-private python/.venv (created by /esp32s3-setup) always wins
  // over the global PATH; every hit is labeled bundled/global in the report.
  const bundledPython = venvExecutable('python')
  const pythonCandidates = [
    ...(existsSync(bundledPython) ? [[bundledPython, '--version']] : []),
    ...(family === 'windows'
      ? [['python', '--version'], ['py', '-3', '--version']]
      : [['python3', '--version'], ['python', '--version']]),
  ]
  const python = findCli(pythonCandidates)
  const pythonPrefix = python ? python.prefix : []
  checks.push(python
    ? { id: 'python', label: 'Python interpreter', status: 'ok', version: python.version, detail: viaDetail(python) }
    : { id: 'python', label: 'Python interpreter', status: 'missing', detail: 'no python/python3/py launcher found', fix: pythonFix(family) })

  // Same lookup as env-setup (venv > PATH > ~/.local/bin) so the doctor never
  // reports "uv missing" while the setup toolchain can already use it.
  const uvCommand = resolveTool('uv', { env: process.env })?.command ?? 'uv'
  const uv = findCli([[uvCommand, '--version']])
  checks.push(uv
    ? { id: 'uv', label: 'uv package/tool manager', status: 'ok', version: uv.version, detail: `via \`${uv.prefix.join(' ')}\`` }
    : { id: 'uv', label: 'uv package/tool manager', status: 'missing', detail: 'uv not found on PATH', fix: uvFix(family) })

  const bundledEsptool = venvExecutable('esptool')
  const esptool = findCli([
    ...(existsSync(bundledEsptool) ? [[bundledEsptool, 'version']] : []),
    ['esptool', 'version'],
    ['esptool', '--version'],
    ['esptool.py', 'version'],
    [...pythonPrefix, '-m', 'esptool', 'version'],
  ].filter(argv => argv.length > 1))
  checks.push(esptool
    ? { id: 'esptool', label: 'esptool (flash/write tool)', status: 'ok', version: esptool.version, detail: viaDetail(esptool) }
    : { id: 'esptool', label: 'esptool (flash/write tool)', status: 'missing', detail: 'esptool not found (private .venv or PATH)', fix: esptoolFix(family, pythonPrefix) })

  const bundledPio = venvExecutable('pio')
  const pio = findCli([
    ...(existsSync(bundledPio) ? [[bundledPio, '--version']] : []),
    ['pio', '--version'],
    ['platformio', '--version'],
    [...pythonPrefix, '-m', 'platformio', '--version'],
  ].filter(argv => argv.length > 1))
  const idfPath = process.env.IDF_PATH
  const idf = findCli([['idf.py', '--version']])
  const frameworkOk = pio !== null || idf !== null || (idfPath !== undefined && idfPath.length > 0)
  checks.push(frameworkOk
    ? {
        id: 'framework',
        label: 'PlatformIO CLI or ESP-IDF',
        status: 'ok',
        version: pio?.version ?? idf?.version,
        detail: pio
          ? `PlatformIO ${viaDetail(pio)}`
          : idf
            ? `ESP-IDF via \`idf.py\`: ${idf.version}`
            : `ESP-IDF via IDF_PATH=${idfPath}`,
      }
    : {
        id: 'framework',
        label: 'PlatformIO CLI or ESP-IDF',
        status: 'missing',
        detail: 'neither PlatformIO CLI (pio/platformio) nor ESP-IDF (idf.py / IDF_PATH) found',
        fix: frameworkFix(family, pythonPrefix),
      })

  checks.push(runPythonSidecar(pythonPrefix))
  return checks
}

// ---------------------------------------------------------------------------
// Mirror checks
// ---------------------------------------------------------------------------

/**
 * Check one package/download mirror with a hard timeout.
 * @param id - mirror identifier.
 * @param label - human label.
 * @param url - probe URL.
 * @param family - current OS family for fix commands.
 * @returns the mirror row; HTTP < 500 counts as reachable.
 */
async function probeMirror(id: string, label: string, url: string, family: OsFamily): Promise<MirrorResult> {
  const started = Date.now()
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    if (response.status < 500) {
      return { id, label, url, status: 'reachable', latencyMs, detail: `HTTP ${response.status}` }
    }
    return {
      id,
      label,
      url,
      status: 'unreachable',
      latencyMs,
      detail: `HTTP ${response.status}`,
      fix: mirrorFix(id, family),
    }
  } catch (error) {
    return {
      id,
      label,
      url,
      status: 'unreachable',
      latencyMs: Date.now() - started,
      detail: String(error),
      fix: mirrorFix(id, family),
    }
  }
}

// ---------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------

export interface RunOptions {
  /** Base evidence from the live adapter; omit for a standalone run. */
  baseEvidence?: BaseEvidence[]
}

/**
 * Run the full read-only environment doctor.
 * @param options - optional live base evidence from the DSH adapter.
 * @returns the structured report shared by the tool and the command.
 */
export async function runEnvDoctor(options: RunOptions = {}): Promise<DoctorReport> {
  const family = currentOsFamily()
  const evidence: BaseEvidence[] = options.baseEvidence ?? [
    { source: 'runtime-tools', positive: null, detail: 'runtime tool registry not probed (no live DSH context)' },
    ...collectStandaloneBaseEvidence(),
  ]
  const base = buildBaseReport(evidence)
  const environment = collectEnvironmentChecks(family)
  const npmRegistry = process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY
  const mirrors = await Promise.all([
    probeMirror('pypi', 'PyPI', process.env.PIP_INDEX_URL ?? 'https://pypi.org/simple/', family),
    probeMirror('npm', 'npm registry', npmRegistry ?? 'https://registry.npmjs.org/', family),
    probeMirror('espressif', 'Espressif downloads', 'https://dl.espressif.com/', family),
  ])

  const requiredIds = new Set(['python', 'uv', 'esptool', 'framework'])
  const envOk = environment.filter(check => requiredIds.has(check.id)).every(check => check.status === 'ok')
  const mirrorsOk = mirrors.every(mirror => mirror.status === 'reachable')
  const overall: DoctorReport['overall'] = !base.detected
    ? 'blocked_missing_base'
    : envOk && mirrorsOk
      ? 'ready'
      : 'degraded'

  const actions: ActionItem[] = []
  if (base.status === 'missing_base') {
    actions.push({
      id: 'install-dsh-kicad',
      reason: 'dsh-kicad base not detected as activated',
      commands: base.guidance?.install ?? [DSH_KICAD_INSTALL, KICAD_INSTALL_COMMAND],
    })
  }
  for (const check of environment) {
    if (check.status === 'ok' || !check.fix) continue
    actions.push({ id: check.id, reason: check.detail, commands: check.fix.commands })
    if (check.fix.alternative) {
      actions.push({ id: `${check.id}-alternative`, reason: `${check.id}: alternative option`, commands: check.fix.alternative })
    }
  }
  for (const mirror of mirrors) {
    if (mirror.status === 'reachable' || !mirror.fix) continue
    actions.push({ id: `mirror-${mirror.id}`, reason: `${mirror.label} unreachable: ${mirror.detail ?? ''}`.trim(), commands: mirror.fix.commands })
  }

  return {
    schema: 'esp32s3-env-doctor/1',
    generatedAt: new Date().toISOString(),
    os: { platform: process.platform, arch: process.arch, family },
    overall,
    base,
    environment,
    mirrors,
    actions,
    notes: [
      'Read-only probe: this doctor never installs, edits, or deletes anything; review and run the fix commands yourself.',
      `Fix commands are generated for the current OS only (${family}).`,
      'All KiCad file reading/writing and ERC/DRC belong to the dsh-kicad base plugin (LuYanFCP/dsh-kicad); this plugin never reimplements them.',
    ],
  }
}

// ---------------------------------------------------------------------------
// Registration (ctx.effect owns the tool + command lifetimes)
// ---------------------------------------------------------------------------

/**
 * Register the `esp32s3_check_env` tool and the `/esp32s3-doctor` command,
 * both owned by one `ctx.effect` so unload cleans everything. The hardware
 * skill is registered separately by `plugins/skill-loader.ts` from SKILL.md.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the actual registrations.
 */

export function registerEnvDoctor(ctx: Context, adapter: DshAdapter): void {
  ctx.effect(() => {
    const disposables = [
      adapter.registerTool({
        name: 'esp32s3_check_env',
        description:
          'Check the local environment for ESP32-S3 development board work: whether the dsh-kicad base '
          + 'plugin is active, plus Python, uv, esptool, PlatformIO or ESP-IDF, and PyPI/npm/Espressif '
          + 'mirror connectivity. Returns a structured JSON report; every missing item carries ready-to-run '
          + 'fix commands for the current OS. Read-only: it never modifies the system.',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: async () => runEnvDoctor({ baseEvidence: adapter.probeBase() }),
      }),
      adapter.registerCommand({
        name: 'esp32s3-doctor',
        description: 'Run the ESP32-S3 environment doctor (dsh-kicad base, toolchain, mirrors) and show the JSON report',
        handler: async () => {
          const report = await runEnvDoctor({ baseEvidence: adapter.probeBase() })
          return { kind: 'success', text: JSON.stringify(report, null, 2) }
        },
      }),
    ]
    return () => {
      for (const dispose of disposables.reverse()) dispose()
    }
  })
}
