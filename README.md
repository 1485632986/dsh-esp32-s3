# dsh-esp32-s3

> DeepSeek Harness 插件：**ESP32-S3 开发板设计助手** —— 本地离线、以 `LuYanFCP/dsh-kicad` 为 KiCad 底座的状态机式硬件设计工作流。
>
> Node 插件 + Python 侧车 + 器件资产 + 内置 Skill，无前端 UI。**v1.0 已通过端到端毕业验收**（真实 KiCad 10.0.8 + dsh-kicad 底座 + 实物 ATK-MWS3S 只读复核，见文末验收记录）。

## 这是什么

在 DeepSeek Harness 里把一块 ESP32-S3 开发板从"需求"带到"制造文件 + 上电自检固件"的完整闭环助手：

| 表面 | 名称 | 作用 |
|---|---|---|
| 工具 | `esp32s3_check_env` | 环境体检：dsh-kicad 底座状态 / Python·uv·esptool·PlatformIO / 镜像连通性，结构化 JSON |
| 命令 | `/esp32s3-doctor` | 同上，输出到命令结果面板 |
| 工具 | `esp32s3_setup_env` | **一键环境预备（非挂起版）**：分步补齐私有 venv 工具链（s3_checker/esptool/PlatformIO）与 dsh-kicad 底座；每步硬超时 + 进程树杀死 + 日志尾巴，绝不卡死；`dryRun` 预览计划 |
| 命令 | `/esp32s3-setup` | 同上，人类可读分步结果（含耗时与修复指引） |
| 工具 | `esp32s3_query_whitelist` | 检索 33 颗精选离线器件白名单（类别/关键词，含 LCSC 置信度；KiCad 10 符号名已实测校验） |
| 工具 | `esp32s3_init_workspace` | 生成 KiCad 工程骨架（嘉立创双面板 DFM + **底座原生格式** design-checks + 需求交底书 + GPIO 台账），支持 GPIO 参数化 |
| 工具 | `esp32s3_verify_board` | 5 条 ESP32-S3 专属致命规则（PIN/USB/RF），通用 ERC/DRC 之外的补充；解析 KiCad 10 真实网表 |
| 工具 | `esp32s3_gen_bringup_firmware` | 从网表生成上电自检固件（board_pins.h + PlatformIO 心跳/USB-CDC/I2C 扫描；按模组变体输出 16MB/QIO/OPI-PSRAM 镜像头配置） |
| 技能 | `esp32s3-hardware-design` | 设计状态机（6 步门禁，写死与 dsh-kicad 的分工边界） |

## 硬性架构约束

