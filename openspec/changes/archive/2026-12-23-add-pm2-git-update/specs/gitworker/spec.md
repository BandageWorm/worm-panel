# Spec Delta

## Purpose

支持从 GitHub 仓库部署 Worker 项目并在 VPS 本地运行：面板负责 clone 仓库、安装依赖，并通过 PM2 托管进程；部署后的项目支持一键从 GitHub 更新代码。

## ADDED Requirements

### Requirement: 从 GitHub 更新已部署项目代码

系统 SHALL 支持在 PM2 页面为通过 GitHub 部署的项目（Worker 与常规项目）一键更新代码：拉取记录分支的最新提交、重置工作区、安装依赖并重启对应 PM2 进程。

#### Scenario: 更新已部署项目

- **WHEN** 已认证用户发送 POST /api/gitworker/projects/:name/update
- **THEN** 系统在项目目录执行 `git fetch --depth 1 origin <branch>` 并重置到最新提交，执行 `npm install`，重启 PM2 中对应进程，返回 `name`、`repo`、`branch`、`previousCommit`、`commit`、`updated`、`restarted`

#### Scenario: 已是最新代码

- **WHEN** 更新前后项目 HEAD 提交相同
- **THEN** 系统仍重启 PM2 进程，响应中 `updated` 为 false，并返回当前 commit 短哈希

#### Scenario: 进程不存在时恢复启动

- **WHEN** 项目记录存在但 PM2 中已无对应进程
- **THEN** 系统按项目记录重建启动配置（Worker 使用 wrangler dev，常规项目使用记录的启动命令与端口）并启动进程，响应中 `restarted` 为 true

#### Scenario: 代码目录缺失或损坏

- **WHEN** 项目目录不存在或不是 git 仓库
- **THEN** 系统按记录中的仓库地址与分支重新 clone，安装依赖并启动/重启 PM2 进程

#### Scenario: 项目不存在或不是 GitHub 部署项目

- **WHEN** 请求更新的项目名未在部署记录中
- **THEN** 系统返回错误，不执行 git 与 PM2 操作

#### Scenario: 部署或更新进行中

- **WHEN** 同一项目正在部署或更新时再次发起更新
- **THEN** 系统返回可读错误，不并发执行操作

#### Scenario: 更新失败

- **WHEN** git 拉取或 PM2 重启/启动失败
- **THEN** 系统返回失败原因，且不删除项目代码目录与部署记录

### Requirement: PM2 页面更新入口

系统 SHALL 在 PM2 页面对 GitHub 部署的项目提供"更新"操作入口。

#### Scenario: 进程列表行更新按钮

- **WHEN** 用户在 PM2 进程列表中看到由 GitHub 部署的项目行并点击"更新"
- **THEN** 页面弹出二次确认，确认后调用更新接口并显示加载状态，成功后提示更新结果并刷新列表与项目状态

#### Scenario: Git 部署项目栏更新按钮

- **WHEN** 用户在"Git 部署项目"栏点击某项目的"更新"并确认
- **THEN** 页面调用更新接口，完成后刷新进程列表与项目状态

#### Scenario: 非 GitHub 部署进程

- **WHEN** PM2 进程列表中是不由 GitHub 部署的普通进程
- **THEN** 该行不显示"更新"按钮
