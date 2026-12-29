# Design

## Context

动机见 `proposal.md`。当前实现要点（已核对代码）：
- `client/src/views/NotesManager.vue` 使用 `el-input` textarea 编辑，`previewMode` 布尔切换预览/编辑，无自动保存；`editorContent` 与已保存内容未区分，切换笔记会丢弃修改。
- `client/src/components/FileBrowser.vue` 已使用 `vue-codemirror` 的 `Codemirror` 组件与 `@codemirror/lang-markdown`，可复用该依赖模式。
- `src/services/notes.js` 提供 list/get/create/update/del，内部通过 `sanitizeName` + `resolvePath` 做 `.md` 后缀补齐与路径穿越校验，但该函数未导出。
- `src/routes/notes.js` 在所有写操作后调用 `sync.triggerBackup()`；`src/services/sync.js` 中 `triggerBackup` 仅检查 `webdavUrl` 与 `syncInProgress`，无最小间隔节流。

## Goals / Non-Goals

**Goals:**
- 用可复用的状态机管理「未保存 / 保存中 / 已保存」，避免自动保存并发与丢改动。
- 用 CodeMirror 实现浅色 Markdown 编辑与三态模式切换，分屏滚动同步简单可靠、无反馈循环。
- 后端 rename/copy 复用既有路径校验，接口风格与现有路由一致。

**Non-Goals:**
- 不做冲突合并、离线队列或本地草稿持久化到 localStorage。
- 不做基于语义行号的预览滚动映射（按比例同步即可）。
- 不改 `data/notes` 文件布局，不引入 zip 导入。

## Decisions

### 1. 自动保存状态机
- 组件内维护 `savedContent`（最近一次成功保存/加载的内容），`isDirty = editorContent !== savedContent`。
- 输入变化后启动 `1500ms` 防抖定时器；`Ctrl/Cmd+S` 通过 window 级 `keydown` 监听（capture）拦截浏览器保存行为并立即触发保存；CodeMirror 内部按键冒泡到 window，无需单独 keymap。
- 保存函数 `flushSave()`：若 `saving` 为真，设置 `pendingResave = true` 并返回；保存完成后若 `pendingResave` 为真且仍 dirty，再触发一次保存，确保不并发。
- 保存成功：`savedContent = 提交时的内容快照`、`lastSavedAt` 更新、刷新列表；保存失败：保留 dirty 状态 + `ElMessage.error`。
- 状态派生：`saving` → 保存中；`isDirty && !saving` → 未保存；否则已保存。保存按钮保留，作为 `flushSave()` 的显式入口。
- 替代方案：每次输入都 PUT（请求过多）；持久化草稿到 localStorage（引入清理与多端冲突问题）。防抖 + 排队更贴合单用户面板。

### 2. CodeMirror 编辑器
- 使用 `Codemirror` + `markdown()` 扩展，浅色默认主题（不带 `oneDark`），通过 `:style` 占满编辑区高度；模式间切换时使用 `v-show` 保留组件实例，避免重新加载内容与丢失滚动位置。
- `editorContent` 双向绑定 `v-model`，保持现有 `renderedContent` 计算属性逻辑不变。
- 需要检查旧 `el-input` 样式迁移到 CodeMirror 后编辑区高度自适应（flex `min-height:0`），避免溢出。

### 3. 三态模式与滚动同步
- 用 `viewMode` 枚举 `'edit' | 'split' | 'preview'` 替代 `previewMode`。打开笔记默认 `'preview'`；移动端（`matchMedia('(max-width: 768px)')`）仅显示编辑/预览两态，若当前为 `'split'` 则按预览展示并允许切换。
- 分屏布局：左右各 50%，各自独立滚动容器，中间分隔线。
- 滚动同步按比例：`ratio = scrollTop / (scrollHeight - clientHeight)`，写入对侧 `scrollTop = ratio * (otherMax)`。使用 `requestAnimationFrame` + `syncing` 标志（写入对侧前设置，对侧 `scroll` 事件到来时因标志跳过并复位），防止双向触发循环。注意需要在对侧滚动容器上监听 `scroll` 事件，CodeMirror 的滚动容器为 `.cm-scroller`。
- 替代方案：按行号/标题锚点映射（实现复杂、对表格/代码块不稳定），比例同步足够且可预测。

### 4. 离开保护
- 切换笔记：`openNote` 前若 `isDirty`，先 `ElMessageBox.confirm('当前笔记有未保存修改，是否放弃？')`，取消则返回。
- 删除/导入覆盖：在原有确认框中追加未保存提醒，或先执行 flush 检查；简单做法是 `handleDelete`/`importFiles` 在 dirty 时并入确认文案并在确认后继续原流程。
- 页面离开：`onBeforeUnmount` 无法阻止，改用 `beforeunload` 事件监听（dirty 时 `e.preventDefault()` 并设置 `returnValue`）；路由切换在 `onBeforeRouteLeave` 中确认（若使用 vue-router 组合式守卫），组件内 `onUnmounted` 移除监听。

### 5. 后端 rename / copy
- `src/services/notes.js` 导出 `rename(oldName, newName)` 与 `copy(name)`，内部复用 `resolvePath` 完成校验：
  - `rename`：解析源路径，不存在抛错；解析目标路径，若已存在抛「目标笔记已存在」；同名视为冲突；`fs.renameSync`。
  - `copy`：解析源路径并读取内容；基础名 `base.replace(/\.md$/, '') + ' 副本.md'`，已存在则依次尝试 `副本 2.md`、`副本 3.md`…（上限保护如 999 后报错）；写入并返回新文件名。
- 路由：
  - `POST /api/notes/:name/rename`，body `{ name }`，校验非空；成功调用 `sync.triggerBackup()` 返回 `{ name: newName }`。
  - `POST /api/notes/:name/copy`，无 body；返回 `{ name }`。
  - 错误沿用现有 400 + `{ error }` 风格。
- 前端右键菜单：在列表项上 `@contextmenu.prevent` 打开自定义菜单或使用 `el-dropdown` 手动触发；记录目标笔记，执行重命名（`ElMessageBox.prompt` 预填当前名，校验非空）、复制（成功后刷新并打开副本）、删除（复用现有删除流程，但针对目标笔记而非当前笔记）。重命名的是当前打开笔记时更新 `currentNote`。

### 6. 备份触发节流
- 在 `src/services/sync.js` 的 `triggerBackup()` 增加 `lastTriggerAt` 最小间隔（如 60 秒）：间隔内跳过触发，依赖既有自动同步周期兜底，避免自动保存导致备份风暴。不改变手动备份与恢复流程。

## Risks / Trade-offs

- [CodeMirror 切换模式时高度计算异常] → 编辑区容器固定 `flex:1; min-height:0`，切换后调用编辑器 `requestMeasure()` 或延迟刷新。
- [滚动同步在内容差异很大时比例漂移明显] → 可接受；实现以无循环、平滑为主，不追求逐行对齐。
- [自动保存与云备份叠加产生大量备份任务] → 通过 `triggerBackup` 最小间隔节流降低频率。
- [复制命名上限或并发写文件] → 上限 999 返回明确错误；单用户面板并发写概率低，写入沿用同步文件 API。
- [rename 后前端状态不同步（当前笔记、列表）] → 接口返回新名称，前端统一以返回值刷新列表并更新 `currentNote`。
