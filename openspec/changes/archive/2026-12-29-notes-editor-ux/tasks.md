# Tasks

## 1. 后端笔记重命名与复制

- [x] 1.1 在 `src/services/notes.js` 实现并导出 `rename(oldName, newName)`：校验源存在、目标非空/合法/不冲突（相同名称也视为冲突）、自动补全 `.md` 后缀，通过现有 `resolvePath` 防路径穿越；用 node 脚本验证正常重命名、冲突报错与 `../` 被拒绝。
- [x] 1.2 在 `src/services/notes.js` 实现并导出 `copy(name)`：读取源内容，生成「原名 副本.md」并在冲突时追加序号（上限 999 报错）；用 node 脚本验证首次复制、目标已存在时递增序号以及源不存在报错。
- [x] 1.3 在 `src/routes/notes.js` 增加 `POST /:name/rename`（body `{ name }`，校验非空）与 `POST /:name/copy`，成功调用 `sync.triggerBackup()` 并返回新文件名，失败返回 400 `{ error }`；用 curl 或 node 请求验证接口返回值与错误码（必要时在 WSL2 启动本地服务）。

## 2. 云备份触发节流

- [x] 2.1 在 `src/services/sync.js` 的 `triggerBackup()` 增加最小触发间隔（60 秒）并记录上次触发时间，间隔内跳过；用 node 校验 `triggerBackup` 连续调用不会重复触发 `backup`，且手动备份流程不受影响。

## 3. CodeMirror 编辑器与三态模式

- [x] 3.1 在 `client/src/views/NotesManager.vue` 用 `vue-codemirror` + `@codemirror/lang-markdown`（浅色主题）替换 textarea，保持 `v-model` 绑定与 Markdown 预览渲染不变；构建前端（`client` 目录 `npm run build`）通过并在页面验证语法高亮与输入正常。
- [x] 3.2 将 `previewMode` 改为 `viewMode`（`edit` / `split` / `preview`），打开笔记默认 `preview`，工具栏提供三态切换；桌面分屏左右各 50% 各自滚动，视口 ≤768px 时退化为单栏编辑/预览切换；构建并在桌面与移动端宽度下验证布局与功能。
- [x] 3.3 实现分屏滚动同步：按滚动比例双向同步编辑区 `.cm-scroller` 与预览区滚动位置，使用 `requestAnimationFrame` + 同步标志防止循环触发；在页面验证两侧滚动互相跟随且无抖动或循环。

## 4. 自动保存与离开保护

- [x] 4.1 拆分 `savedContent` 与 `isDirty`，实现 1500ms 防抖自动保存、保存排队（`saving` + `pendingResave`，不并发）、保存态显示「未保存 / 保存中 / 已保存」以及失败时保留未保存并提示；在页面验证停输自动保存、连续输入只产生一次后续保存、断开后端模拟失败后状态正确。
- [x] 4.2 增加 `Ctrl/Cmd+S` 立即保存（window 级 keydown capture，阻止浏览器默认保存行为）并保留保存按钮；在页面验证快捷键生效且不弹出浏览器保存对话框。
- [x] 4.3 实现离开保护：dirty 时切换笔记、删除当前笔记、导入覆盖前先确认；注册 `beforeunload` 与路由离开守卫（组件卸载时清理）；在页面验证取消确认后保留原内容、确认后流程继续、刷新弹出浏览器确认。

## 5. 列表右键菜单

- [x] 5.1 在笔记列表项增加右键菜单（重命名 / 复制 / 删除）：重命名用输入框预填当前名并调用 rename 接口，复制调用 copy 接口并打开副本，删除复用确认流程；当前笔记被重命名时同步更新 `currentNote` 并刷新列表；在页面验证三种操作及错误提示（重名冲突、空名称）。

## 6. 集成验证与部署

- [x] 6.1 执行 `cd client && npm run build` 确认前端构建无错误，并在 WSL2 启动 `node app.js` 后通过浏览器验证自动保存、分屏滚动同步、右键菜单、批量拖拽导入与移动端布局全流程。
- [x] 6.2 执行 `wsl -e bash -lc "bash /mnt/d/script/worm_panel/scripts/deploy-ssh.sh"` 部署并确认部署后自检全部通过。

## Workflow follow-up

- 归档前先用 `openspec validate notes-editor-ux` 校验变更。
- 归档时将 `specs/notes/spec.md` 增量同步到主规格 `openspec/specs/notes/spec.md` 后归档。
