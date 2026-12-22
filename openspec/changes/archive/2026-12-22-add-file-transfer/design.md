# Design

## Context

参见 `proposal.md` 的动机与 `specs/file-transfer/spec.md` 的行为契约。当前相关实现约束：

- 现有直链位于 `src/services/directlink.js`、`src/routes/directlink.js`，存储 `data/directlink/`，索引为单文件 JSON（`token -> meta`），过期仅由 `publicDownload` 调用 `isExpired` 懒判断，无定时删除。
- 公开下载 `GET /d/:token[/:filename]` 在 `src/index.js` 注册于 SPA fallback 之前，含完整 Range 处理逻辑（`publicDownload`）。
- 登录鉴权为 JWT，48 小时过期，改密码后全部失效（`tokensValidAfter`）；管理接口统一走 `src/middleware/auth.js`。
- 上传大小上限来自 `config.getSettings().uploadMaxSize`（默认 500，可调 1~20480），面板反代 `client_max_body_size` 随之生成并由 `nginx.applyClientMaxBodySize` 同步（`src/routes/settings.js`）。
- 后台定时任务模式参考 `src/services/metrics.js` / `alerts.js`：`start()` 内 `setInterval(...).unref()`，在 `app.js` 启动流程调用，退出时 `stop()`。
- 前端文件管理页 `client/src/views/FileManager.vue` 用 `TABS` 数组 + `el-tab-pane` + URL 查询参数 `tab` 驱动；API 封装集中在 `client/src/api/index.js`。

## Goals / Non-Goals

**Goals:**

- 与直链生命周期彻底隔离：中转使用独立目录、独立索引、独立服务与路由，删除/清理只影响 `data/transfer/`。
- 外部调用方凭长期有效的 API Key 上传并获取可公开访问的直链；Key 可在面板内随时重置。
- 过期即删除：物理文件与索引记录一起清除，列表不留过期项；上传中断产生的孤儿文件也会在安全延迟后被清理。
- 100MB 上传在 standalone HTTPS 与 proxy（nginx 反代 HTTPS）两种模式下均能到达 Node，不被 nginx 413 拦截。
- 面板内新增第三个标签页「文件中转」，并内置接口指南查看/复制入口。

**Non-Goals:**

- 不修改现有直链的存储格式、过期语义、管理接口与前端「文件直链」标签页行为（仅抽取可复用的下载流处理）。
- 不支持多 API Key、权限分级、配额统计、调用频率限制、分片上传、预签名 URL。
- 不在「文件中转」标签页提供页面内上传。
- 不强制拒绝 HTTP 请求；HTTPS 由部署模式提供（standalone 自签或 proxy 正式证书），文档引导使用 HTTPS 地址。
- 不做历史 HTTP 日志中 token 的脱敏（属于全局日志行为，非本次范围）。

## Decisions

### 1. 独立存储与索引

新增 `src/services/transfer.js` 管理 `data/transfer/files/` 与 `data/transfer/index.json`，meta 结构沿用直链：`{ originalName, size, mime, md5, createdAt, expiresAt }`。物理文件名仍为随机 token，原始名仅存元数据。

**理由**：直链记录允许永久/手动过期且列表保留过期项，中转必须过期即删，两者在同索引会让列表、过期判断、清理互相干扰。独立后清理任务只触碰 transfer 目录。

**备选**：复用 `data/directlink/index.json` + `source` 字段区分——被否，需在列表/清理/前端多处分支，且清理风险波及直链。

### 2. 独立 API Key 与鉴权中间件

在 `DEFAULT_CONFIG`（`src/services/config.js`）新增 `transferApiKey: null`。Key 形如 `wp_` + 24 字节随机数的 hex（约 51 字符），由 `transfer` 服务生成并写入 `config.json`，明文存储便于面板展示复制；校验使用 `crypto.timingSafeEqual`（长度不等直接失败）。

新增中间件 `requireTransferKey`：读取 `Authorization: Bearer <key>` 或 `X-API-Key`，校验通过后 `next()`，否则 401。`DELETE /api/transfer/:token` 接受 API Key 或有效登录 JWT（任一通过即可，JWT 复用 `src/middleware/auth.js`）。

**理由**：外部系统不能依赖 48h 过期且改密即失效的登录 JWT；独立 Key 与登录态解耦，重置即失效，实现成本低。

**备选**：登录换取 JWT（外部方需保存面板账号密码，每 48h 重登）——被否；预签名/一次性上传 URL——过重；Key 哈希存储——面板无法再次展示复制，与"基础防护"基线及使用便利性不符，放弃。

