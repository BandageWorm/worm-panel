# 文件中转接口使用指南

「文件中转」提供外部系统通过 HTTPS 上传临时文件并获取公开下载直链的能力。接口上传的文件默认 **10 天**过期，过期后系统自动删除物理文件与记录，不留痕迹。

## 基础地址

以下示例中的 `BASE_URL` 替换为你的面板访问地址：

- 域名 + Nginx 反代模式：`https://<你的域名>`（推荐）
- 无域名模式：`https://<服务器IP>:4567`（自签证书，客户端需信任或忽略证书校验）

## 鉴权

调用上传与删除接口需要携带 **中转 API Key**（与面板登录账号/JWT 无关）：

1. 登录面板，进入「文件管理 → 文件中转」。
2. 点击「生成 API Key」（或「重置 API Key」），复制生成的 Key（形如 `wp_` 开头）。
3. 每次调用在请求头中携带 Key，支持以下两种写法（二选一）：

```http
Authorization: Bearer wp_your_api_key_here
```

或

```http
X-API-Key: wp_your_api_key_here
```

> Key 重置后立即失效，旧 Key 的请求会返回 401。下载直链无需任何鉴权。

## 上传文件

### 请求

```http
POST {BASE_URL}/api/transfer/upload
Content-Type: multipart/form-data
Authorization: Bearer wp_your_api_key_here
```

| 字段 | 位置 | 必填 | 说明 |
|---|---|---|---|
| `file` | form-data | 是 | 待上传的单个文件，**最大 100MB** |
| `expiresInDays` | form-data 或 URL 查询参数 | 否 | 有效天数，必须为 `1`~`30` 的整数，默认 `10` |

### curl 示例

```bash
curl -X POST "https://your-panel.example.com/api/transfer/upload" \
  -H "Authorization: Bearer wp_your_api_key_here" \
  -F "file=@/path/to/archive.zip" \
  -F "expiresInDays=3"
```

下载保留原文件名（包含中文）：

```bash
curl -X POST "https://your-panel.example.com/api/transfer/upload" \
  -H "X-API-Key: wp_your_api_key_here" \
  -F "file=@/path/to/报告.pdf"
```

### 成功响应（200）

```json
{
  "success": true,
  "token": "Ab3dE6gH9j",
  "url": "https://your-panel.example.com/d/Ab3dE6gH9j/%E6%8A%A5%E5%91%8A.pdf",
  "originalName": "报告.pdf",
  "size": 123456,
  "mime": "application/pdf",
  "md5": "d41d8cd98f00b204e9800998ecf8427e",
  "createdAt": "2026-12-22T08:00:00.000Z",
  "expiresAt": "2027-01-01T08:00:00.000Z"
}
```

| 字段 | 说明 |
|---|---|
| `success` | 是否成功 |
| `token` | 文件标识，删除接口使用 |
| `url` | 完整公开下载直链（末尾附带编码后的原始文件名） |
| `originalName` | 原始文件名 |
| `size` | 文件字节数 |
| `mime` | 文件 MIME 类型 |
| `md5` | 文件内容 MD5（小写十六进制） |
| `createdAt` | 创建时间（ISO 8601，UTC） |
| `expiresAt` | 过期时间（ISO 8601，UTC）；默认等于创建时间 + 10 天 |

### Python 示例

```python
import requests

BASE_URL = "https://your-panel.example.com"
API_KEY = "wp_your_api_key_here"

with open("archive.zip", "rb") as f:
    resp = requests.post(
        f"{BASE_URL}/api/transfer/upload",
        headers={"Authorization": f"Bearer {API_KEY}"},
        files={"file": ("archive.zip", f, "application/zip")},
        data={"expiresInDays": "3"},
        timeout=120,
    )

resp.raise_for_status()
data = resp.json()
print("下载直链:", data["url"])
print("过期时间:", data["expiresAt"])
```

