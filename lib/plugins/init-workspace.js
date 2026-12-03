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
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
const BOARD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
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
function renderKicadPro(boardName) {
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
    };
    return `${JSON.stringify(project, null, 2)}\n`;
}
/**
 * Minimal KiCad 8 root schematic skeleton.
 * @param boardName - board name embedded in the sheet.
 * @returns the `.kicad_sch` text.
 */
function renderKicadSch(boardName) {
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
`;
}
/**
 * Minimal KiCad 8 two-layer board skeleton with the standard layer table.
 * @returns the `.kicad_pcb` text.
 */
function renderKicadPcb() {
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
`;
}
/**
 * Design assertions handed to the dsh-kicad base for verification.
 * @param boardName - owning board name.
 * @returns the `design-checks.json` object.
 */
function renderDesignChecks(boardName) {
    const checks = [
        {
            id: 'power-3v3-current-capability',
            category: 'power',
            severity: 'error',
            title: '3.3V 稳压器额定输出 >= 500mA（电流裕量下限）',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'regulator.rated_output_current_mA', op: '>=', value: 500 },
                { metric: 'regulator.rail', ref: '3V3', op: '==', value: '3V3' },
            ],
            appliesTo: { rail: '3V3', candidates: ['U2:AP2112K-3.3', 'U2:SY8089AAAC'] },
            params: { min_rated_mA: 500, estimated_load_mA: 350, load_note: 'ESP32-S3 TX 峰值约 350mA + 外设' },
            rationale: 'ESP32-S3 Wi-Fi 发射峰值约 350mA；AP2112K(600mA) 或 SY8089(2A) 均须满足额定 >=500mA 的能力下限并保留裕量。',
            source: 'ESP32-S3 Hardware Design Guidelines; AP2112K / SY8089 datasheet',
        },
        {
            id: 'en-pullup-resistor',
            category: 'reset',
            severity: 'error',
            title: 'EN 引脚上拉电阻 = 10kΩ 到 3V3',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'component.value', ref: 'R_EN', op: '==', value: '10k' },
                { metric: 'net.connects', ref: 'EN', op: 'includes', value: '3V3' },
            ],
            appliesTo: { net: 'EN', ref: 'R_EN' },
            params: { value: '10kΩ', tolerance: '1%', from: '3V3', to: 'EN' },
            rationale: 'EN 悬空会导致复位不稳定；10kΩ 上拉是 Espressif 参考设计值。',
            source: 'ESP32-S3 Hardware Design Guidelines',
        },
        {
            id: 'en-delay-capacitor',
            category: 'reset',
            severity: 'error',
            title: 'EN 延时电容 = 1uF 到 GND（RC≈10ms）',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'component.value', ref: 'C_EN', op: '==', value: '1uF' },
                { metric: 'net.connects', ref: 'EN', op: 'includes', value: 'GND' },
            ],
            appliesTo: { net: 'EN', ref: 'C_EN' },
            params: { value: '1uF', rc_ms: 10, resistor: 'R_EN=10kΩ' },
            rationale: 'RC 延时保证电源稳定后再释放复位；10kΩ×1uF≈10ms 为参考设计组合。',
            source: 'ESP32-S3 Hardware Design Guidelines',
        },
        {
            id: 'led-series-current',
            category: 'indicator',
            severity: 'warning',
            title: 'LED 限流电流 1~5mA（默认 1kΩ）',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'component.value', ref: 'R_LED', op: '>=', value: '330R' },
                { metric: 'led.forward_current_mA', op: '<=', value: 5 },
            ],
            appliesTo: { refs: ['R_LED', 'D_LED'] },
            params: { default_resistor: '1kΩ', vf_red: '1.8V', vf_green: '2.0V', supply: '3.3V', target_mA: 1.5 },
            rationale: '(3.3-1.8)/1k≈1.5mA，指示灯足够亮且远低于 0603 LED 20mA 额定；防止过流与 GPIO 过载。',
            source: 'ESP32-S3 datasheet (GPIO drive) ; LED datasheet',
        },
        {
            id: 'usb-cc-pulldowns',
            category: 'usb',
            severity: 'error',
            title: 'USB-C CC1/CC2 各 5.1kΩ 下拉',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'component.value', ref: 'R_CC1', op: '==', value: '5.1k' },
                { metric: 'component.value', ref: 'R_CC2', op: '==', value: '5.1k' },
            ],
            appliesTo: { nets: ['CC1', 'CC2'], connector: 'USB-C-16P' },
            params: { value: '5.1kΩ', tolerance: '1%', from: 'CC', to: 'GND' },
            rationale: 'UFP 识别必须 5.1kΩ 下拉，否则主机可能不给 VBUS。',
            source: 'USB Type-C spec; ESP32-S3 Hardware Design Guidelines',
        },
        {
            id: 'module-decoupling',
            category: 'power',
            severity: 'error',
            title: '模组 3V3 引脚就近 100nF 去耦',
            executor: 'dsh-kicad',
            asserts: [
                { metric: 'component.value', ref: 'C_DEC', op: '==', value: '100nF' },
                { metric: 'placement.distance_mm', ref: 'C_DEC', op: '<=', value: 3 },
            ],
            appliesTo: { ref: 'C_DEC', near: 'U1:3V3' },
            params: { value: '100nF', package: '0603', max_distance_mm: 3 },
            rationale: '射频模组供电去耦必须紧贴引脚，否则发射电流阶跃会引起复位/掉网。',
            source: 'ESP32-S3 Hardware Design Guidelines',
        },
    ];
    return {
        schema: 'dsh-kicad-design-checks/0.1',
        board: boardName,
        generatedBy: 'dsh-esp32-s3/esp32s3_init_workspace',
        executor: 'dsh-kicad',
        note: '自描述断言格式：由 dsh-kicad 底座执行校验；若底座 schema 不同，按底座格式映射 metric/ref/op/value 字段。',
        checks,
    };
}
/**
 * Board metadata and GPIO ledger for later build steps.
 * @param boardName - board name.
 * @param moduleVariant - N8R2 or N16R8.
 * @returns the `esp32s3-board.json` object.
 */
