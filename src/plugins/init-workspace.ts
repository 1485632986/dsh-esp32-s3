/**
 * `esp32s3_init_workspace` — scaffold a clean ESP32-S3 KiCad project skeleton.
 *
 * Purely local and offline: it only creates new files under `targetDir` and
 * refuses to overwrite anything. KiCad file EDITING and ERC/DRC execution stay
 * with the `LuYanFCP/dsh-kicad` base plugin; this module writes the starting
 * skeleton once, plus `design-checks.json` (assertions handed to the base) and
 * `esp32s3-board.json` (module variant + GPIO ledger) for later steps.
 * @module dsh-esp32-s3/plugins/init-workspace
 */

import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DshAdapter } from '../dsh.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ModuleVariant = 'N8R2' | 'N16R8'

export interface InitOptions {
  targetDir: string
  boardName: string
  moduleVariant: ModuleVariant
  /** GPIO number for the status LED (default 2). */
  ledGpio?: number
  /** GPIO number for I2C SDA (default 8). */
  i2cSdaGpio?: number
  /** GPIO number for I2C SCL (default 9). */
  i2cSclGpio?: number
  /** Include the WS2812B data assignment on GPIO4 (default true). */
  includeWs2812b?: boolean
}

/** Resolved GPIO allocation written into the ledger. */
export interface GpioAllocation {
  ledGpio: number
  i2cSdaGpio: number
  i2cSclGpio: number
  includeWs2812b: boolean
}

export interface InitResult {
  targetDir: string
  boardName: string
  moduleVariant: ModuleVariant
  created: string[]
  designChecksFile: string
  boardMetaFile: string
  notes: string[]
}

const BOARD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

/** Highest GPIO number on ESP32-S3-WROOM-1. */
const MAX_GPIO = 48

/**
 * GPIOs peripherals may never use regardless of variant: GPIO0 (BOOT strap —
 * only its `strapExceptions` BOOT function is allowed), the other strapping
 * pins, native USB and UART0.
 */
const PERIPHERAL_FORBIDDEN = new Set([0, 3, 19, 20, 43, 44, 45, 46])

/**
 * GPIOs the module variant keeps for its internal buses (SPI Flash, octal
 * PSRAM) plus the always-forbidden peripheral pins.
 * @param moduleVariant - N8R2 or N16R8 (both use octal PSRAM).
 * @returns blocked GPIO numbers.
 */
function variantBlockedGpios(moduleVariant: ModuleVariant): Set<number> {
  const blocked = new Set<number>(PERIPHERAL_FORBIDDEN)
  for (let gpio = 22; gpio <= 25; gpio += 1) blocked.add(gpio) // GPIO22-25 do not exist on ESP32-S3
  for (let gpio = 26; gpio <= 32; gpio += 1) blocked.add(gpio) // SPI Flash bus
  if (moduleVariant === 'N8R2' || moduleVariant === 'N16R8') {
    for (let gpio = 33; gpio <= 37; gpio += 1) blocked.add(gpio) // octal PSRAM bus
  }
  return blocked
}

/**
 * Resolve and validate the GPIO allocation that drives the ledger.
 * @param moduleVariant - selected module variant.
 * @param options - optional user pin choices (defaults 2 / 8 / 9 / WS2812B on).
 * @returns the resolved allocation.
 * @throws with a clear message on out-of-range, reserved or duplicate pins.
 */