### Node.js 示例（Node 18+）

```js
import { readFile } from 'node:fs/promises'

const BASE_URL = 'https://your-panel.example.com'
const API_KEY = 'wp_your_api_key_here'

const buf = await readFile('/path/to/archive.zip')
const form = new FormData()
form.append('file', new Blob([buf]), 'archive.zip')
form.append('expiresInDays', '3')

const resp = await fetch(`${BASE_URL}/api/transfer/upload`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${API_KEY}` },
  body: form
})

if (!resp.ok) {
  console.error(resp.status, await resp.text())
  process.exit(1)
}
const data = await resp.json()
console.log('下载直链:', data.url)
```

## 下载文件

直接使用上传响应中的 `url` 发起 GET 请求即可，无需任何鉴权：

```bash
# 保存为服务端原始文件名
curl -OJ "https://your-panel.example.com/d/Ab3dE6gH9j/%E6%8A%A5%E5%91%8A.pdf"

# 断点续传
curl -C - -O "https://your-panel.example.com/d/Ab3dE6gH9j/file.zip"

# 指定区间（第 0-1023 字节）
curl -H "Range: bytes=0-1023" "https://your-panel.example.com/d/Ab3dE6gH9j/file.zip"
```

- 支持 HTTP `Range` 断点续传：合法区间返回 `206 Partial Content` 并带 `Content-Range`，非法区间返回 `416`。
- 响应头 `Content-Disposition` 会还原原始文件名（UTF-8）。
- token 不存在、已过期或文件已被清理均返回 `404`，不返回文件内容。

## 提前删除文件

调用方可凭 API Key（或面板登录 JWT）提前删除中转文件：

```http
DELETE {BASE_URL}/api/transfer/{token}
Authorization: Bearer wp_your_api_key_here
```

```bash
curl -X DELETE "https://your-panel.example.com/api/transfer/Ab3dE6gH9j" \
  -H "Authorization: Bearer wp_your_api_key_here"
```

成功返回：

```json
{ "success": true }
```

删除后物理文件与记录立即移除，原下载直链立即返回 404。

## 错误码

| 状态码 | 场景 | 响应示例 |
|---|---|---|
| `400` | 未附带文件、字段名错误、`expiresInDays` 不是 1~30 的整数 | `{ "error": "请选择文件" }` |
| `401` | 缺少或无效的中转 API Key；访问管理接口未登录 | `{ "error": "无效或缺失的中转 API Key" }` |
| `404` | 下载 token 不存在或已过期；删除不存在的 token | `{ "error": "中转文件不存在或已过期" }` 或纯文本 `Not Found` |
| `413` | 上传文件超过 100MB | `{ "error": "文件大小超过 100MB 限制" }` |
| `500` | 服务端内部错误 | `{ "error": "..." }` |

## 注意事项

- **100MB 硬上限**：中转上传接口单文件最大 100MB，超过会被拒绝且不产生记录。
- **默认 10 天过期**：未指定 `expiresInDays` 时，文件在创建后 10 天过期；可传 `1`~`30` 的整数覆盖。
- **过期即删除**：后台每 5 分钟清理一次，下载/列表访问时也会立即按过期处理；过期文件会同时删除物理文件与索引记录，不可恢复，也无法在列表中查到。
- **公开直链**：下载直链无需鉴权，token 不可猜测但请勿随意公开传播；如需撤销可调用提前删除接口或在面板删除。
- **面板反代上传体积**：使用域名 + Nginx 反代模式时，面板会自动将反代的 `client_max_body_size` 设为 `max(系统设置的上传上限, 100)MB`，确保 100MB 上传不被 Nginx 以 413 拦截；如手动修改过面板站点配置，请在系统设置中重新保存一次上传上限以触发同步。
- **无频率限制**：接口定位为自用/内部工具，不提供调用频率限制与配额；如 API Key 泄露请立即在面板「文件中转」中重置。