### 3. 路由布局（`src/routes/transfer.js`）

路由整组挂载在 `/api/transfer`，按端点单独挂鉴权中间件（不走全局 `authMiddleware`）：

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `POST /api/transfer/upload` | API Key | multipart 单文件字段 `file`，可选 `expiresInDays`（表单字段或 query） |
| `DELETE /api/transfer/:token` | API Key 或 JWT | 调用方/面板提前删除 |
| `GET /api/transfer` | JWT | 管理端列表（先懒清理再返回未过期项，附带完整 URL） |
| `GET /api/transfer/key` | JWT | 查看当前 Key（未生成返回 `null`） |
| `POST /api/transfer/key` | JWT | 生成或重置 Key，返回新 Key |
| `GET /api/transfer/guide` | JWT | 读取 `docs/transfer-api.md` 原文，供面板展示/复制 |

静态段路由（`/upload`、`/key`、`/guide`）在 `/:token` 之前注册，避免被参数段吞掉。

`src/index.js` 中移除对 `/api/directlink` 式统一中间件的依赖：挂载 `app.use('/api/transfer', transferRoute.router)`；`app.get('/d/:token...')` 的 `publicDownload` 改为同时兼容中转 token。

### 4. 上传接口实现

- 复用 multer diskStorage 直写 `data/transfer/files/`，`filename` 回调生成 token（`transfer.generateToken()`，跨 transfer 与 directlink 两个索引查重，保证全局唯一，公开下载查找无歧义）。
- `limits.fileSize = 100 * 1024 * 1024` 固定硬上限（`TRANSFER_MAX_MB = 100`）；`LIMIT_FILE_SIZE` → 413，无文件 → 400。
- 原始文件名沿用 latin1→utf8 解码（与直链一致）；MD5 用流式 `computeMd5`；`expiresInDays` 缺省为 10，校验必须为 1~30 的整数，非法时删除已落盘临时文件并返回 400（Multer 字段顺序不确定，不能假设能先读到参数）。
- 写记录失败时 `unlink` 已落盘文件；成功响应返回 `{ success, token, url, originalName, size, mime, md5, createdAt, expiresAt }`，URL 拼接沿用 `x-forwarded-proto` / `x-forwarded-host` 兼容逻辑（抽成共享 helper 或复制 small 逻辑）。

### 5. 公开下载兼容

抽取 `publicDownload` 中的 Range/流式发送逻辑为共享函数（如 `src/utils/download.js` 的 `sendFileWithRange(req, res, meta, fp)`），`publicDownload` 负责查找：

1. 先查 `transfer.get(token)`：若存在且已过期 → 调用清理删除该条与物理文件，返回 404；存在且未过期且文件存在 → 发送；文件缺失 → 视为脏记录，删除记录并 404。
2. 否则查直链逻辑（保持现有行为不变：过期仅返回 404，不删文件/记录）。
3. token 两边都无 → 404。

**理由**：直链与中转对调用方呈现统一的 `/d/:token[/:filename]` 下载形态，Range/文件名/Accept-Ranges 行为完全一致，避免重复实现 Range 解析。

### 6. 过期清理与孤儿文件

`src/services/transfer.js` 提供：

- `cleanup()`：读索引，遍历记录，删除「已过期」或「物理文件不存在」的条目及其物理文件，写回索引（无变化则不写）；返回 `{ removed, orphans }`。
- 孤儿清理：列出 `files/` 目录，删除不在索引中的文件，但仅当文件 `mtime` 早于 `ORPHAN_GRACE_MS`（10 分钟）才删除，避免误删正在上传（已落盘但尚未写索引）的大文件。
- 触发时机：
  - `app.js` 启动 `transfer.start()`：立即 `cleanup()` 一次，然后 `setInterval(cleanup, 5 分钟).unref()`；`SIGTERM`/`SIGINT`/`exit` 时 `stop()`（只清定时器）。
  - 懒清理：`GET /api/transfer`、`DELETE /api/transfer/:token` 与下载命中过期 token 时顺手删除该条记录与文件，保证列表不留过期项、过期链接立即 404。
- 索引读写在单进程事件循环内用同步 IO（与直链一致）；删除不存在的文件忽略错误；日志只记录清理数量，不打印文件名或 token。

### 7. 反代上传体积适配

新增辅助函数（如 `nginx.effectiveBodyLimitMb()`）计算 `Math.max(Number(uploadMaxSize) || 500, 100)`，用于：

