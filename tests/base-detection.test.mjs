/**
 * Regression tests for base detection (Bug 1 + Bug 2).
 *
 * Bug 1: `extractNames` used to collect every nested string in a tool listing,
 * so esp32s3_* tool DESCRIPTIONS containing "dsh-kicad" were matched by
 * /kicad/i and faked a positive base detection.
 * Bug 2: `buildBaseReport` allowed a single runtime-tools hit to override a
 * negative cordis-registry enumeration, and guidance could silently vanish.
 *
 * Run with: node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDshAdapter, extractNames } from '../lib/dsh.js'
import { buildBaseReport } from '../lib/plugins/env-doctor.js'

const INSTALL_COMMANDS = [
  'dsh plugin --profile web add github:LuYanFCP/dsh-kicad',
  '/kicad-install',
]

/** Minimal stand-in for the Cordis context consumed by the adapter probes. */
function fakeCtx({ tools, rows }) {
  return {
    tools: tools === undefined ? undefined : { definitions: () => tools },
    registry: rows.map(name => ({ name })),
  }
}

// ---------------------------------------------------------------------------
// The counter-example required by the review: own tools whose descriptions
// mention "dsh-kicad", with no kicad plugin row in the registry.
// ---------------------------------------------------------------------------

test('反例：esp32s3_* 描述含 dsh-kicad 且 registry 无 kicad → 必须 missing_base', () => {
  const mockTools = [
    { name: 'esp32s3_check_env', description: 'Check the local environment ... whether the dsh-kicad base plugin is active ...' },
    { name: 'esp32s3_query_whitelist', description: 'Query the offline curated parts whitelist ... dsh-kicad base ...' },
    { name: 'esp32s3_init_workspace', description: 'Scaffold a clean ESP32-S3 KiCad project ... assertions for the dsh-kicad base ...' },
    { name: 'esp32s3_verify_board', description: 'Verify an ESP32-S3 board project ... generic ERC/DRC does not cover ... dsh-kicad ...' },
  ]
  const ctx = fakeCtx({
    tools: mockTools,
    rows: ['dsh-esp32-s3', 'include:llm', 'include:session', 'include:agent'],
  })
  const evidence = createDshAdapter(ctx).probeBase()
  const base = buildBaseReport(evidence)

  assert.equal(base.status, 'missing_base')
  assert.equal(base.detected, false)
  assert.deepEqual(base.guidance?.install, INSTALL_COMMANDS)

  const runtime = evidence.find(row => row.source === 'runtime-tools')
  assert.equal(runtime.positive, false) // probed, but no external tool names
  assert.ok(!runtime.detail.includes('dsh-kicad'), 'detail must not echo description prose')
  assert.ok(!/Check the local|Scaffold a clean|Query the offline|Verify an/.test(runtime.detail),
    'detail must list tool names only, never descriptions')

  const registry = evidence.find(row => row.source === 'cordis-registry')
  assert.equal(registry.positive, false)
})

test('extractNames：仅取 name/id 顶层标识符，过滤长文本与 esp32s3_ 自有工具', () => {
  const names = extractNames([
    { name: 'esp32s3_check_env', description: 'mentions dsh-kicad in prose' },
    { name: 'kicad_erc', description: 'generic ERC from the base' },
    { id: 'kicad_drc' },
    { name: 'Not A Tool Name' }, // prose-like value → rejected by the identifier filter
    'kicad_render', // string[] listing shape tolerance
    'esp32s3_verify_board', // own tool → excluded
    'dsh-kicad base plugin description text', // prose → rejected
  ])
  assert.deepEqual([...new Set(names)].sort(), ['kicad_drc', 'kicad_erc', 'kicad_render'])
})

test('extractNames：Map 形态按 key 提取，嵌套描述长文本不泄漏', () => {
  const listing = new Map([
    ['esp32s3_check_env', { description: 'works with the dsh-kicad base' }],
    ['kicad_sch_edit', { description: 'schematic editing of the base' }],
  ])
  assert.deepEqual(extractNames(listing), ['kicad_sch_edit'])
})

// ---------------------------------------------------------------------------
// Bug 2: registry priority and contradiction handling.
// ---------------------------------------------------------------------------

test('矛盾态：runtime-tools 阳性但 registry 枚举无 kicad → 强制 missing_base 并注明原因', () => {
  const ctx = fakeCtx({
    tools: [{ name: 'kicad_sch_edit', description: 'external base tool' }],
    rows: ['dsh-esp32-s3', 'include:llm'],
  })
  const evidence = createDshAdapter(ctx).probeBase()
  const base = buildBaseReport(evidence)

  assert.equal(base.status, 'missing_base')
  assert.equal(base.detected, false)
  assert.deepEqual(base.guidance?.install, INSTALL_COMMANDS)
  assert.ok(base.evidence.some(row => row.detail.includes('矛盾')), 'conflicting rows must be annotated')
  assert.ok(base.guidance.note.includes('矛盾'), 'guidance note must explain the downgrade')
})

test('registry 阳性 + runtime-tools 阳性 → ready 且不带 guidance（正常路径不回归）', () => {
  const ctx = fakeCtx({
    tools: [{ name: 'kicad_sch_edit', description: 'external base tool' }],
    rows: ['LuYanFCP/dsh-kicad', 'dsh-esp32-s3'],
  })
  const evidence = createDshAdapter(ctx).probeBase()
  const base = buildBaseReport(evidence)

  assert.equal(base.status, 'ready')
  assert.equal(base.detected, true)
  assert.equal(base.guidance, undefined)
})

test('registry 阳性但 runtime-tools 未探测（null）→ 不构成矛盾，维持 ready', () => {
  const ctx = fakeCtx({ tools: undefined, rows: ['LuYanFCP/dsh-kicad'] })
  const evidence = createDshAdapter(ctx).probeBase()
  const base = buildBaseReport(evidence)

  assert.equal(base.status, 'ready')
  assert.equal(base.detected, true)
  assert.equal(base.guidance, undefined)
})

test('双阴性（registry 枚举无 kicad，runtime-tools 无外部工具）→ missing_base 且 guidance 完整', () => {
  const ctx = fakeCtx({
    tools: [{ name: 'esp32s3_check_env', description: 'mentions dsh-kicad' }],
    rows: ['include:llm', 'include:session'],
  })
  const evidence = createDshAdapter(ctx).probeBase()
  const base = buildBaseReport(evidence)

  assert.equal(base.status, 'missing_base')
  assert.equal(base.detected, false)
  assert.deepEqual(base.guidance?.install, INSTALL_COMMANDS)
  assert.equal(base.guidance.install.length, 2)
})

test('registry 尾部新装 bundle 行不得被截断（>200 行注册表回归）', () => {
  // Freshly installed bundles append their rows at the END of the registry;
  // the old name-count cutoff (>=200) hid them and faked missing_base.
  const rows = Array.from({ length: 250 }, (_, index) => `include:row-${index}`)
  rows.push('dsh-kicad/tools', 'dsh-kicad/bridge')
  const ctx = fakeCtx({ tools: undefined, rows })
  const evidence = createDshAdapter(ctx).probeBase()
  const registry = evidence.find(row => row.source === 'cordis-registry')

  assert.equal(registry.positive, true, 'tail rows must be visible to the registry probe')
  assert.ok(registry.detail.includes('dsh-kicad'), `detail should name the matched rows: ${registry.detail}`)
  assert.equal(buildBaseReport(evidence).status, 'ready')
})