function resolveAllocation(moduleVariant: ModuleVariant, options: InitOptions): GpioAllocation {
  const allocation: GpioAllocation = {
    ledGpio: options.ledGpio ?? 2,
    i2cSdaGpio: options.i2cSdaGpio ?? 8,
    i2cSclGpio: options.i2cSclGpio ?? 9,
    includeWs2812b: options.includeWs2812b ?? true,
  }
  const entries: Array<[string, number]> = [
    ['ledGpio', allocation.ledGpio],
    ['i2cSdaGpio', allocation.i2cSdaGpio],
    ['i2cSclGpio', allocation.i2cSclGpio],
  ]
  if (allocation.includeWs2812b) entries.push(['includeWs2812b(GPIO4)', 4])

  const blocked = variantBlockedGpios(moduleVariant)
  for (const [name, gpio] of entries) {
    if (!Number.isInteger(gpio) || gpio < 0 || gpio > MAX_GPIO) {
      throw new Error(`invalid ${name} ${gpio}: expected an integer GPIO number in 0..${MAX_GPIO}`)
    }
    if (blocked.has(gpio)) {
      throw new Error(
        `invalid ${name} GPIO${gpio}: unusable on ${moduleVariant} — reserved for module/strap/USB/UART0 use `
        + '(GPIO0 仅限 strapExceptions 的 BOOT、GPIO3/45/46 strapping、GPIO19/20 USB、GPIO22-25 未引出、GPIO26-32 Flash、'
        + `GPIO33-37 octal PSRAM、GPIO43/44 UART0). Pick a pin in 0..${MAX_GPIO} outside those ranges.`,
      )
    }
  }
  const used = new Map<number, string>()
  for (const [name, gpio] of entries) {
    const clash = used.get(gpio)
    if (clash !== undefined) {
      throw new Error(`GPIO conflict: ${name} and ${clash} both use GPIO${gpio}; each function needs a distinct pin`)
    }
    used.set(gpio, name)
  }
  return allocation
}

// ---------------------------------------------------------------------------
// File contents
// ---------------------------------------------------------------------------

/**
 * JLC 2-layer default DFM rules as a KiCad 8 project file.
 *
 * Limits follow JLC 2-layer standard capability: 6mil track/space, 0.3mm
 * min hole, 0.45mm min via, 0.3mm copper-to-edge. KiCad fills the remaining
 * project defaults on first open.
 * @param boardName - validated board name (also the project filename).
 * @returns the `.kicad_pro` JSON text.
 */
function renderKicadPro(boardName: string): string {
  const project = {
    board: {
      design_settings: {
        defaults: {
          board_outline_line_width: 0.1,
          copper_line_width: 0.25,
          copper_text_size_h: 1.5,
          copper_text_size_v: 1.5,
          copper_text_thickness: 0.3,
          other_line_width: 0.15,
          silk_line_width: 0.15,
          silk_text_size_h: 1.0,
          silk_text_size_v: 1.0,
          silk_text_thickness: 0.15,
        },
        rules: {
          min_clearance: 0.1524,
          min_connection: 0.0,
          min_copper_edge_clearance: 0.3,
          min_hole_clearance: 0.25,
          min_hole_to_hole: 0.25,
          min_microvia_diameter: 0.2,
          min_microvia_drill: 0.1,
          min_resolved_spokes: 2,
          min_silk_clearance: 0.0,
          min_text_height: 0.8,
          min_text_thickness: 0.08,
          min_through_hole_diameter: 0.3,
          min_track_width: 0.1524,
          min_via_annular_width: 0.1,
          min_via_diameter: 0.45,
        },
        track_widths: [0.0, 0.25, 0.3, 0.5, 0.8, 1.0],
        via_dimensions: [
          { diameter: 0.0, drill: 0.0 },
          { diameter: 0.6, drill: 0.3 },
        ],
      },
    },
    meta: { filename: `${boardName}.kicad_pro`, version: 1 },
  }
  return `${JSON.stringify(project, null, 2)}\n`
}

/**
 * Minimal KiCad 8 root schematic skeleton.
 * @param boardName - board name embedded in the sheet.
 * @returns the `.kicad_sch` text.
 */
function renderKicadSch(boardName: string): string {
  return `(kicad_sch
  (version 20231120)
  (generator "eeschema")
  (generator_version "8.0")
  (uuid "${randomUUID()}")
  (paper "A4")
  (title_block
    (title "${boardName}")
    (comment 1 "Scaffolded by dsh-esp32-s3; schematic editing belongs to dsh-kicad")
  )
  (lib_symbols)
  (sheet_instances
    (path "/"
      (page "1")
    )
  )
)
`
}

/**
 * Minimal KiCad 8 two-layer board skeleton with the standard layer table.
 * @returns the `.kicad_pcb` text.
 */
