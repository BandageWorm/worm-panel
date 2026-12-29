## Purpose

在面板中提供 Markdown 记事本能力，笔记以文件形式存储于 data/notes 目录，支持列表、读取与写入。

## Requirements

### Requirement: 笔记存储

系统 SHALL 将笔记以 .md 文件形式存储在 data/notes/ 目录，支持文件系统直接读写。

#### Scenario: 笔记目录初始化
- **WHEN** 面板首次启动
- **THEN** 系统确保 data/notes/ 目录存在

### Requirement: 笔记列表

系统 SHALL 按更新时间排序返回笔记列表。

#### Scenario: 获取笔记列表
- **WHEN** 已认证用户发送 GET /api/notes
- **THEN** 系统返回笔记列表，包含文件名和更新时间

### Requirement: 笔记读写

系统 SHALL 支持笔记的创建、读取、更新、删除操作。

#### Scenario: 读取笔记内容
- **WHEN** 已认证用户发送 GET /api/notes/:name
- **THEN** 系统返回笔记的 Markdown 内容

#### Scenario: 创建笔记
- **WHEN** 已认证用户发送 POST /api/notes，携带 name 和 content
- **THEN** 系统在 data/notes/ 目录创建 .md 文件并返回成功

#### Scenario: 更新笔记
- **WHEN** 已认证用户发送 PUT /api/notes/:name，携带 content
- **THEN** 系统更新对应文件内容

#### Scenario: 触发同步
- **WHEN** 笔记创建或更新成功
- **THEN** 系统异步触发云备份，不阻塞 HTTP 响应

#### Scenario: 删除笔记
- **WHEN** 已认证用户发送 DELETE /api/notes/:name
- **THEN** 系统删除对应 .md 文件

### Requirement: 路径穿越防护

系统 SHALL 校验文件名，防止路径穿越攻击。

#### Scenario: 非法文件名
- **WHEN** 用户请求包含 ../ 等路径穿越字符
- **THEN** 系统返回校验错误，拒绝操作

### Requirement: 笔记管理页面 UI

系统 SHALL 在 /#/notes 提供 Markdown 笔记管理页面。

#### Scenario: 查看笔记列表
- **WHEN** 已认证用户导航到 /notes
- **THEN** 左侧显示笔记列表（文件名、更新时间），右侧显示编辑器

#### Scenario: 编辑笔记
- **WHEN** 用户点击笔记并编辑内容
- **THEN** 右侧编辑器使用 CodeMirror 支持 Markdown 语法高亮实时编辑，工具栏提供「编辑 / 分屏 / 预览」模式切换

#### Scenario: 新建笔记
- **WHEN** 用户点击新建按钮并输入标题和内容
- **THEN** 系统创建笔记并刷新列表

#### Scenario: 保存笔记
- **WHEN** 用户点击保存按钮
- **THEN** 系统更新笔记文件内容

#### Scenario: 删除笔记
- **WHEN** 用户点击删除按钮并确认
- **THEN** 系统删除笔记文件并刷新列表

#### Scenario: 预览模式
- **WHEN** 用户打开笔记
- **THEN** 桌面端默认显示 Markdown 渲染预览，可切换到编辑或分屏模式
- **THEN** 预览模式下渲染标题、代码块、表格、引用等 Markdown 语法

#### Scenario: 分屏模式
- **WHEN** 桌面端用户切换到分屏模式并编辑内容
- **THEN** 左侧显示源码编辑器，右侧实时渲染 Markdown 预览效果

#### Scenario: 移动端编辑
- **WHEN** 视口宽度不超过 768px
- **THEN** 页面退化为单栏「编辑/预览」切换，不显示左右分屏

#### Scenario: 导出笔记
- **WHEN** 用户点击导出按钮
- **THEN** 系统将当前笔记内容导出为 .md 文件下载

#### Scenario: 导入笔记
- **WHEN** 用户点击导入按钮选择或拖拽单个或多个 .md 文件
- **THEN** 系统读取文件内容并创建笔记
- **THEN** 若同名笔记已存在，提示用户确认后覆盖

