# dsh-esp32-s3

> DeepSeek Harness 插件：**ESP32-S3 开发板设计助手** —— 本地离线、以 `LuYanFCP/dsh-kicad` 为 KiCad 底座的状态机式硬件设计工作流。
>
> Node 插件 + Python 侧车 + 器件资产 + 内置 Skill，无前端 UI。

## 这是什么

在 DeepSeek Harness 里把一块 ESP32-S3 开发板从"需求"带到"制造文件 + 上电自检固件"的完整闭环助手：

| 表面 | 名称 | 作用 |
|---|---|---|
| 工具 | `esp32s3_check_env` | 环境体检：dsh-kicad 底座状态 / Python·uv·esptool·PlatformIO / 镜像连通性，结构化 JSON |
| 命令 | `/esp32s3-doctor` | 同上，输出到命令结果面板 |
| 工具 | `esp32s3_query_whitelist` | 检索 33 颗精选离线器件白名单（类别/关键词，含 LCSC 置信度） |
| 工具 | `esp32s3_init_workspace` | 生成 KiCad 工程骨架（嘉立创双面板 DFM + design-checks + GPIO 台账） |
| 工具 | `esp32s3_verify_board` | 5 条 ESP32-S3 专属致命规则（PIN/USB/RF），通用 ERC/DRC 之外的补充 |
| 工具 | `esp32s3_gen_bringup_firmware` | 从网表生成上电自检固件（board_pins.h + PlatformIO 心跳/USB-CDC/I2C 扫描） |
| 技能 | `esp32s3-hardware-design` | 设计状态机（6 步门禁，写死与 dsh-kicad 的分工边界） |

## 硬性架构约束