function renderKicadPcb(): string {
  return `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (generator_version "8.0")
  (general
    (thickness 1.6)
  )
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (32 "B.Adhes" user "B.Adhesive")
    (33 "F.Adhes" user "F.Adhesive")
    (34 "B.Paste" user)
    (35 "F.Paste" user)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (40 "Dwgs.User" user "User.Drawings")
    (41 "Cmts.User" user "User.Comments")
    (42 "Eco1.User" user "User.Eco1")
    (43 "Eco2.User" user "User.Eco2")
    (44 "Edge.Cuts" user)
    (45 "Margin" user)
    (46 "B.CrtYd" user "B.Courtyard")
    (47 "F.CrtYd" user "F.Courtyard")
    (48 "B.Fab" user)
    (49 "F.Fab" user)
  )
  (setup
    (pad_to_mask_clearance 0)
  )
  (net 0 "")
)
`
}

/**
 * Verbatim requirement sentences shared by `design-requirements.md` and the
 * `design-checks.json` `source.quote` fields — the dsh-kicad base verifies each
 * quote appears word-for-word in the referenced file and states the checked
 * numbers, so both sides must stay byte-identical.
 */
const REQUIREMENTS = {
  enPullup: '复位使能：ESP32-S3 模组的 EN 引脚必须通过一只 10kΩ 精度 1% 的电阻上拉到 3V3 电源轨，确保上电后复位可靠释放、引脚不悬空。',
  enDelay: '延时电容：EN 引脚与 GND 之间必须连接 1uF 陶瓷电容，与 10kΩ 上拉电阻共同构成约 10ms 的 RC 复位延时，保证电源稳定后再释放复位。',
  ccPulldown: 'USB Type-C 配置通道：CC1 与 CC2 必须各自通过独立的 5.1kΩ 精度 1% 电阻下拉到 GND，两路不得共用或短接，以便主机正确识别 UFP 设备并输出 5V VBUS。',
  supply3v3: '供电连接：ESP32-S3 模组的 3V3 电源引脚必须与 AP2112K-3.3 稳压器的 VOUT 输出引脚直接相连、共享同一条 3V3 电源轨，中间不得经过开关、阻断二极管或磁珠等隔离器件。',
} as const

/**
 * Requirements the dsh-kicad rule set cannot express yet. They are recorded in
 * `esp32s3-board.json` `manualChecks` for `esp32s3_verify_board` follow-ups or
 * human review — never in `design-checks.json`, where a rule-less check would
 * crash the base or report a false result.
 */
const MANUAL_CHECKS: Array<Record<string, string>> = [
  {
    id: 'power-3v3-current-capability',
    requirement: '3.3V 稳压器额定输出 ≥ 500mA（ESP32-S3 Wi-Fi 发射峰值约 350mA + 外设，需留裕量）',
    reason: '稳压器额定电流是 datasheet 参数，dsh-kicad rule 体系无对应断言类型；用 esp32s3_query_whitelist 核对（AP2112K-3.3 = 600mA）或人工核对 datasheet。',
  },
  {
    id: 'module-decoupling-placement',
    requirement: '模组 3V3 引脚就近 100nF 去耦（放置距离 ≤ 3mm）',
    reason: '去耦电容放置距离属 PCB 布局约束，dsh-kicad rule 体系无 placement 断言类型；在 PCB 阶段人工复核（可配合 kicad_read_pcb 坐标核算）。',
  },
  {
    id: 'led-series-current-sink',
    requirement: 'LED 限流电流 1~5mA（默认 1kΩ：(3.3−1.8)/1k ≈ 1.5mA，远低于 0603 LED 20mA 额定）',
    reason: "低电平点亮（sink）拓扑的 LED 低侧是 IC 引脚，dsh-kicad led_current 规则假设 LED 两侧均可达电压 rail，无法自动验证 sink 拓扑；人工按 (3.3−Vf)/R 核算。",
  },
]

/**
 * Requirements document whose sentences are quoted verbatim by
 * `design-checks.json` (`source.file` + `source.quote`).
 * @param boardName - owning board name.
 * @returns the `design-requirements.md` text.
 */
