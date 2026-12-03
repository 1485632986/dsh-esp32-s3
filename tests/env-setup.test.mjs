/**
 * Regression tests for the non-hanging one-shot setup (env-setup.ts).
 *
 * Required coverage:
 * 1. a long-running child process is killed at the hard timeout and the
 *    result carries status "timeout" + logTail (the tool never hangs);
 * 2. Python >= 3.13 without uv intercepts the platformio step with
 *    "blocked_py_version" instead of running a hanging pip install;
 * 3. dryRun writes nothing to disk and reports the chosen mirror + the exact
 *    command sequence.
 *
 * Run with: node --test tests/*.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runProcess, runSetup } from '../lib/plugins/env-setup.js'
import { findOnPath, originOf, pythonDir, resolveTool, venvDir } from '../lib/plugins/env-paths.js'

const MISSING_BASE_EVIDENCE = [
  { source: 'runtime-tools', positive: false, detail: 'no external tool name matches /kicad/i' },
  { source: 'cordis-registry', positive: false, detail: 'no plugin row matches /kicad/i (registry listed 200 rows)' },
]

const TUNA = 'https://pypi.tuna.tsinghua.edu.cn/simple'

function fakeRunResult(overrides = {}) {
  return { ok: true, status: 'ok', exitCode: 0, durationMs: 5, logTail: [], output: '', ...overrides }
}

/**
 * Fake runtime with a command router. `onInstall` flags any install command.
 * @param router - maps the joined command line to a canned RunResult.
 */
function fakeRuntime(router) {
  const calls = []
  return {
    calls,
    // Hermetic: no uv on PATH and no uv in the (fake) home directory.
    env: { PATH: '', USERPROFILE: path.join(tmpdir(), 's3-no-such-user'), HOME: path.join(tmpdir(), 's3-no-such-user') },
    async run(command, options = {}) {
      const line = command.join(' ')
      calls.push({ line, options })
      return router(line) ?? fakeRunResult()
    },
    async probeUrl(url) {
      return url === TUNA ? 50 : url.includes('aliyun') ? 100 : 500
    },
    probeBaseEvidence: () => MISSING_BASE_EVIDENCE,
    async recheck() {
      return { overall: 'ready', base: { status: 'ready', detected: true } }
    },
  }
}

function snapshotDisk() {
  return JSON.stringify({
    pyTop: readdirSync(pythonDir()).sort(),
    venvTop: existsSync(venvDir()) ? readdirSync(venvDir()).sort() : null,
    tmpExists: existsSync(path.join(pythonDir(), '..', '.tmp')),
  })
}

// ---------------------------------------------------------------------------
// 1. Hard timeout: kill the tree, return timeout + logTail, never hang
// ---------------------------------------------------------------------------

test('硬超时：长时间不退出的子进程被杀掉，返回 timeout + logTail，绝不挂起', async () => {
  const started = Date.now()
  const result = await runProcess(
    [process.execPath, '-e', 'console.log("boot-marker"); setInterval(() => console.log("tick"), 300)'],
    { timeoutMs: 1500, env: { ...process.env } },
  )
  const elapsed = Date.now() - started

  assert.equal(result.status, 'timeout')
  assert.equal(result.ok, false)
  assert.ok(elapsed < 10_000, `hard timeout must fire fast, took ${elapsed}ms`)
  assert.ok(result.logTail.length > 0, 'logTail keeps output captured before the kill')
  assert.ok(result.logTail.some(line => line.includes('boot-marker')), `logTail should start with the boot marker: ${result.logTail.join(' | ')}`)
  assert.ok(result.durationMs >= 1500, 'timeout respects the configured budget')
})

test('正常退出的子进程：status ok 且日志环只保留末尾 40 行', async () => {
  const result = await runProcess(
    [process.execPath, '-e', 'for (let i = 0; i < 100; i += 1) console.log("line-" + i)'],
    { timeoutMs: 15_000, env: { ...process.env } },
  )
  assert.equal(result.status, 'ok')
  assert.ok(result.logTail.length <= 40, `ring must cap at 40 lines, got ${result.logTail.length}`)
  assert.ok(result.logTail[result.logTail.length - 1].includes('line-99'), 'ring keeps the TAIL')
})

// ---------------------------------------------------------------------------
// 2. Python >= 3.13 without uv: block platformio instead of hanging pip
// ---------------------------------------------------------------------------

test('blocked_py_version：Python 3.14 且无 uv 时拦截 platformio，不跑 pip 安装', async () => {
  const runtime = fakeRuntime(line => {
    if (line.includes('--version') && !line.includes('pip')) return fakeRunResult({ logTail: ['Python 3.14.0'] })
    if (line.startsWith('py -0p')) return fakeRunResult({ logTail: [' -V:3.14 * C:\\Python314\\python.exe'] })
    return undefined // installs count as ok
  })

  const report = await runSetup({ components: ['core_venv', 'platformio'] }, runtime)
  const a2 = report.steps.find(s => s.id === 'a2_platformio')
  const a1 = report.steps.find(s => s.id === 'a1_core_venv')

  assert.equal(a2.status, 'blocked_py_version')
  assert.ok(a2.detail.includes('禁止裸跑 pip install platformio') || a2.detail.includes('修复指令'), `detail must explain the fix: ${a2.detail}`)
  assert.ok(a2.durationMs < 5_000, 'the block must be instant, not a hang')
  // Core installation still proceeds — one component never blocks the other.
  assert.notEqual(a1.status, 'blocked_py_version')
  assert.ok(['ok', 'skipped', 'failed', 'timeout'].includes(a1.status))
  // THE critical assertion: no platformio install was ever spawned.
  const pioInstalls = runtime.calls.filter(call => call.line.includes('platformio>=6.1') && call.line.includes('install'))
  assert.equal(pioInstalls.length, 0, `platformio install must not run on 3.14 without uv: ${JSON.stringify(pioInstalls)}`)
})

