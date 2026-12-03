/**
 * Regression tests for Bug 4: esp32s3-board.json GPIO ledger consistency
 * (strapExceptions instead of the GPIO0 reserved/assignments contradiction,
 * dynamic assignments/free computation, and parameter validation).
 *
 * Run with: node --test tests/*.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { initWorkspace } from '../lib/plugins/init-workspace.js'

const FORBIDDEN_PERIPHERAL = new Set([0, 3, 19, 20, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 43, 44, 45, 46])

function withProject(options, verify) {
  const base = mkdtempSync(path.join(tmpdir(), 's3-init-'))
  const targetDir = path.join(base, 'proj')
  try {
    const result = initWorkspace({ targetDir, boardName: 't1', moduleVariant: 'N16R8', ...options })
    const meta = JSON.parse(readFileSync(path.join(targetDir, 'esp32s3-board.json'), 'utf8'))
    verify(result, meta)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

function assertLedgerConsistent(meta) {
  const ledger = meta.gpioLedger
  const assigned = ledger.assignments.map(entry => entry.gpio)
  const strap = ledger.strapExceptions.map(entry => entry.gpio)
  const free = ledger.free

  // No duplicates inside any single list.
  for (const list of [assigned, strap, free]) {
    assert.equal(new Set(list).size, list.length, `duplicates inside ledger list: ${list.join(', ')}`)
  }
  // free is disjoint from assignments and strapExceptions.
  for (const entry of free) {
    assert.ok(!assigned.includes(entry), `free must not contain assigned ${entry}`)
    assert.ok(!strap.includes(entry), `free must not contain strapException ${entry}`)
  }
  // strapExceptions AUTHORIZES its pin's assignment (GPIO0/BOOT may appear in
  // both lists) — every exception pin must carry exactly its allowed function.
  for (const entry of ledger.strapExceptions) {
    assert.ok(assigned.includes(entry.gpio), `${entry.gpio} exception must be assigned its allowed function`)
    assert.equal(entry.gpio, 'GPIO0')
  }

  // GPIO0 is documented via strapExceptions — never contradicted by `reserved`.
  assert.ok(!ledger.reserved.some(entry => entry.gpio === 'GPIO0'), 'GPIO0 must not sit in reserved')
  assert.ok(!free.includes('GPIO0'), 'GPIO0 must not sit in free')

  // The rules must describe the new allocation contract.
  assert.ok(ledger.rules.some(rule => rule.includes('free') && rule.includes('strapExceptions')))

  // free must never leak reserved/variant-blocked/ nonexistent pins.
  for (const entry of free) {
    const gpio = Number(entry.slice('GPIO'.length))
    assert.ok(!FORBIDDEN_PERIPHERAL.has(gpio), `free must not contain ${entry}`)
  }
}

test('Bug4 默认参数：台账无矛盾，默认分配 GPIO2/8/9 + WS2812B GPIO4', () => {
  withProject({}, (_result, meta) => {
    assertLedgerConsistent(meta)
    const assigned = meta.gpioLedger.assignments.map(entry => entry.gpio)
    assert.ok(assigned.includes('GPIO2'), 'default LED on GPIO2')
    assert.ok(assigned.includes('GPIO8'), 'default SDA on GPIO8')
    assert.ok(assigned.includes('GPIO9'), 'default SCL on GPIO9')
    assert.ok(assigned.includes('GPIO4'), 'default WS2812B on GPIO4')
  })
})

test('Bug4 自定义参数：ledGpio=1 / SDA=41 / SCL=42 / 无 WS2812B → 引脚逐项一致', () => {
  withProject({ ledGpio: 1, i2cSdaGpio: 41, i2cSclGpio: 42, includeWs2812b: false }, (_result, meta) => {
    assertLedgerConsistent(meta)
    const assigned = meta.gpioLedger.assignments.map(entry => entry.gpio)
    assert.ok(assigned.includes('GPIO1'), 'LED follows ledGpio=1')
    assert.ok(assigned.includes('GPIO41'), 'SDA follows i2cSdaGpio=41')
    assert.ok(assigned.includes('GPIO42'), 'SCL follows i2cSclGpio=42')
    assert.ok(!assigned.includes('GPIO4'), 'WS2812B omitted when includeWs2812b=false')
    assert.ok(!meta.gpioLedger.assignments.some(entry => entry.function.includes('WS2812B')))
    // Pins given to functions leave the free list; defaults return to it.
    for (const gpio of ['GPIO1', 'GPIO41', 'GPIO42']) assert.ok(!meta.gpioLedger.free.includes(gpio))
    for (const gpio of ['GPIO2', 'GPIO8', 'GPIO9', 'GPIO4']) assert.ok(meta.gpioLedger.free.includes(gpio))
  })
})

test('Bug4 参数校验：octal PSRAM 禁用脚 GPIO35 被拒绝且报错清晰', () => {
  assert.throws(
    () => initWorkspace({ targetDir: path.join(tmpdir(), 'never'), boardName: 't1', moduleVariant: 'N16R8', ledGpio: 35 }),
    /GPIO35.*unusable on N16R8/,
  )
})

test('Bug4 参数校验：USB GPIO19/20 被拒绝', () => {
  assert.throws(
    () => initWorkspace({ targetDir: path.join(tmpdir(), 'never'), boardName: 't1', moduleVariant: 'N16R8', i2cSdaGpio: 19 }),
    /GPIO19.*unusable/,
  )
})

test('Bug4 参数校验：引脚重复与越界均报错', () => {
  assert.throws(
    () => initWorkspace({ targetDir: path.join(tmpdir(), 'never'), boardName: 't1', moduleVariant: 'N16R8', ledGpio: 41, i2cSdaGpio: 41 }),
    /conflict/i,
  )
  assert.throws(
    () => initWorkspace({ targetDir: path.join(tmpdir(), 'never'), boardName: 't1', moduleVariant: 'N16R8', ledGpio: 49 }),
    /0\.\.48/,
  )
})

test('D1 design-checks：底座原生格式（rails + rule + source 对象 + 逐字 quote），无旧 asserts 字段', () => {
  withProject({}, (result, meta) => {
    const checksDoc = JSON.parse(readFileSync(path.join(result.targetDir, 'design-checks.json'), 'utf8'))
    const requirements = readFileSync(path.join(result.targetDir, 'design-requirements.md'), 'utf8')

    // Native dsh-kicad contract: rails + checks with rule + object source.
    assert.deepEqual(checksDoc.rails, { VBUS: 5, '3V3': 3.3 }, 'rails must declare VBUS/3V3')
    assert.ok(Array.isArray(checksDoc.checks) && checksDoc.checks.length > 0)
    const allowedRules = new Set(['max_voltage', 'voltage_range', 'voltage_difference', 'capacitance', 'resistance', 'same_net', 'led_current'])
    for (const check of checksDoc.checks) {
      assert.ok(allowedRules.has(check.rule), `${check.id}: rule ${check.rule} must be a base-native rule`)
      assert.equal(typeof check.source, 'object', `${check.id}: source must be an object, not a string`)
      assert.ok(check.source.file === 'design-requirements.md', `${check.id}: source.file must reference the requirements doc`)
      assert.ok(typeof check.source.quote === 'string' && check.source.quote.length > 20, `${check.id}: source.quote must be a verbatim quote`)
      assert.ok(requirements.includes(check.source.quote), `${check.id}: quote must appear verbatim in design-requirements.md`)
      assert.ok(!('asserts' in check) && !('metric' in check), `${check.id}: legacy asserts/metric format must be gone`)
    }
    // Checks the rule set cannot express must NOT live in design-checks.json.
    const ids = checksDoc.checks.map(check => check.id)
    for (const manualId of ['power-3v3-current-capability', 'module-decoupling', 'module-decoupling-placement', 'led-series-current']) {
      assert.ok(!ids.includes(manualId), `${manualId} must be moved to manualChecks, not design-checks.json`)
    }
  })
})

test('D1 manualChecks：规则体系无法表达的断言记录在 esp32s3-board.json', () => {
  withProject({}, (_result, meta) => {
    assert.ok(Array.isArray(meta.manualChecks) && meta.manualChecks.length >= 3, 'manualChecks must exist')
    const ids = meta.manualChecks.map(item => item.id)
    assert.ok(ids.includes('power-3v3-current-capability'))
    assert.ok(ids.includes('module-decoupling-placement'))
    assert.ok(ids.includes('led-series-current-sink'))
    for (const item of meta.manualChecks) {
      assert.ok(item.requirement && item.reason, `manualChecks item ${item.id} must state requirement + reason`)
    }
  })
})
