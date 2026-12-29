<template>
  <div
    class="notes-page"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <LoadingBlock v-if="loading" />
    <div class="notes-manager" v-else>
      <div class="notes-sidebar" :class="{ collapsed: sidebarCollapsed }">
        <template v-if="!sidebarCollapsed">
          <div class="sidebar-header">
            <div class="sidebar-title">
              <span>笔记</span>
              <span class="note-count">{{ notes.length }}</span>
              <el-button
                class="collapse-btn"
                text
                size="small"
                title="收起笔记列表"
                @click="sidebarCollapsed = true"
              >
                <el-icon><Fold /></el-icon>
              </el-button>
            </div>
            <div class="sidebar-actions">
              <el-button size="small" type="primary" @click="handleNew">
                <el-icon><Plus /></el-icon>新建
              </el-button>
              <el-button size="small" @click="triggerImport">
                <el-icon><Upload /></el-icon>导入
              </el-button>
              <input ref="importInput" type="file" accept=".md,.markdown,.txt" multiple style="display:none" @change="handleImport" />
            </div>
            <el-input
              v-model="keyword"
              size="small"
              clearable
              placeholder="搜索笔记"
              class="sidebar-search"
            >
              <template #prefix><el-icon><Search /></el-icon></template>
            </el-input>
          </div>
          <div class="notes-list">
            <div
              v-for="note in filteredNotes"
              :key="note.name"
              class="note-item"
              :class="{ active: currentNote === note.name }"
              @click="openNote(note)"
              @contextmenu.prevent="openContextMenu($event, note)"
            >
              <div class="note-name">{{ note.name.replace(/\.md$/, '') }}</div>
              <div class="note-time">{{ formatTime(note.updatedAt) }}</div>
            </div>
            <el-empty
              v-if="filteredNotes.length === 0"
              :description="notes.length === 0 ? '暂无笔记' : '无匹配笔记'"
              :image-size="60"
            />
          </div>
          <div class="sidebar-footer">拖拽 .md 文件到页面即可导入</div>
        </template>
        <div
          v-else
          class="sidebar-collapsed-bar"
          title="展开笔记列表"
          @click="sidebarCollapsed = false"
        >
          <el-icon><Expand /></el-icon>
          <span class="collapsed-label">笔记</span>
          <span class="note-count">{{ notes.length }}</span>
        </div>
      </div>

      <div class="notes-editor" v-if="currentNote">
        <div class="editor-toolbar">
          <div class="editor-heading">
            <span class="editor-title">{{ currentNote.replace(/\.md$/, '') }}</span>
            <el-tag :type="saveState.type" size="small" effect="light">{{ saveState.label }}</el-tag>
          </div>
          <div class="toolbar-actions">
            <el-radio-group v-model="viewMode" size="small">
              <el-radio-button value="edit">
                <el-icon><EditPen /></el-icon>编辑
              </el-radio-button>
              <el-radio-button v-if="!isMobile" value="split">
                <el-icon><CopyDocument /></el-icon>分屏
              </el-radio-button>
              <el-radio-button value="preview">
                <el-icon><View /></el-icon>预览
              </el-radio-button>
            </el-radio-group>
            <el-button size="small" type="primary" :loading="saving" @click="handleSave">
              <el-icon><Check /></el-icon>保存
            </el-button>
            <el-button size="small" @click="handleExport">
              <el-icon><Download /></el-icon>导出
            </el-button>
            <el-button size="small" type="danger" plain @click="handleDelete">
              <el-icon><Delete /></el-icon>删除
            </el-button>
          </div>
        </div>
        <div class="editor-panes" :class="{ split: effectiveMode === 'split' }">
          <div class="editor-body pane" v-show="effectiveMode !== 'preview'" ref="editorWrap">
            <Codemirror
              v-model="editorContent"
              :extensions="editorExtensions"
              class="note-codemirror"
              placeholder="支持 Markdown 语法..."
              :indent-with-tab="true"
              :tab-size="2"
            />
          </div>
          <div
            class="preview-body markdown-preview pane"
            v-show="effectiveMode !== 'edit'"
            ref="previewEl"
            v-html="renderedContent"
          ></div>
        </div>
      </div>

      <div class="notes-empty" v-else>
        <el-icon class="empty-icon"><EditPen /></el-icon>
        <p>选择或新建一篇笔记</p>
        <p class="empty-sub">也可以将 Markdown 文件拖拽到此处导入</p>
      </div>
    </div>

    <transition name="fade">
      <div v-if="dragOver" class="drop-overlay">
        <el-icon class="drop-icon"><UploadFilled /></el-icon>
        <p class="drop-title">释放鼠标导入笔记</p>
        <p class="drop-sub">支持 .md / .markdown / .txt，可一次拖入多个文件</p>
      </div>
    </transition>

    <!-- Context menu -->
    <div
      v-if="contextMenu.visible"
      class="ctx-menu"
      :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }"
      @mousedown.stop
      @click.stop
    >
      <div class="ctx-item" @click="renameFromMenu">重命名</div>
      <div class="ctx-item" @click="copyFromMenu">复制</div>
      <div class="ctx-item danger" @click="deleteFromMenu">删除</div>
    </div>

    <!-- New Note Dialog -->
    <el-dialog v-model="showNewDialog" title="新建笔记" width="400px">
      <el-form @submit.prevent="confirmNew">
        <el-form-item label="笔记名称">
          <el-input v-model="newNoteName" placeholder="输入笔记名称" @keyup.enter="confirmNew" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showNewDialog = false">取消</el-button>
        <el-button type="primary" @click="confirmNew">创建</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import LoadingBlock from '../components/LoadingBlock.vue'