**KiCad 文件读写、原理图编辑、ERC/DRC、渲染预览、制造文件导出，一律属于 [`LuYanFCP/dsh-kicad`](https://github.com/LuYanFCP/dsh-kicad) 底座。**

- 本插件**不**重写 KiCad 安装器、原理图编辑器或通用 ERC/DRC 封装；
- 本插件**不**手改 `.kicad_sch` / `.kicad_pcb` 文本（技能中明文禁止降级为此路径）；
- 本插件只做：环境门禁与一键预备、器件白名单、工程骨架、ESP32-S3 专属拓扑断言、上电自检固件。

**硬件安全红线**：对连接的目标板（如 COM3 成品设备）只允许只读探测（`chip-id`/`flash-id`/`read-mac`/`image_info` 类）；**绝不**执行 `write_flash`/`erase_flash`/`erase_region`/`espefuse`/`-t upload`/`idf.py flash` 等写入、擦除、eFuse 或串口写操作。固件仅本地纯编译。

**环境预备红线**：重下载绝不进 `postinstall`；工具链只装进插件私有 `python/.venv`（不污染全局 Python）；宿主 Python ≥3.13 且无 uv/3.12 时返回 `blocked_py_version` 拦截（绝不裸跑 `pip install platformio` 触发源码编译假死）；一切安装子进程带硬超时 + 进程树杀死 + 日志尾巴。

## 架构

```
dsh-esp32-s3/
├── src/                        # TypeScript 插件层（编译到 lib/，lib/ 已提交）
│   ├── index.ts                # 入口：inject = [tools, commands, skills]
│   ├── dsh.ts                  # 窄耦合适配层（唯一触碰 DSH 运行时包的模块）
│   └── plugins/
│       ├── env-doctor.ts       # 体检工具 + /esp32s3-doctor 命令
│       ├── env-setup.ts        # 一键环境预备（异步子进程 + 硬超时 + 镜像探测选源）
│       ├── env-paths.ts        # 私有 venv/PATH/~/.local/bin 统一工具查找
│       ├── assets.ts           # 白名单只读检索
│       ├── init-workspace.ts   # KiCad 工程骨架脚手架（原生 design-checks）
│       ├── s3-sidecar.ts       # Python 侧车工具的 DSH 注册
│       └── skill-loader.ts     # 从 SKILL.md 注册技能（resourceBase 指向技能目录）
├── skills/esp32s3-hardware-design/SKILL.md   # 设计状态机（唯一事实源）
├── assets/whitelist.json       # 离线器件白名单（33 颗，12 类，KiCad 10 符号名实测校验）
├── tests/                      # Node 测试 23 用例（底座检测/一键预备/脚手架/白名单）
├── python/                     # s3_checker 侧车（uv 管理 pyproject，纯标准库）
│   ├── s3_checker/             # 网表/PCB 解析 + 5 条规则 + 固件生成 + CLI
│   └── tests/                  # pytest 26 用例 + 6 份夹具（1 合规 + 5 故障）
├── sidecar/doctor.py           # Python 环境内省（doctor 用，只读）
└── locale/, icon.svg           # 插件展示元数据
```

## 快速开始

1. **安装插件**：DeepSeek Harness → **Plugins → Add plugin** 选择本目录（或 `dsh plugin add <本目录>`）。
2. **体检**：输入框执行 `/esp32s3-doctor`（或调用 `esp32s3_check_env`）。
3. **一键补齐**：若体检报缺（底座/uv/esptool/PlatformIO），执行 `/esp32s3-setup`（或调用 `esp32s3_setup_env`，建议先 `dryRun: true` 预览）：
   - 工具链装入插件私有 `python/.venv`；dsh-kicad 底座幂等安装；分步回报 `status/durationMs/logTail`；
   - 某步 `timeout` = 子进程树已被硬杀（按 `logTail` 定位后可调 `stepTimeoutSec` 重跑）；`blocked_py_version` = 按该步 `detail` 装 uv 或 Python 3.12 后重跑，**严禁绕过拦截硬跑 pip**；
   - 机器级 KiCad 仍需用户执行 `/kicad-install`（底座提供）。
4. **设计**：直接说"基于 ESP32-S3-WROOM-1-N16R8 设计一块 xxx 开发板"，`esp32s3-hardware-design` 技能按状态机推进：
   环境门禁 → 需求/白名单锁定 → 初始化工程 → 原理图双层门禁 → PCB 检查+视觉复核 → 制造文件+固件交付。

### 通过插件市场索引安装（可选，推荐给他人）

DSH 不内置任何索引源：先打开 **Plugins → Experimental plugins → Custom plugin indexes**，再到 **Discover → Add index source** 添加本仓库的格式 1 索引：

```text
https://fastly.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
```

备用镜像（`cdn.jsdelivr.net` / `raw.githubusercontent.com` 在部分网络不可达）：

```text
https://gcore.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
https://testingcf.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
```

索引仅收录 Git 源（按 commit 固定，无需 npm 发布），文件见 [`market/index.json`](market/index.json)，维护说明见 [`market/README.md`](market/README.md)。添加后在 **Discover** 搜索 `esp32` 或 `dsh-esp32-s3` 即可安装。

## 工具参考

### `esp32s3_check_env` / `/esp32s3-doctor`
返回 `schema: esp32s3-env-doctor/1` 结构化 JSON：`base`（双探针证据 + 权威裁决 + 精确安装指引）、`environment`（Python/uv/esptool/PlatformIO 或 ESP-IDF/Python sidecar，**bundled 优先**并标注来源）、`mirrors`（PyPI/npm/Espressif）、`actions`（**仅当前 OS** 的修复命令）。只读：从不修改系统环境。

### `esp32s3_setup_env` / `/esp32s3-setup`
一键环境预备（`schema: esp32s3-env-setup/2`），参数：

| 参数 | 说明 |
|---|---|
| `components` | 步骤子集：`core_venv` / `platformio` / `dsh_kicad`（默认全跑） |
| `dryRun` | `true` 仅输出选中的包源与完整命令序列，零落盘 |
| `indexUrl` | 显式包源（跳过 3s HEAD 延迟探测 pypi/tuna/aliyun 自动选最快） |
| `useCnMirror` | 仅探测国内镜像 |
| `autoInstallUv` | 允许无 uv/py3.12 时执行非交互 uv 安装器（Python ≥3.13 装 PlatformIO 的前提） |
| `stepTimeoutSec` | 覆盖各步硬超时（默认轻量 60s / PlatformIO 180s / dsh-kicad 120s） |

步骤：A0 工具链选型（uv / py3.12 / 宿主）→ A1 私有 venv + s3_checker + esptool → A2 PlatformIO（隔离 ≤3.12）→ B dsh-kicad 底座（幂等）→ C 自动复检。反挂起机制：异步 spawn + stdin 关闭 + 40 行日志环 + 超时杀进程树返回末 30 行日志。子进程统一注入 `PYTHONUTF8`/`PIP_NO_INPUT` 等参数、`TMP` 三件套与 `PLATFORMIO_CORE_DIR` 全部收敛到插件目录（规避 Windows 用户目录写保护 WinError 5）。

### `esp32s3_query_whitelist`
参数 `category` / `keyword` / `limit(1-50)`。返回器件记录：
`id, category, mpn, lcsc, lcsc_confidence, kicad_symbol, kicad_footprint, key_specs, role`。
⚠️ `lcsc` 为离线索引：`medium` 下单前必核，`low/unverified` 强烈建议用 MPN 在嘉立创核对。符号名已于 KiCad 10.0.8 实测校验（无 `_Pin` 后缀旧名；`SY8089` 标记 `custom`）。

### `esp32s3_init_workspace`
参数 `targetDir`（绝对路径）/ `boardName` / `moduleVariant`（`N8R2` | `N16R8`），可选 GPIO 参数：`ledGpio`（默认 2）/ `i2cSdaGpio`（默认 8）/ `i2cSclGpio`（默认 9）/ `includeWs2812b`（默认 true，占 GPIO4）。传入禁用脚（Flash/PSRAM/strapping/USB 段）直接报参数校验错误。生成：

| 文件 | 内容 |
|---|---|
| `<board>.kicad_pro/.kicad_sch/.kicad_pcb` | KiCad 8+ 骨架 + 嘉立创双面板 DFM（6mil 线宽线距、0.3mm 孔、0.45mm via、0.3mm 铜到板边） |
| `design-checks.json` | **dsh-kicad 底座原生格式**（`rails` + `rule` 体系 + `source:{file,quote}` 逐字引文）：EN 10kΩ 上拉、EN 1µF 延时、CC1/CC2 5.1kΩ 下拉、模组 3V3 供电连通——`kicad_check_design` 直接执行、零映射、零崩溃 |
| `design-requirements.md` | 需求交底书：design-checks 引文的逐字出处 + 规则体系无法表达项的人工核对说明 |
| `esp32s3-board.json` | 模组型号 + GPIO 台账（reserved/strapExceptions/assignments/free，`GPIO0` 仅经 `strapExceptions` 授权 BOOT 用途）+ `manualChecks`（3.3V 电流裕量、去耦放置距离、sink 拓扑 LED 电流等交人工/verify_board 核对） |

绝不覆盖或删除已有文件（冲突即拒绝）。

### `esp32s3_verify_board`
参数 `projectDir`。复用已有网表或调用本地 `kicad-cli` 导出（**实测支持 KiCad 10 kicadxml**：自动解析 `IO0_27`/`USB_D-_13`/`CC1_A5` 式 `pinfunction` 复合格与 `USB_D±`→GPIO19/20 别名），读取 `esp32s3-board.json` 模组型号，执行 5 条致命规则：

| 规则 | 级别 | 内容 |
|---|---|---|
| PIN-01 | FATAL | octal PSRAM 型号（N8R2/N16R8）GPIO35/36/37 严禁外接 |
| PIN-02 | FATAL | GPIO45/46 严禁上拉 3V3；GPIO0 必须有下载模式下拉通路或测试点 |
| USB-01 | FATAL | GPIO19/20 ↔ DN1/DN2、DP1/DP2 正确映射，反接/仅接单面即报 |
| USB-02 | FATAL | CC1/CC2 各自独立 5.1kΩ 下拉到 GND，短接/共用即报 |
| RF-01 | FATAL | 天线净空区（含旋转计算）内禁止走线/过孔/铺铜（有 .kicad_pcb 时） |

输出 `{passed, summary:{fatal,warning}, issues:[{rule_id,severity,component,net,message,fix_hint}]}`（中文消息 UTF-8 全程无乱码）；check 模式**只读**。

### `esp32s3_gen_bringup_firmware`
参数 `projectDir`。从网表提取 LED/按键/I2C/SPI/UART 的 GPIO 映射（含低电平点亮 sink 拓扑与 I2C 网名兜底），生成 `<project>/firmware/`：
`include/board_pins.h`（未发现的脚为 -1）+ `platformio.ini` + `scripts/fix_image_header.py` + `src/main.cpp`（500ms 心跳灯、USB CDC 回显、每 5s I2C 地址扫描）。只写 `firmware/` 目录。

`platformio.ini` 按模组变体自动输出镜像头与 PSRAM 配置（N16R8 实测）：`board_upload.flash_size = 16MB`、`board_build.flash_mode = qio`、`board_build.psram_type = opi`、`board_build.arduino.memory_type = qio_opi`、`-DBOARD_HAS_PSRAM`；因 espressif32 builder 会把 elf2image 的 qio 归一为 dio，附 `extra_scripts` 在构建后重打包镜像头（`esptool image_info` 实测 **16MB / QIO**）。平台锁定 `espressif32@6.12.0`（9.0.0 的 933MB 工具链在受限网络常断流，ini 内注明升级条件）。

> **纯编译约定**（Windows / PlatformIO 6.2.0 + SCons 4.11）：用 `pio run -s` 静默模式（规避 `print_cmd_line` 的 `TypeError: _Null + str` 崩溃），并注入 `PLATFORMIO_CORE_DIR=<plugin_root>/.platformio`、`TMP/TEMP/TMPDIR=<plugin_root>/.tmp`、`PLATFORMIO_SETTING_ENABLE_TELEMETRY=No`。**严禁 `-t upload`。**

## 技能：`esp32s3-hardware-design`

`skills/esp32s3-hardware-design/SKILL.md` 是状态机唯一事实源（注册时带 `resourceBase` 指向技能目录）：

1. **环境与底座门禁** —— `esp32s3_check_env`；缺件时**主动提供一键预备**（`esp32s3_setup_env` / `/esp32s3-setup`）；`missing_base` 立即暂停并给安装指引（禁止降级手改文本）
2. **需求与白名单锁定** —— 模组/供电/外设三确认 + `esp32s3_query_whitelist` 锁料号封装 +《规格与 GPIO 分配表》
3. **初始化工程** —— `esp32s3_init_workspace`（GPIO 参数化）
4. **原理图双层门禁** —— dsh-kicad 绘制 + 底座 ERC/`kicad_check_design`（0 Error）+ `esp32s3_verify_board`（0 FATAL），修复循环 ≤5 轮
5. **PCB 检查与视觉复核** —— dsh-kicad DRC/渲染 + RF-01 + USB-C 靠边朝向/丝印复核
6. **制造文件与固件交付** —— 全门禁 0 FATAL 后 dsh-kicad 导出 Gerber/钻孔/BOM/CPL + `esp32s3_gen_bringup_firmware`（纯编译用 `pio run -s`）

## 开发

```sh
# 构建（需 Node.js；lib/ 已提交，修改 src 后重新构建）
npm install && npm run build        # 或 pnpm

# Node 侧测试（23 用例：底座检测 8 / 一键预备 6 / 脚手架 7 / 白名单 2）
npm test                            # node --test tests/*.test.mjs

# Python 侧车测试（uv 或 venv 均可；纯标准库运行时零依赖）
cd python
uv sync && uv run pytest            # 或 python -m venv .venv && .venv\Scripts\pip install pytest
python -m pytest                    # 26 passed

# 侧车 CLI 直用
python -m s3_checker.cli --mode check --project <dir> --format json
python -m s3_checker.cli --mode firmware --project <dir>
```

开发循环：改代码 → `npm run build` → DSH 里 Plugins 面板停用/启用 `dsh-esp32-s3`（或重启）→ 验证。

## 验收记录（v1.0 端到端毕业验收，2026-12-04）

真实环境：Windows · KiCad 10.0.8 · dsh-kicad 底座 · 插件私有 Python 3.12.14 venv（PlatformIO 6.2.0 / esptool 5.7.0）· 成品 ATK-MWS3S（ESP32-S3 N16R8）挂 COM3（仅只读探测）。全新工作区零手工干预全链通过：

| 验收项 | 结果 |
|---|---|
| 原生工具槽位直调（`esp32s3_setup_env` dryRun ≤5s 零落盘 / `esp32s3_check_env` overall=ready，无口径矛盾） | ✅ |
| 白名单 + `esp32s3_init_workspace`（N16R8 / ledGpio=1 / i2c=41·42 / 无 WS2812B） | ✅ |
| dsh-kicad 原理图（4 功能块 17 元件）· ERC **0 Error / 0 Warning** | ✅ |
| 生成器原生 `design-checks.json` 零修改直通 `kicad_check_design`：**5 passed / 0 FAILED / 0 崩溃** | ✅ |
| KiCad 10 真实 kicadxml 网表 → `esp32s3_verify_board`：**0 FATAL**，中文无乱码 | ✅ |
| 反向拦截压测：LED 网改为 GPIO35 → **PIN-01 FATAL 精准命中**；还原后恢复 passed | ✅ |
| PCB 同步 + RF-01 天线净空链路（schematic parity 0 issue；0 FATAL/0 warning） | ✅ |
| 固件生成：`board_pins.h` LED=1/BOOT=0/SDA=41/SCL=42 全对；`pio run -s` **exit 0**（零 upload） | ✅ |
| 镜像头实测 `esptool image_info`：**Flash size: 16MB / Flash mode: QIO** | ✅ |
| 回归套件：tsc 0 错误；Node **23/23**；pytest **26/26** | ✅ |

过程中发现并修复的真实缺陷已全部入库：`registerEnvSetup` 未接线、KiCad 10 `pinfunction` 复合格解析、sink 拓扑 LED 误判、design-checks 格式不兼容、platformio.ini 镜像头缺失、白名单 KiCad 8 旧符号名、uv 探测口径矛盾、Windows 用户目录写保护（`PLATFORMIO_CORE_DIR`/TMP 收敛）、`spawnSync` 卡死（全面改异步 + 硬超时）。

## 跨平台说明

- Windows / macOS / Linux 路径处理已覆盖；命令行参数含空格自动加引号。
- `kicad-cli` 查找顺序：`KICAD_CLI` 环境变量 → PATH → macOS 应用包路径（`/Applications/KiCad*.app/Contents/MacOS/`）→ Windows `%ProgramFiles%\KiCad\<ver>\bin\` → Linux 常见路径。
- uv 查找顺序（doctor 与 setup 统一）：PATH → `%USERPROFILE%\.local\bin`（uv 官方安装器默认位置）。
- 测试临时目录固定在 `python/tests/.tmp`，不受各系统/解释器临时目录策略影响。
- 部分安全软件会限制新解释器写用户目录/临时目录（`WinError 5`）：插件子进程统一把 `TMP` 三件套与 `PLATFORMIO_CORE_DIR` 收敛到插件自身目录；若仍遇 `Errno 13`，用系统 `python` 或在可写目录运行。

## License

[MIT](LICENSE) © 2026 1485632986
