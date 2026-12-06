# dsh-esp32-s3 插件市场索引

本目录是 `dsh-esp32-s3` 的 DeepSeek Harness **format 1 插件索引**，供用户在
**Plugins → Discover → Add index source** 中添加后搜索与安装。

- 索引文件：`market/index.json`
- 图标：`market/icons/esp32-s3.svg`（相对索引 URL 解析）
- 安装源：**Git**（以 40 位 commit 固定），不依赖 npm 发布
- 兼容范围：`engines.dsh: >=0.2.2-rc.5 <0.3.0`

## 添加索引源（用户侧）

1. **Plugins → Experimental plugins → Custom plugin indexes** 打开开关；
2. **Plugins → Discover → Add index source**，粘贴：

```text
https://fastly.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
```

中国大陆网络优先使用 `fastly` / `gcore` / `testingcf` 镜像；`cdn.jsdelivr.net` 与
`raw.githubusercontent.com` 在部分网络不可达：

```text
https://gcore.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
https://testingcf.jsdelivr.net/gh/1485632986/dsh-esp32-s3@main/market/index.json
```

网络可达时也可使用 GitHub raw（全球线路）：

```text
https://raw.githubusercontent.com/1485632986/dsh-esp32-s3/main/market/index.json
```

3. 在 **Discover** 搜索 `esp32` 或 `dsh-esp32-s3`，确认来源为 Git commit 后安装。

> DSH 本身不内置任何索引源（官方文档："DSH ships no index source"），
> 因此任何插件都必须由用户手动添加索引 URL，才能出现在 Discover 中。

## 发版流程（维护者）

1. 修改代码后提升 `package.json` 的 `version`，构建并测试；
2. 提交并推送 `main`，记下该提交的 40 位 SHA 与 Unix 秒级提交时间；
3. 在 `market/index.json` 的 `versions` **数组头部**追加新条目
   （`version`、`publishTimestamp`、`source.commit`），保留旧版本条目以便回退；
4. 校验：用 `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 验证
   （与 DSH 读取索引使用同一套规则）；
5. 提交并推送索引更新。jsDelivr 对 `@main` 分支 URL 的 CDN 缓存约 12 小时，
   需要立即生效时可临时使用镜像域名或等待缓存过期。

## 注意

- 索引内容、图标、来源均由本仓库声明；DSH 只校验格式，不校验声明真实性。
- 条目中的 `name` 必须与安装包的 `package.json` `name` 一致。
- Git 源安装会执行包内代码，用户应在安装确认页核对仓库与 commit。