function renderDesignRequirements(boardName: string): string {
  return `# ${boardName} 设计需求交底（design-requirements）

本文件由 \`dsh-esp32-s3/esp32s3_init_workspace\` 生成，是 \`design-checks.json\` 中每条断言
\`source.quote\` 的逐字出处（dsh-kicad 底座会校验引文与数值一致）。修改需求时请同步更新
两处，否则对应检查会转为 CANNOT VERIFY。

## 可自动校验（design-checks.json）

- ${REQUIREMENTS.enPullup}
- ${REQUIREMENTS.enDelay}
- ${REQUIREMENTS.ccPulldown}
- ${REQUIREMENTS.supply3v3}

## 需人工/工具核对（esp32s3-board.json manualChecks）

${MANUAL_CHECKS.map(item => `- **${item.id}**：${item.requirement}（${item.reason}）`).join('\n')}
`
}

interface BaseCheckSource {
  file: string
  quote: string
}

interface BaseCheck {
  id: string
  rule: string
  source: BaseCheckSource
  [field: string]: unknown
}

/**
 * Design assertions in the dsh-kicad base's NATIVE `design_checks.py` format:
 * `{ rails, checks }` with rule-based checks (`resistance` / `capacitance` /
 * `same_net`), an object `source` (`{ file, quote }`) whose quote is a verbatim
 * sentence from design-requirements.md, and explicit `rails`. Runs directly in
 * `kicad_check_design` without any mapping. Checks the rule set cannot express
 * live in `esp32s3-board.json` `manualChecks` instead.
 * @returns the `design-checks.json` object (native dsh-kicad format).
 */
function renderDesignChecks(): Record<string, unknown> {
  const source = (quote: string): BaseCheckSource => ({ file: 'design-requirements.md', quote })
  const checks: BaseCheck[] = [
    {
      id: 'en-pullup-resistor',
      rule: 'resistance',
      pin: 'U1:3',
      to: '3V3',
      value: '10k',
      tolerance: '1%',
      source: source(REQUIREMENTS.enPullup),
    },
    {
      id: 'en-delay-capacitor',
      rule: 'capacitance',
      pin: 'U1:3',
      to: 'GND',
      min: '1u',
      max: '1u',
      source: source(REQUIREMENTS.enDelay),
    },
    {
      id: 'usb-cc1-pulldown',
      rule: 'resistance',
      pin: 'J1:A5',
      to: 'GND',
      value: '5.1k',
      tolerance: '1%',
      source: source(REQUIREMENTS.ccPulldown),
    },
    {
      id: 'usb-cc2-pulldown',
      rule: 'resistance',
      pin: 'J1:B5',
      to: 'GND',
      value: '5.1k',
      tolerance: '1%',
      source: source(REQUIREMENTS.ccPulldown),
    },
    {
      id: 'module-3v3-supply',
      rule: 'same_net',
      pins: ['U1:2', 'U2:5'],
      source: source(REQUIREMENTS.supply3v3),
    },
  ]
  return {
    rails: { VBUS: 5, '3V3': 3.3 },
    checks,
  }
}

/**
 * Board metadata and GPIO ledger for later build steps.
 * @param boardName - board name.
 * @param moduleVariant - N8R2 or N16R8.
 * @param allocation - validated GPIO allocation.
 * @returns the `esp32s3-board.json` object.
 */
