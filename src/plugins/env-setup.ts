/**
 * `esp32s3_setup_env` / `/esp32s3-setup` — one-shot environment preparation
 * (non-hanging edition).
 *
 * Hard rules enforced here:
 * - NO `spawnSync`: every subprocess is async `spawn` with `stdio:
 *   ['ignore','pipe','pipe']` (stdin closed so pip/uv can never block on
 *   interactive input), a streaming log ring (last 40 lines) and a HARD
 *   per-step timeout. On timeout the whole process tree is killed
 *   (Windows `taskkill /PID <pid> /T /F`, POSIX SIGTERM→SIGKILL) and the last
 *   30 log lines are returned — the tool never hangs.
 * - Unified child env: PYTHONIOENCODING/PYTHONUTF8/PYTHONUNBUFFERED +
 *   PIP_NO_INPUT/PIP_DISABLE_PIP_VERSION_CHECK/PIP_PROGRESS_BAR, and a
 *   plugin-local temp root (some machines block interpreters from writing
 *   under C:\Users\*).
 * - Python >= 3.13 never gets a bare `pip install platformio` (missing wheels
 *   trigger local source builds that look like a hang): the toolchain is
 *   built on uv (`uv venv --python 3.12`) or `py -3.12/-3.11`; when neither
 *   exists the platformio step returns `blocked_py_version` with exact fix
 *   instructions instead of running pip.
 * - pip fallbacks carry `--no-input --disable-pip-version-check
 *   --prefer-binary --timeout 20 --retries 2 --progress-bar off`, and the
 *   package index is chosen by a 3s HEAD latency probe (indexUrl overrides).
 * - Red lines: never in postinstall, never global Python, never flash/write
 *   hardware.
 * @module dsh-esp32-s3/plugins/env-setup
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { BaseEvidence, DshAdapter } from '../dsh.js'
import { buildBaseReport, runEnvDoctor, type CommandSpec, type DoctorReport } from './env-doctor.js'
import {
  findOnPath,
  pluginRoot,
  pythonDir,
  resolveTool,
  venvDir,
  venvExecutable,
} from './env-paths.js'

const DSH_KICAD_SPEC = 'github:LuYanFCP/dsh-kicad'
const MIRRORS = {
  default: 'https://pypi.org/simple/',
  tuna: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  aliyun: 'https://mirrors.aliyun.com/pypi/simple',
} as const
const LOG_RING_LINES = 40
const TIMEOUT_TAIL_LINES = 30
const DEFAULT_TIMEOUTS_MS = {
  light: 60_000,
  platformio: 180_000,
  dshKicad: 120_000,
  uvInstall: 120_000,
}

// ---------------------------------------------------------------------------
// Public types (structured JSON contract)
// ---------------------------------------------------------------------------

export type SetupComponent = 'core_venv' | 'platformio' | 'dsh_kicad'
export type StepId = 'a0_toolchain_select' | 'a1_core_venv' | 'a2_platformio' | 'b_dsh_kicad' | 'c_recheck'
export type StepStatus = 'ok' | 'skipped' | 'timeout' | 'failed' | 'blocked_py_version' | 'planned'

export interface SetupOptions {
  components?: SetupComponent[]
  dryRun?: boolean
  useCnMirror?: boolean
  /** Explicit package index; skips the latency probe. */
  indexUrl?: string
  /** Allow the non-interactive uv installer when no uv/3.12 toolchain exists. */
  autoInstallUv?: boolean
  /** Override the per-step hard timeouts (seconds). */
  stepTimeoutSec?: number
}

export interface RunResult {
  ok: boolean
  status: 'ok' | 'timeout' | 'failed'
  exitCode: number | null
  durationMs: number
  /** Streaming ring tail (last 40 lines). */
  logTail: string[]
  output: string
}

export interface SetupStepResult {
  id: StepId
  title: string
  status: StepStatus
  durationMs: number
  /** Exact argv this step ran (or would run on dryRun). */
  commands: string[]
  detail: string
  /** Last log lines; on timeout the last 30 lines as captured before the kill. */
  logTail: string[]
}

