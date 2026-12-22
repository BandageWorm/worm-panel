<template>
  <div class="transfer-manager">
    <div class="panel-header">
      <span class="panel-title"><el-icon><Tickets /></el-icon> 文件中转</span>
      <div class="header-actions">
        <el-button size="small" @click="fetchList" :loading="loading" :icon="Refresh">刷新</el-button>
      </div>
    </div>

    <div class="info-grid">
      <div class="info-card">
        <div class="info-label">上传接口地址</div>
        <div class="info-row">
          <span class="mono-text">{{ uploadUrl }}</span>
          <el-button size="small" plain type="primary" @click="copyUploadUrl">
            <el-icon><CopyDocument /></el-icon> 复制
          </el-button>
        </div>
        <div class="info-tip">单文件上限 100MB，默认 10 天后自动删除；鉴权头 Authorization: Bearer &lt;API Key&gt;</div>
      </div>

      <div class="info-card">
        <div class="info-label">API Key</div>
        <div class="info-row">
          <span class="mono-text key-text">{{ keyDisplay }}</span>
          <div class="key-actions">
            <el-button v-if="apiKey" size="small" plain @click="showKey = !showKey" :title="showKey ? '隐藏' : '显示'">
              <el-icon><component :is="showKey ? Hide : View" /></el-icon>
            </el-button>
            <el-button v-if="apiKey" size="small" plain type="primary" @click="copyKey" title="复制 API Key">
              <el-icon><CopyDocument /></el-icon>
            </el-button>
            <el-button size="small" :type="apiKey ? 'warning' : 'primary'" plain @click="handleResetKey" :loading="resettingKey">
              {{ apiKey ? '重置' : '生成' }}
            </el-button>
          </div>
        </div>
        <div class="info-tip">重置后旧 Key 立即失效，外部调用方需同步更新</div>
      </div>
    </div>

    <div class="guide-bar">
      <span class="guide-hint">外部系统调用上传接口前，请先查阅接口使用指南</span>
      <el-button size="small" plain @click="openGuide">
        <el-icon><Reading /></el-icon> 接口指南
      </el-button>
    </div>

    <div class="tr-table-wrapper">
      <el-table :data="items" stripe v-loading="loading" size="small" style="width:100%">
        <el-table-column label="文件名" min-width="160">
          <template #default="{ row }">
            <div class="file-cell">
              <el-icon class="file-icon"><Document /></el-icon>
              <span class="file-name">{{ row.originalName }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column prop="size" label="大小" width="90">
          <template #default="{ row }">{{ formatBytes(row.size) }}</template>
        </el-table-column>
        <el-table-column label="上传时间" width="150">
          <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column label="过期时间" width="150">
          <template #default="{ row }">{{ formatTime(row.expiresAt) }}</template>
        </el-table-column>
        <el-table-column label="MD5" min-width="160">
          <template #default="{ row }">
            <span v-if="row.md5" class="md5-text" @click="copyMd5(row.md5)" title="点击复制 MD5">{{ row.md5 }}</span>
            <span v-else style="color:#909399">--</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="130" class-name="actions-col">
          <template #default="{ row }">
            <div class="actions-wrap">
              <el-button size="small" plain type="primary" @click="copyLink(row.url)" title="复制直链">
                <el-icon><CopyDocument /></el-icon>
              </el-button>
              <el-button size="small" plain @click="openLink(row.url)" title="打开">
                <el-icon><Download /></el-icon>
              </el-button>
              <el-button size="small" plain type="danger" @click="handleDelete(row)" title="删除">
                <el-icon><Delete /></el-icon>
              </el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-empty v-if="!loading && items.length === 0" description="暂无中转文件，调用上传接口后会自动出现在这里" :image-size="60" />

    <!-- 接口指南弹窗 -->
    <el-dialog v-model="showGuide" title="文件中转接口使用指南" width="720px" class="guide-dialog">
      <div v-loading="guideLoading" class="guide-body">
        <pre v-if="guideContent" class="guide-pre">{{ guideContent }}</pre>
        <el-empty v-else-if="!guideLoading" description="暂无指南内容" :image-size="50" />
      </div>
      <template #footer>
        <el-button @click="showGuide = false">关闭</el-button>
        <el-button type="primary" :disabled="!guideContent" @click="copyGuide">
          <el-icon><CopyDocument /></el-icon> 复制指南
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Tickets, Refresh, CopyDocument, Document, Download, Delete, View, Hide, Reading } from '@element-plus/icons-vue'
import { formatBytes, formatTime } from '../composables/useFormat'
import { getTransferKey, resetTransferKey, listTransferFiles, deleteTransferFile, getTransferGuide } from '../api'
import { useAsyncData } from '../composables/useAsyncData'

const { loading, data: items, load: fetchList } = useAsyncData(() => listTransferFiles(), {
  initial: [],
  errorPrefix: '加载中转文件失败'
})

const uploadUrl = `${window.location.origin}/api/transfer/upload`