function renderBoardMeta(
  boardName: string,
  moduleVariant: ModuleVariant,
  allocation: GpioAllocation,
): Record<string, unknown> {
  const moduleInfo: Record<string, { flash: string; psram: string; mpn: string }> = {
    N8R2: { mpn: 'ESP32-S3-WROOM-1-N8R2', flash: '8MB', psram: '2MB octal' },
    N16R8: { mpn: 'ESP32-S3-WROOM-1-N16R8', flash: '16MB', psram: '8MB octal' },
  }
  const info = moduleInfo[moduleVariant]

  const assignments: Array<Record<string, string>> = [
    { gpio: `GPIO${allocation.ledGpio}`, function: '状态 LED', via: '1kΩ 限流', status: 'default' },
    { gpio: 'GPIO0', function: 'BOOT 轻触开关', via: '按下接地（下载模式下拉路径，满足 PIN-02）', status: 'strap-exception' },
    { gpio: 'EN', function: '复位/使能', via: '10kΩ 上拉 + 1uF 延时电容', status: 'default' },
  ]
  if (allocation.includeWs2812b) {
    assignments.push({ gpio: 'GPIO4', function: 'WS2812B 数据', via: '100Ω 串联阻尼（可选）', status: 'default' })
  }
  assignments.push(
    { gpio: `GPIO${allocation.i2cSdaGpio}`, function: 'I2C SDA', via: '4.7kΩ 上拉', status: 'default' },
    { gpio: `GPIO${allocation.i2cSclGpio}`, function: 'I2C SCL', via: '4.7kΩ 上拉', status: 'default' },
  )

  // free is COMPUTED from the pool minus assignments/strapExceptions/reserved
  // so the three lists can never contradict each other.
  const used = new Set<number>([0]) // GPIO0 lives in strapExceptions
  for (const entry of assignments) {
    const match = /^GPIO(\d+)$/.exec(entry.gpio)
    if (match) used.add(Number(match[1]))
  }
  const blocked = variantBlockedGpios(moduleVariant)
  const free: string[] = []
  for (let gpio = 0; gpio <= MAX_GPIO; gpio += 1) {
    if (used.has(gpio) || blocked.has(gpio)) continue
    free.push(`GPIO${gpio}`)
  }

  return {
    schema: 'esp32s3-board/1',
    boardName,
    createdAt: new Date().toISOString(),
    generatedBy: 'dsh-esp32-s3/esp32s3_init_workspace',
    module: {
      variant: moduleVariant,
      mpn: info.mpn,
      package: 'ESP32-S3-WROOM-1',
      flash: info.flash,
      psram: info.psram,
      psramType: 'octal',
    },
    gpioLedger: {
      reserved: [
        { gpio: 'GPIO22-GPIO25', reason: 'ESP32-S3 未引出该段引脚（不存在，不可分配）' },
        { gpio: 'GPIO26-GPIO32', reason: 'SPI Flash 总线（模组内部占用，不可用）' },
        { gpio: 'GPIO33-GPIO37', reason: 'Octal PSRAM 总线（N8R2/N16R8 占用，不可用）' },
        { gpio: 'GPIO3', reason: 'JTAG source strap' },
        { gpio: 'GPIO45', reason: 'VDD_SPI 电压 strap' },
        { gpio: 'GPIO46', reason: 'boot strap / ROM 日志' },
        { gpio: 'GPIO19/20', reason: 'USB D-/D+（原生 USB-JTAG/Serial）' },
        { gpio: 'GPIO43/44', reason: 'UART0 TX/RX（日志与下载）' },
      ],
      strapExceptions: [
        {
          gpio: 'GPIO0',
          allowedFunction: '下载/BOOT 专用（轻触开关按下接地）',
          reason: 'BOOT strap：拉低进下载模式，同时是 PIN-02 要求的下载模式下拉路径',
          rule: '仅允许上述 BOOT 用途；其他外设禁止占用，上电时不得被驱动为高电平以外的异常电平',
        },
      ],
      assignments,
      free,
      rules: [
        '新分配仅限 free 引脚或显式声明的 strapExceptions（如 GPIO0-BOOT），登记时从 free 移入 assignments。',
        'GPIO43/44 仅在外部 UART 调试器占用时冲突；USB 下载模式使用 GPIO19/20。',
        'strapping 引脚（GPIO0/3/45/46）外设不得在上电时驱动为相反电平；GPIO0 仅允许 strapExceptions 声明的 BOOT 用途。',
      ],
    },
    whitelist: 'assets/whitelist.json（dsh-esp32-s3 离线器件清单，用 esp32s3_query_whitelist 检索）',
    designChecks: 'design-checks.json（dsh-kicad 底座原生格式，kicad_check_design 直接执行；引文出处见 design-requirements.md）',
    manualChecks: MANUAL_CHECKS,
  }
}