#### Scenario: 列表右键菜单
- **WHEN** 用户在笔记列表项上打开右键菜单
- **THEN** 显示重命名、复制、删除操作

### Requirement: 笔记自动保存

系统 SHALL 在用户停止输入约 1.5 秒后自动保存当前笔记，并支持快捷键立即保存，保存过程中不并发发送重复保存请求。

#### Scenario: 停止输入自动保存
- **WHEN** 用户在编辑区修改内容并停止输入超过 1.5 秒
- **THEN** 系统自动保存该笔记，无需手动点击保存按钮

#### Scenario: 快捷键保存
- **WHEN** 用户按下 Ctrl+S 或 Cmd+S
- **THEN** 系统立即保存当前笔记并阻止浏览器默认行为

#### Scenario: 保存状态提示
- **WHEN** 笔记内容相对已保存内容发生改动或保存请求进行中
- **THEN** 工具栏依次显示「未保存」「保存中」「已保存」状态

#### Scenario: 保存中再次输入
- **WHEN** 保存请求进行中用户继续输入
- **THEN** 系统在本次保存完成后仅再发起一次保存，不并发发送多个保存请求

#### Scenario: 保存失败
- **WHEN** 自动保存请求失败
- **THEN** 系统保留「未保存」状态并提示错误信息，不丢失当前编辑内容

### Requirement: 笔记离开保护

系统 SHALL 在存在未保存修改时阻止用户无意丢弃内容。

#### Scenario: 切换笔记
- **WHEN** 当前笔记存在未保存修改且用户点击另一篇笔记
- **THEN** 系统先提示确认，用户取消则停留在当前笔记

#### Scenario: 删除或覆盖前确认
- **WHEN** 当前笔记存在未保存修改且用户删除当前笔记或导入同名笔记覆盖
- **THEN** 系统先提示确认后再执行操作

#### Scenario: 离开页面
- **WHEN** 当前笔记存在未保存修改且用户刷新页面或离开 /notes 页面
- **THEN** 浏览器或页面在离开前提示用户确认

### Requirement: 笔记重命名

系统 SHALL 允许用户重命名已有笔记，并通过接口保证文件名合法且不覆盖已有笔记。

#### Scenario: 重命名成功
- **WHEN** 已认证用户发送 POST /api/notes/:name/rename，参数 name 为新名称
- **THEN** 系统将原笔记重命名为新名称（自动补全 .md 后缀），返回新名称并触发云备份

#### Scenario: 重命名冲突
- **WHEN** 新名称与已有笔记同名或与原名称相同
- **THEN** 系统返回错误，不修改任何文件

#### Scenario: 重命名非法名称
- **WHEN** 新名称包含路径穿越字符或为空
- **THEN** 系统返回校验错误，拒绝操作

#### Scenario: 重命名当前笔记
- **WHEN** 当前打开的笔记被重命名
- **THEN** 页面同步更新当前笔记名称并继续编辑该笔记

### Requirement: 笔记复制

系统 SHALL 允许用户复制已有笔记，副本名称自动生成且不覆盖已有笔记。

#### Scenario: 复制成功
- **WHEN** 已认证用户发送 POST /api/notes/:name/copy
- **THEN** 系统创建内容相同的副本，命名为「原名 副本.md」，名称冲突时追加序号，返回新名称并触发云备份

#### Scenario: 复制后打开副本
- **WHEN** 用户在页面中对笔记执行复制
- **THEN** 列表刷新并打开新建的副本笔记

### Requirement: 分屏滚动同步

系统 SHALL 在分屏模式下按滚动比例同步源码编辑区与预览区的滚动位置。

#### Scenario: 编辑区滚动
- **WHEN** 用户在分屏模式滚动左侧编辑区
- **THEN** 右侧预览区按相同滚动比例跟随滚动

#### Scenario: 预览区滚动
- **WHEN** 用户在分屏模式滚动右侧预览区
- **THEN** 左侧编辑区按相同滚动比例跟随滚动，且不会相互触发形成循环滚动
