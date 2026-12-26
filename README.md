# 股票交易工作台（gupiaojiaoyigongzuotai）

A股 / 港股 / 美股三市场交易记录与操作指导工作台：交易前检查清单、仓位计算器、止盈止损与盈亏比测算、交易记录（一句话 AI 记交易、标的联想查询）、持仓现价自动刷新、个股交易计划（加仓阶梯 / 减仓目标 / 止损、价格到位邮件提醒）、投资画像（六分类 + 五问）、复盘（自动复盘、已清仓盈亏明细 / 热力图 / 排行榜、买卖日历）。

记录与测算工具：不接券商、不自动下单、不提供个股买卖建议。

## 结构

- `client/` 前端源码（React + Tailwind）
- `server/` 后端源码（actions、schema、SMTP 邮件提醒）
- `drizzle/` 数据库表结构迁移（只有表结构，没有数据）
- `standalone/` 独立运行层：不依赖 Muse 运行时，本机或 Docker 自托管
- `DATA-PLAN.md` 数据方案说明，`space.json` Muse 空间配置

## 完整复现（独立运行）

仓库含全部前后端源码、依赖锁定文件（`bun.lock`、`standalone/bun.lock`）、数据库表结构（`drizzle/` 迁移）和独立运行层，足够在别处完整复现。需要 [Bun](https://bun.sh) 1.3+。

本机运行：

```bash
cd standalone
bun install        # 按 standalone/bun.lock 装全部依赖
bun run start      # 构建前端+服务端并启动，默认 http://localhost:3000
```

首次启动自动按 `drizzle/` 迁移建空库（默认 `data/app.db`，可用 `DATABASE_PATH` 改），打开页面即可录入自己的交易；持仓现价每 5 分钟自动刷新（`REFRESH_INTERVAL_MINUTES` 可改，`0` 关闭），并检查计划价格到位邮件提醒。

Docker 运行：

```bash
cp .env.example .env   # 可选，只含端口/刷新间隔等普通配置
docker compose up -d --build
# 打开 http://localhost:3000，数据在 ./data/app.db
```

环境变量（见 `.env.example`）：`PORT`、`HOST`、`DATABASE_PATH`、`REFRESH_INTERVAL_MINUTES`、`REFRESH_ON_START`。邮件提醒的 SMTP 账号与授权码在页面表单里填、只存自己的数据库，不进仓库、不要写进 `.env` 提交。

## 不包含什么（刻意不入库）

- **数据库文件**：含私人交易记录、计划、画像、提醒配置与密钥，绝不上传；复现时按迁移建空库。
- `node_modules/`、构建产物（`dist/`）、构建审计截图（`audits/`）：`bun install` 与构建可完整再生。
- 任何密钥 / Token。
- 图标 `icon.webp` 为二进制文件，未随代码同步，不影响功能。

根目录 `package.json` / `bun.lock` 是 Muse 运行时内的依赖清单（含平台本地包引用）；独立运行时用 `standalone/package.json`，版本与根目录一致。

代码由 Muse 每 30 分钟检查更新并自动同步到本仓库。
