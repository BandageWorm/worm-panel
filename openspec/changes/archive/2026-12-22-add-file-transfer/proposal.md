# Proposal

## Why

面板现有的「文件直链」面向登录用户手动操作：管理接口依赖 48 小时过期的登录 JWT，过期仅拒绝下载而不删除物理文件，列表中也保留过期记录。这对外部脚本或第三方系统经 HTTPS 上传临时文件不友好：调用方无法长期持有登录令牌，且过期文件会持续占用磁盘、留下记录。为此在文件管理模块内扩展一个独立的「文件中转」能力：外部系统用专用 API Key 调用上传接口，文件默认 10 天后自动物理删除且不留痕迹，面板内单独一个标签页管理。

## What Changes

- 新增「文件中转」独立存储区 `data/transfer/`（`files/<token>` + `index.json`），与现有直链存储 `data/directlink/` 隔离。
- 新增中转专用 API Key：在面板「文件中转」标签页生成、重置、复制，明文保存在 `config.json`；外部调用使用 `Authorization: Bearer <key>`（兼容 `X-API-Key`），与面板登录 JWT 互不通用。
- 新增接口 `POST /api/transfer/upload`（`multipart/form-data`，单文件字段 `file`）：单文件硬上限 100MB；默认 10 天过期，支持 `expiresInDays` 覆盖（1~30 天）；返回 token、完整直链 URL、大小、MD5、原始文件名、创建时间、过期时间；超限返回 413，鉴权失败返回 401。
- 新增接口 `DELETE /api/transfer/:token`（API Key 鉴权），供调用方提前删除中转文件。
- 中转文件通过现有公开下载端点 `/d/:token[/:filename]` 免鉴权下载，支持 Range 断点续传，过期后返回 404。
- 过期自动清理：后台定时扫描 + 下载/列表时懒清理，过期即删除物理文件并从索引中移除记录（列表不留过期项），同时清理索引中不存在的孤儿文件。
- 面板反代 `client_max_body_size` 取 `max(uploadMaxSize, 100)`，避免系统设置的上传上限小于 100MB 时中转上传被 nginx 以 413 提前拦截（直链与文件管理仍按 `uploadMaxSize` 限制）。
- 前端文件管理页新增第三个标签页「文件中转」：API Key 管理、接口地址与接口指南入口、中转文件列表（文件名、大小、创建时间、剩余有效期、复制链接、下载、删除），不提供页面内上传。
- 新增 `docs/transfer-api.md` 接口使用指南，供外部调用方查阅：端点、鉴权头、curl/脚本示例、请求与响应字段、100MB 限制、过期规则、错误码、下载与断点续传说明。

### 模块边界

- **做什么**：中转 API Key 的生成/重置/校验；接口上传与删除；中转文件独立存储与索引；默认 10 天过期与自动物理删除；公开下载复用；面板标签页管理与接口使用指南；反代上传体积上限适配。
- **不做什么**：不改变现有「文件直链」的过期语义（过期仅拒绝下载、不自动删除、列表保留记录均保持现状）；不在「文件中转」标签页提供页面内上传；不支持多 API Key/多用户、配额、调用频率限制、预签名 URL、分片上传；不强制拒绝 HTTP 请求（接口本身两种模式均可达，文档引导使用 HTTPS 地址）；不修改登录认证与 JWT 机制。

## Capabilities

### New Capabilities

- `file-transfer`: 文件中转能力，覆盖 API Key 鉴权、接口上传（≤100MB）、默认 10 天过期与自动物理删除不留痕迹、提前删除、公开直链下载、面板标签页列表与管理、接口使用指南。

### Modified Capabilities

（无。现有 `direct-link-download` 规格的行为保持现状，不产生需求变更。）

## Impact

- 新增后端：`src/services/transfer.js`（存储、索引、过期清理、API Key 管理）、`src/routes/transfer.js`（上传/删除/列表接口与 API Key 校验、管理端接口）。
- 修改后端：`src/index.js`（挂载 `/api/transfer`、公开下载兼容中转 token）、`src/routes/directlink.js`（抽取可复用的下载流处理供中转复用）、`src/services/config.js`（新增中转 API Key 字段）、`src/routes/settings.js` 与 `src/services/nginx.js`（反代上传体积上限取 `max(uploadMaxSize, 100)`）、`app.js`（启动/停止清理定时器）。
- 新增前端：`client/src/views/TransferManager.vue`；修改 `client/src/views/FileManager.vue`（新增 `transfer` 标签页）与 `client/src/api/index.js`（管理端 API 封装）。
- 新增文档：`docs/transfer-api.md`（部署脚本不排除 `docs/`，会随部署同步到服务器）。
- 新增运行时数据：`data/transfer/`（`files/`、`index.json`）；`data/config.json` 新增中转 API Key 字段。
- 依赖：无新增，复用现有 `multer`、`crypto`、`fs`、`fs.createReadStream`。