const apiKey = ref(null)
const showKey = ref(false)
const resettingKey = ref(false)

const keyDisplay = computed(() => {
  if (!apiKey.value) return '尚未生成'
  if (showKey.value) return apiKey.value
  const key = apiKey.value
  return `${key.slice(0, 6)}••••••${key.slice(-4)}`
})

async function fetchKey() {
  try {
    const res = await getTransferKey()
    apiKey.value = res.key || null
  } catch (e) {
    ElMessage.error(e.message || '加载 API Key 失败')
  }
}

async function handleResetKey() {
  const hadKey = !!apiKey.value
  if (hadKey) {
    try {
      await ElMessageBox.confirm('重置后旧 API Key 立即失效，使用旧 Key 的外部调用方需同步更新。确定重置？', '确认重置 API Key', { type: 'warning' })
    } catch {
      return
    }
  }
  resettingKey.value = true
  try {
    const res = await resetTransferKey()
    apiKey.value = res.key
    showKey.value = true
    ElMessage.success(hadKey ? 'API Key 已重置，请复制保存' : '已生成 API Key，请复制保存')
  } catch (e) {
    ElMessage.error(e.message || '操作失败')
  } finally {
    resettingKey.value = false
  }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success(okMsg)
  } catch {
    ElMessage.warning('复制失败，请手动复制')
  }
}

function copyUploadUrl() {
  copyText(uploadUrl, '接口地址已复制')
}

function copyKey() {
  if (!apiKey.value) return
  copyText(apiKey.value, 'API Key 已复制')
}

function copyLink(url) {
  copyText(url, '直链已复制')
}

function copyMd5(md5) {
  copyText(md5, 'MD5 已复制')
}

function openLink(url) {
  window.open(url, '_blank')
}

const showGuide = ref(false)
const guideLoading = ref(false)
const guideContent = ref('')

async function openGuide() {
  showGuide.value = true
  if (guideContent.value) return
  guideLoading.value = true
  try {
    const res = await getTransferGuide()
    guideContent.value = res.content || ''
  } catch (e) {
    ElMessage.error(e.message || '读取接口指南失败')
    showGuide.value = false
  } finally {
    guideLoading.value = false
  }
}

function copyGuide() {
  if (!guideContent.value) return
  copyText(guideContent.value, '接口指南已复制')
}

async function handleDelete(row) {
  try {
    await ElMessageBox.confirm(`确定删除中转文件「${row.originalName}」？删除后链接立即失效且不可恢复。`, '确认删除', { type: 'warning' })
  } catch {
    return
  }
  try {
    await deleteTransferFile(row.token)
    ElMessage.success('已删除')
    await fetchList()
  } catch (e) {
    ElMessage.error(e.message || '删除失败')
  }
}

onMounted(() => {
  fetchList()
  fetchKey()
})
</script>

<style scoped>
.transfer-manager {
  max-width: 1200px;
}
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.panel-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  font-weight: 600;
}
.header-actions {
  display: flex;
  gap: 6px;
}
.info-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}
.info-card {
  border: 1px solid #ebeef5;
  border-radius: 6px;
  padding: 10px 12px;
  background: #fafafa;
  min-width: 0;
}
.info-label {
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}
.info-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.mono-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: #303133;
  word-break: break-all;
  flex: 1;
  min-width: 0;
}
.key-text {
  letter-spacing: 0.3px;
}
.key-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.info-tip {
  margin-top: 6px;
  font-size: 12px;
  color: #909399;
  line-height: 1.5;
}
.guide-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  margin-bottom: 12px;
  border: 1px dashed #dcdfe6;
  border-radius: 6px;
}
.guide-hint {
  font-size: 12px;
  color: #606266;
}
.tr-table-wrapper {
  overflow-x: auto;
}
.file-cell {
  display: flex;
  align-items: center;
  gap: 6px;
}
.file-icon {
  color: #409eff;
  font-size: 18px;
}
.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.md5-text {
  font-size: 12px;
  color: #606266;
  word-break: break-all;
  cursor: pointer;
}
.md5-text:hover {
  color: #409eff;
}
.actions-wrap {
  display: flex;
  gap: 4px;
  white-space: nowrap;
}
.actions-wrap .el-button--small {
  padding-left: 4px;
  padding-right: 4px;
}
.guide-body {
  min-height: 160px;
  max-height: 62vh;
  overflow: auto;
}
.guide-pre {
  margin: 0;
  padding: 12px;
  background: #f5f7fa;
  border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.7;
  color: #303133;
  white-space: pre-wrap;
  word-break: break-word;
}

@media (max-width: 768px) {
  .panel-header {
    flex-direction: column;
    align-items: stretch;
  }
  .header-actions {
    justify-content: stretch;
  }
  .header-actions .el-button {
    flex: 1;
  }
  .info-grid {
    grid-template-columns: 1fr;
  }
  :deep(.el-dialog) {
    width: 92% !important;
  }
  :deep(.el-table) {
    font-size: 12px;
  }
}
</style>
