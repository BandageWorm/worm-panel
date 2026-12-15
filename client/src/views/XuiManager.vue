<template>
  <div class="xui-manager">
    <LoadingBlock v-if="loading" />
    <!-- Status Cards -->
    <template v-else>
    <el-row :gutter="16">
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="stat-card">
          <div class="stat-item">
            <div class="stat-label">安装状态</div>
            <div class="stat-value">
              <el-tag :type="status.installed ? 'success' : 'danger'" size="large">
                {{ status.installed ? '已安装' : '未安装' }}
              </el-tag>
            </div>
          </div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="stat-card">
          <div class="stat-item">
            <div class="stat-label">运行状态</div>
            <div class="stat-value">
              <el-tag :type="status.running ? 'success' : 'danger'" size="large">
                {{ status.running ? '运行中' : '已停止' }}
              </el-tag>
            </div>
          </div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="stat-card">
          <div class="stat-item">
            <div class="stat-label">管理端口</div>
            <div class="stat-value" style="font-size:14px">{{ status.port || '--' }}</div>
          </div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="stat-card">
          <div class="stat-item">
            <div class="stat-label">安装路径</div>
            <div class="stat-value" style="font-size:14px">{{ status.installPath || '--' }}</div>
          </div>
        </el-card>
      </el-col>
    </el-row>

    <!-- Install Prompt -->
    <el-card shadow="never" class="section-card" v-if="!status.installed">
      <template #header>
        <div class="card-header">
          <el-icon><WarningFilled /></el-icon>
          <span>安装 3X-UI</span>
        </div>
      </template>
      <el-alert
        title="3X-UI 面板未安装"
        type="warning"
        :closable="false"
        show-icon
        description="请在服务器上运行以下命令安装"
        class="install-alert"
      />
      <div class="install-cmd">
        <code class="cmd-line">bash <(curl -Ls https://raw.githubusercontent.com/mhsanaei/3x-ui/master/install.sh)</code>
        <el-button text size="small" @click="copyCmd">
          <el-icon><CopyDocument /></el-icon>
        </el-button>
      </div>
      <p class="install-hint">安装完成后刷新此页面</p>
    </el-card>

    <!-- Direct Access -->
    <el-card shadow="never" class="section-card" v-if="status.directUrl">
      <template #header>
        <div class="card-header">
          <el-icon><Link /></el-icon>
          <span>直接访问</span>
        </div>
      </template>
      <div class="direct-access">
        <el-alert
          title="3X-UI 面板已就绪，点击下方按钮直接访问"
          type="success"
          :closable="false"
          show-icon
          class="access-alert"
        />
        <el-button type="primary" size="large" @click="openDirectUrl">
          <el-icon><Open /></el-icon>
          打开 3X-UI 面板
        </el-button>
        <div class="access-info">
          <span class="info-label">地址:</span>
          <code class="info-value">{{ status.directUrl }}</code>
        </div>
      </div>
    </el-card>

    <el-card shadow="never" class="section-card" v-else-if="status.running">
      <template #header>
        <div class="card-header">
          <el-icon><Warning /></el-icon>
          <span>直接访问</span>
        </div>
      </template>
      <el-alert title="无法获取服务器 IP，请检查网络配置" type="warning" :closable="false" show-icon />
    </el-card>

    <!-- Nginx Proxy (optional) -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <div class="card-header">
          <el-icon><Connection /></el-icon>
          <span>Nginx 反代（可选）</span>
        </div>
      </template>

      <div v-if="status.proxyUrl">
        <el-alert title="已配置反代入口" type="success" :closable="false" show-icon style="margin-bottom:12px" />
        <el-descriptions :column="1" border size="small">
          <el-descriptions-item label="入口地址">
            <a :href="status.proxyUrl" target="_blank" class="proxy-link">{{ status.proxyUrl }}</a>
          </el-descriptions-item>
          <el-descriptions-item label="反代域名">{{ status.proxyDomain }}</el-descriptions-item>
        </el-descriptions>
        <el-button type="danger" size="small" style="margin-top:12px" @click="handleRemoveProxy" :loading="removing">
          移除反代
        </el-button>
      </div>

      <div v-else>
        <p class="proxy-empty">通过域名反代访问 3X-UI（可选，不配置也可通过上方直接访问）</p>
        <div class="proxy-form">
          <el-input v-model="proxyDomain" placeholder="输入子域名，如 xui.example.com" style="width:300px" size="small" />
          <el-button type="primary" size="small" @click="handleSetProxy" :loading="setting" :disabled="!status.installed">
            配置反代
          </el-button>
        </div>
      </div>
    </el-card>
  </template>
  </div>
</template>

<script setup>
import LoadingBlock from '../components/LoadingBlock.vue'
import { ref, reactive, onMounted } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { get, post, del } from '../api'

const loading = ref(true)

const status = reactive({
  installed: false, running: false, version: null, port: null,
  memory: null, cpu: null, uptime: null, installPath: null,
  webPath: null, directUrl: null, serverIP: null,
  proxyUrl: null, proxyDomain: null
})
const proxyDomain = ref('')
const setting = ref(false)
const removing = ref(false)

onMounted(fetchStatus)

async function fetchStatus() {
  try {
    const res = await get('/xui/status')
    Object.assign(status, res)
  } catch {}
  loading.value = false
}

function openDirectUrl() {
  if (status.directUrl) {
    window.open(status.directUrl, '_blank')
  }
}

async function handleSetProxy() {
  if (!proxyDomain.value) return
  setting.value = true
  try {
    const res = await post('/xui/proxy', { domain: proxyDomain.value })
    ElMessage.success(`反代已配置: ${res.url}`)
    proxyDomain.value = ''
    fetchStatus()
  } catch (e) {
    ElMessage.error(e.message)
  }
  setting.value = false
}

async function handleRemoveProxy() {
  try {
    await ElMessageBox.confirm('确定移除 3X-UI 反代入口？', '确认')
  } catch {
    return
  }
  removing.value = true
  try {
    await del('/xui/proxy')
    ElMessage.success('已移除')
    fetchStatus()
  } catch (e) {
    ElMessage.error(e.message || '移除失败')
  } finally {
    removing.value = false
  }
}

function copyCmd() {
  const cmd = 'bash <(curl -Ls https://raw.githubusercontent.com/mhsanaei/3x-ui/master/install.sh)'
  navigator.clipboard.writeText(cmd)
    .then(() => ElMessage.success('安装命令已复制'))
    .catch(() => ElMessage.error('复制失败，请手动复制'))
}
</script>

<style scoped>
.xui-manager {
  max-width: 1200px;
}
/* 四张状态卡等高：内容分别是 tag 和文本，行内高度不一致会显得没对齐 */
.stat-card {
  height: 100%;
}
.stat-item {
  text-align: center;
  padding: 8px 0;
  min-height: 62px;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.stat-label {
  font-size: 13px;
  color: #909399;
  margin-bottom: 8px;
}
.stat-value {
  font-size: 16px;
  font-weight: 600;
  color: #303133;
}
.section-card {
  margin-top: 16px;
}
.card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
}
.direct-access {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 16px 0;
}
.access-alert {
  width: 100%;
}
.access-info {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #606266;
}
.info-label {
  color: #909399;
}
.info-value {
  background: #f5f7fa;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 13px;
}
.proxy-empty {
  color: #909399;
  margin-bottom: 12px;
  font-size: 13px;
}
.install-alert {
  margin-bottom: 16px;
}
.install-cmd {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #1a1a2e;
  border-radius: 6px;
  padding: 12px 16px;
  margin-bottom: 12px;
}
.install-cmd .cmd-line {
  flex: 1;
  color: #67c23a;
  font-size: 13px;
  word-break: break-all;
  user-select: all;
}
.install-hint {
  font-size: 13px;
  color: #909399;
}
.proxy-form {
  display: flex;
  gap: 8px;
  align-items: center;
}
.proxy-link {
  color: #409eff;
  text-decoration: none;
  font-weight: 500;
}
.proxy-link:hover {
  text-decoration: underline;
}

@media (max-width: 768px) {
  .xui-manager .el-col {
    margin-bottom: 16px;
  }
  .xui-manager .el-col:last-child,
  .xui-manager .el-col:nth-last-child(2) {
    margin-bottom: 0;
  }
  .proxy-form {
    flex-wrap: wrap;
  }
  .proxy-form .el-input {
    width: 100% !important;
  }
  .proxy-form .el-button {
    width: 100%;
    margin-left: 0 !important;
    margin-right: 0 !important;
  }
  .access-info {
    flex-wrap: wrap;
    justify-content: center;
  }
  .direct-access .el-button {
    width: 100%;
    margin-left: 0 !important;
    margin-right: 0 !important;
  }
  .section-card :deep(.el-descriptions__cell) {
    word-break: break-all;
  }
}
</style>
