# file-transfer Specification

## Purpose

提供「文件中转」能力：外部系统使用独立 API Key 通过 HTTPS 接口上传临时文件并获取公开直链，文件默认 10 天后自动物理删除且不留记录；面板内提供单独的「文件中转」标签页管理 Key 与中转文件，并提供接口使用指南。

## Requirements

### Requirement: 中转 API Key 管理

系统 SHALL 允许已登录用户在面板内为文件中转生成、查看、复制和重置专用 API Key。API Key MUST 持久化在面板配置中；重置后 MUST 立即生成新 Key 并使旧 Key 立即失效。API Key MUST NOT 与面板登录 JWT 混用，面板管理接口 MUST 继续要求登录 JWT。

#### Scenario: 生成中转 API Key

- **WHEN** 已登录用户请求生成中转 API Key
- **THEN** 系统生成并返回新的 API Key，保存到配置中，后续可用于中转接口鉴权

#### Scenario: 重置中转 API Key

- **WHEN** 已存在有效 Key 时已登录用户执行重置
- **THEN** 系统生成新的 Key，旧 Key 立即失效，使用旧 Key 的请求返回 401

#### Scenario: 查看当前 Key

- **WHEN** 已登录用户请求查看中转 API Key
- **THEN** 系统返回当前 Key（未生成时提示尚未生成），供用户复制

#### Scenario: 未登录访问 Key 管理

- **WHEN** 未携带有效登录 JWT 的请求访问 Key 生成、查看或重置接口
- **THEN** 系统返回 401

### Requirement: 中转接口鉴权

中转上传接口与调用方删除接口 MUST 使用中转 API Key 鉴权，支持 `Authorization: Bearer <key>` 与 `X-API-Key: <key>` 两种请求头。缺少 Key 或 Key 无效时 MUST 返回 401，且不得产生任何文件或索引记录。公开下载端点 MUST NOT 要求任何鉴权。

#### Scenario: 携带有效 API Key 调用

- **WHEN** 调用方携带有效 API Key（Bearer 或 X-API-Key）调用中转上传或删除接口
- **THEN** 鉴权通过并正常处理请求

#### Scenario: 缺少或无效 API Key

- **WHEN** 调用方未携带 API Key 或携带无效 Key 调用中转上传接口
- **THEN** 系统返回 401，不保存文件也不产生记录

#### Scenario: 访问公开下载链接

- **WHEN** 任意访问者请求一个有效的中转文件下载链接
- **THEN** 系统无需鉴权正常返回文件内容

### Requirement: 接口上传文件

系统 SHALL 提供上传接口 `POST /api/transfer/upload`，接收 `multipart/form-data` 单文件（字段 `file`）。单文件大小 MUST NOT 超过 100MB，超限 MUST 返回 413 且不产生记录；未附带文件 MUST 返回 400。成功后 SHALL 保存到独立的中转存储区，并返回 token、完整直链 URL、原始文件名、大小、MIME、MD5、创建时间与过期时间。实际存储 MUST NOT 使用原始文件名。

#### Scenario: 成功上传文件

- **WHEN** 调用方携带有效 API Key 提交一个不超过 100MB 的文件
- **THEN** 系统保存文件到中转存储区，返回 token、完整直链 URL、原始文件名、大小、MIME、MD5、创建时间与过期时间

#### Scenario: 上传超过 100MB 的文件

- **WHEN** 调用方提交一个超过 100MB 的文件
- **THEN** 系统返回 413 并提示超过限制，不产生任何文件或记录

#### Scenario: 未提供文件

- **WHEN** 调用方发起上传请求但未附带文件
- **THEN** 系统返回 400 参数错误，不产生任何记录

### Requirement: 默认过期时间与自定义有效期

系统 SHALL 为每个中转文件记录过期时间 `expiresAt`。调用方未指定时 MUST 默认为创建时间后 10 天。调用方可传 `expiresInDays` 覆盖默认值，取值 MUST 为 1 到 30 的整数；非法取值 MUST 返回 400 且不产生记录。

#### Scenario: 未指定有效期

- **WHEN** 调用方上传文件时未传 `expiresInDays`
- **THEN** 系统记录 `expiresAt` 为创建时间后 10 天，并在响应中返回

#### Scenario: 自定义有效期

- **WHEN** 调用方上传文件时传入 `expiresInDays=3`
- **THEN** 系统记录 `expiresAt` 为创建时间后 3 天，并在响应中返回

#### Scenario: 非法有效期

- **WHEN** 调用方传入 0、31、小数或非数字的 `expiresInDays`
- **THEN** 系统返回 400 参数错误，不产生任何文件或记录

### Requirement: 过期自动删除不留痕迹

系统 SHALL 在后台定时清理已过期中转文件，并在启动时执行一次清理；定时清理间隔 MUST NOT 超过 5 分钟。访问已过期文件的下载链接或查询列表时 MUST 立即按过期处理（下载返回 404、列表不展示），并在该次操作中完成清除。清理 MUST 同时删除物理文件与索引记录，使文件不再出现在磁盘、列表或接口中。系统 SHALL 清理存储区中无对应索引记录的孤儿文件。

#### Scenario: 定时清理过期文件

- **WHEN** 后台清理任务发现已过期的中转文件
- **THEN** 系统删除其物理文件与索引记录，列表和接口中不再出现该文件

#### Scenario: 访问已过期但尚未清理的文件