import { formatTime as formatTimeBase } from '../composables/useFormat'

// 该页历史上空时间显示为空字符串，保持原有显示行为
const formatTime = (iso) => formatTimeBase(iso, { empty: '' })
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import MarkdownIt from 'markdown-it'
import { Codemirror } from 'vue-codemirror'
import { markdown } from '@codemirror/lang-markdown'
import { get, post, put, del } from '../api'

const md = new MarkdownIt({ html: false, linkify: true })

const loading = ref(true)
const notes = ref([])
const currentNote = ref('')
const editorContent = ref('')
const savedContent = ref('')
const saving = ref(false)
const pendingResave = ref(false)
const viewMode = ref('preview')
const showNewDialog = ref(false)
const newNoteName = ref('')
const importInput = ref(null)
const keyword = ref('')
const sidebarCollapsed = ref(false)
const dragOver = ref(false)
let dragDepth = 0
let saveTimer = null

const editorExtensions = [markdown()]
const editorWrap = ref(null)
const previewEl = ref(null)

const contextMenu = ref({ visible: false, x: 0, y: 0, note: null })

const isMobile = ref(false)
let mq = null
const onMqChange = (e) => { isMobile.value = e.matches }

const renderedContent = computed(() => md.render(editorContent.value || ''))
const isDirty = computed(() => !!currentNote.value && editorContent.value !== savedContent.value)
const effectiveMode = computed(() =>
  isMobile.value && viewMode.value === 'split' ? 'preview' : viewMode.value
)
const saveState = computed(() => {
  if (saving.value) return { label: '保存中', type: 'info' }
  if (isDirty.value) return { label: '未保存', type: 'warning' }
  return { label: '已保存', type: 'success' }
})
const filteredNotes = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return notes.value
  return notes.value.filter(n => n.name.toLowerCase().includes(kw))
})

onMounted(async () => {
  mq = window.matchMedia('(max-width: 768px)')
  isMobile.value = mq.matches
  mq.addEventListener('change', onMqChange)
  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('beforeunload', onBeforeUnload)
  document.addEventListener('mousedown', closeContextMenu)
  await fetchNotes()
  loading.value = false
})

onUnmounted(() => {
  clearTimeout(saveTimer)
  if (mq) mq.removeEventListener('change', onMqChange)
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('beforeunload', onBeforeUnload)
  document.removeEventListener('mousedown', closeContextMenu)
  cleanupScrollSync()
})

onBeforeRouteLeave(async () => {
  if (!isDirty.value) return true
  try {
    await ElMessageBox.confirm('当前笔记有未保存修改，确定离开并放弃修改？', '确认离开', {
      type: 'warning',
      confirmButtonText: '放弃修改',
      cancelButtonText: '取消'
    })
    return true
  } catch {
    return false
  }
})

function onBeforeUnload(e) {
  if (!isDirty.value) return
  e.preventDefault()
  e.returnValue = ''
}

function onKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    if (currentNote.value) handleSave()
  }
}

async function fetchNotes() {
  try {
    notes.value = await get('/notes')
  } catch {}
}

