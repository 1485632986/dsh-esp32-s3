# ESP32-S3 硬件设计状态机（dsh-esp32-s3 × dsh-kicad）

按 Step 1→6 顺序执行。每步有明确的退出门禁；未过门禁不得进入下一步，不得跳过、降级或隐藏任何 Error/FATAL。

## 不可违反约束

- KiCad 文件读写、原理图编辑、ERC/DRC、预览渲染、制造文件导出：**只调用 dsh-kicad 底座工具**。
- 严禁手改 `.kicad_sch` / `.kicad_pcb` 文本；严禁重写 KiCad 安装器、编辑器或通用 ERC/DRC 封装。
- 严禁编造封装或 LCSC 料号。白名单没有的器件：显式写明「白名单无此器件」并等用户确认，不得替用户拍板。
- 修复循环（Step 4/5 合并计数）最多 **5 轮**；超限立即停止修改并向用户求助，附完整 issues 列表。

## Step 1 环境与底座门禁

- 动作：调用 `esp32s3_check_env`。
- 退出门禁：`base.status == "ready"`，且 `esptool`/`framework` 检查为 ok。
- 发现 `missing_base` 或缺少 `esptool`/`PlatformIO`/`uv` 时：**主动询问用户是否同意执行一次 `esp32s3_setup_env`（或提示输入 `/esp32s3-setup`）一键补齐**——工具链装入插件私有 `python/.venv`（不污染全局 Python），dsh-kicad 底座自动幂等安装；不再只罗列手动命令。可先 `dryRun: true` 预览计划。用户同意后调用工具，并以其 `recheck` 结果重判本门禁。
- `esp32s3_setup_env` 返回分步结果（A0 选型 / A1 core_venv / A2 platformio / B dsh_kicad / C 复检），每步含 `status`（ok/skipped/timeout/failed/blocked_py_version）、`durationMs` 与 `logTail`：`timeout` = 子进程树已被硬杀（按 `logTail` 定位卡点后可调大 `stepTimeoutSec` 重跑）；`blocked_py_version` = 宿主 Python ≥ 3.13 且无 uv/py3.12，按该步 `detail` 的修复指令装 uv 或 Python 3.12 后重跑，**严禁绕过拦截硬跑 pip**（会触发源码编译假死）。单步失败不阻断其余步骤。
- 一键预备后 `base.status` 仍为 `missing_base`：**立即暂停**。原样输出 `base.guidance.install` 两条命令：
  `dsh plugin --profile web add github:LuYanFCP/dsh-kicad` → `/kicad-install`，提示用户安装底座后重试。
  **禁止降级为手改 `.kicad_sch` 文本继续任务。**
- `kicad-cli` 缺失：提示用户执行 `/kicad-install` 并重启/刷新插件会话。

## Step 2 需求与白名单锁定

- 向用户确认三项：① 模组型号（**N8R2** 或 **N16R8**）② 供电方案（**AP2112K-3.3** LDO 600mA 或 **SY8089** Buck 2A）③ 外设清单（LED / 按键 / I2C / SPI / UART / WS2812B …）。
- 调用 `esp32s3_query_whitelist`（category / keyword）锁定每颗器件的 `id`、`kicad_footprint`、`lcsc`；`lcsc_confidence` 为 medium/low/unverified 的必须提示用户下单前用 MPN 核对。
- GPIO 分配遵守 `esp32s3-board.json` 台账规则：`reserved` 禁用（GPIO26-32 Flash、GPIO33-37 octal PSRAM、strapping 3/45/46、USB 19/20、UART0 43/44）；`GPIO0` 仅允许 `strapExceptions` 声明的 BOOT/下载用途；新分配只从 `free` 选取（或经 `strapExceptions` 显式声明），并从 `free` 移入 `assignments`。`esp32s3_init_workspace` 可选参数 `ledGpio`/`i2cSdaGpio`/`i2cSclGpio`/`includeWs2812b`（默认 GPIO2/GPIO8/GPIO9/含 WS2812B@GPIO4）按 Step 2 的 GPIO 分配表生成台账；传入禁用脚会直接报参数校验错误。
- 输出**《规格与 GPIO 分配表》**（器件表 + GPIO 表 + 供电预算）并**等用户确认**。
- 需求超出白名单：显式提示「白名单无此器件」，等待用户提供确切 MPN/封装后再继续。**严禁编造封装或 LCSC 料号。**

## Step 3 初始化工程