export interface SetupReport {
  schema: 'esp32s3-env-setup/2'
  dryRun: boolean
  components: SetupComponent[]
  /** The package index chosen by the latency probe (or the explicit override). */
  indexUrl: string
  mirrorProbes: Record<string, number | null>
  steps: SetupStepResult[]
  recheck?: DoctorReport
  notes: string[]
}

/** Injectable process surface (production spawns; tests substitute fakes). */
export interface SetupRuntime {
  env: NodeJS.ProcessEnv
  run(command: string[], options?: { shell?: boolean; timeoutMs?: number; cwd?: string }): Promise<RunResult>
  /** HEAD latency probe in ms, or null when unreachable. */
  probeUrl(url: string): Promise<number | null>
  probeBaseEvidence(): BaseEvidence[]
  recheck(): Promise<DoctorReport>
}

const ALL_COMPONENTS: SetupComponent[] = ['core_venv', 'platformio', 'dsh_kicad']

// ---------------------------------------------------------------------------
// Async subprocess runner with hard timeout + process-tree kill
// ---------------------------------------------------------------------------

function killProcessTree(child: ChildProcess): void {
  const { pid } = child
  if (pid === undefined) return
  if (process.platform === 'win32') {
    // Kill the whole tree; child.kill() alone can leave grandchildren alive.
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } else {
    child.kill('SIGTERM')
    const grace = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 3000)
    grace.unref?.()
  }
}

/**
 * Run one command asynchronously with a streaming log ring and a hard
 * timeout. Never hangs: on timeout the process tree is killed and the result
 * carries the log tail captured before the kill.
 * @param command - argv (or a shell command line when `shell` is set).
 * @param options - timeout, env, cwd, shell.
 * @returns the structured run result.
 */
export function runProcess(
  command: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; cwd?: string; shell?: boolean },
): Promise<RunResult> {
  return new Promise(resolve => {
    const started = Date.now()
    const lines: string[] = []
    const pushChunk = (chunk: Buffer | string): void => {
      for (const raw of chunk.toString().split(/\r?\n/)) {
        if (raw.trim().length === 0) continue
        lines.push(raw)
        if (lines.length > LOG_RING_LINES) lines.shift()
      }
    }
    const child = options.shell
      ? spawn(command.join(' '), {
          shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: options.env,
          cwd: options.cwd, windowsHide: true,
        })
      : spawn(command[0], command.slice(1), {
          shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: options.env,
          cwd: options.cwd, windowsHide: true,
        })

    let settled = false
    let timedOut = false
    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: !timedOut && exitCode === 0,
        status: timedOut ? 'timeout' : exitCode === 0 ? 'ok' : 'failed',
        exitCode,
        durationMs: Date.now() - started,
        logTail: [...lines],
        output: lines.join('\n'),
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, options.timeoutMs)
    // Absolute backstop: resolve even if the OS never reports the kill.
    const backstop = setTimeout(() => finish(null), options.timeoutMs + 10_000)
    backstop.unref?.()

    child.stdout?.on('data', pushChunk)
    child.stderr?.on('data', pushChunk)
    child.on('error', error => {
      pushChunk(String(error))
      finish(null)
    })
    child.on('close', code => finish(code))
  })
}

/** Build the unified child environment (UTF-8 + non-interactive pip + local temp). */
export function buildChildEnv(): NodeJS.ProcessEnv {
  const tmpRoot = path.join(pluginRoot(), '.tmp')
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONUNBUFFERED: '1',
    PIP_NO_INPUT: '1',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_PROGRESS_BAR: 'off',
    TMPDIR: tmpRoot,
    TEMP: tmpRoot,
    TMP: tmpRoot,
    // PlatformIO must keep its core dir inside the plugin root: on machines
    // with user-profile folder protection `~/.platformio` cannot be created
    // (WinError 5) and pio crashes at exit even for `pio --version`.
    PLATFORMIO_CORE_DIR: path.join(pluginRoot(), '.platformio'),
    PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'No',
  }
}

function tailOf(result: RunResult): string[] {
  return result.status === 'timeout' ? result.logTail.slice(-TIMEOUT_TAIL_LINES) : result.logTail.slice(-LOG_RING_LINES)
}