function renderBoardMeta(boardName, moduleVariant) {
    const moduleInfo = {
        N8R2: { mpn: 'ESP32-S3-WROOM-1-N8R2', flash: '8MB', psram: '2MB octal' },
        N16R8: { mpn: 'ESP32-S3-WROOM-1-N16R8', flash: '16MB', psram: '8MB octal' },
    };
    const info = moduleInfo[moduleVariant];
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
                { gpio: 'GPIO26-GPIO32', reason: 'SPI Flash 总线（模组内部占用，不可用）' },
                { gpio: 'GPIO33-GPIO37', reason: 'Octal PSRAM 总线（N8R2/N16R8 占用，不可用）' },
                { gpio: 'GPIO0', reason: 'BOOT strap（拉低进下载模式）' },
                { gpio: 'GPIO3', reason: 'JTAG source strap' },
                { gpio: 'GPIO45', reason: 'VDD_SPI 电压 strap' },
                { gpio: 'GPIO46', reason: 'boot strap / ROM 日志' },
                { gpio: 'GPIO19/20', reason: 'USB D-/D+（原生 USB-JTAG/Serial）' },
                { gpio: 'GPIO43/44', reason: 'UART0 TX/RX（日志与下载）' },
            ],
            assignments: [
                { gpio: 'GPIO2', function: '状态 LED', via: '1kΩ 限流', status: 'default' },
                { gpio: 'GPIO0', function: 'BOOT 轻触开关', via: '按下接地', status: 'default' },
                { gpio: 'EN', function: '复位/使能', via: '10kΩ 上拉 + 1uF 延时电容', status: 'default' },
                { gpio: 'GPIO4', function: 'WS2812B 数据', via: '100Ω 串联阻尼（可选）', status: 'default' },
                { gpio: 'GPIO8', function: 'I2C SDA', via: '4.7kΩ 上拉', status: 'default' },
                { gpio: 'GPIO9', function: 'I2C SCL', via: '4.7kΩ 上拉', status: 'default' },
            ],
            free: [
                'GPIO1', 'GPIO5', 'GPIO6', 'GPIO7', 'GPIO10', 'GPIO11', 'GPIO12', 'GPIO13',
                'GPIO14', 'GPIO15', 'GPIO16', 'GPIO17', 'GPIO18', 'GPIO21', 'GPIO38',
                'GPIO39', 'GPIO40', 'GPIO41', 'GPIO42', 'GPIO47', 'GPIO48',
            ],
            rules: [
                '新分配只能从 free 中选取，并从 free 移入 assignments。',
                'GPIO43/44 仅在外部 UART 调试器占用时冲突；USB 下载模式使用 GPIO19/20。',
                'strapping 引脚（GPIO0/3/45/46）外设不得在上电时驱动为相反电平。',
            ],
        },
        whitelist: 'assets/whitelist.json（dsh-esp32-s3 离线器件清单，用 esp32s3_query_whitelist 检索）',
        designChecks: 'design-checks.json（交 dsh-kicad 底座校验）',
    };
}
/**
 * Scaffold README for the generated project.
 * @param boardName - board name.
 * @param moduleVariant - selected module variant.
 * @returns the README text.
 */