/**
 * Scaffold README for the generated project.
 * @param boardName - board name.
 * @param moduleVariant - selected module variant.
 * @returns the README text.
 */
function renderReadme(boardName: string, moduleVariant: ModuleVariant): string {
  return `# ${boardName}

ESP32-S3 开发板工程骨架（scaffolded by \`dsh-esp32-s3/esp32s3_init_workspace\`，纯本地离线生成）。

- 模组：ESP32-S3-WROOM-1-${moduleVariant}
- EDA：KiCad 8+（\`${boardName}.kicad_pro\` / \`.kicad_sch\` / \`.kicad_pcb\`）
- 嘉立创双面板 DFM 默认规则已写入工程（6mil 线宽/线距、0.3mm 最小孔、0.3mm 铜到板边）
- \`design-checks.json\`：dsh-kicad 底座原生格式设计断言（EN RC、CC 下拉、3V3 供电），\`kicad_check_design\` 直接执行
- \`design-requirements.md\`：需求交底书（design-checks 引文出处；含人工核对项）
- \`esp32s3-board.json\`：模组型号与 GPIO 台账（reserved/assignments/free）及 manualChecks，后续步骤从这里读取

约束：KiCad 文件的编辑、ERC/DRC 执行属于 \`LuYanFCP/dsh-kicad\` 底座；本骨架只做一次性初始化。
`
}

// ---------------------------------------------------------------------------
// Pure scaffolding (standalone-testable; no DSH imports)
// ---------------------------------------------------------------------------

/**
 * Create the project skeleton under `targetDir`. Never overwrites and never
 * deletes: pre-existing conflicting files abort the whole run.
 * @param options - target directory (absolute), board name, module variant.
 * @returns the structured creation report.
 * @throws on invalid input or pre-existing conflicts.
 */