// ---------------------------------------------------------------------------
// Mirror selection (3s HEAD probes; indexUrl overrides)
// ---------------------------------------------------------------------------

/** Measure HEAD latency of one index URL. */
async function probeUrlLatency(url: string, timeoutMs = 3000): Promise<number | null> {
  return new Promise(resolve => {
    const started = Date.now()
    const request = https.request(url, { method: 'HEAD', timeout: timeoutMs }, response => {
      response.resume()
      resolve(Date.now() - started)
    })
    request.on('timeout', () => {
      request.destroy()
      resolve(null)
    })
    request.on('error', () => resolve(null))
    request.end()
  })
}

/**
 * Pick the package index: explicit override, else the fastest reachable
 * mirror (CN mirrors only when `useCnMirror`).
 * @param runtime - injectable probe.
 * @param options - user options.
 * @returns the chosen index plus the measured latencies.
 */
async function selectIndex(
  runtime: SetupRuntime,
  options: SetupOptions,
): Promise<{ indexUrl: string; probes: Record<string, number | null> }> {
  if (options.indexUrl) return { indexUrl: options.indexUrl, probes: {} }
  const candidates = options.useCnMirror
    ? [MIRRORS.tuna, MIRRORS.aliyun]
    : [MIRRORS.default, MIRRORS.tuna, MIRRORS.aliyun]
  const probes: Record<string, number | null> = {}
  let best: { url: string; latency: number } | undefined
  for (const url of candidates) {
    const latency = await runtime.probeUrl(url)
    probes[url] = latency
    if (latency !== null && (best === undefined || latency < best.latency)) best = { url, latency }
  }
  return { indexUrl: best?.url ?? MIRRORS.default, probes }
}

// ---------------------------------------------------------------------------
// Toolchain selection (Step A0) — the Python >= 3.13 guard lives here
// ---------------------------------------------------------------------------

interface ToolchainChoice {
  strategy: 'uv' | 'py312' | 'host'
  uvCommand: string
  python312Command: string[] | null
  hostPython: string
  hostVersion: string
  hostSupportedForPio: boolean
  venvCreateCommand: string[]
  notes: string[]
}

function parseVersion(line: string): { major: number; minor: number } | null {
  const match = /Python\s+(\d+)\.(\d+)/.exec(line ?? '')
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null
}

/**
 * Select the interpreter/toolchain strategy without hanging or installing.
 * @param runtime - process surface.
 * @param options - user options (autoInstallUv).
 * @returns the resolved strategy and the commands to build the venv.
 */
