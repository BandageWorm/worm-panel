# Tasks

## 1. 中转服务与存储基础

- [x] 1.1 在 `src/services/config.js` 的 `DEFAULT_CONFIG` 增加 `transferApiKey: null`，并在新增的 `src/services/transfer.js` 中实现目录初始化（`data/transfer/files`、`data/transfer/index.json`）、API Key 生成（`wp_` + 24 字节 hex）、读取与 `timingSafeEqual` 校验、token 生成（跨 transfer 与 directlink 索引查重）；验证：单元测试覆盖旧配置无字段时默认值生效、Key 生成格式、校验正确/错误 Key、token 不与直链冲突
- [x] 1.2 在 `src/services/transfer.js` 中实现记录新增/获取/列表/删除、`isExpired`、MD5 流式计算、`cleanup()`（删除过期记录与物理文件、清理索引中不存在的文件且仅删除 `mtime` 超过 10 分钟的孤儿）；验证：单元测试覆盖过期删除后文件与索引均消失、未过期记录保留、10 分钟内的孤儿文件保留、超时孤儿文件被删除
- [x] 1.3 在 `app.js` 启动流程接入 `transfer.start()`（启动时立即清理一次 + 5 分钟间隔 `setInterval().unref()`），并在 `SIGTERM`/`SIGINT`/`exit` 中停止定时器；验证：启动日志与测试确认定时器创建且 unref、进程退出不被阻塞、清理调用一次

## 2. 公开下载兼容与中转接口

- [x] 2.1 将 `src/routes/directlink.js` 的 Range/文件名/流式发送逻辑抽取为 `src/utils/download.js` 的公共函数，重构直链 `publicDownload` 调用它并保持直链现有行为（过期仅 404 不删文件记录）；验证：现有直链下载行为与 Range 测试通过，`npm test` 不回归
- [x] 2.2 让 `/d/:token[/:filename]` 的 `publicDownload` 同时支持中转 token：命中 transfer 记录且未过期则发送，已过期或文件缺失则删除记录/文件并 404；先查 transfer 再查 directlink；验证：单元/集成测试覆盖中转正常下载、过期 lazy 清理后 404、不存在 token 404、直链下载行为不变
- [x] 2.3 新增 `src/routes/transfer.js` 并在 `src/index.js` 挂载 `/api/transfer`：`POST /upload`（API Key、multer 100MB 硬上限、`expiresInDays` 默认 10 且限 1~30 整数、非法或落盘失败清理临时文件、返回 token/url/name/size/mime/md5/createdAt/expiresAt）、`DELETE /:token`（API Key 或 JWT）、`GET /`（JWT 列表懒清理后返回未过期项与完整 URL）、`GET /key` 与 `POST /key`（JWT 查看/重置）、`GET /guide`（JWT 读取指南原文）；验证：集成测试覆盖 401（缺/错 Key、未登录管理接口）、413 超限、400 缺文件/非法过期参数、上传成功字段、删除成功与 404、列表不含过期项
- [x] 2.4 编写 `docs/transfer-api.md`（概览、鉴权头、上传端点与字段、`expiresInDays` 规则、100MB 限制、响应示例、curl 与脚本示例、下载与 Range、提前删除、错误码 400/401/404/413、注意事项）；验证：对照实际路由实现核对每个字段与状态码，并实际执行文档中的 curl 示例确认可用

## 3. 面板反代上传体积适配

- [x] 3.1 在 `src/services/nginx.js` 实现面板站点上传体积计算 `max(uploadMaxSize, 100)` 并用于自管配置生成（`generateSelfConfig` 等）与 `applyClientMaxBodySize` 调用方（`src/routes/settings.js` 保存设置处）；文件管理与直链 multer 仍按 `uploadMaxSize` 限制；验证：单元测试验证 `uploadMaxSize=50` 生成 `client_max_body_size 100M`、`=500` 生成 `500M`，且直链超 `uploadMaxSize` 仍返回 413

## 4. 前端「文件中转」标签页

- [x] 4.1 在 `client/src/api/index.js` 增加 `getTransferKey`、`resetTransferKey`、`listTransferFiles`、`deleteTransferFile`、`getTransferGuide` 封装；验证：函数使用现有 `get/post/del` 与 JWT 头，前端构建通过
- [x] 4.2 新增 `client/src/views/TransferManager.vue`：接口地址展示与复制、接口指南弹窗（展示与复制原文）、API Key 展示/掩码切换/复制/生成与重置（二次确认）；页面不包含任何上传表单或上传按钮；验证：组件挂载后能加载 Key 与指南，重置触发确认后刷新 Key
- [x] 4.3 在 `TransferManager.vue` 完成中转文件表格（文件名、大小、创建时间、过期时间、MD5 点击复制、复制直链/打开/删除带确认、空状态、刷新按钮、响应式样式），并在 `FileManager.vue` 的 `TABS` 与 `el-tab-pane` 中加入 name `transfer`、label `文件中转`；验证：`cd client && npm run build` 成功，切换标签页 URL 同步为 `tab=transfer`，过期文件刷新后不显示，移动端宽度下布局正常

## 5. 集成验证与部署

- [x] 5.1 运行 `npm test`、`npm run lint` 与 `cd client && npm run build`，确认全部中转相关单元/集成测试与既有测试通过、前端构建产物更新；验证：命令退出码均为 0，无新增 lint 错误
- [x] 5.2 执行 `scripts/deploy-ssh.sh` 完成部署并做部署后自检：生成 Key 后实测外部上传（含中文文件名与 `expiresInDays`）、通过 `/d/:token` 下载与 Range 请求、缺 Key 401、超 100MB 413、非法过期参数 400、删除后 404、过期后文件与记录自动清理；验证：systemd 服务 active、自检各项结果符合预期，任一失败明确报告步骤与原因

## Workflow follow-up

- 部署验证通过后归档 `add-file-transfer` 变更（先同步 delta specs 到主 specs，再归档）。
- 归档后运行 `openspec validate --change` 与 `openspec list --json` 确认变更归档且规格通过校验。
