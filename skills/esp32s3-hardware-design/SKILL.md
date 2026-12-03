# ESP32-S3 硬件设计状态机（dsh-esp32-s3 × dsh-kicad）

按 Step 1→6 顺序执行。每步有明确的退出门禁；未过门禁不得进入下一步，不得跳过、降级或隐藏任何 Error/FATAL。

## 不可违反约束

- KiCad 文件读写、原理图编辑、ERC/DRC、预览渲染、制造文件导出：**只调用 dsh-kicad 底座工具**。
- 严禁手改 `.kicad_sch` / `.kicad_pcb` 文本；严禁重写 KiCad 安装器、编辑器或通用 ERC/DRC 封装。
- 严禁编造封装或 LCSC 料号。白名单没有的器件：显式写明「白名单无此器件」并等用户确认，不得替用户拍板。
- 修复循环（Step 4/5 合并计数）最多 **5 轮**；超限立即停止修改并向用户求助，附完整 issues 列表。

## Step 1 环境与底座门禁

- 动作：调用 `esp32s3_check_env`。
- 退出门禁：`base.status == "ready"`。
- `base.status == "missing_base"`：**立即暂停**。原样输出 `base.guidance.install` 两条命令：
  `dsh plugin --profile web add github:LuYanFCP/dsh-kicad` → `/kicad-install`，提示用户安装底座后重试。
  **禁止降级为手改 `.kicad_sch` 文本继续任务。**
- `environment` 有缺失项：把 `actions` 中当前 OS 的修复命令列给用户，经确认后才执行（本插件不自动改环境）。

## Step 2 需求与白名单锁定

- 向用户确认三项：① 模组型号（**N8R2** 或 **N16R8**）② 供电方案（**AP2112K-3.3** LDO 600mA 或 **SY8089** Buck 2A）③ 外设清单（LED / 按键 / I2C / SPI / UART / WS2812B …）。
- 调用 `esp32s3_query_whitelist`（category / keyword）锁定每颗器件的 `id`、`kicad_footprint`、`lcsc`；`lcsc_confidence` 为 medium/low/unverified 的必须提示用户下单前用 MPN 核对。
- GPIO 分配遵守 `esp32s3-board.json` 台账规则：`reserved` 禁用（GPIO26-32 Flash、GPIO33-37 octal PSRAM、strapping 0/3/45/46、USB 19/20、UART0 43/44），只从 `free` 选取。
- 输出**《规格与 GPIO 分配表》**（器件表 + GPIO 表 + 供电预算）并**等用户确认**。
- 需求超出白名单：显式提示「白名单无此器件」，等待用户提供确切 MPN/封装后再继续。**严禁编造封装或 LCSC 料号。**

## Step 3 初始化工程

- 动作：调用 `esp32s3_init_workspace`（`targetDir` 绝对路径、`boardName`、`moduleVariant` = Step 2 结论）。
- 产物：KiCad 骨架（嘉立创双面板 DFM 规则）、`design-checks.json`（交底座校验的断言）、`esp32s3-board.json`（GPIO 台账）。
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
- 调用 `esp32s3_gen_bringup_firmware`（projectDir）生成 `<project>/firmware/`（`board_pins.h` + PlatformIO：心跳灯、USB CDC 回显、I2C 地址扫描）。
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