- **WHEN** 访问者请求一个已过期但尚未被后台清理的中转文件下载链接
- **THEN** 系统立即返回 404，并删除该物理文件与索引记录

#### Scenario: 清理孤儿文件

- **WHEN** 中转存储区存在物理文件但索引中已无对应记录
- **THEN** 清理任务删除该孤儿文件

### Requirement: 中转文件公开下载

中转文件 SHALL 可通过公开下载端点 `/d/:token[/:filename]` 免鉴权下载，行为与直链下载一致：支持 `Range` 断点续传（合法区间返回 206，非法区间返回 416）、通过 `Content-Disposition` 还原原始文件名、响应声明 `Accept-Ranges: bytes`。token 不存在或文件已过期时 MUST 返回 404，不返回文件内容。

#### Scenario: 下载有效中转文件

- **WHEN** 访问者请求一个有效且未过期的中转文件链接
- **THEN** 系统返回文件内容，并在 `Content-Disposition` 中还原原始文件名

#### Scenario: 断点续传

- **WHEN** 访问者对有效中转链接发起带合法 `Range` 头的请求
- **THEN** 系统返回 206 状态码、正确的 `Content-Range` 头及对应字节内容

#### Scenario: 访问过期或不存在的中转链接

- **WHEN** 访问者请求已过期或不存在的 token
- **THEN** 系统返回 404，不返回文件内容

### Requirement: 调用方提前删除

系统 SHALL 提供 `DELETE /api/transfer/:token` 供调用方提前删除中转文件，该接口 MUST 接受有效中转 API Key 或有效登录 JWT。删除成功 MUST 同时移除物理文件与索引记录，该直链立即返回 404。token 不存在时 MUST 返回 404。

#### Scenario: 调用方删除文件

- **WHEN** 调用方携带有效 API Key 删除一个存在的中转 token
- **THEN** 系统删除物理文件与索引记录，该链接立即返回 404

#### Scenario: 删除不存在的 token

- **WHEN** 调用方删除一个不存在的 token
- **THEN** 系统返回 404

### Requirement: 中转文件管理列表

系统 SHALL 允许已登录用户通过管理接口 `GET /api/transfer` 获取中转文件列表，每条记录 MUST 包含 token、原始文件名、大小、MIME、MD5、创建时间、过期时间与完整直链 URL。已过期记录 MUST NOT 出现在列表中；完整直链 MUST 基于当前请求的协议与主机生成。

#### Scenario: 已登录用户查看中转列表

- **WHEN** 已登录用户请求中转文件列表
- **THEN** 系统返回全部未过期的中转文件记录，每条包含完整直链 URL，不含已过期记录

### Requirement: 面板「文件中转」标签页

文件管理页 SHALL 提供三个标签页：文件浏览、文件直链、文件中转。中转标签页 MUST 展示 API Key 管理（生成、重置、复制）、上传接口地址与接口指南入口、中转文件列表，并为每条记录提供复制直链、下载、删除操作。该标签页 MUST NOT 提供页面内上传入口。标签页切换 MUST 同步到 URL 查询参数 `tab=transfer`，并适配移动端布局。

#### Scenario: 打开文件中转标签页

- **WHEN** 用户在文件管理页切换到「文件中转」标签页
- **THEN** URL 查询参数为 `tab=transfer`，页面展示 API Key 管理、接口地址与指南入口以及中转文件列表

#### Scenario: 过期文件从列表消失

- **WHEN** 中转标签页中某文件已过期并刷新列表
- **THEN** 该文件不再出现在列表中

#### Scenario: 页面不提供上传入口

- **WHEN** 用户查看「文件中转」标签页
- **THEN** 页面中没有上传按钮或上传表单

### Requirement: 反代上传体积上限适配

面板自身 nginx 反代配置的 `client_max_body_size` SHALL 取 `max(uploadMaxSize, 100)` 且不小于 100MB，确保 100MB 的中转上传不会被 nginx 以 413 拦截。修改系统设置的上传上限时 MUST 同步更新该值。文件管理与文件直链上传接口 MUST 仍按 `uploadMaxSize` 限制。

#### Scenario: 上传上限小于 100MB 时的反代配置

- **WHEN** 系统设置中 `uploadMaxSize` 为 50，面板以 `proxy` 模式运行
- **THEN** 面板反代配置的 `client_max_body_size` 为 100M

#### Scenario: 上传上限大于 100MB 时的反代配置

- **WHEN** 系统设置中 `uploadMaxSize` 为 500，面板以 `proxy` 模式运行
- **THEN** 面板反代配置的 `client_max_body_size` 为 500M

### Requirement: 接口使用指南

系统 SHALL 提供 `docs/transfer-api.md` 接口使用指南，内容 MUST 覆盖上传端点、鉴权请求头、curl 与脚本调用示例、请求参数、响应字段、100MB 限制、默认 10 天过期与 `expiresInDays` 范围、错误码（400/401/404/413）、下载与断点续传说明、提前删除接口。面板「文件中转」标签页 SHALL 提供查看和复制该指南的入口，指南内容 MUST 与实现一致。

#### Scenario: 调用方按指南调用上传

- **WHEN** 调用方按 `docs/transfer-api.md` 的说明携带 API Key 调用上传接口
- **THEN** 调用成功并获得可公开访问的下载直链

#### Scenario: 面板内查看指南

- **WHEN** 用户在「文件中转」标签页打开接口指南
- **THEN** 可查看并复制完整的接口使用说明
