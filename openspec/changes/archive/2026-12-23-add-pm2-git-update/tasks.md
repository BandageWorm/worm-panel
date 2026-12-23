# Tasks

## 1. 后端更新逻辑与接口

- [x] 1.1 重构 `src/services/gitworker.js`：抽取记录路径解析 `resolveRecordPath`（复用并替换 `removeProject` 中的重复逻辑）与 PM2 启动参数构造函数 `buildWorkerPm2Options`/`buildGenericPm2Options`，部署流程复用同一套参数构造；验证：`npm run lint` 通过且部署逻辑行为不变
- [x] 1.2 在 `src/services/gitworker.js` 实现 `updateProject(name)`：校验名称与部署记录、`deploying`/`updating` 互斥、目录缺失或非 git 时重新 clone、否则 `git fetch --depth 1 origin <branch>` + `git reset --hard FETCH_HEAD`、`npm install`（失败仅告警）、PM2 进程存在则 restart 不存在则按记录重建配置 start、返回前后 commit 与 updated/restarted；验证：使用临时目录/本地仓库或代码审查确认各分支错误处理符合规格
- [x] 1.3 在 `src/routes/gitworker.js` 新增 `POST /projects/:name/update` 路由调用 `updateProject` 并返回结果，错误返回 500 与可读消息；验证：路由检查鉴权继承 `/api/gitworker`，语法/ lint 通过

## 2. 前端 PM2 页面更新入口

- [x] 2.1 在 `client/src/views/Pm2Manager.vue` 的进程列表操作列中，仅为 GitHub 部署项目（`isDeployedProject`）添加"更新"按钮；在"Git 部署项目"栏为每个项目添加"更新"按钮；验证：普通进程行无更新按钮，按钮宽度/移动端布局不溢出
- [x] 2.2 实现 `handleUpdateProject(project)`：二次确认（提示会覆盖本地未提交改动）、调用 `postWithTimeout('/gitworker/projects/:name/update', {}, 150000)`、加载状态防止重复点击、成功提示"更新到 commit"或"已是最新代码并重启"、失败显示原因、完成后刷新进程列表与项目列表；验证：`cd client && npm run build` 构建通过

## 3. 验证与部署

- [x] 3.1 运行 `npm test`、`npm run lint`、`cd client && npm run build`，确认全部通过且无新增 lint 错误；验证：命令退出码均为 0
- [x] 3.2 执行 `bash /mnt/d/script/worm_panel/scripts/deploy-ssh.sh`（Windows 下通过 `wsl -e bash -lc ...`）完成部署并查看部署自检结果；验证：systemd 服务 active、部署步骤无失败，失败时记录具体步骤与原因

## Workflow follow-up

- 部署验证通过后归档 `add-pm2-git-update` 变更（先同步 delta specs 到主 specs，再归档）。
- 归档后运行 `openspec validate add-pm2-git-update` 与 `openspec list --json` 确认变更归档且规格通过校验。