- 动作：调用 `esp32s3_init_workspace`（`targetDir` 绝对路径、`boardName`、`moduleVariant` = Step 2 结论；可选 `ledGpio`/`i2cSdaGpio`/`i2cSclGpio`/`includeWs2812b` 按 Step 2 的《规格与 GPIO 分配表》传入，缺省时用工具默认值）。
- 产物：KiCad 骨架（嘉立创双面板 DFM 规则）、`design-checks.json`（**dsh-kicad 底座原生格式**：`rails` + rule 体系 + `source: {file, quote}` 逐字引文，`kicad_check_design` 直接执行、无需映射）、`design-requirements.md`（引文出处与人工核对项）、`esp32s3-board.json`（GPIO 台账 + `manualChecks`：规则体系无法表达的断言交 `esp32s3_verify_board`/人工核对）。
- 已存在的同名文件工具会拒绝覆盖——出现冲突先与用户确认处理方式，不得删改原文件。

## Step 4 原理图绘制与双层门禁

- 绘制/修改：调用 **dsh-kicad 底座工具**完成原理图；**禁止手改文本**。
- 门禁 A（通用）：底座 ERC + `design-checks.json` 检查 → **0 Error**。
- 门禁 B（专属）：调用 `esp32s3_verify_board`（projectDir）→ **0 FATAL**（PIN-01 / PIN-02 / USB-01 / USB-02）。
- 失败处理：依据 issue 的 `message` 与 `fix_hint` 调用 dsh-kicad 自主修复 → 重跑 A+B 两门禁。计数 +1；**累计最多 5 轮**，第 5 轮仍不过：停止修改，向用户求助并附完整 issues。

## Step 5 PCB 检查与视觉复核

- 调用 **dsh-kicad 底座**执行 DRC（**0 Error**）并渲染预览图。
- 调用 `esp32s3_verify_board` 验证 **RF-01**：模组天线净空区内无走线 / 过孔 / 铺铜（存在 `.kicad_pcb` 时必查）。
- 视觉复核（人工或多模态读渲染图）：USB-C 靠板边、开口朝外；丝印不压焊盘、不过孔；极性与 1 脚标记清晰。
- 复核不过：按 Step 4 失败处理执行（共用 5 轮上限）。

## Step 6 制造文件与固件交付

- **硬前置**：Step 1–5 全部门禁 **0 FATAL / 0 Error**。不满足不得导出。
- 调用 **dsh-kicad 底座**导出：Gerber、钻孔、BOM、CPL（贴片坐标）。
- 调用 `esp32s3_gen_bringup_firmware`（projectDir）生成 `<project>/firmware/`（`board_pins.h` + PlatformIO：心跳灯、USB CDC 回显、I2C 地址扫描；`platformio.ini` 含模组 Flash/PSRAM 配置与镜像头重打包脚本 `scripts/fix_image_header.py`）。
- **纯编译约定（Windows / PlatformIO 6.2.0 + SCons 4.11）**：默认用 `pio run -s`（静默模式）执行编译——普通模式在生成 `firmware.bin` 的 elf2image 步骤会崩在 SCons `print_cmd_line` 的 `TypeError: _Null + str`（命令未执行先崩在打印）；`-s` 跳过打印可稳定出包。编译子进程必须注入环境变量：`PLATFORMIO_CORE_DIR=<plugin_root>\.platformio`、`TMP/TEMP/TMPDIR=<plugin_root>\.tmp`、`PLATFORMIO_SETTING_ENABLE_TELEMETRY=No`、`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`（本机用户目录保护下 PlatformIO 默认核心目录不可写）。严禁附加 `-t upload`（成品硬件只读红线）。
- 验收镜像头：`esptool image_info <firmware.bin>` 应显示 `Flash size: 16MB`、`Flash mode: QIO`（由 `scripts/fix_image_header.py` 重打包保证；builder 自身会把 qio 归一为 dio）。
- 交付清单：Gerber/钻孔/BOM/CPL + `firmware/` +《规格与 GPIO 分配表》+ 全部门禁报告摘要。

## 工具分工速查

| 动作 | 归属 | 工具 |
|---|---|---|
| 环境/底座体检 | dsh-esp32-s3 | `esp32s3_check_env` |
| 器件检索 | dsh-esp32-s3 | `esp32s3_query_whitelist` |
| 工程骨架 | dsh-esp32-s3 | `esp32s3_init_workspace` |
| 专属致命规则 | dsh-esp32-s3 | `esp32s3_verify_board` |
| 上电自检固件 | dsh-esp32-s3 | `esp32s3_gen_bringup_firmware` |
| 原理图 / ERC / design-checks / DRC / 渲染 / Gerber·钻孔·BOM·CPL | **dsh-kicad 底座** | 底座工具 |