async function confirmDiscard(actionLabel) {
  if (!isDirty.value) return true
  try {
    await ElMessageBox.confirm(`当前笔记有未保存修改，继续将放弃这些修改。`, `确认${actionLabel}`, {
      type: 'warning',
      confirmButtonText: '放弃修改',
      cancelButtonText: '取消'
    })
    return true
  } catch {
    return false
  }
}

let noteSeq = 0

async function openNote(note) {
  contextMenu.value.visible = false
  if (currentNote.value === note.name) return
  if (currentNote.value && isDirty.value) {
    const ok = await confirmDiscard('切换笔记')
    if (!ok) return
  }
  const seq = ++noteSeq
  clearTimeout(saveTimer)
  saveTimer = null
  pendingResave.value = false
  currentNote.value = note.name
  editorContent.value = ''
  savedContent.value = ''
  viewMode.value = 'preview'
  try {
    const res = await get(`/notes/${encodeURIComponent(note.name)}`)
    if (seq !== noteSeq) return
    editorContent.value = res.content
    savedContent.value = res.content
  } catch (e) {
    if (seq !== noteSeq) return
    ElMessage.error(e.message)
    currentNote.value = ''
    editorContent.value = ''
    savedContent.value = ''
  }
}

function handleNew() {
  contextMenu.value.visible = false
  newNoteName.value = ''
  showNewDialog.value = true
}

async function confirmNew() {
  if (!newNoteName.value) return
  const name = newNoteName.value.endsWith('.md') ? newNoteName.value : newNoteName.value + '.md'
  try {
    const res = await post('/notes', { name, content: `# ${newNoteName.value}\n\n` })
    showNewDialog.value = false
    ElMessage.success('笔记已创建')
    await fetchNotes()
    openNote({ name: res.name || name })
  } catch (e) {
    ElMessage.error(e.message)
  }
}

function scheduleSave() {
  clearTimeout(saveTimer)
  saveTimer = null
  if (!currentNote.value || !isDirty.value) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    flushSave()
  }, 1500)
}

watch(editorContent, scheduleSave, { flush: 'post' })

async function flushSave() {
  clearTimeout(saveTimer)
  saveTimer = null
  if (!currentNote.value || !isDirty.value) return
  if (saving.value) {
    pendingResave.value = true
    return
  }
  const name = currentNote.value
  const snapshot = editorContent.value
  saving.value = true
  try {
    await put(`/notes/${encodeURIComponent(name)}`, { content: snapshot })
    if (currentNote.value === name) {
      savedContent.value = snapshot
    }
    await fetchNotes()
  } catch (e) {
    ElMessage.error(e.message || '保存失败')
  } finally {
    saving.value = false
    if (pendingResave.value) {
      pendingResave.value = false
      if (currentNote.value === name && isDirty.value) {
        flushSave()
      }
    }
  }
}

async function handleSave() {
  if (!currentNote.value) return
  await flushSave()
}

async function deleteNote(name) {
  const isCurrent = currentNote.value === name
  const message = isCurrent && isDirty.value
    ? `当前笔记有未保存修改，确定要删除 ${name} 并放弃修改？`
    : `确定要删除 ${name}？`
  try {
    await ElMessageBox.confirm(message, '确认删除', { type: 'warning' })
  } catch {
    return
  }
  try {
    await del(`/notes/${encodeURIComponent(name)}`)
    ElMessage.success('已删除')
    if (isCurrent) {
      clearTimeout(saveTimer)
      saveTimer = null
      noteSeq++
      currentNote.value = ''
      editorContent.value = ''
      savedContent.value = ''
      pendingResave.value = false
    }
    await fetchNotes()
  } catch (e) {
    ElMessage.error(e.message)
  }
}

async function handleDelete() {
  const name = currentNote.value
  if (!name) return
  await deleteNote(name)
}

