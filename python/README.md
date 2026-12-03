# s3_checker

ESP32-S3 专属致命规则校验 + 上电自检固件生成（`dsh-kicad` 底座负责通用 ERC/DRC 与 KiCad 读写）。

```sh
uv sync                                  # uv 管理依赖（dev 含 pytest）
uv run s3-checker --mode check --project <dir> --format json
uv run s3-checker --mode firmware --project <dir>
uv run pytest                            # 或 python -m pytest
```

规则：`PIN-01`（octal PSRAM 引脚占用）、`PIN-02`（strapping 上拉/下载通路）、
`USB-01`（D+/D- 映射与反接/单面）、`USB-02`（CC 独立 5.1kΩ）、`RF-01`（天线净空铜）。
全部离线、纯标准库，无外部服务依赖。