async function selectToolchain(runtime: SetupRuntime, options: SetupOptions): Promise<ToolchainChoice> {
  const notes: string[] = []
  const lightMs = (options.stepTimeoutSec ?? DEFAULT_TIMEOUTS_MS.light / 1000) * 1000

  const uvFromPath = findOnPath('uv', { env: runtime.env })
  const home = runtime.env.USERPROFILE ?? runtime.env.HOME ?? os.homedir()
  const uvLocal = process.platform === 'win32'
    ? path.join(home, '.local', 'bin', 'uv.exe')
    : path.join(home, '.local', 'bin', 'uv')
  let uvCommand = uvFromPath ?? (existsSync(uvLocal) ? uvLocal : '')

  const hostPython = resolveTool('python', { env: runtime.env })?.command ?? 'python'
  const hostProbe = await runtime.run([hostPython, '--version'], { timeoutMs: lightMs })
  const hostVersion = hostProbe.logTail[0] ?? ''
  const hostParsed = parseVersion(hostVersion)

  // Windows: enumerate the py launcher's interpreters (py -0p).
  let python312Command: string[] | null = null
  if (process.platform === 'win32') {
    const pyProbe = await runtime.run(['py', '-0p'], { timeoutMs: lightMs })
    const lines = pyProbe.logTail.filter(line => /-V:3\.(11|12)/.test(line))
    const picked = lines.find(line => /-V:3\.12/.test(line)) ?? lines[0]
    if (picked) {
      const version = /-V:3\.(11|12)/.exec(picked)
      python312Command = ['py', `-3.${version?.[1] ?? '12'}`]
      notes.push(`检测到本机 Python 3.${version?.[1]}（py launcher）：${picked.trim()}`)
    }
  }

  if (uvCommand) {
    notes.push(`uv 可用：${uvCommand}，将用 uv venv --python 3.12 构建隔离工具链`)
    return {
      strategy: 'uv', uvCommand, python312Command, hostPython,
      hostVersion, hostSupportedForPio: true,
      venvCreateCommand: [uvCommand, 'venv', '--python', '3.12', venvDir()],
      notes,
    }
  }

  if (python312Command) {
    notes.push(`无 uv，但使用 py launcher 的 Python 3.11/3.12 创建隔离 .venv（platformio 安全）`)
    return {
      strategy: 'py312', uvCommand: '', python312Command, hostPython,
      hostVersion, hostSupportedForPio: true,
      venvCreateCommand: [...python312Command, '-m', 'venv', venvDir()],
      notes,
    }
  }

  // Host >= 3.13 without uv/3.12: optionally bootstrap uv non-interactively.
  const hostTooNew = (hostParsed?.major ?? 0) > 3 || ((hostParsed?.major ?? 0) === 3 && (hostParsed?.minor ?? 0) >= 13)
  if (hostTooNew && options.autoInstallUv === true) {
    notes.push('宿主 Python >= 3.13 且无 uv：按 autoInstallUv 非交互安装轻量 uv')
    const installer = process.platform === 'win32'
      ? ['powershell -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"']
      : ['curl -LsSf https://astral.sh/uv/install.sh | sh']
    const installed = await runtime.run(installer, { shell: true, timeoutMs: DEFAULT_TIMEOUTS_MS.uvInstall })
    notes.push(`uv 安装${installed.ok ? '成功' : '失败'}（${installed.durationMs}ms）`)
    uvCommand = findOnPath('uv', { env: runtime.env }) ?? (existsSync(uvLocal) ? uvLocal : '')
    if (uvCommand) {
      return {
        strategy: 'uv', uvCommand, python312Command, hostPython,
        hostVersion, hostSupportedForPio: true,
        venvCreateCommand: [uvCommand, 'venv', '--python', '3.12', venvDir()],
        notes,
      }
    }
    notes.push('uv 安装后仍未在 PATH/默认目录找到：需要重启会话刷新 PATH 后重跑')
  }

  if (hostTooNew) {
    notes.push(`宿主 Python ${hostVersion || '(未知)'} >= 3.13：禁止裸跑 pip install platformio（缺 wheel 会触发本地源码编译假死）`)
  }
  return {
    strategy: 'host', uvCommand: '', python312Command, hostPython,
    hostVersion, hostSupportedForPio: !hostTooNew,
    venvCreateCommand: [hostPython, '-m', 'venv', venvDir()],
    notes,
  }
}

// ---------------------------------------------------------------------------
// Command builders (pip carries the fast-fail flags of the hard rules)
// ---------------------------------------------------------------------------

function pipInstallCommand(python: string, indexUrl: string, packages: string[]): string[] {
  return [
    python, '-m', 'pip', 'install',
    '--no-input', '--disable-pip-version-check', '--prefer-binary',
    '--timeout', '20', '--retries', '2', '--progress-bar', 'off',
    '--index-url', indexUrl,
    ...packages,
  ]
}