export function initWorkspace(options: InitOptions): InitResult {
  const { boardName, moduleVariant } = options
  if (!BOARD_NAME.test(boardName)) {
    throw new Error(`invalid boardName ${JSON.stringify(boardName)}: expected letters/digits/_/- , starting with a letter, max 32 chars`)
  }
  if (moduleVariant !== 'N8R2' && moduleVariant !== 'N16R8') {
    throw new Error(`invalid moduleVariant ${JSON.stringify(moduleVariant)}: expected "N8R2" or "N16R8"`)
  }
  const targetDir = path.resolve(options.targetDir)
  if (!path.isAbsolute(options.targetDir)) {
    throw new Error(`targetDir must be an absolute path (got ${JSON.stringify(options.targetDir)})`)
  }
  // Validate the GPIO allocation before touching the filesystem.
  const allocation = resolveAllocation(moduleVariant, options)

  const files: Array<[string, string]> = [
    [`${boardName}.kicad_pro`, renderKicadPro(boardName)],
    [`${boardName}.kicad_sch`, renderKicadSch(boardName)],
    [`${boardName}.kicad_pcb`, renderKicadPcb()],
    ['design-checks.json', `${JSON.stringify(renderDesignChecks(), null, 2)}\n`],
    ['design-requirements.md', renderDesignRequirements(boardName)],
    ['esp32s3-board.json', `${JSON.stringify(renderBoardMeta(boardName, moduleVariant, allocation), null, 2)}\n`],
    ['README.md', renderReadme(boardName, moduleVariant)],
  ]

  const conflicts = files.map(([name]) => path.join(targetDir, name)).filter(existsSync)
  if (conflicts.length > 0) {
    throw new Error(`refusing to overwrite existing files: ${conflicts.join(', ')}`)
  }
  mkdirSync(targetDir, { recursive: true })
  const created: string[] = []
  for (const [name, content] of files) {
    const filePath = path.join(targetDir, name)
    writeFileSync(filePath, content, 'utf8')
    created.push(filePath)
  }

  return {
    targetDir,
    boardName,
    moduleVariant,
    created,
    designChecksFile: path.join(targetDir, 'design-checks.json'),
    boardMetaFile: path.join(targetDir, 'esp32s3-board.json'),
    notes: [
      'Scaffold created offline; no files were deleted and nothing outside targetDir was touched.',
      'DFM：嘉立创双面板标准能力（6mil 线宽/线距、0.3mm 孔、0.45mm via、0.3mm 铜到板边）已写入 .kicad_pro。',
      'KiCad 文件为 KiCad 8 格式骨架，首次用 KiCad 8+ 打开后即可编辑；编辑与 ERC/DRC 归 dsh-kicad 底座。',
      'design-checks.json 为 dsh-kicad 底座原生格式（rails + rule + source.quote），kicad_check_design 可直接执行、无需映射；引文出处在 design-requirements.md。',
      '规则体系无法表达的断言（稳压器电流裕量、去耦放置距离、sink 拓扑 LED 电流）记录在 esp32s3-board.json 的 manualChecks，交 esp32s3_verify_board / 人工核对。',
    ],
  }
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register the `esp32s3_init_workspace` tool on the tools registry.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registration.
 */
export function registerInitWorkspace(ctx: Context, adapter: DshAdapter): void {
  ctx.effect(() => adapter.registerTool({
    name: 'esp32s3_init_workspace',
    description:
      'Scaffold a clean ESP32-S3 KiCad project in an absolute targetDir: <boardName>.kicad_pro/.kicad_sch/'
      + '.kicad_pcb with JLC 2-layer default DFM rules, design-checks.json (assertions for the dsh-kicad '
      + 'base: 3.3V regulator capability >=500mA, EN 10kΩ pull-up + 1uF delay capacitor, LED series '
      + 'current, USB-C CC 5.1kΩ, decoupling), and esp32s3-board.json (module variant + GPIO ledger with '
      + 'strapExceptions). Optional GPIO allocation params (ledGpio/i2cSdaGpio/i2cSclGpio/includeWs2812b, '
      + 'defaults 2/8/9/true) customize the ledger; reserved or variant-blocked pins are rejected with a '
      + 'clear validation error. Writes new files only: refuses to overwrite existing files and never '
      + 'deletes; fully offline.',
    parameters: {
      targetDir: {
        type: 'string',
        required: true,
        description: 'Absolute path of the project directory to create; must be empty of conflicting files.',
      },
      boardName: {
        type: 'string',
        required: true,
        description: 'Board name used for filenames and metadata: letters/digits/_/- , starting with a letter, max 32 chars.',
      },
      moduleVariant: {
        type: 'string',
        required: true,
        enum: ['N8R2', 'N16R8'],
        description: 'ESP32-S3-WROOM-1 variant: N8R2 (8MB flash + 2MB octal PSRAM) or N16R8 (16MB flash + 8MB octal PSRAM).',
      },
      ledGpio: {
        type: 'number',
        description: 'Optional GPIO number for the status LED (default 2). Must be a free pin for the selected variant.',
      },
      i2cSdaGpio: {
        type: 'number',
        description: 'Optional GPIO number for I2C SDA (default 8). Must be a free pin for the selected variant.',
      },
      i2cSclGpio: {
        type: 'number',
        description: 'Optional GPIO number for I2C SCL (default 9). Must be a free pin for the selected variant.',
      },
      includeWs2812b: {
        type: 'boolean',
        description: 'Include the WS2812B data assignment on GPIO4 (default true). Set false for minimal boards.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => initWorkspace({
      targetDir: String(args.targetDir),
      boardName: String(args.boardName),
      moduleVariant: String(args.moduleVariant) as ModuleVariant,
      ledGpio: args.ledGpio === undefined ? undefined : Number(args.ledGpio),
      i2cSdaGpio: args.i2cSdaGpio === undefined ? undefined : Number(args.i2cSdaGpio),
      i2cSclGpio: args.i2cSclGpio === undefined ? undefined : Number(args.i2cSclGpio),
      includeWs2812b: args.includeWs2812b === undefined ? undefined : Boolean(args.includeWs2812b),
    }),
  }))
}