function handleExport() {
  if (!currentNote.value) return
  const blob = new Blob([editorContent.value], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = currentNote.value
  a.click()
  URL.revokeObjectURL(url)
}

function triggerImport() {
  contextMenu.value.visible = false
  importInput.value.value = ''
  importInput.value.click()
}

function handleImport(e) {
  const files = e.target.files
  e.target.value = ''
  importFiles(files)
}

function hasFiles(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files')
}

function onDragEnter(e) {
  if (!hasFiles(e)) return
  dragDepth++
  dragOver.value = true
}

function onDragLeave(e) {
  if (!hasFiles(e)) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragOver.value = false
}

function onDrop(e) {
  dragDepth = 0
  dragOver.value = false
  const files = e.dataTransfer?.files
  if (files?.length) importFiles(files)
}

async function importFiles(fileList) {
  const all = Array.from(fileList || [])
  const files = all.filter(f => /\.(md|markdown|txt)$/i.test(f.name))
  if (!files.length) {
    ElMessage.warning('仅支持导入 .md / .markdown / .txt 文件')
    return
  }
  let imported = 0
  let lastOpened = ''
  for (const file of files) {
    const name = /\.md$/i.test(file.name)
      ? file.name
      : file.name.replace(/\.[^.]+$/, '') + '.md'
    try {
      const content = await file.text()
      const exists = notes.value.find(n => n.name === name)
      if (exists) {
        const dirtyWarn = currentNote.value === name && isDirty.value
          ? '当前笔记有未保存修改，覆盖将丢失这些修改。' : ''
        try {
          await ElMessageBox.confirm(`笔记「${name.replace(/\.md$/, '')}」已存在，是否覆盖？${dirtyWarn}`, '确认导入', { type: 'warning' })
        } catch {
          continue
        }
        await put(`/notes/${encodeURIComponent(name)}`, { content })
        if (currentNote.value === name) {
          clearTimeout(saveTimer)
          saveTimer = null
          savedContent.value = content
          editorContent.value = content
        }
        lastOpened = name
      } else {
        const res = await post('/notes', { name, content })
        lastOpened = res.name || name
        notes.value.unshift({ name: lastOpened, updatedAt: new Date().toISOString() })
      }
      imported++
    } catch (err) {
      ElMessage.error(`${file.name} 导入失败：${err.message || '未知错误'}`)
    }
  }
  if (imported > 0) {
    ElMessage.success(imported > 1 ? `已导入 ${imported} 篇笔记` : '导入成功')
    await fetchNotes()
    if (lastOpened) openNote({ name: lastOpened })
  }
}

// ── 列表右键菜单 ──
function openContextMenu(e, note) {
  const x = Math.min(e.clientX, window.innerWidth - 140)
  const y = Math.min(e.clientY, window.innerHeight - 110)
  contextMenu.value = { visible: true, x, y, note }
}

function closeContextMenu() {
  if (contextMenu.value.visible) {
    contextMenu.value = { ...contextMenu.value, visible: false }
  }
}

async function renameFromMenu() {
  const target = contextMenu.value.note
  contextMenu.value.visible = false
  if (!target) return
  if (currentNote.value === target.name && isDirty.value) {
    await flushSave()
  }
  let value
  try {
    const res = await ElMessageBox.prompt('请输入新的笔记名称', '重命名笔记', {
      inputValue: target.name.replace(/\.md$/, ''),
      inputValidator: v => (v && v.trim()) ? true : '名称不能为空',
      confirmButtonText: '确定',
      cancelButtonText: '取消'
    })
    value = res.value.trim()
  } catch {
    return
  }
  try {
    const res = await post(`/notes/${encodeURIComponent(target.name)}/rename`, { name: value })
    const newName = res.name
    if (currentNote.value === target.name) {
      clearTimeout(saveTimer)
      saveTimer = null
      currentNote.value = newName
    }
    ElMessage.success('已重命名')
    await fetchNotes()
  } catch (e) {
    ElMessage.error(e.message)
  }
}

async function copyFromMenu() {
  const target = contextMenu.value.note
  contextMenu.value.visible = false
  if (!target) return
  if (currentNote.value === target.name && isDirty.value) {
    await flushSave()
  }
  try {
    const res = await post(`/notes/${encodeURIComponent(target.name)}/copy`)
    ElMessage.success('已复制')
    await fetchNotes()
    await openNote({ name: res.name })
  } catch (e) {
    ElMessage.error(e.message)
  }
}

async function deleteFromMenu() {
  const target = contextMenu.value.note
  contextMenu.value.visible = false
  if (!target) return
  await deleteNote(target.name)
}

// ── 分屏滚动同步 ──
let editorScrollerEl = null
let scrollListeners = []
let syncingScroll = false
let syncRaf = 0

function makeScrollHandler(from, to) {
  return () => {
    if (syncingScroll || effectiveMode.value !== 'split') return
    if (!from || !to) return
    const maxFrom = from.scrollHeight - from.clientHeight
    const maxTo = to.scrollHeight - to.clientHeight
    if (maxFrom <= 0 || maxTo <= 0) return
    const ratio = from.scrollTop / maxFrom
    if (syncRaf) cancelAnimationFrame(syncRaf)
    syncRaf = requestAnimationFrame(() => {
      syncRaf = 0
      syncingScroll = true
      to.scrollTop = ratio * maxTo
      requestAnimationFrame(() => {
        requestAnimationFrame(() => { syncingScroll = false })
      })
    })
  }
}

function cleanupScrollSync() {
  for (const [el, fn] of scrollListeners) {
    el.removeEventListener('scroll', fn)
  }
  scrollListeners = []
  editorScrollerEl = null
  if (syncRaf) {
    cancelAnimationFrame(syncRaf)
    syncRaf = 0
  }
  syncingScroll = false
}

function bindScrollSync() {
  cleanupScrollSync()
  if (effectiveMode.value !== 'split' || !currentNote.value) return
  nextTick(() => {
    if (effectiveMode.value !== 'split' || !currentNote.value) return
    editorScrollerEl = editorWrap.value?.querySelector('.cm-scroller') || null
    const pv = previewEl.value
    if (!editorScrollerEl || !pv) return
    const onEditor = makeScrollHandler(editorScrollerEl, pv)
    const onPreview = makeScrollHandler(pv, editorScrollerEl)
    editorScrollerEl.addEventListener('scroll', onEditor, { passive: true })
    pv.addEventListener('scroll', onPreview, { passive: true })
    scrollListeners = [[editorScrollerEl, onEditor], [pv, onPreview]]
  })
}

watch([effectiveMode, currentNote], bindScrollSync, { flush: 'post' })
</script>

<style scoped>
.notes-page {
  position: relative;
  height: calc(100vh - 90px);
}
.notes-manager {
  display: flex;
  height: 100%;
  gap: 16px;
}
.notes-sidebar {
  width: 260px;
  flex-shrink: 0;
  background: #fff;
  border: 1px solid #e4e7ed;
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.2s ease;
}
.notes-sidebar.collapsed {
  width: 48px;
}
.sidebar-collapsed-bar {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #909399;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.sidebar-collapsed-bar:hover {
  background: #f5f7fa;
  color: #409eff;
}
.collapsed-label {
  font-size: 12px;
  writing-mode: vertical-rl;
  letter-spacing: 2px;
}
.sidebar-header {
  padding: 14px 12px 12px;
  border-bottom: 1px solid #e4e7ed;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sidebar-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: #303133;
}
.note-count {
  font-size: 12px;
  font-weight: 400;
  color: #909399;
  background: #f0f2f5;
  border-radius: 10px;
  padding: 1px 8px;
}
.collapse-btn {
  margin-left: auto;
  padding: 4px;
  color: #909399;
}
.collapse-btn:hover {
  color: #409eff;
}
.sidebar-actions {
  display: flex;
  gap: 8px;
}
.sidebar-actions .el-button {
  flex: 1;
  margin-left: 0 !important;
}
.sidebar-search :deep(.el-input__wrapper) {
  border-radius: 8px;
}
.notes-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px;
}
.note-item {
  padding: 9px 12px;
  cursor: pointer;
  border-radius: 8px;
  transition: background 0.15s;
}
.note-item + .note-item {
  margin-top: 2px;
}
.note-item:hover {
  background: #f5f7fa;
}
.note-item.active {
  background: #ecf5ff;
  box-shadow: inset 3px 0 0 #409eff;
}
.note-name {
  font-size: 14px;
  color: #303133;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.note-time {
  font-size: 12px;
  color: #c0c4cc;
  margin-top: 2px;
}
.sidebar-footer {
  padding: 8px 12px;
  border-top: 1px solid #f0f2f5;
  font-size: 12px;
  color: #a8abb2;
  text-align: center;
}
.notes-editor {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
  border: 1px solid #e4e7ed;
  border-radius: 10px;
  overflow: hidden;
}
.editor-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 16px;
  border-bottom: 1px solid #e4e7ed;
  background: #fafafa;
}
.editor-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.editor-title {
  font-size: 15px;
  font-weight: 600;
  color: #303133;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.toolbar-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.toolbar-actions .el-button {
  margin-left: 0 !important;
}
.editor-panes {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}
.editor-panes.split .pane {
  flex: 1;
  min-width: 0;
}
.editor-panes.split .editor-body {
  border-right: 1px solid #e4e7ed;
}
.editor-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.note-codemirror {
  height: 100%;
}
.editor-body :deep(.cm-editor) {
  height: 100%;
  background: #fff;
}
.editor-body :deep(.cm-editor.cm-focused) {
  outline: none;
}
.editor-body :deep(.cm-scroller) {
  font-family: Consolas, 'Source Code Pro', monospace;
  font-size: 14px;
  line-height: 1.7;
  padding: 12px 0;
}
.preview-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 28px;
}
.notes-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: #fff;
  border: 1px dashed #dcdfe6;
  border-radius: 10px;
  color: #c0c4cc;
}
.empty-icon {
  font-size: 48px;
  margin-bottom: 12px;
}
.empty-sub {
  margin-top: 6px;
  font-size: 12px;
  color: #a8abb2;
}
.ctx-menu {
  position: fixed;
  z-index: 3000;
  min-width: 120px;
  padding: 4px;
  background: #fff;
  border: 1px solid #e4e7ed;
  border-radius: 8px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12);
}
.ctx-item {
  padding: 7px 12px;
  font-size: 13px;
  color: #303133;
  border-radius: 6px;
  cursor: pointer;
}
.ctx-item:hover {
  background: #f5f7fa;
}
.ctx-item.danger {
  color: #f56c6c;
}
.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: rgba(64, 158, 255, 0.08);
  border: 2px dashed #409eff;
  border-radius: 12px;
  backdrop-filter: blur(2px);
  pointer-events: none;
}
.drop-icon {
  font-size: 52px;
  color: #409eff;
}
.drop-title {
  font-size: 16px;
  font-weight: 600;
  color: #409eff;
}
.drop-sub {
  font-size: 13px;
  color: #606266;
}
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>

