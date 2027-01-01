# Distly

Distly 是一个轻量的自托管应用仓库：上传安装包后即可归档版本、下载分享或订阅软件源更新。

支持 iOS（IPA）、Android（APK）与 macOS（DMG / PKG / ZIP）安装包解析，兼容 AltStore 源与 Distly JSON 源。技术栈为 Bun + Hono + SQLite（服务端）和 React + Vite（Web），前后端共享 `packages/contracts` 类型。

## 核心功能

- **多平台解析**：自动读取应用名称、图标、版本号与构建号。
- **灵活上传**：支持 Web 拖拽/批量上传、大文件分片断点续传和 REST API 上传。
- **软件源管理**：内置全局源，支持多个自定义源、源内应用增删改查与独立启停，互不影响。
- **多存储与清理**：支持本地目录与 WebDAV 存储实例，按保留策略自动清理旧版本（保护最新已发布和锁定构建）。
- **备份与恢复**：支持完整/轻量备份与原子恢复（ZIP64、Worker 异步处理），恢复期间自动进入维护模式。
- **权限分级**：访客可浏览、下载和订阅；上传 Token 可上传指定范围内应用；管理 Token 拥有全部权限。

## 本地运行

要求 Bun 1.4.4（运行测试另需 python3，用于生成合成测试包，不含真实安装包）。

```bash
bun install
bun test                 # 运行测试
bun run typecheck        # 前后端类型检查
bun run build            # 构建 Web 与 Server

# 开发模式（服务端 3180，Web 开发服务器 5180 代理 API）
bun run --cwd apps/server dev
bun run --cwd apps/web dev

# 单进程生产模式（服务端直接托管已构建前端）
DISTLY_PORT=3180 DISTLY_DATA_DIR=./.data DISTLY_WEB_DIST=./apps/web/dist bun apps/server/src/index.ts
```

- 数据默认保存在 `./.data`（可通过 `DISTLY_DATA_DIR` 指定），安装包存放在其下的 `packages/`。
- 首次启动未设置 `DISTLY_ADMIN_TOKEN` 时，控制台会打印一次自动生成的管理 Token；设置环境变量后重启可重置。页面通过右上角「授权入口」输入 Token 登录。

## 常用地址

| 地址 | 说明 |
| --- | --- |
| `/` | 应用库 |
| `/apps/{id}` | 应用详情与分享页 |
| `/download/{id}/latest`、`/download/{id}/{version}`、`/download/{id}/{version}/{build}` | 安装包下载 |
| `/source.json` | 全局 AltStore 兼容源（仅 iOS） |
| `/distly.json` | 全局 Distly JSON 源（支持全部平台及 `?platform=ios,android` 过滤） |
| `/sources/{slug}.json`、`/sources/{slug}/distly.json` | 自定义源订阅地址 |

## REST API 上传

每次向 `POST /api/upload` 上传一个文件，通过 `Authorization: Bearer <Token>` 鉴权。建议在「设置 → API Token」为 CI 创建独立上传 Token。首次上传会自动创建应用，需使用不限定应用范围的 Token 或管理 Token。

```bash
export DISTLY_URL=http://127.0.0.1:3180
export DISTLY_TOKEN=<上传或管理Token>

# 表单上传
curl --fail-with-body -H "Authorization: Bearer $DISTLY_TOKEN" \
  -F "file=@./app.ipa" -F "changelog=修复若干问题" \
  "$DISTLY_URL/api/upload"

# 或直接发送二进制流（filename 需 URL 编码）
curl --fail-with-body -H "Authorization: Bearer $DISTLY_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @./app.apk \
  "$DISTLY_URL/api/upload?filename=app.apk"
```

可选字段（表单字段或查询参数）：`changelog`、`platform`（`ios`/`android`/`macos`）、`bundleId`、`name`、`version`、`buildNumber`，以及仅管理员可用的 `storageId`、`autoIncrement`。CI 可附加请求头 `X-Distly-Client: ci` 标记来源。

**注意：HTTP 200 不一定代表已发布**，需检查返回 JSON 的 `status`：

| `status` | 含义 |
| --- | --- |
| `published` | 已发布，分享与下载链接见 `links` |
| `duplicate` | 文件哈希相同，复用已有构建 |
| `pending` | 已归档但需管理员在应用详情手动发布（`POST /api/builds/{id}/publish`） |
| `needs_completion` | 缺少字段，按 `missingFields` 提示向 `POST /api/uploads/{taskId}/complete` 补全 |
| `failed` | 失败原因见 `code` 与 `message`（HTTP 非 200） |

大文件或弱网环境可使用分片上传：创建会话 `POST /api/uploads/chunked` → 查询缺片 `GET /api/uploads/chunked/{id}`（`missing`）→ 逐片上传 `PUT .../parts/{index}` → 完成合并 `POST .../complete`（幂等），取消用 `DELETE .../{id}`。

## Docker 部署

```bash
# 方式一：本地源码构建
docker compose up -d --build

# 方式二：GHCR 预构建镜像（支持 linux/amd64 与 linux/arm64）
docker compose -f docker-compose.ghcr.yml pull
docker compose -f docker-compose.ghcr.yml up -d
```

- 默认镜像为 `ghcr.io/ivine/distly:latest`，可用 `DISTLY_IMAGE=ghcr.io/ivine/distly:X.Y.Z` 指定正式版本。
- 容器数据保存在命名卷 `distly-data`（挂载至 `/data`），升级镜像时请保留该卷（勿执行 `docker compose down -v`）。
- 备份恢复与加密依赖 `DISTLY_SECRET_KEY`（未设置时会自动生成并持久化），建议在环境中固定配置。

### 镜像发布

镜像由 `.github/workflows/release-ghcr.yml` 构建并发布到 `ghcr.io/ivine/distly`，仅使用 `GITHUB_TOKEN`：

- **自动发布**：仅推送 `vX.Y.Z` 且主版本号 ≥ 1 的正式标签（如 `v1.0.0`）时触发，执行类型检查、测试、双架构构建与健康检查后推送镜像。低版本或预发布标签不会自动发布。
- **手动构建**：在 GitHub Actions 页面手动运行该工作流，可指定 `version`、`arch`（`both`/`amd64`/`arm64`）和是否推送（`publish=false` 仅测试构建、不写入 GHCR）。
- `latest` 按版本号防回退更新；单架构发布只推送 `-amd64`/`-arm64` 标签，不覆盖多架构版本标签和 `latest`。

## 备份与数据安全说明

- 完整备份覆盖所有本地存储实例中的安装包；恢复前会完成路径、CRC、空间与数据库预检，失败自动回滚，写入过程在独立 Worker 线程执行并支持 ZIP64。
- 删除构建或应用与自动清理共用回收机制：存储文件删除失败时保留数据库记录并返回错误，排除故障后重试即可。

## 开发约定

参与开发请阅读 [AGENTS.md](./AGENTS.md)。
