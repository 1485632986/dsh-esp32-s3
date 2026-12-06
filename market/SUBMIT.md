# 提交到社区市场（参考清单）

> 本文件记录把 `dsh-esp32-s3` 分发到社区聚合市场的入口与文案。各市场的收录流程以
> 其仓库/网站为准，本清单仅为整理，不保证自动收录。

## 0. 前置：GitHub 仓库元数据（需要仓库管理员操作）

- **About 描述**（建议）：
  `DeepSeek Harness 插件：ESP32-S3 开发板设计助手（环境体检 / 器件白名单 / KiCad 骨架 / 五条致命规则 / 上电自检固件）`
- **Topics**：`dsh-plugin` `deepseek-harness` `esp32-s3` `kicad` `hardware-design` `cordis`
- `dsh-plugin` topic 是社区市场常见的抓取入口；README 中已写好索引源地址。

## 1. 自有索引源（任何人都能添加，无需逐家提交）

```text
https://fastly.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
```

用户打开 **Plugins → Experimental plugins → Custom plugin indexes**，再
**Discover → Add index source** 粘贴上面地址，搜索 `esp32` 即可安装。

## 2. 社区聚合市场（按需提交）

| 市场 / 项目 | 入口 | 备注 |
|---|---|---|
| dsh-market（dsh-plugin-catalog） | https://github.com/dsh-market/dsh-market | 目录以 format 1 索引分发：`https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` |
| AwesomeHou DSH marketplace | https://github.com/AwesomeHou/dsh-plugin-marketplace | 基于 GitHub Search API 同步 `dsh-plugin` topic |
| tangyixiao DSH plugin market | https://github.com/tangyixiao/dsh-plugin-market | 独立 format 1 聚合索引：`https://tangyixiao.github.io/dsh-plugin-market/index.json` |
| 开放插件市场（dshopen） | https://dshopen.org/ | 站点/索引收录 |
| dsh.so / dshplugin.store 等 | https://www.dsh.so/ / https://www.dshplugin.store/ | 第三方插件目录与安装验证 |

## 3. 提交文案（可直接粘贴）

**中文**

> 插件：`dsh-esp32-s3` v1.0.0（MIT）
> 标题：ESP32-S3 开发板工具集
> 简介：基于 LuYanFCP/dsh-kicad 底座的 ESP32-S3 开发板本地离线设计助手——环境体检
> （`esp32s3_check_env` / `/esp32s3-doctor`）、一键环境预备（`esp32s3_setup_env`）、
> 33 颗精选离线器件白名单、KiCad 工程骨架（`esp32s3_init_workspace`）、5 条
> ESP32-S3 致命规则校验（`esp32s3_verify_board`）与上电自检固件生成
> （`esp32s3_gen_bringup_firmware`），并内置 `esp32s3-hardware-design` 六步设计状态机。
> 全部本地离线；KiCad 读写与 ERC/DRC 由 dsh-kicad 底座完成。
> 仓库：https://github.com/1485632986/dsh-esp32-s3
> 索引：https://fastly.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json

**English**

> Plugin: `dsh-esp32-s3` v1.0.0 (MIT)
> Title: ESP32-S3 dev board toolkit
> Summary: Offline ESP32-S3 development-board design assistant on top of the
> LuYanFCP/dsh-kicad base: environment doctor (`esp32s3_check_env` /
> `/esp32s3-doctor`), one-shot environment setup (`esp32s3_setup_env`), a curated
> 33-part offline whitelist, KiCad project scaffolding (`esp32s3_init_workspace`),
> five fatal ESP32-S3 design rules (`esp32s3_verify_board`), and bring-up firmware
> generation (`esp32s3_gen_bringup_firmware`), plus the
> `esp32s3-hardware-design` six-step state machine. Fully local and offline;
> KiCad I/O and ERC/DRC stay in the dsh-kicad base.
> Repository: https://github.com/1485632986/dsh-esp32-s3
> Index: https://fastly.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json

## 4. 可选：发布到 npm（增强可信度与自动更新）

当前索引使用 Git 源，不依赖 npm。若之后希望 npm 安装与自动更新：

1. 本机安装 Node.js/npm 并 `npm login`（或用 `NPM_TOKEN`）；
2. `npm publish --access public`（`package.json` 已移除 `private`，版本 `1.0.0`）；
3. 在 `market/index.json` 中为该版本追加 `{"type":"npm"}` 的同版本条目
   （或新增版本），即可让 Discover 展示 npm 来源。
