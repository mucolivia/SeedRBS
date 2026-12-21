<script setup>
// 标定页内容区。左侧的「历史标注库」已交给 App.vue 的 .sidebar 栅格列
// （与模型库、GWAS 结果共用同一条列），本组件只管右侧做什么。
// 具体做哪件事由顶部导航「标定」的二级菜单决定（mode prop）：
//   light   —— 轻标注（浏览器内画多边形）
//   labelme —— 调起本机 LabelMe 桌面程序
//   convert —— 后处理（格式互转 + 归档到样本）
import { computed, ref } from 'vue'
import { CirclePlay, FolderOpen, Loader2 } from 'lucide-vue-next'
import BrowserAnnotation from './BrowserAnnotation.vue'
import AnnotationConvert from './AnnotationConvert.vue'
import { pathForServer, pickNativeFile, pickNativeFolder } from './folderPicker.js'
import { t } from './i18n.js'

const props = defineProps({ mode: { type: String, default: 'light' } })
const emit = defineEmits(['delegate'])
const mode = computed(() => (['light', 'labelme', 'convert'].includes(props.mode) ? props.mode : 'light'))

// LabelMe 调起
const labelmePython = ref('')
const labelmeSource = ref('')
const launching = ref(false)
const message = ref('')
const failed = ref(false)

async function launchLabelme() {
  launching.value = true
  message.value = ''
  failed.value = false
  try {
    const response = await fetch('/api/labelme', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: labelmeSource.value.trim(), python: labelmePython.value.trim() }),
    })
    if (!response.ok) throw new Error(await response.text())
    const result = await response.json()
    labelmeSource.value = result.source
    message.value = t('已打开 LabelMe：{n} 张图片。标注保存为该目录下的 JSON。', { n: result.imagesCount })
  } catch (error) {
    failed.value = true
    message.value = t('启动失败：{error}', { error: error.message })
  } finally { launching.value = false }
}

// ── 本机原生选择器 ───────────────────────────────────────────
// 两个字段都用 Windows 自己的对话框：
//   python —— 「打开文件」对话框，过滤器钉在 python.exe 上（要的就是一个文件）
//   source —— 「选择文件夹」对话框（要的是一个目录）
// 以前这里是自己写的工作区浏览器：从 D:/anaconda/envs 起、点到盘符就上不去，
// 用户的实际感受是「解释器只能选 D 盘」。换成系统对话框后任意盘都能选。
const nativePicking = ref(null) // 'python' | 'source' | null
const workspaceRoot = ref('')

async function ensureWorkspaceRoot() {
  if (workspaceRoot.value) return workspaceRoot.value
  try {
    const response = await fetch('/api/workspace')
    if (response.ok) workspaceRoot.value = (await response.json()).root ?? ''
  } catch { /* 拿不到就退回绝对路径 */ }
  return workspaceRoot.value
}

async function pickPython() {
  if (nativePicking.value) return
  nativePicking.value = 'python'
  message.value = ''
  failed.value = false
  try {
    const picked = await pickNativeFile({
      // 当前值可能已经是某个 python.exe：对话框会自己取它的父目录当起点
      initial: labelmePython.value.trim(),
      filter: t('Python 解释器 (python.exe)|python.exe|所有文件 (*.*)|*.*'),
      title: t('选择 Python 解释器'),
    })
    // 解释器一律存绝对路径：这个值会直接交给 spawn，不参与任何工作区相对路径解析
    if (picked) labelmePython.value = picked.replaceAll('\\', '/')
  } catch (error) {
    failed.value = true
    message.value = t('选择文件失败：{error}', { error: error.message })
  } finally {
    nativePicking.value = null
  }
}

async function pickSourceFolder() {
  if (nativePicking.value) return
  nativePicking.value = 'source'
  message.value = ''
  failed.value = false
  try {
    const picked = await pickNativeFolder(labelmeSource.value.trim())
    if (picked) labelmeSource.value = pathForServer(picked, await ensureWorkspaceRoot())
  } catch (error) {
    failed.value = true
    message.value = t('选择目录失败：{error}', { error: error.message })
  } finally {
    nativePicking.value = null
  }
}
</script>

<template>
  <section class="dataset-workbench annotation-workbench">
    <!-- 轻标注 -->
    <BrowserAnnotation v-if="mode === 'light'" />

    <!-- LabelMe：两个带定位器的路径字段，不再套外层绿框。
         原来上面还有一句「需要本机已安装 LabelMe（pip install "labelme<7"）。标注会写在该目录的 labels/ 下。」——
         已按需求删掉：这是纯操作说明，不属于当前界面状态。 -->
    <div v-else-if="mode === 'labelme'" class="labelme-panel">
      <div class="labelme-fields">
        <div class="path-field labelme-path">
          <span>{{ t('Python 解释器') }}</span>
          <div class="path-row">
            <input v-model.trim="labelmePython" class="path-input" type="text" :placeholder="t('如 <你的conda目录>\\envs\\yolo\\python.exe（留空则自动探测）')" />
            <button class="path-browse" type="button" :title="t('选择本机 python.exe（任意盘）')" :aria-label="t('选择 Python 解释器')" :disabled="nativePicking === 'python'" @click="pickPython"><Loader2 v-if="nativePicking === 'python'" :size="15" class="spin" /><FolderOpen v-else :size="15" /></button>
          </div>
        </div>
        <div class="path-field labelme-path">
          <span>{{ t('标注源目录') }}</span>
          <div class="path-row">
            <input v-model.trim="labelmeSource" class="path-input" type="text" :placeholder="t('如 raw_samples')" />
            <button class="path-browse" type="button" :title="t('选择本机文件夹（任意盘）')" :aria-label="t('选择本机文件夹')" :disabled="nativePicking === 'source'" @click="pickSourceFolder"><Loader2 v-if="nativePicking === 'source'" :size="15" class="spin" /><FolderOpen v-else :size="15" /></button>
          </div>
        </div>
        <button class="primary-button labelme-launch" type="button" :disabled="launching || !labelmePython.trim() || !labelmeSource.trim()" @click="launchLabelme">
          <CirclePlay :size="15" />{{ launching ? t('正在打开…') : t('启动 LabelMe') }}
        </button>
      </div>

      <p v-if="message" :class="failed ? 'labelme-msg error' : 'labelme-msg'">{{ message }}</p>
    </div>

    <!-- 后处理：格式互转 + 归档到样本 -->
    <AnnotationConvert v-else @delegate="emit('delegate', $event)" />
  </section>
</template>

<style scoped>
/* 侧栏（历史标注库）已由 App.vue 的 .sidebar 栅格列提供，这里只管内容区 */
.annotation-workbench { min-width: 0; align-content: start; }

/* LabelMe 面板：去掉外层绿色边框与底色，直接贴在页面上，
   和轻标注一样是「无卡片」的内容区。
   说明小字已删除，所以这里的 gap 只负责「输入行 ↔ 启动结果」之间的呼吸，14px 就够。 */
.labelme-panel { display: grid; gap: 14px; padding: 4px 0 0; border: 0; border-radius: 0; background: none; }
.labelme-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; align-items: end; gap: 14px; }
.labelme-path { min-width: 0; }
.labelme-launch { flex: none; white-space: nowrap; }
.labelme-msg { margin: 0; font-size: 11.5px; line-height: 1.7; color: #1c6a4f; }
.labelme-msg.error { color: #a3483f; }
@media (max-width: 1180px) {
  .labelme-fields { grid-template-columns: minmax(0, 1fr); }
  .labelme-launch { justify-self: start; }
}

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
