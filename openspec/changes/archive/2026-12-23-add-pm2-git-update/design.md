## Context

现有 `gitworker` 服务在首次部署时通过浅克隆仓库、安装依赖并注册 PM2 进程，记录保存在 `data/workers.json`（含 `repo`、`branch`、`path`、`entry`/`command`、`port`、`type`）。PM2 页面展示这些项目及其运行状态，但缺少更新入口。参见 `proposal.md` 的「Why」。

## Goals / Non-Goals

**Goals:**
- 对由 GitHub 部署的 PM2 实例（Worker / 常规项目）一键更新代码：拉取最新代码 → 安装依赖 → 重启进程
- 进程已不存在时按记录中的配置重新启动，便于恢复
- 提供明确的代码变化结果（旧/新 commit、是否有更新）

**Non-Goals:**
- 不支持更新非面板部署的普通 PM2 进程
- 不管理 Git 凭证（私有仓库沿用服务器现有 git 认证配置）
- 不提供历史版本回滚界面（如需回滚可重新部署）
- 不自动执行构建命令（与现有部署流程保持一致，仅 `npm install`）

## Decisions

- **拉取方式**：使用 `git fetch --depth 1 origin <branch>` + `git reset --hard FETCH_HEAD`，与首次部署的浅克隆保持一致，并覆盖本地未提交改动（前端二次确认中提示）。若目录缺失或不是 git 仓库，则删除残留目录并重新 `git clone --depth 1`。
- **依赖安装**：`npm install` 失败只记录警告并继续重启，与部署流程当前容错策略一致。
- **PM2 重启**：优先 `client.restart(name)` 直接复用现有进程配置；PM2 中不存在该进程时，从记录重建与部署时相同的启动选项（Worker: npx wrangler dev；常规项目: 解析后的启动命令 + PORT 环境变量）并 `client.start`。
- **路径安全**：沿用 `removeProject` 的校验方式，记录路径必须位于 `data/workers` 内，否则回退到按名称解析的目录。
- **并发控制**：独立 `updating` 集合并与 `deploying` 互相排斥，避免同一项目同时部署和更新。
- **接口返回**：`{ success: true, name, repo, branch, previousCommit, commit, updated, restarted }`；`updated` 表示 commit 是否发生变化。
- **前端超时**：更新可能包含网络拉取与依赖安装，前端使用现有 `postWithTimeout`（约 150s）并在按钮上展示加载状态。

## Risks / Trade-offs

- [本地修改被丢弃] → 更新前二次确认提示会覆盖本地改动；工作区重置为远端最新代码
- [私有仓库认证失败] → 直接返回 git 的失败原因，由用户在服务器配置凭证
- [`npm install` 失败但进程已重启] → 记录警告日志并返回成功，用户可从响应/日志排查
- [更新与部署竞态] → 同一项目名称通过 `deploying`/`updating` 集合互斥，返回"正在部署或更新中"

## Migration Plan

无数据结构变更，直接部署后端与前端即可；更新失败时原代码目录仍保留（仅启动失败不会删除项目目录），可再次更新或手动处理。