<style>
.markdown-preview {
  line-height: 1.8;
  color: #303133;
  font-size: 14px;
  word-break: break-word;
}
.markdown-preview h1, .markdown-preview h2, .markdown-preview h3 {
  margin-top: 22px;
  margin-bottom: 12px;
  color: #1f2329;
}
.markdown-preview h1:first-child, .markdown-preview h2:first-child, .markdown-preview h3:first-child {
  margin-top: 0;
}
.markdown-preview p {
  margin-bottom: 12px;
}
.markdown-preview code {
  background: #f5f5f5;
  padding: 2px 6px;
  border-radius: 3px;
  font-size: 13px;
  font-family: Consolas, 'Source Code Pro', monospace;
}
.markdown-preview pre {
  background: #f5f7fa;
  border-radius: 8px;
  padding: 12px;
  overflow-x: auto;
  margin-bottom: 12px;
}
.markdown-preview pre code {
  display: block;
  padding: 0;
  background: transparent;
}
.markdown-preview ul, .markdown-preview ol {
  padding-left: 24px;
  margin-bottom: 12px;
}
.markdown-preview blockquote {
  border-left: 4px solid #409eff;
  padding: 4px 12px;
  color: #606266;
  background: #f5f7fa;
  border-radius: 0 6px 6px 0;
  margin-bottom: 12px;
}
.markdown-preview table {
  border-collapse: collapse;
  width: 100%;
  margin-bottom: 12px;
}
.markdown-preview th, .markdown-preview td {
  border: 1px solid #dcdfe6;
  padding: 8px 12px;
  text-align: left;
}
.markdown-preview th {
  background: #f5f7fa;
}
.markdown-preview img {
  max-width: 100%;
}
.markdown-preview a {
  color: #409eff;
}

@media (max-width: 768px) {
  .notes-page {
    height: calc(100vh - 74px);
  }
  .notes-manager {
    flex-direction: column;
    gap: 10px;
  }
  .notes-sidebar {
    width: 100%;
    flex: none;
    max-height: 34vh;
  }
  .notes-sidebar.collapsed {
    width: 100%;
    max-height: none;
  }
  .sidebar-collapsed-bar {
    flex-direction: row;
    padding: 10px;
    gap: 6px;
  }
  .collapsed-label {
    writing-mode: horizontal-tb;
    letter-spacing: normal;
  }
  .sidebar-header {
    padding: 10px;
    gap: 8px;
  }
  .note-item {
    padding: 7px 10px;
  }
  .note-time {
    font-size: 11px;
  }
  .notes-editor {
    flex: 1;
    min-height: 0;
  }
  .editor-toolbar {
    padding: 8px 12px;
  }
  .preview-body {
    padding: 14px 16px;
  }
  .editor-body :deep(.cm-scroller) {
    padding: 8px 0;
  }
  .drop-title {
    font-size: 14px;
  }
  .drop-sub {
    font-size: 12px;
    padding: 0 16px;
    text-align: center;
  }
}
</style>