function uvInstallCommand(uv: string, indexUrl: string, packages: string[]): string[] {
  return [uv, 'pip', 'install', '--python', venvExecutable('python'), '--index-url', indexUrl, ...packages]
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function normalizeComponents(components?: SetupComponent[]): SetupComponent[] {
  if (components === undefined) return [...ALL_COMPONENTS]
  const allowed = new Set<string>(ALL_COMPONENTS)
  for (const component of components) {
    if (!allowed.has(component)) {
      throw new Error(`invalid component ${JSON.stringify(component)}: expected one of ${ALL_COMPONENTS.join(' | ')}`)
    }
  }
  return [...new Set(components)]
}

function step(
  id: StepId,
  title: string,
  status: StepStatus,
  detail: string,
  commands: string[],
  logTail: string[],
  durationMs: number,
): SetupStepResult {
  return { id, title, status, durationMs, commands, detail, logTail }
}

/**
 * Run (or plan, with `dryRun`) the one-shot environment preparation.
 * @param options - components/dryRun/useCnMirror/indexUrl/autoInstallUv/stepTimeoutSec.
 * @param runtime - injectable process surface.
 * @returns the structured step-by-step report.
 */
export async function runSetup(options: SetupOptions, runtime: SetupRuntime): Promise<SetupReport> {
  const dryRun = options.dryRun === true
  const components = normalizeComponents(options.components)
  const timeoutScale = options.stepTimeoutSec
  const lightMs = (timeoutScale ?? DEFAULT_TIMEOUTS_MS.light / 1000) * 1000
  const pioMs = (timeoutScale ?? DEFAULT_TIMEOUTS_MS.platformio / 1000) * 1000
  const dshMs = (timeoutScale ?? DEFAULT_TIMEOUTS_MS.dshKicad / 1000) * 1000

  const notes: string[] = [
    '所有工具链仅安装进插件私有 python/.venv，绝不污染全局 Python 环境；不写 package.json postinstall。',
    '本流程不包含任何烧录或串口写入操作。',
    '每个子步骤带硬超时；超时会杀掉整个进程树并在 logTail 中保留卡住前的日志，绝不挂起。',
  ]
  const steps: SetupStepResult[] = []

  // Mirror selection: network HEAD probes only — safe on dryRun.
  const { indexUrl, probes } = await selectIndex(runtime, options)

  // ---- Step A0: toolchain selection (optionally bootstrap uv) ----
  const a0Start = Date.now()
  const choice = await selectToolchain(runtime, options)
  const a0Commands = [
    ...choice.notes.filter(note => note.startsWith('uv 安装')),
    `${choice.hostPython} --version`,
  ]
  steps.push(step(
    'a0_toolchain_select',
    'Step A0：解释器与工具选型（uv / py3.12 / 宿主）',
    dryRun ? 'planned' : 'ok',
    `${choice.notes.join('；') || '选型完成'} → 策略=${choice.strategy}，包源=${indexUrl}`,
    a0Commands,
    [choice.hostVersion].filter(Boolean),
    Date.now() - a0Start,
  ))

  // ---- Step A1: core venv (s3_checker + esptool) ----
  const a1Start = Date.now()
  const wantCore = components.includes('core_venv') || components.includes('platformio')
  const corePkgs = ['-e', pythonDir(), 'esptool>=4.7']
  const installCore = choice.strategy === 'uv'
    ? uvInstallCommand(choice.uvCommand, indexUrl, corePkgs)
    : pipInstallCommand(venvExecutable('python'), indexUrl, corePkgs)
  const venvExists = existsSync(venvExecutable('python'))
  // Reconcile the venv interpreter with the strategy: an existing >=3.13 venv
  // must be rebuilt on 3.12 before any toolchain install (hard rule 3).
  let venvVersionLine = ''
  if (venvExists) {
    const versionProbe = await runtime.run([venvExecutable('python'), '--version'], { timeoutMs: lightMs })
    venvVersionLine = versionProbe.logTail[0] ?? ''
  }
  const venvParsed = parseVersion(venvVersionLine)
  const venvTooNew = (venvParsed?.major ?? 0) > 3 || ((venvParsed?.major ?? 0) === 3 && (venvParsed?.minor ?? 0) >= 13)
  const needsRecreate = venvExists && choice.strategy !== 'host' && venvTooNew
  const createCommand = needsRecreate
    ? [...choice.venvCreateCommand.slice(0, -1), '--clear', choice.venvCreateCommand[choice.venvCreateCommand.length - 1]]
    : choice.venvCreateCommand
  const a1Commands = [...(!venvExists || needsRecreate ? [createCommand.join(' ')] : []), installCore.join(' ')]
  const recreateNote = needsRecreate
    ? `现有 .venv 解释器 ${venvVersionLine || '(未知)'} >= 3.13，按硬规则以 ${choice.strategy} 重建为 3.12 隔离环境`
    : venvExists ? `复用现有 .venv（${venvVersionLine || '版本未知'}）` : '新建私有 .venv'
  if (!wantCore) {
    steps.push(step('a1_core_venv', 'Step A1：私有 .venv + s3_checker + esptool', 'skipped', '未请求 core_venv/platformio 组件', [], [], Date.now() - a1Start))
  } else if (dryRun) {
    steps.push(step('a1_core_venv', 'Step A1：私有 .venv + s3_checker + esptool（轻量，秒级）', 'planned',
      `dryRun：${recreateNote}，随后安装 s3_checker(-e) 与 esptool（源=${indexUrl}）`,
      a1Commands, [], Date.now() - a1Start))
  } else {
    mkdirSync(path.join(pluginRoot(), '.tmp'), { recursive: true })
    let logTail: string[] = []
    let status: StepStatus = 'ok'
    let detail = recreateNote
    if (!venvExists || needsRecreate) {
      const created = await runtime.run(createCommand, { timeoutMs: lightMs })
      logTail = tailOf(created)
      if (!created.ok) {
        status = created.status === 'timeout' ? 'timeout' : 'failed'
        detail = `创建/重建私有 .venv 失败（${created.durationMs}ms）`
      }
    }
    if (status === 'ok') {
      const installed = await runtime.run(installCore, { timeoutMs: lightMs })
      logTail = tailOf(installed)
      status = installed.ok ? 'ok' : installed.status === 'timeout' ? 'timeout' : 'failed'
      detail += `；s3_checker + esptool 安装${installed.ok ? '完成' : '失败'}（${installed.durationMs}ms，源=${indexUrl}）`
    }
    steps.push(step('a1_core_venv', 'Step A1：私有 .venv + s3_checker + esptool（轻量，秒级）', status, detail, a1Commands, logTail, Date.now() - a1Start))
  }

  // ---- Step A2: platformio in an isolated <=3.12 venv ----
  const a2Start = Date.now()
  const pioPkgs = ['platformio>=6.1']
  const installPio = choice.strategy === 'uv'
    ? uvInstallCommand(choice.uvCommand, indexUrl, pioPkgs)
    : pipInstallCommand(venvExecutable('python'), indexUrl, pioPkgs)
  if (!components.includes('platformio')) {
    steps.push(step('a2_platformio', 'Step A2：PlatformIO（隔离 <=3.12 工具链）', 'skipped', '未请求 platformio 组件', [], [], Date.now() - a2Start))
  } else if (!choice.hostSupportedForPio && choice.strategy === 'host') {
    steps.push(step('a2_platformio', 'Step A2：PlatformIO（隔离 <=3.12 工具链）', 'blocked_py_version',
      `宿主 Python ${choice.hostVersion || '(未知)'} >= 3.13 且无 uv / py3.12，按硬规则禁止裸跑 pip install platformio（缺 wheel 会触发本地源码编译假死）。`
      + '修复指令：① 安装轻量 uv 后重跑（powershell -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"）或重跑时传 autoInstallUv:true；'
      + '② 或安装 Python 3.12（winget install -e --id Python.Python.3.12）后重跑。',
      [installPio.join(' ')], [], Date.now() - a2Start))
  } else if (dryRun) {
    steps.push(step('a2_platformio', 'Step A2：PlatformIO（隔离 <=3.12 工具链，硬超时 ' + pioMs / 1000 + 's）', 'planned',
      `dryRun：${choice.strategy === 'uv' ? 'uv pip' : 'venv pip'} 安装 platformio>=6.1（源=${indexUrl}）`,
      [installPio.join(' ')], [], Date.now() - a2Start))
  } else {
    const installed = await runtime.run(installPio, { timeoutMs: pioMs })
    steps.push(step('a2_platformio', 'Step A2：PlatformIO（隔离 <=3.12 工具链）',
      installed.ok ? 'ok' : installed.status === 'timeout' ? 'timeout' : 'failed',
      `platformio 安装${installed.ok ? '完成' : '失败'}（${installed.durationMs}ms，源=${indexUrl}）`,
      [installPio.join(' ')], tailOf(installed), Date.now() - a2Start))
  }

  // ---- Step B: dsh-kicad base (idempotent) ----
  const bStart = Date.now()
  const profile = process.env.DSH_PROFILE && process.env.DSH_PROFILE !== 'web' ? process.env.DSH_PROFILE : 'web'
  const bCommand = `dsh plugin --profile ${profile} add ${DSH_KICAD_SPEC}`
  const baseInstalled = buildBaseReport(runtime.probeBaseEvidence()).detected
  if (!components.includes('dsh_kicad')) {
    steps.push(step('b_dsh_kicad', 'Step B：dsh-kicad 底座（幂等）', 'skipped', '未请求 dsh_kicad 组件', [], [], Date.now() - bStart))
  } else if (baseInstalled) {
    steps.push(step('b_dsh_kicad', 'Step B：dsh-kicad 底座（幂等）', 'skipped', '底座已检测到安装（幂等跳过）', [bCommand], [], Date.now() - bStart))
  } else if (dryRun) {
    steps.push(step('b_dsh_kicad', `Step B：dsh-kicad 底座（硬超时 ${dshMs / 1000}s）`, 'planned',
      'dryRun：底座缺失时执行 dsh plugin 命令（Profile 自动探测）', [bCommand], [], Date.now() - bStart))
  } else if (!findOnPath('dsh', { env: runtime.env })) {
    steps.push(step('b_dsh_kicad', 'Step B：dsh-kicad 底座（幂等）', 'failed',
      '未找到 dsh CLI：请在 DSH 插件管理中安装 LuYanFCP/dsh-kicad，或由助手通过 plugin_manager install_bundle 安装（本机 github 直连被封时可改用 codeload 源码包）。',
      [bCommand], [], Date.now() - bStart))
  } else {
    const installed = await runtime.run([bCommand], { shell: true, timeoutMs: dshMs })
    steps.push(step('b_dsh_kicad', 'Step B：dsh-kicad 底座（幂等）',
      installed.ok ? 'ok' : installed.status === 'timeout' ? 'timeout' : 'failed',
      `底座安装${installed.ok ? '完成' : '失败'}（${installed.durationMs}ms）`,
      [bCommand], tailOf(installed), Date.now() - bStart))
  }

  // ---- Step C: recheck ----
  const cStart = Date.now()
  if (dryRun) {
    steps.push(step('c_recheck', 'Step C：复检汇总（esp32s3_check_env）', 'planned',
      'dryRun：真实执行时自动复检并输出最终状态', [], [], Date.now() - cStart))
    return { schema: 'esp32s3-env-setup/2', dryRun: true, components, indexUrl, mirrorProbes: probes, steps, notes }
  }
  const recheck = await runtime.recheck()
  const kicadCliMissing = findOnPath('kicad-cli', { env: runtime.env }) === undefined
  notes.push('env-doctor.ts / s3-sidecar.ts 均优先使用 <plugin_root>/python/.venv/Scripts（或 bin/）下的 esptool 与 pio（bundled），找不到才回退全局 PATH。')
  if (kicadCliMissing) {
    notes.push('kicad-cli 仍缺失：请执行 /kicad-install 完成 KiCad 安装，并重启/刷新插件会话后重试 Step 4。')
  }
  steps.push(step('c_recheck', 'Step C：复检汇总（esp32s3_check_env）', 'ok',
    `复检完成：overall=${recheck.overall}，base=${recheck.base.status}`, [], [], Date.now() - cStart))

  return { schema: 'esp32s3-env-setup/2', dryRun: false, components, indexUrl, mirrorProbes: probes, steps, recheck, notes }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function createNodeRuntime(adapter: DshAdapter): SetupRuntime {
  return {
    env: process.env,
    run: (command, options = {}) => runProcess(command, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUTS_MS.light,
      env: buildChildEnv(),
      cwd: options.cwd,
      shell: options.shell,
    }),
    probeUrl: url => probeUrlLatency(url),
    probeBaseEvidence: () => adapter.probeBase(),
    recheck: () => runEnvDoctor({ baseEvidence: adapter.probeBase() }),
  }
}

/** Compact human-readable summary for the slash command. */
export function renderReportText(report: SetupReport): string {
  const lines = [
    report.dryRun ? 'esp32s3 setup 计划（dryRun，未执行安装）：' : 'esp32s3 环境一键预备结果：',
    `包源（自动探测最快）：${report.indexUrl}`,
  ]
  for (const s of report.steps) {
    const icon = s.status === 'ok' ? '✅' : s.status === 'skipped' ? '⏭' : s.status === 'planned' ? '📋'
      : s.status === 'blocked_py_version' ? '🚫' : s.status === 'timeout' ? '⏱' : '❌'
    lines.push(`${icon} [${s.id}] ${s.status}（${s.durationMs}ms）— ${s.detail}`)
    if (s.logTail.length > 0 && s.status !== 'ok' && s.status !== 'skipped') {
      lines.push(`   日志尾：${s.logTail.slice(-5).join(' | ')}`)
    }
  }
  lines.push(...report.notes.map(note => `• ${note}`))
  return lines.join('\n')
}

/**
 * Register the `esp32s3_setup_env` tool and the `/esp32s3-setup` command.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registrations.
 */
export function registerEnvSetup(ctx: Context, adapter: DshAdapter): void {
  ctx.effect(() => {
    const runtime = createNodeRuntime(adapter)
    const parseOptions = (args: Record<string, unknown>): SetupOptions => ({
      components: args.components === undefined
        ? undefined
        : (Array.isArray(args.components) ? args.components.map(String) : [String(args.components)]) as SetupComponent[],
      dryRun: args.dryRun === undefined ? undefined : Boolean(args.dryRun),
      useCnMirror: args.useCnMirror === undefined ? undefined : Boolean(args.useCnMirror),
      indexUrl: args.indexUrl === undefined ? undefined : String(args.indexUrl),
      autoInstallUv: args.autoInstallUv === undefined ? undefined : Boolean(args.autoInstallUv),
      stepTimeoutSec: args.stepTimeoutSec === undefined ? undefined : Number(args.stepTimeoutSec),
    })
    const disposables = [
      adapter.registerTool({
        name: 'esp32s3_setup_env',
        description:
          'One-shot, NON-HANGING environment preparation for ESP32-S3 development. Steps: A0 toolchain '
          + 'selection (uv / py3.12; Python >= 3.13 never runs a bare pip install platformio — it returns '
          + 'blocked_py_version with fix instructions instead), A1 core venv (s3_checker + esptool, '
          + 'plugin-private python/.venv only), A2 platformio in an isolated <=3.12 toolchain, B idempotent '
          + 'dsh-kicad base install, C recheck via esp32s3_check_env. Every subprocess is async with stdin '
          + 'closed, a 40-line log ring, and a hard timeout (60s light / 180s platformio / 120s dsh-kicad) '
          + 'that kills the whole process tree and returns the last 30 log lines. The package index is '
          + 'chosen by a 3s latency probe (indexUrl overrides). dryRun:true prints the exact mirror and '
          + 'command sequence without touching disk. Never flashes or writes to hardware.',
        parameters: {
          components: {
            type: 'array',
            items: { type: 'string' },
            description: 'Steps to run (default all): core_venv | platformio | dsh_kicad.',
          },
          dryRun: { type: 'boolean', description: 'Plan only: show the chosen mirror and command sequence; no installs, no disk writes.' },
          useCnMirror: { type: 'boolean', description: 'Probe CN mirrors only (tuna/aliyun) for the index choice.' },
          indexUrl: { type: 'string', description: 'Explicit package index URL; skips the latency probe.' },
          autoInstallUv: { type: 'boolean', description: 'Allow the non-interactive uv installer when no uv/py3.12 exists (needed for platformio on Python >= 3.13).' },
          stepTimeoutSec: { type: 'number', description: 'Override the per-step hard timeouts (seconds).' },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: async (args) => runSetup(parseOptions(args), runtime),
      }),
      adapter.registerCommand({
        name: 'esp32s3-setup',
        description: '一键补齐 ESP32-S3 开发环境（非挂起版）：私有 .venv 内 esptool+PlatformIO、dsh-kicad 底座，分步回报耗时与日志尾巴。绝不烧录硬件。',
        handler: async () => {
          const report = await runSetup({}, runtime)
          return {
            kind: report.steps.some(s => s.status === 'failed' || s.status === 'timeout' || s.status === 'blocked_py_version') ? 'error' : 'success',
            text: renderReportText(report),
          }
        },
      } as CommandSpec),
    ]
    return () => {
      for (const dispose of disposables.reverse()) dispose()
    }
  })
}
