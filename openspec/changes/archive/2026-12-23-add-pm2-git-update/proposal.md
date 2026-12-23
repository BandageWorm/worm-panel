## Why

PM2 页面已经支持从 GitHub 部署 Worker 与常规项目，但部署完成后代码更新仍需登录服务器手动执行 `git pull`、安装依赖并重启进程。需要为这些由 GitHub 部署的 PM2 实例提供面板内一键更新代码的能力。

## What Changes

- **后端** `src/services/gitworker.js`：抽取部署与更新共用的 PM2 启动参数构造逻辑，新增 `updateProject(name)` — 校验项目记录与路径，拉取远端分支最新代码并重置工作区，安装依赖后重启对应 PM2 进程（进程不存在时按原配置重新启动）。
- **后端** `src/routes/gitworker.js`：新增 `POST /api/gitworker/projects/:name/update` 接口。
- **前端** `client/src/views/Pm2Manager.vue`：在 PM2 进程列表行（仅 GitHub 部署项目）与"Git 部署项目"栏提供"更新"操作，带二次确认、加载状态与结果反馈。
- **规格**：在 `gitworker` 能力中补充代码更新相关需求与场景。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `gitworker`: 新增已部署项目从 GitHub 更新代码（拉取、依赖安装、重启 PM2 进程）的行为要求。

## Impact

- 修改文件：`src/services/gitworker.js`、`src/routes/gitworker.js`、`client/src/views/Pm2Manager.vue`
- 新增接口：`POST /api/gitworker/projects/:name/update`
- 复用现有 `data/workers.json` 记录，无数据迁移；不改变部署、删除与普通 PM2 进程的现有行为。