- `generateSelfConfig` 中的 `client_max_body_size`；
- `applyClientMaxBodySize` 的 size 参数（并在 `src/routes/settings.js` 保存设置时、以及 proxy 模式初始化写入面板配置时使用同一值）。

文件管理/直链 multer 的 `maxUploadMb()` 仍读 `uploadMaxSize`，不受此改动影响。其他自定义反代模板中的固定 `500M` 属于用户站点，不改动。

**理由**：中转接口固定 100MB 上限，若 `uploadMaxSize` 被调到小于 100，nginx 会先于 Node 返回 413。取 max 既保留用户对普通上传的限制，又保证中转可用。

### 8. 前端「文件中转」标签页

- `FileManager.vue`：`TABS` 增加 `'transfer'`，新增 `el-tab-pane label="文件中转" name="transfer"`（`v-if` 懒挂载 `TransferManager.vue`）。旧书签 `/files?tab=transfer` 自动生效。
- `TransferManager.vue`：
  - 顶部卡片：上传接口地址（`location.origin + '/api/transfer/upload'`）复制按钮、「接口指南」按钮（调用 `GET /api/transfer/guide` 在弹窗中展示原文并支持一键复制）。
  - API Key 区：显示 Key（默认掩码，可切换明文）、复制、生成/重置（重置带 `ElMessageBox` 二次确认）。
  - 文件表格：文件名、大小、创建时间、过期时间、MD5（点击复制）、操作（复制直链、打开、删除带确认）；空状态提示"暂无中转文件"；头部刷新按钮。
  - 不放置上传表单/上传按钮；沿用现有响应式媒体查询与 `useAsyncData`/`useFormat`。
- `client/src/api/index.js` 增加：`getTransferKey`、`resetTransferKey`、`listTransferFiles`、`deleteTransferFile`、`getTransferGuide`（均为 JWT 管理接口）。

### 9. 接口指南文档

新增 `docs/transfer-api.md`（部署脚本排除列表不含 `docs/`，会同步到服务器 `/opt/worm-panel/docs/`），章节包括：概览、鉴权（两种请求头、Key 获取与重置位置）、上传接口（URL、multipart 字段、`expiresInDays` 1~30 默认 10、100MB 上限）、响应示例与字段表、curl 示例、Python/Node 脚本示例、下载链接与 Range 说明、提前删除接口、错误码表（400/401/404/413）、注意事项（HTTPS 地址、过期自动删除、公开链接不可猜测）。面板通过 `GET /api/transfer/guide` 读取同一文件，保持单一事实来源。

## Risks / Trade-offs

- **[multipart 解析时 `expiresInDays` 非法已落盘]** → 校验失败立即 `unlink` 临时文件并返回 400；写索引失败同样清理；孤儿清理兜底。
- **[孤儿清理误删正在上传的文件]** → 仅清理 `mtime` 超过 10 分钟的孤儿文件。
- **[中转与直链 token 碰撞]** → 中转生成 token 时同时查重两个索引；下载查找先 transfer 后 directlink。
- **[清理与读写在异步 MD5 计算期间交错]** → `add()` 内部重新读取最新索引再写入；删除不存在的文件静默忽略。
- **[`config.json` 明文存储 API Key]** → 符合项目"基础防护"基线；面板可重置使旧 Key 立即失效；Key 不出现在日志与列表中。
- **[用户手动修改 nginx 站点导致 `client_max_body_size` 与 max 值不一致]** → 修改系统设置会重新同步；文档/界面可提示重建面板站点配置。
- **[公开下载日志记录 `/d/<token>` 路径、删除接口日志记录 token 路径]** → 属于现有全局 HTTP 日志行为，本次不改造；如需彻底去痕可作为后续增强。
- **[无频率限制/配额，Key 泄露可被滥用]** → 定位为自用工具，Key 可随时重置；限速与配额不在本次范围。
- **[既有直链行为误伤]** → `publicDownload` 抽取后保持直链分支语义不变，并为下载逻辑补充回归测试覆盖。

## Migration Plan

- 无需数据迁移：旧配置缺少 `transferApiKey` 时按 `null` 处理；`data/transfer/` 按需创建。
- 部署：按项目约定执行 `scripts/deploy-ssh.sh`（同步代码、构建前端、重启服务），部署后自检中转接口鉴权与上传/过期清理行为。
- 回滚：移除新增服务/路由/前端标签页与文档，并将 nginx 面板配置的 `client_max_body_size` 恢复为 `uploadMaxSize`；现有直链数据与配置不受影响。