function renderReadme(boardName, moduleVariant) {
    return `# ${boardName}

ESP32-S3 开发板工程骨架（scaffolded by \`dsh-esp32-s3/esp32s3_init_workspace\`，纯本地离线生成）。

- 模组：ESP32-S3-WROOM-1-${moduleVariant}
- EDA：KiCad 8+（\`${boardName}.kicad_pro\` / \`.kicad_sch\` / \`.kicad_pcb\`）
- 嘉立创双面板 DFM 默认规则已写入工程（6mil 线宽/线距、0.3mm 最小孔、0.3mm 铜到板边）
- \`design-checks.json\`：设计断言（3.3V 电流能力、EN RC、LED 限流、CC 下拉、去耦），交 \`dsh-kicad\` 底座校验
- \`esp32s3-board.json\`：模组型号与 GPIO 台账（reserved/assignments/free），后续步骤从这里读取

约束：KiCad 文件的编辑、ERC/DRC 执行属于 \`LuYanFCP/dsh-kicad\` 底座；本骨架只做一次性初始化。
`;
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
export function initWorkspace(options) {
    const { boardName, moduleVariant } = options;
    if (!BOARD_NAME.test(boardName)) {
        throw new Error(`invalid boardName ${JSON.stringify(boardName)}: expected letters/digits/_/- , starting with a letter, max 32 chars`);
    }
    if (moduleVariant !== 'N8R2' && moduleVariant !== 'N16R8') {
        throw new Error(`invalid moduleVariant ${JSON.stringify(moduleVariant)}: expected "N8R2" or "N16R8"`);
    }
    const targetDir = path.resolve(options.targetDir);
    if (!path.isAbsolute(options.targetDir)) {
        throw new Error(`targetDir must be an absolute path (got ${JSON.stringify(options.targetDir)})`);
    }
    const files = [
        [`${boardName}.kicad_pro`, renderKicadPro(boardName)],
        [`${boardName}.kicad_sch`, renderKicadSch(boardName)],
        [`${boardName}.kicad_pcb`, renderKicadPcb()],
        ['design-checks.json', `${JSON.stringify(renderDesignChecks(boardName), null, 2)}\n`],
        ['esp32s3-board.json', `${JSON.stringify(renderBoardMeta(boardName, moduleVariant), null, 2)}\n`],
        ['README.md', renderReadme(boardName, moduleVariant)],
    ];
    const conflicts = files.map(([name]) => path.join(targetDir, name)).filter(existsSync);
    if (conflicts.length > 0) {
        throw new Error(`refusing to overwrite existing files: ${conflicts.join(', ')}`);
    }
    mkdirSync(targetDir, { recursive: true });
    const created = [];
    for (const [name, content] of files) {
        const filePath = path.join(targetDir, name);
        writeFileSync(filePath, content, 'utf8');
        created.push(filePath);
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
            'design-checks.json 的断言交 dsh-kicad 底座执行；若底座检查 schema 不同请按其格式映射。',
        ],
    };
}
// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------
/**
 * Register the `esp32s3_init_workspace` tool on the tools registry.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registration.
 */
export function registerInitWorkspace(ctx, adapter) {
    ctx.effect(() => adapter.registerTool({
        name: 'esp32s3_init_workspace',
        description: 'Scaffold a clean ESP32-S3 KiCad project in an absolute targetDir: <boardName>.kicad_pro/.kicad_sch/'
            + '.kicad_pcb with JLC 2-layer default DFM rules, design-checks.json (assertions for the dsh-kicad '
            + 'base: 3.3V regulator capability >=500mA, EN 10kΩ pull-up + 1uF delay capacitor, LED series '
            + 'current, USB-C CC 5.1kΩ, decoupling), and esp32s3-board.json (module variant + GPIO ledger). '
            + 'Writes new files only: refuses to overwrite existing files and never deletes; fully offline.',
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
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: async (args) => initWorkspace({
            targetDir: String(args.targetDir),
            boardName: String(args.boardName),
            moduleVariant: String(args.moduleVariant),
        }),
    }));
}