test('blocked_py_version：autoInstallUv 失败后仍返回 blocked 而非硬跑 pip', async () => {
  const runtime = fakeRuntime(line => {
    if (line.includes('--version') && !line.includes('pip')) return fakeRunResult({ logTail: ['Python 3.14.0'] })
    if (line.startsWith('py -0p')) return fakeRunResult({ logTail: [' -V:3.14 * C:\\Python314\\python.exe'] })
    if (line.includes('install.ps1')) return fakeRunResult({ ok: false, status: 'failed', exitCode: 1, logTail: ['installer failed'] })
    return undefined
  })
  const report = await runSetup({ components: ['platformio'], autoInstallUv: true }, runtime)
  const a2 = report.steps.find(s => s.id === 'a2_platformio')
  assert.equal(a2.status, 'blocked_py_version')
  assert.equal(runtime.calls.filter(call => call.line.includes('platformio>=6.1') && call.line.includes('install')).length, 0)
})

// ---------------------------------------------------------------------------
// 3. dryRun: zero disk writes, chosen mirror + exact command sequence
// ---------------------------------------------------------------------------

test('dryRun：不落盘，输出最快镜像源与完整命令序列（含快速失败参数）', async () => {
  const before = snapshotDisk()
  const runtime = fakeRuntime(line => {
    if (line.includes('--version') && !line.includes('pip')) return fakeRunResult({ logTail: ['Python 3.12.8'] })
    if (line.startsWith('py -0p')) return fakeRunResult({ logTail: [' -V:3.12 * C:\\Python312\\python.exe'] })
    if (/\binstall\b/.test(line) || /\bvenv\b/.test(line)) {
      throw new Error(`dryRun must not execute installer commands: ${line}`)
    }
    return undefined
  })

  const report = await runSetup({ dryRun: true, components: ['core_venv', 'platformio', 'dsh_kicad'] }, runtime)

  assert.equal(report.dryRun, true)
  assert.equal(report.indexUrl, TUNA, 'fastest mirror (tuna, 50ms) must be selected')
  assert.deepEqual(report.mirrorProbes[TUNA], 50)
  assert.ok(report.steps.every(s => s.status === 'planned'), 'all steps planned on dryRun')

  const allCommands = report.steps.flatMap(s => s.commands).join('\n')
  assert.ok(allCommands.includes('--index-url') && allCommands.includes(TUNA), 'command sequence names the chosen index')
  for (const flag of ['--prefer-binary', '--timeout 20', '--retries 2', '--progress-bar off', '--no-input']) {
    assert.ok(allCommands.includes(flag), `pip fast-fail flag missing from plan: ${flag}`)
  }
  assert.ok(allCommands.includes('-e'), 'editable s3_checker install is planned')
  assert.ok(allCommands.includes('esptool>=4.7'))
  assert.ok(!/write_flash|erase_flash|-t upload/.test(allCommands), 'never plans flash writes')

  assert.equal(snapshotDisk(), before, 'dryRun must leave the disk untouched')
})

// ---------------------------------------------------------------------------
// Tool lookup priority (kept from the earlier suite)
// ---------------------------------------------------------------------------

test('resolveTool：插件私有 .venv 优先于全局 PATH（bundled/global 标注正确）', () => {
  const base = mkdtempSync(path.join(tmpdir(), 's3-paths-'))
  const venvBin = path.join(base, 'venv-bin')
  const globalBin = path.join(base, 'global-bin')
  mkdirSync(venvBin)
  mkdirSync(globalBin)
  const win = process.platform === 'win32'
  const ext = win ? '.exe' : ''
  writeFileSync(path.join(venvBin, `esptool${ext}`), '')
  writeFileSync(path.join(globalBin, `esptool${ext}`), '')
  const env = win ? { PATH: globalBin, PATHEXT: '.EXE;.CMD;.BAT;.COM' } : { PATH: globalBin }
  try {
    const hit = resolveTool('esptool', { venvBin, env })
    assert.equal(hit.origin, 'bundled')
    assert.ok(hit.command.startsWith(venvBin))
    assert.equal(originOf(hit.command, { venvBin }), 'bundled')
    rmSync(path.join(venvBin, `esptool${ext}`))
    const fallback = resolveTool('esptool', { venvBin, env })
    assert.equal(fallback.origin, 'global')
    assert.ok(fallback.command.startsWith(globalBin))
    rmSync(path.join(globalBin, `esptool${ext}`))
    assert.equal(resolveTool('esptool', { venvBin, env }), undefined)
    assert.equal(findOnPath('esptool', { env }), undefined)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