**KiCad 文件读写、原理图编辑、ERC/DRC、渲染预览、制造文件导出，一律属于 [`LuYanFCP/dsh-kicad`](https://github.com/LuYanFCP/dsh-kicad) 底座。**

- 本插件**不**重写 KiCad 安装器、原理图编辑器或通用 ERC/DRC 封装；
- 本插件**不**手改 `.kicad_sch` / `.kicad_pcb` 文本（技能中明文禁止降级为此路径）；
- 本插件只做：环境门禁、器件白名单、工程骨架、ESP32-S3 专属拓扑断言、上电自检固件。

## 架构

```
dsh-esp32-s3/
├── src/                        # TypeScript 插件层（编译到 lib/，lib/ 已提交）
│   ├── index.ts                # 入口：inject = [tools, commands, skills]
│   ├── dsh.ts                  # 窄耦合适配层（唯一触碰 DSH 运行时包的模块）
│   └── plugins/
│       ├── env-doctor.ts       # 体检工具 + /esp32s3-doctor 命令
│       ├── assets.ts           # 白名单只读检索
│       ├── init-workspace.ts   # KiCad 工程骨架脚手架
│       ├── s3-sidecar.ts       # 两个 Python 侧车工具的 DSH 注册
│       └── skill-loader.ts     # 从 SKILL.md 注册技能（resourceBase 指向技能目录）
├── skills/esp32s3-hardware-design/SKILL.md   # 设计状态机（唯一事实源）
├── assets/whitelist.json       # 离线器件白名单（33 颗，12 类）
├── python/                     # s3_checker 侧车（uv 管理 pyproject，纯标准库）
│   ├── s3_checker/             # 网表/PCB 解析 + 5 条规则 + 固件生成 + CLI
│   └── tests/                  # pytest 21 用例 + 6 份夹具（1 合规 + 5 故障）
├── sidecar/doctor.py           # Python 环境内省（doctor 用，只读）
└── locale/, icon.svg           # 插件展示元数据
```

## 快速开始

1. **安装插件**：DeepSeek Harness → **Plugins → Add plugin** 选择本目录（或 `dsh plugin add <本目录>`）。
2. **体检**：输入框执行 `/esp32s3-doctor`。
   - 若 `base.status = missing_base`：按输出执行
     `dsh plugin --profile web add github:LuYanFCP/dsh-kicad` → `/kicad-install`（profile 不是 `web` 时替换 `--profile` 参数）。
3. **设计**：直接说"基于 ESP32-S3-WROOM-1-N16R8 设计一块 xxx 开发板"，`esp32s3-hardware-design` 技能会按状态机推进：
   环境门禁 → 需求/白名单锁定 → 初始化工程 → 原理图双层门禁 → PCB 检查+视觉复核 → 制造文件+固件交付。

## 工具参考

### `esp32s3_check_env` / `/esp32s3-doctor`
返回 `schema: esp32s3-env-doctor/1` 结构化 JSON：`base`（底座探测 + 精确安装指引）、`environment`（Python/uv/esptool/PlatformIO 或 ESP-IDF/Python sidecar）、`mirrors`（PyPI/npm/Espressif）、`actions`（**仅当前 OS** 的修复命令）。只读：从不修改系统环境。

### `esp32s3_query_whitelist`
参数 `category` / `keyword` / `limit(1-50)`。返回器件记录：
`id, category, mpn, lcsc, lcsc_confidence, kicad_symbol, kicad_footprint, key_specs, role`。
⚠️ `lcsc` 为离线索引：`medium` 下单前必核，`low/unverified` 强烈建议用 MPN 在嘉立创核对。

### `esp32s3_init_workspace`
参数 `targetDir`（绝对路径）/ `boardName` / `moduleVariant`（`N8R2` | `N16R8`）。生成：

| 文件 | 内容 |
|---|---|
| `<board>.kicad_pro/.kicad_sch/.kicad_pcb` | KiCad 8 骨架 + 嘉立创双面板 DFM（6mil 线宽线距、0.3mm 孔、0.45mm via、0.3mm 铜到板边） |
| `design-checks.json` | 6 条断言交 dsh-kicad 校验：3.3V 稳压 ≥500mA、EN 10kΩ 上拉、EN 1µF 延时、LED 限流 ≤5mA、CC 5.1kΩ、模组去耦 |
| `esp32s3-board.json` | 模组型号 + GPIO 台账（reserved/assignments/free），后续步骤读写此文件 |

绝不覆盖或删除已有文件（冲突即拒绝）。

### `esp32s3_verify_board`
参数 `projectDir`。复用已有网表或调用本地 `kicad-cli` 导出，读取 `esp32s3-board.json` 模组型号，执行 5 条致命规则：

| 规则 | 级别 | 内容 |
|---|---|---|
| PIN-01 | FATAL | octal PSRAM 型号（N8R2/N16R8）GPIO35/36/37 严禁外接 |
| PIN-02 | FATAL | GPIO45/46 严禁上拉 3V3；GPIO0 必须有下载模式下拉通路或测试点 |
| USB-01 | FATAL | GPIO19/20 ↔ DN1/DN2、DP1/DP2 正确映射，反接/仅接单面即报 |
| USB-02 | FATAL | CC1/CC2 各自独立 5.1kΩ 下拉到 GND，短接/共用即报 |
| RF-01 | FATAL | 天线净空区（含旋转计算）内禁止走线/过孔/铺铜（有 .kicad_pcb 时） |

输出 `{passed, summary:{fatal,warning}, issues:[{rule_id,severity,component,net,message,fix_hint}]}`；check 模式**只读**。

### `esp32s3_gen_bringup_firmware`
参数 `projectDir`。从网表提取 LED/按键/I2C/SPI/UART 的 GPIO 映射，生成 `<project>/firmware/`：
`include/board_pins.h`（未发现的脚为 -1）+ `platformio.ini` + `src/main.cpp`（500ms 心跳灯、USB CDC 回显、每 5s I2C 地址扫描）。只写 `firmware/` 目录。

## 技能：`esp32s3-hardware-design`

`skills/esp32s3-hardware-design/SKILL.md` 是状态机唯一事实源（注册时带 `resourceBase` 指向技能目录）：

1. **环境与底座门禁** —— `esp32s3_check_env`，`missing_base` 立即暂停并给安装指引（禁止降级手改文本）
2. **需求与白名单锁定** —— 模组/供电/外设三确认 + `esp32s3_query_whitelist` 锁料号封装 +《规格与 GPIO 分配表》
3. **初始化工程** —— `esp32s3_init_workspace`
4. **原理图双层门禁** —— dsh-kicad 绘制 + 底座 ERC/design-checks（0 Error）+ `esp32s3_verify_board`（0 FATAL），修复循环 ≤5 轮
5. **PCB 检查与视觉复核** —— dsh-kicad DRC/渲染 + RF-01 + USB-C 靠边朝向/丝印复核
6. **制造文件与固件交付** —— 全门禁 0 FATAL 后 dsh-kicad 导出 Gerber/钻孔/BOM/CPL + `esp32s3_gen_bringup_firmware`

## 开发

```sh
# 构建（需 Node.js；lib/ 已提交，修改 src 后重新构建）
npm install && npm run build        # 或 pnpm

# Python 侧车测试（uv 或 venv 均可；纯标准库运行时零依赖）
cd python
uv sync && uv run pytest            # 或 python -m venv .venv && .venv\Scripts\pip install pytest
python -m pytest                    # 21 passed

# 侧车 CLI 直用
python -m s3_checker.cli --mode check --project <dir> --format json
python -m s3_checker.cli --mode firmware --project <dir>
```

开发循环：改代码 → `npm run build` → DSH 里 Plugins 面板停用/启用 `dsh-esp32-s3`（或重启）→ 验证。

## 测试与验证状态

- **pytest 21 passed**：1 合规夹具 + 5 故障夹具（PIN-01/02、USB-01/02、RF-01 各一，交叉触发为零）+ CLI 契约 + 固件一致性 + 空格路径 + kicad-cli 发现。
- **已实证**：环境体检两场景（无底座→`missing_base` 指引；模拟挂载→`ready`）、脚手架生成、verify_board 只读性、`board_pins.h` 与网表三重一致、停用/热重载多轮无重复注册。
- **待办**：dsh-kicad 底座的真实联调（design-checks 识别、真实 ERC 协同）——本开发环境 GitHub 不可达无法安装底座。

## 跨平台说明

- Windows / macOS / Linux 路径处理已覆盖；命令行参数含空格自动加引号。
- `kicad-cli` 查找顺序：`KICAD_CLI` 环境变量 → PATH → macOS 应用包路径（`/Applications/KiCad*.app/Contents/MacOS/`）→ Windows `%ProgramFiles%\KiCad\<ver>\bin\` → Linux 常见路径。
- 测试临时目录固定在 `python/tests/.tmp`，不受各系统/解释器临时目录策略影响。
- 部分安全软件会限制新解释器写用户临时目录（表现为 `Errno 13`）；用系统 `python` 或在可写目录运行即可。

## License

暂未选择开源许可证（默认保留所有权利）。欢迎 Issue 讨论后补充（建议 MIT）。
