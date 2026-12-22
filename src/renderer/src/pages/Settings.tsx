import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { ReactNode } from 'react'
import pkg from '../../../../package.json'
import appIconUrl from '../assets/app-icon.png'
import aboutLogoFrameUrl from '../assets/app-icon.png?inline'
import aboutLogoSpriteUrl from '../assets/about-logo-sprite.png'
import logoFeishuUrl from '../assets/logo-feishu.png'
import logoTencentUrl from '../assets/logo-tencent-docs.png'
import logoWpsUrl from '../assets/logo-wps.svg'
import logoZentaoUrl from '../assets/logo-zentao.png'
import aboutFeatImportUrl from '../assets/about-feat-import.png'
import aboutFeatDevUrl from '../assets/about-feat-devurl.png'
import aboutFeatCompareUrl from '../assets/about-feat-compare.png'
import aboutFeatAiUrl from '../assets/about-feat-ai.png'
import aboutFeatAnnotateUrl from '../assets/about-feat-annotate.png'
import aboutFeatReportUrl from '../assets/about-feat-report.png'
import aboutFeatWorkflowUrl from '../assets/about-feat-workflow.png'
import aboutFeatLocalUrl from '../assets/about-feat-local.png'
import aboutFeatAssistantUrl from '../assets/about-feat-assistant.png'
import { db } from '../db'
import { useSettingsStore } from '../stores/settings'
import { useProductModeStore } from '../stores/productMode'
import { useAppIconStore, APP_ICONS, type AppIconKey } from '../stores/appIcon'
import USelect from '../components/USelect'
import { Tooltip } from '../components/Tooltip'
import { confirmDialog } from '../components/ConfirmDialog'
import { changeAppLang, type AppLang } from '../i18n'
import {
  DEFAULT_LAYERED_TOLERANCE,
  DEFAULT_TOLERANCE,
  LAYERED_TOLERANCE_KEY,
  normalizeLayeredTolerance,
  type LayeredToleranceConfig,
  type ToleranceConfig
} from '../../../shared/types'

/** OpenAI 兼容模型配置 */
interface AIModel {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  model: string
  vision: boolean
  createdAt: number
  /** 启用开关：停用后 AI 模型选择列表不显示该模型（undefined 视为启用） */
  enabled?: boolean
}

/** 文档平台凭据（飞书 / 腾讯文档 / 金山文档），字段由各平台 DocAppCard fields 定义 */

interface FigmaMcpConfig {
  serverUrl: string
  pat: string
}

interface SkillItem {
  id: string
  name: string
  desc: string
  url: string
  /** Zip 包导入的指南文档内容（AI 识别时注入提示词） */
  guides?: string[]
  /** 启用开关：停用后 AI 走查技能选择列表不显示该技能（undefined 视为启用） */
  enabled?: boolean
}

/** 主题模式：跟随系统 / 手动浅色 / 手动深色（Layout 同步监听 localStorage + 自定义事件） */
type ThemeMode = 'system' | 'light' | 'dark'

/** 预置模板：选填 baseUrl / model 快捷填充（label 文案在组件内按界面语言生成） */
const PRESETS: { key: string; baseUrl: string; model: string }[] = [
  { key: 'custom', baseUrl: '', model: '' },
  { key: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-vl2' },
  { key: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-max' },
  { key: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-plus' },
  { key: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }
]

function genId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/** 卡片操作 icon（悬停显示，替代文字按钮）：连通性测试 / 编辑 / 删除 / 设为默认 */
const IconPlug = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 22v-5" />
    <path d="M9 8V2" />
    <path d="M15 8V2" />
    <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
  </svg>
)

const IconPencil = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  </svg>
)

const IconTrash = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <line x1="10" y1="11" x2="10" y2="17" />
    <line x1="14" y1="11" x2="14" y2="17" />
  </svg>
)

const IconStar = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
  </svg>
)

/** 卡片区块（title 可选：关于应用等无标题场景） */
function Section({ title, desc, children }: { title?: string; desc?: string; children: ReactNode }) {
  return (
    <div className="card settings-section">
      {title && <h2>{title}</h2>}
      {desc && <p className="settings-desc">{desc}</p>}
      {children}
    </div>
  )
}

/** 新增 / 编辑模型弹窗 */
function ModelModal({
  initial,
  onSave,
  onCancel
}: {
  initial?: AIModel
  onSave: (m: AIModel) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('settings')
  const [preset, setPreset] = useState('custom')
  const [name, setName] = useState(initial?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '')
  const [apiKey, setApiKey] = useState(initial?.apiKey ?? '')
  const [model, setModel] = useState(initial?.model ?? '')
  const [vision, setVision] = useState(initial?.vision ?? true)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const PRESET_LABELS: Record<string, string> = {
    custom: t('preset_custom'),
    deepseek: 'DeepSeek',
    qwen: t('preset_qwen'),
    zhipu: t('preset_zhipu'),
    openai: 'OpenAI'
  }

  const applyPreset = (key: string) => {
    setPreset(key)
    const p = PRESETS.find((x) => x.key === key)
    if (p && p.baseUrl) {
      setBaseUrl(p.baseUrl)
      setModel(p.model)
      if (!name) setName(PRESET_LABELS[key] ?? key)
      setVision(true)
    }
  }

  const canSave = name.trim() && baseUrl.trim() && apiKey.trim() && model.trim()

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{initial ? t('editModel') : t('addModel')}</h3>

        <label className="field-label">{t('presetTitle')}</label>
        <div className="preset-chips">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`chip preset-chip ${preset === p.key ? 'active' : ''}`}
              onClick={() => applyPreset(p.key)}
            >
              {PRESET_LABELS[p.key]}
            </button>
          ))}
        </div>

        <label className="field-label">{t('fieldName')}</label>
        <input
          className="input"
          placeholder={t('namePlaceholder')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />

        <label className="field-label">{t('fieldBaseUrl')}</label>
        <input
          className="input"
          placeholder={t('baseUrlPlaceholder')}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
        />

        <div className="modal-grid">
          <div>
            <label className="field-label">{t('fieldModelId')}</label>
            <input
              className="input"
              placeholder={t('modelIdPlaceholder')}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">{t('fieldApiKey')}</label>
            <input
              className="input"
              type="password"
              placeholder="sk-..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
        </div>

        <label className="inline-label settings-vision">
          <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
          {t('visionLabel')}
        </label>

        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            className="btn-primary"
            disabled={!canSave}
            onClick={() =>
              canSave &&
              onSave({
                id: initial?.id ?? genId(),
                name: name.trim(),
                baseUrl: baseUrl.trim().replace(/\/+$/, ''),
                apiKey: apiKey.trim(),
                model: model.trim(),
                vision,
                createdAt: initial?.createdAt ?? Date.now()
              })
            }
          >
            {t('save')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** AI 模型管理：模型列表 + 测试连接 + 默认模型 */
function ModelsSection() {
  const { t } = useTranslation('settings')
  const [models, setModels] = useState<AIModel[]>([])
  const [defaultId, setDefaultId] = useState('')
  const [editing, setEditing] = useState<AIModel | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [testingId, setTestingId] = useState('')
  const [testMsg, setTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      setModels((cfg.aiModels as AIModel[] | undefined) ?? [])
      setDefaultId((cfg.aiDefaultModelId as string | undefined) ?? '')
      setLoaded(true)
    })
  }, [])

  const persistModels = async (next: AIModel[], nextDefault?: string) => {
    setModels(next)
    const def = nextDefault !== undefined ? nextDefault : defaultId
    // 默认模型被删除/全部停用时自动切换到第一个启用模型
    const finalDef = next.some((m) => m.id === def && m.enabled !== false) ? def : (next.find((m) => m.enabled !== false)?.id ?? '')
    if (finalDef !== defaultId) setDefaultId(finalDef)
    await window.electronAPI.setConfig('aiModels', next)
    await window.electronAPI.setConfig('aiDefaultModelId', finalDef)
  }

  /** 启用开关：停用后从 AI 模型选择列表隐藏；停用默认模型时自动切换到第一个启用模型 */
  const toggleModel = (m: AIModel) => {
    const next = models.map((x) => (x.id === m.id ? { ...x, enabled: x.enabled === false } : x))
    const nextDefault =
      m.enabled !== false && m.id === defaultId ? (next.find((x) => x.id !== m.id && x.enabled !== false)?.id ?? '') : undefined
    void persistModels(next, nextDefault)
  }

  const testModel = async (id: string) => {
    setTestingId(id)
    setTestMsg((prev) => ({ ...prev, [id]: { ok: true, text: t('testing') } }))
    try {
      if (typeof window.electronAPI.aiTest !== 'function') {
        throw new Error(t('testChannelMissing'))
      }
      const res = await window.electronAPI.aiTest(id)
      setTestMsg((prev) => ({
        ...prev,
        [id]: { ok: res.ok, text: res.ok ? t('testOk', { ms: res.latencyMs }) : res.message }
      }))
    } catch (err) {
      setTestMsg((prev) => ({
        ...prev,
        [id]: { ok: false, text: t('testFail', { msg: err instanceof Error ? err.message : String(err) }) }
      }))
    }
    setTestingId('')
  }

  return (
    <>
      <Section
        title={t('modelsTitle')}
        desc={t('modelsDesc')}
      >
        <div className="settings-section-head">
          <span className="model-count">{loaded ? t('modelCount', { count: models.length }) : ''}</span>
          <button type="button" className="btn-primary" onClick={() => setShowNew(true)}>
            {t('addModelBtn')}
          </button>
        </div>
        {!loaded ? null : models.length === 0 ? (
          <p className="settings-empty">{t('emptyModels')}</p>
        ) : (
          (() => {
            // 默认模型置顶，其余启用按原顺序；已停用分组置底
            const enabledList = models.filter((m) => m.enabled !== false)
            const disabledList = models.filter((m) => m.enabled === false)
            const ordered =
              defaultId && enabledList.some((m) => m.id === defaultId)
                ? [...enabledList.filter((m) => m.id === defaultId), ...enabledList.filter((m) => m.id !== defaultId)]
                : enabledList
            const renderItem = (m: AIModel) => (
              <div key={m.id} className={`model-item${m.id === defaultId ? ' default' : ''}`}>
                <div className="model-item-head">
                  <span className="model-name">{m.name}</span>
                  {m.id === defaultId && <span className="badge badge-primary">{t('badgeDefault')}</span>}
                  {m.vision ? (
                    <span className="badge badge-success">{t('badgeVision')}</span>
                  ) : (
                    <span className="badge badge-neutral">{t('badgeTextOnly')}</span>
                  )}
                </div>
                <div className="model-item-meta">
                  {m.model} · {m.baseUrl}
                </div>
                {testMsg[m.id] && (
                  <p className={`model-test-msg ${testMsg[m.id].ok ? 'ok' : 'err'}`}>
                    {testMsg[m.id].text}
                  </p>
                )}
                <div className="model-item-actions">
                  {m.id !== defaultId && (
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('titleSetDefault')}
                      onClick={() => void persistModels(models, m.id)}
                    >
                      <IconStar />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`icon-btn${testingId === m.id ? ' testing' : ''}`}
                    title={testingId === m.id ? t('testing') : t('testConn')}
                    disabled={testingId === m.id}
                    onClick={() => testModel(m.id)}
                  >
                    <IconPlug />
                  </button>
                  <Tooltip label={t('edit')}>
                    <button type="button" className="icon-btn" onClick={() => setEditing(m)}>
                      <IconPencil />
                    </button>
                  </Tooltip>
                  <Tooltip label={t('del')}>
                    <button
                      type="button"
                      className="icon-btn danger"
                      onClick={async () => {
                        if (!(await confirmDialog({ message: t('deleteModelConfirm', { name: m.name }), tone: 'danger' }))) return
                        void persistModels(models.filter((x) => x.id !== m.id))
                      }}
                    >
                      <IconTrash />
                    </button>
                  </Tooltip>
                  <button
                    type="button"
                    className={`switch ${m.enabled !== false ? 'on' : ''}`}
                    title={m.enabled !== false ? t('switchDisable') : t('switchEnable')}
                    onClick={() => toggleModel(m)}
                  />
                </div>
              </div>
            )
            return (
              <>
                {ordered.length > 0 && <div className="model-list">{ordered.map(renderItem)}</div>}
                {disabledList.length > 0 && (
                  <>
                    <p className="disabled-group-label">{t('disabledGroup', { count: disabledList.length })}</p>
                    <div className="model-list disabled-list">{disabledList.map(renderItem)}</div>
                  </>
                )}
              </>
            )
          })()
        )}
      </Section>

      {(showNew || editing) && (
        <ModelModal
          initial={editing ?? undefined}
          onSave={(m) => {
            const exists = models.some((x) => x.id === m.id)
            const next = exists ? models.map((x) => (x.id === m.id ? m : x)) : [...models, m]
            void persistModels(next, exists ? undefined : m.id)
            setShowNew(false)
            setEditing(null)
          }}
          onCancel={() => {
            setShowNew(false)
            setEditing(null)
          }}
        />
      )}
    </>
  )
}

/** 工作区设置：应用数据（走查图片 / 规范文档 / 标注附件）的存放位置，显示磁盘占用；备份导出压缩包，恢复从压缩包导入 */
function WorkspaceSettings() {
  const { t } = useTranslation('settings')
  const [dir, setDir] = useState('')
  const [usage, setUsage] = useState(0)
  const [lastBackup, setLastBackup] = useState(0)
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    void window.electronAPI.getConfig().then((cfg) => {
      setLastBackup(typeof cfg.workspaceLastBackup === 'number' ? cfg.workspaceLastBackup : 0)
    })
    void refreshUsage()
  }, [])

  /** 刷新数据目录路径与磁盘占用统计 */
  const refreshUsage = async () => {
    const res = await window.electronAPI.workspaceUsage()
    if (res.ok) {
      setDir(res.dir)
      setUsage(res.bytes)
    }
  }

  /** 磁盘占用格式化（1024 进制，保留一位小数） */
  const formatBytes = (n: number): string => {
    if (n < 1024) return `${n} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let v = n
    let i = -1
    do {
      v /= 1024
      i++
    } while (v >= 1024 && i < units.length - 1)
    return `${v.toFixed(1)} ${units[i]}`
  }

  /** 更改工作区文件夹：主进程迁移（移动）现有数据并立即生效，随后刷新应用使全部页面走新目录 */
  const pickDir = async () => {
    setMsg(null)
    const res = await window.electronAPI.workspacePick()
    if (res.ok && res.path) {
      setMsg({ ok: true, text: t('workspaceMoveOk') })
      setTimeout(() => window.location.reload(), 800)
    } else if (res.message) {
      setMsg({ ok: false, text: res.message })
    }
  }

  /** 备份压缩包：全表数据打包传主进程，与模型配置、图片资产一并 zip 到用户指定文件夹 */
  const backup = async () => {
    if (busy) return
    setBusy('backup')
    setMsg(null)
    try {
      const tables: Record<string, unknown[]> = {}
      for (const table of db.tables) tables[table.name] = await table.toArray()
      const time = Date.now()
      const res = await window.electronAPI.workspaceBackup(JSON.stringify({ version: 1, time, tables }))
      if (res.ok) {
        setLastBackup(res.time ?? time)
        setMsg({ ok: true, text: t('workspaceBackupOk', { path: res.path ?? '' }) })
      } else {
        setMsg({ ok: false, text: res.message })
      }
    } catch (err) {
      setMsg({ ok: false, text: t('workspaceBackupFail', { msg: err instanceof Error ? err.message : String(err) }) })
    } finally {
      setBusy(null)
    }
  }

  /** 从备份压缩包恢复：全表合并写回（同 ID 以备份为准），换电脑时拷贝压缩包后选择导入 */
  const restore = async () => {
    if (busy) return
    if (!(await confirmDialog({ message: t('workspaceRestoreConfirm'), tone: 'danger' }))) return
    setBusy('restore')
    setMsg(null)
    try {
      const res = await window.electronAPI.workspaceRestore()
      if (!res.ok || !res.db) {
        setMsg({ ok: false, text: res.message })
        setBusy(null)
        return
      }
      const tables = res.db.tables ?? {}
      const names = new Set(db.tables.map((tb) => tb.name))
      await db.transaction('rw', db.tables, async () => {
        for (const [name, rows] of Object.entries(tables)) {
          if (!names.has(name) || !Array.isArray(rows)) continue
          await db.table(name).bulkPut(rows)
        }
      })
      // 配置与库数据已整体恢复，刷新后各设置区与列表按恢复后数据重新加载
      setMsg({ ok: true, text: t('workspaceRestoreOk') })
      setTimeout(() => window.location.reload(), 800)
    } catch (err) {
      setBusy(null)
      setMsg({ ok: false, text: t('workspaceRestoreFail', { msg: err instanceof Error ? err.message : String(err) }) })
    }
  }

  return (
    // 不加额外 wrapper：让本行作为 Section 内普通行参与 :first-of-type / :last-of-type 分隔线规则，
    // 保证「工作区文件夹」与「应用图标」两菜单独立成行、分隔线可见
    <div className="settings-gen-row">
      <div className="settings-gen-info">
        <div className="settings-ws-label-row">
          <span className="settings-gen-label">{t('workspaceLabel')}</span>
          {/* 备份 / 恢复弱化为标题右侧的标签按钮，主操作「更改…」留在行右侧 */}
          <span className="settings-ws-tag-actions">
            <button
              type="button"
              className="settings-ws-tag-btn"
              disabled={busy !== null}
              onClick={() => void backup()}
            >
              {busy === 'backup' ? t('workspaceBackingUp') : t('workspaceBackup')}
            </button>
            <button
              type="button"
              className="settings-ws-tag-btn"
              disabled={busy !== null}
              onClick={() => void restore()}
            >
              {busy === 'restore' ? t('workspaceRestoring') : t('workspaceRestore')}
            </button>
          </span>
        </div>
        <span className="settings-gen-sub">{t('workspaceDesc')}</span>
        {dir && <span className="settings-ws-path">{t('workspaceCurrent', { path: dir })}</span>}
        <span className="settings-ws-path">{t('workspaceUsage', { size: formatBytes(usage) })}</span>
        {lastBackup > 0 && (
          <span className="settings-ws-path">{t('workspaceLast', { time: new Date(lastBackup).toLocaleString() })}</span>
        )}
        {msg && (
          <span className="settings-ws-path" style={{ color: msg.ok ? 'var(--success-text)' : 'var(--danger)' }}>
            {msg.text}
          </span>
        )}
      </div>
      <div className="settings-ws-actions">
        <button type="button" className="btn-secondary" onClick={() => void pickDir()}>
          {t('workspaceChange')}
        </button>
      </div>
    </div>
  )
}

/** 应用图标选择：自定义 Dock 栏图标，选择后顶栏 logo 同步、立即生效并持久化 */
function AppIconPicker() {
  const { t } = useTranslation('settings')
  const { key, setKey } = useAppIconStore()
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const select = async (k: AppIconKey, url?: string) => {
    setKey(k)
    void window.electronAPI.setConfig('appIcon', k)
    // 自定义图标：资产 URL → dataURL 传给主进程设置 Dock（默认方案由主进程重置）
    let dataUrl: string | undefined
    if (url) {
      try {
        const blob = await (await fetch(url)).blob()
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result as string)
          reader.onerror = () => reject(new Error('读取图标失败'))
          reader.readAsDataURL(blob)
        })
      } catch {
        dataUrl = undefined
      }
    }
    const res = await window.electronAPI.setDockIcon(k, dataUrl)
    setMsg({ ok: res.ok, text: res.message })
  }

  return (
    <div className="settings-appicon">
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('appIconLabel')}</span>
          <span className="settings-gen-sub">{t('appIconDesc')}</span>
        </div>
      </div>
      <div className="appicon-grid">
        <button
          type="button"
          className={`appicon-item${key === 'default' ? ' active' : ''}`}
          onClick={() => void select('default')}
        >
          <img src={appIconUrl} alt={t('appIconDefault')} draggable={false} />
          <span>{t('appIconDefault')}</span>
        </button>
        {APP_ICONS.map((o) => (
          <button
            key={o.key}
            type="button"
            className={`appicon-item${key === o.key ? ' active' : ''}`}
            onClick={() => void select(o.key, o.url)}
          >
            <img src={o.url} alt={o.label} draggable={false} />
            <span>{o.label}</span>
          </button>
        ))}
      </div>
      {msg && <p className={`model-test-msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</p>}
    </div>
  )
}

/** 通用设置：主题（跟随系统/浅色/深色）+ 语言 + 应用图标 */
function GeneralSection() {
  const { t } = useTranslation('settings')
  const [mode, setMode] = useState<ThemeMode>(() => {
    const v = localStorage.getItem('app-theme')
    return v === 'dark' || v === 'light' ? v : 'system'
  })
  const [lang, setLang] = useState(() => localStorage.getItem('app-lang') ?? 'zh-CN')
  // 任务完成音效开关（默认开启，持久化到 electron config）
  const [soundOn, setSoundOn] = useState(true)
  // 设计规范菜单开关（默认开启，关闭后侧边栏隐藏「设计规范」入口）
  const [specMenuOn, setSpecMenuOn] = useState(true)
  // 产品模式开关：单一事实来源在 useProductModeStore（App 启动时已 load），此处只读 + 写入
  const productModeOn = useProductModeStore((s) => s.enabled)
  // 产品模式下隐藏音效和设计规范选项
  const hideProductOptions = productModeOn

  useEffect(() => {
    void window.electronAPI.getConfig().then((cfg) => {
      setSoundOn(cfg.soundEnabled !== false)
      setSpecMenuOn(cfg.specMenuEnabled !== false)
    })
  }, [])

  const changeMode = (m: ThemeMode) => {
    setMode(m)
    localStorage.setItem('app-theme', m)
    // 通知 Layout 立即切换（含跟随系统的媒体查询重算）
    window.dispatchEvent(new CustomEvent('app-theme-change', { detail: m }))
  }

  return (
    <Section title={t('generalTitle')} desc={t('generalDesc')}>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('themeLabel')}</span>
          <span className="settings-gen-sub">
            {t('themeCurrent', {
              mode: mode === 'system' ? t('theme_system') : mode === 'dark' ? t('theme_dark') : t('theme_light')
            })}
          </span>
        </div>
        <div className="segmented">
          {(['system', 'light', 'dark'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`segment-item ${mode === m ? 'active' : ''}`}
              onClick={() => changeMode(m)}
            >
              {m === 'system' ? t('theme_system') : m === 'dark' ? t('theme_dark') : t('theme_light')}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('langLabel')}</span>
          <span className="settings-gen-sub">{t('langDesc')}</span>
        </div>
        <USelect
          value={lang}
          onChange={(v) => {
            setLang(v)
            changeAppLang(v as AppLang)
          }}
          options={[
            { value: 'zh-CN', label: '简体中文' },
            { value: 'en-US', label: 'English' }
          ]}
        />
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('appModeLabel')}</span>
          <span className="settings-gen-sub">{t('appModeDesc')}</span>
        </div>
        <div className="segmented">
          <button
            type="button"
            className={`segment-item ${productModeOn ? 'active' : ''}`}
            onClick={() => {
              // store 内部统一负责持久化（setConfig productModeEnabled）+ 广播 product-mode-change
              useProductModeStore.getState().setEnabled(true)
              console.log('[PRODUCT_MODE] settings switch -> product mode')
            }}
          >
            {t('appModeProduct')}
          </button>
          <button
            type="button"
            className={`segment-item ${!productModeOn ? 'active' : ''}`}
            onClick={() => {
              useProductModeStore.getState().setEnabled(false)
              console.log('[PRODUCT_MODE] settings switch -> ui mode')
            }}
          >
            {t('appModeUi')}
          </button>
        </div>
      </div>
      {!hideProductOptions && (
        <div className="settings-gen-row">
          <div className="settings-gen-info">
            <span className="settings-gen-label">{t('soundLabel')}</span>
            <span className="settings-gen-sub">{t('soundDesc')}</span>
          </div>
          <button
            type="button"
            className={`switch ${soundOn ? 'on' : ''}`}
            onClick={() => {
              const next = !soundOn
              setSoundOn(next)
              void window.electronAPI.setConfig('soundEnabled', next)
            }}
          />
        </div>
      )}
      {!hideProductOptions && (
        <div className="settings-gen-row">
          <div className="settings-gen-info">
            <span className="settings-gen-label">{t('specMenuLabel')}</span>
            <span className="settings-gen-sub">{t('specMenuDesc')}</span>
          </div>
          <button
            type="button"
            className={`switch ${specMenuOn ? 'on' : ''}`}
            onClick={() => {
              const next = !specMenuOn
              setSpecMenuOn(next)
              void window.electronAPI.setConfig('specMenuEnabled', next)
              // 通知侧边栏立即显隐「设计规范」菜单
              window.dispatchEvent(new CustomEvent('spec-menu-change'))
            }}
          />
        </div>
      )}
      <WorkspaceSettings />
      <AppIconPicker />
    </Section>
  )
}

/** 容差设置：结构化比对判定阈值（独立分区，全局一套规则，改动即时生效） */
function ToleranceSection() {
  const { t } = useTranslation('settings')
  const [tolerance, setTolerance] = useState<ToleranceConfig>(DEFAULT_TOLERANCE)

  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      setTolerance({ ...DEFAULT_TOLERANCE, ...((cfg.walkTolerance as Partial<ToleranceConfig>) ?? {}) })
    })
  }, [])

  /** 更新单个容差字段并持久化（自动走查比对时实时读取） */
  const changeTolerance = (key: keyof ToleranceConfig, value: string): void => {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) return
    const next = { ...tolerance, [key]: Math.round(n * 100) / 100 }
    setTolerance(next)
    void window.electronAPI.setConfig('walkTolerance', next)
  }

  const TOL_FIELDS: { key: keyof ToleranceConfig; label: string; hint: string }[] = [
    { key: 'size', label: t('tol_size'), hint: t('tol_size_hint') },
    { key: 'typography', label: t('tol_typography'), hint: t('tol_typography_hint') },
    { key: 'spacing', label: t('tol_spacing'), hint: t('tol_spacing_hint') },
    { key: 'radius', label: t('tol_radius'), hint: t('tol_radius_hint') },
    { key: 'border', label: t('tol_border'), hint: t('tol_border_hint') },
    { key: 'color', label: t('tol_color'), hint: t('tol_color_hint') }
  ]

  return (
    <Section
      title={t('toleranceTitle')}
      desc={t('toleranceDesc')}
    >
      <div className="settings-tolerance">
        <div className="settings-tol-grid">
          {TOL_FIELDS.map((f) => (
            <label key={f.key} className="settings-tol-item" title={f.hint}>
              <span className="settings-tol-label">{f.label}</span>
              <span className="settings-tol-input">
                <input
                  className="input input-sm"
                  type="number"
                  min={0}
                  step={f.key === 'color' ? 0.5 : 1}
                  value={tolerance[f.key]}
                  onChange={(e) => changeTolerance(f.key, e.target.value)}
                />
                <span className="settings-tol-unit">{f.key === 'color' ? 'ΔE' : 'px'}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
    </Section>
  )
}

/** 分层还原度判定：开关 + 模块 / 元素两级容差 + 扣分权重（增量旁路，持久化在 walkLayeredTolerance 键） */
function LayeredToleranceSection() {
  const { t } = useTranslation('settings')
  const [cfg, setCfg] = useState<LayeredToleranceConfig>(DEFAULT_LAYERED_TOLERANCE)

  useEffect(() => {
    window.electronAPI.getConfig().then((c) => {
      setCfg(normalizeLayeredTolerance(c.walkLayeredTolerance as Partial<LayeredToleranceConfig> | undefined))
    })
  }, [])

  /** 更新单个字段并持久化：容差 ≥0，权重 clamp 0~1（Settings 为独立页面，挂载时整对象读一次，写回安全） */
  const changeField = (key: keyof LayeredToleranceConfig, value: string): void => {
    const n = Number(value)
    if (!Number.isFinite(n)) return
    const clamped = key.startsWith('weight') ? Math.max(0, Math.min(1, n)) : Math.max(0, n)
    const next = { ...cfg, [key]: Math.round(clamped * 100) / 100 }
    setCfg(next)
    void window.electronAPI.setConfig(LAYERED_TOLERANCE_KEY, next)
  }

  /** 切换分层开关（enabled 必须显式 true 才参与计算，关闭时与现状行为一致） */
  const toggleEnabled = (v: boolean): void => {
    const next = { ...cfg, enabled: v }
    setCfg(next)
    void window.electronAPI.setConfig(LAYERED_TOLERANCE_KEY, next)
  }

  /** 数值字段键（排除 enabled 布尔键），供容差 / 权重输入框取值 */
  type NumKey = Exclude<keyof LayeredToleranceConfig, 'enabled'>
  const TOL_FIELDS: { key: NumKey; label: string; hint: string }[] = [
    { key: 'modulePosTol', label: t('layered_tol_module_pos'), hint: t('layered_tol_module_pos_hint') },
    { key: 'moduleSizeTol', label: t('layered_tol_module_size'), hint: t('layered_tol_module_size_hint') },
    { key: 'elementPosTol', label: t('layered_tol_element_pos'), hint: t('layered_tol_element_pos_hint') },
    { key: 'elementSizeTol', label: t('layered_tol_element_size'), hint: t('layered_tol_element_size_hint') }
  ]

  const WEIGHT_FIELDS: { key: NumKey; label: string; hint: string }[] = [
    { key: 'weightModule', label: t('layered_w_module'), hint: t('layered_w_module_hint') },
    { key: 'weightElement', label: t('layered_w_element'), hint: t('layered_w_element_hint') },
    { key: 'weightPosition', label: t('layered_w_position'), hint: t('layered_w_position_hint') },
    { key: 'weightSize', label: t('layered_w_size'), hint: t('layered_w_size_hint') },
    { key: 'weightStyle', label: t('layered_w_style'), hint: t('layered_w_style_hint') }
  ]

  return (
    <Section title={t('layeredTitle')} desc={t('layeredDesc')}>
      <div className="settings-tolerance">
        <div className="walk-opt-switch-row">
          <span>{t('layered_toggle')}</span>
          <button
            type="button"
            className={`switch ${cfg.enabled ? 'on' : ''}`}
            title={cfg.enabled ? t('layered_off') : t('layered_on')}
            onClick={() => toggleEnabled(!cfg.enabled)}
          />
        </div>
        <div className="settings-tol-grid">
          {TOL_FIELDS.map((f) => (
            <label key={f.key} className="settings-tol-item" title={f.hint}>
              <span className="settings-tol-label">{f.label}</span>
              <span className="settings-tol-input">
                <input
                  className="input input-sm"
                  type="number"
                  min={0}
                  step={1}
                  value={cfg[f.key]}
                  onChange={(e) => changeField(f.key, e.target.value)}
                />
                <span className="settings-tol-unit">px</span>
              </span>
            </label>
          ))}
          {WEIGHT_FIELDS.map((f) => (
            <label key={f.key} className="settings-tol-item" title={f.hint}>
              <span className="settings-tol-label">{f.label}</span>
              <span className="settings-tol-input">
                <input
                  className="input input-sm"
                  type="number"
                  min={0}
                  max={1}
                  step={0.1}
                  value={cfg[f.key]}
                  onChange={(e) => changeField(f.key, e.target.value)}
                />
                <span className="settings-tol-unit">0~1</span>
              </span>
            </label>
          ))}
        </div>
      </div>
    </Section>
  )
}

/** MCP 服务配置项 */
interface McpItem {
  id: string
  name: string
  serverUrl: string
  pat: string
  /** 启用开关（缺省视为启用，兼容旧数据） */
  enabled?: boolean
  /** 自定义代理地址（可选，内网环境 Figma API 走此代理） */
  proxy?: string
}

/** 添加 / 编辑 MCP 服务弹窗（交互与添加模型一致） */
function McpModal({
  initial,
  onSave,
  onCancel
}: {
  initial?: McpItem
  onSave: (m: McpItem) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('settings')
  const [name, setName] = useState(initial?.name ?? '')
  const [serverUrl, setServerUrl] = useState(initial?.serverUrl ?? '')
  const [pat, setPat] = useState(initial?.pat ?? '')
  const [proxy, setProxy] = useState(initial?.proxy ?? '')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const canSave = name.trim() && serverUrl.trim() && pat.trim()

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{initial ? t('editMcp') : t('addMcp')}</h3>

        <label className="field-label">{t('fieldName')}</label>
        <input
          className="input"
          autoFocus
          placeholder={t('mcpNamePlaceholder')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />

        <label className="field-label">{t('mcpServerUrl')}</label>
        <input
          className="input"
          placeholder={t('mcpServerUrlPlaceholder')}
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
        />

        <label className="field-label">Personal Access Token</label>
        <input
          className="input"
          type="password"
          placeholder="figd_..."
          value={pat}
          onChange={(e) => setPat(e.target.value)}
        />

        <label className="field-label">{t('mcpProxy')}</label>
        <input
          className="input"
          placeholder={t('mcpProxyPlaceholder')}
          value={proxy}
          onChange={(e) => setProxy(e.target.value)}
        />

        <p className="settings-desc">
          {t('mcpHelp')}{' '}
          <a
            className="settings-link"
            draggable={false}
            href="https://help.figma.com/hc/en-us/articles/8045757426179-Manage-personal-access-tokens"
            target="_blank"
            rel="noreferrer"
          >
            {t('mcpHelpLink')}
          </a>
        </p>

        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            className="btn-primary"
            disabled={!canSave}
            onClick={() =>
              canSave &&
              onSave({
                id: initial?.id ?? genId(),
                name: name.trim(),
                serverUrl: serverUrl.trim(),
                pat: pat.trim(),
                proxy: proxy.trim()
              })
            }
          >
            {t('save')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** MCP 管理：MCP 服务列表（弹窗添加，与模型列表交互一致） */
function McpSection() {
  const { t } = useTranslation('settings')
  const [mcps, setMcps] = useState<McpItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [editing, setEditing] = useState<McpItem | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [testingId, setTestingId] = useState('')
  const [testMsg, setTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({})

  useEffect(() => {
    window.electronAPI.getConfig().then((c) => {
      const list = (c.mcps as McpItem[] | undefined) ?? []
      // 兼容旧版单条 figmaMcp 配置，自动迁移为列表
      if (list.length === 0) {
        const legacy = (c.figmaMcp ?? {}) as Partial<FigmaMcpConfig>
        if (legacy.serverUrl && legacy.pat) {
          const migrated: McpItem[] = [
            { id: genId(), name: 'Figma MCP', serverUrl: legacy.serverUrl, pat: legacy.pat }
          ]
          setMcps(migrated)
          void window.electronAPI.setConfig('mcps', migrated)
          setLoaded(true)
          return
        }
      }
      setMcps(list)
      setLoaded(true)
    })
  }, [])

  const persist = async (next: McpItem[]) => {
    setMcps(next)
    await window.electronAPI.setConfig('mcps', next)
  }

  /** 启用/停用开关（停用后自动走查不再读取该服务的 PAT） */
  const toggleMcp = (m: McpItem) => {
    void persist(mcps.map((x) => (x.id === m.id ? { ...x, enabled: x.enabled === false } : x)))
  }

  /** 连通性测试：走主进程代理自适应 fetch，任何 HTTP 响应视为可达 */
  const testMcp = async (id: string) => {
    const target = mcps.find((x) => x.id === id)
    if (!target) return
    setTestingId(id)
    setTestMsg((prev) => ({ ...prev, [id]: { ok: true, text: t('testing') } }))
    try {
      const res = await window.electronAPI.mcpTest({
        serverUrl: target.serverUrl,
        pat: target.pat,
        proxy: target.proxy
      })
      setTestMsg((prev) => ({ ...prev, [id]: { ok: res.ok, text: res.message } }))
    } catch (err) {
      setTestMsg((prev) => ({
        ...prev,
        [id]: { ok: false, text: t('testFail', { msg: err instanceof Error ? err.message : String(err) }) }
      }))
    }
    setTestingId('')
  }

  return (
    <Section
      title={t('mcpTitle')}
      desc={t('mcpDesc')}
    >
      <div className="settings-section-head">
        <span className="model-count">{loaded ? t('mcpCount', { count: mcps.length }) : ''}</span>
          <button type="button" className="btn-primary" onClick={() => setShowNew(true)}>
            {t('addMcpBtn')}
          </button>
      </div>
      {!loaded ? null : mcps.length === 0 ? (
        <p className="settings-empty">{t('emptyMcps')}</p>
      ) : (
        (() => {
          // 启用服务在上、已停用收纳「已停用」分组（与 SkillHub 技能列表交互一致）
          const enabledList = mcps.filter((x) => x.enabled !== false)
          const disabledList = mcps.filter((x) => x.enabled === false)
          const renderItem = (m: McpItem) => (
            <div key={m.id} className="model-item">
              <div className="model-item-head">
                <span className="model-name">{m.name}</span>
                {m.enabled !== false ? (
                  <span className="badge badge-success">{t('mcpEnabled')}</span>
                ) : (
                  <span className="badge badge-neutral">{t('mcpDisabled')}</span>
                )}
                {/* 右侧操作组：悬停 icon（测试/编辑/删除）+ 常驻开关 */}
                <div className="mcp-head-actions">
                  <button
                    type="button"
                    className={`icon-btn${testingId === m.id ? ' testing' : ''}`}
                    title={testingId === m.id ? t('testing') : t('titleConnTest')}
                    disabled={testingId === m.id}
                    onClick={() => void testMcp(m.id)}
                  >
                    <IconPlug />
                  </button>
                  <button type="button" className="icon-btn" title={t('edit')} onClick={() => setEditing(m)}>
                    <IconPencil />
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    title={t('del')}
                    onClick={async () => {
                      if (!(await confirmDialog({ message: t('deleteMcpConfirm', { name: m.name }), tone: 'danger' }))) return
                      void persist(mcps.filter((x) => x.id !== m.id))
                    }}
                  >
                    <IconTrash />
                  </button>
                  <button
                    type="button"
                    className={`switch ${m.enabled !== false ? 'on' : ''}`}
                    title={m.enabled !== false ? t('switchDisable') : t('switchEnable')}
                    onClick={() => toggleMcp(m)}
                  />
                </div>
              </div>
              <div className="model-item-meta">{m.serverUrl}</div>
              {m.proxy && <div className="model-item-meta">{t('mcpProxyMeta', { proxy: m.proxy })}</div>}
              {testMsg[m.id] && (
                <p className={`model-test-msg ${testMsg[m.id].ok ? 'ok' : 'err'}`}>{testMsg[m.id].text}</p>
              )}
            </div>
          )
          return (
            <>
              {enabledList.length > 0 && <div className="model-list">{enabledList.map(renderItem)}</div>}
              {disabledList.length > 0 && (
                <>
                  <p className="disabled-group-label">{t('disabledGroup', { count: disabledList.length })}</p>
                  <div className="model-list disabled-list">{disabledList.map(renderItem)}</div>
                </>
              )}
            </>
          )
        })()
      )}
      {(showNew || editing) && (
        <McpModal
          initial={editing ?? undefined}
          onSave={(m) => {
            const exists = mcps.some((x) => x.id === m.id)
            // 展开保留原条目字段（enabled 等）：弹窗只回传表单字段，整体替换会把停用项重置回启用
            void persist(exists ? mcps.map((x) => (x.id === m.id ? { ...x, ...m } : x)) : [...mcps, m])
            setShowNew(false)
            setEditing(null)
          }}
          onCancel={() => {
            setShowNew(false)
            setEditing(null)
          }}
        />
      )}
    </Section>
  )
}

/** 添加 / 编辑技能弹窗（交互与添加模型一致） */
function SkillModal({
  initial,
  onSave,
  onCancel
}: {
  initial?: SkillItem
  onSave: (s: SkillItem) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('settings')
  const [name, setName] = useState(initial?.name ?? '')
  const [desc, setDesc] = useState(initial?.desc ?? '')
  const [url, setUrl] = useState(initial?.url ?? '')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const canSave = !!name.trim()

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{initial ? t('editSkill') : t('addSkill')}</h3>

        <label className="field-label">{t('skillName')}</label>
        <input
          className="input"
          autoFocus
          placeholder={t('skillNamePlaceholder')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />

        <label className="field-label">{t('skillDesc')}</label>
        <textarea
          className="input"
          rows={3}
          placeholder={t('skillDescPlaceholder')}
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
        />

        <label className="field-label">{t('skillUrl')}</label>
        <input
          className="input"
          placeholder={t('skillUrlPlaceholder')}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />

        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            className="btn-primary"
            disabled={!canSave}
            onClick={() =>
              canSave &&
              onSave({
                id: initial?.id ?? genId(),
                name: name.trim(),
                desc: desc.trim(),
                url: url.trim()
              })
            }
          >
            {t('save')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** SkillHub：自定义技能列表（弹窗添加 + Zip 包导入，与模型列表交互一致） */
function SkillsSection() {
  const { t } = useTranslation('settings')
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [editing, setEditing] = useState<SkillItem | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    window.electronAPI.getConfig().then((c) => {
      setSkills((c.skills as SkillItem[] | undefined) ?? [])
      setLoaded(true)
    })
  }, [])

  const persist = async (next: SkillItem[]) => {
    setSkills(next)
    await window.electronAPI.setConfig('skills', next)
  }

  /** 启用开关：停用后 AI 走查技能选择列表不显示该技能（undefined → 停用 → 启用） */
  const toggleSkill = (s: SkillItem) =>
    void persist(skills.map((x) => (x.id === s.id ? { ...x, enabled: x.enabled === false } : x)))

  /** 导入 Zip 技能包：解析 manifest 与 .md 指南后入列 */
  const importZip = async () => {
    setImporting(true)
    setImportMsg(null)
    try {
      const res = await window.electronAPI.importSkillZip()
      if (res.canceled) return
      if (!res.ok || !res.skill) {
        setImportMsg({ ok: false, text: res.message || t('importFail') })
        return
      }
      const item: SkillItem = {
        id: genId(),
        name: res.skill.name,
        desc: res.skill.desc ?? '',
        url: '',
        guides: res.skill.guides
      }
      await persist([...skills, item])
      setImportMsg({
        ok: true,
        text: t('importOk', { name: res.skill.name, count: res.skill.guides.length })
      })
    } catch (err) {
      setImportMsg({ ok: false, text: t('importFailMsg', { msg: err instanceof Error ? err.message : String(err) }) })
    } finally {
      setImporting(false)
    }
  }

  return (
    <Section
      title="SkillHub"
      desc={t('skillsDesc')}
    >
      <div className="settings-section-head">
        <span className="model-count">{loaded ? t('skillCount', { count: skills.length }) : ''}</span>
        <div className="settings-head-btns">
          <button type="button" className="btn-secondary" disabled={importing} onClick={() => void importZip()}>
            {importing ? t('importing') : t('importSkillZip')}
          </button>
          <button type="button" className="btn-primary" onClick={() => setShowNew(true)}>
            {t('addSkillBtn')}
          </button>
        </div>
      </div>
      {importMsg && <p className={`model-test-msg ${importMsg.ok ? 'ok' : 'err'}`}>{importMsg.text}</p>}
      {!loaded ? null : skills.length === 0 ? (
        <p className="settings-empty">{t('emptySkills')}</p>
      ) : (
        (() => {
          // 启用技能在上、已停用在下（保持各自原有添加顺序）
          const enabledList = skills.filter((s) => s.enabled !== false)
          const disabledList = skills.filter((s) => s.enabled === false)
          const renderItem = (s: SkillItem) => (
            <div key={s.id} className="model-item">
              <div className="model-item-head">
                <span className="model-name">{s.name}</span>
                <span className="badge badge-neutral">{t('badgeSkill')}</span>
                {!!s.guides?.length && (
                  <span className="badge badge-neutral" title={t('guidesTitle')}>
                    {t('guidesCount', { count: s.guides.length })}
                  </span>
                )}
              </div>
              {s.desc && <div className="model-item-meta">{s.desc}</div>}
              {s.url && (
                <a className="settings-link skill-url" href={s.url} target="_blank" rel="noreferrer" draggable={false}>
                  {s.url} ↗
                </a>
              )}
              <div className="model-item-actions">
                <button type="button" className="icon-btn" title={t('edit')} onClick={() => setEditing(s)}>
                  <IconPencil />
                </button>
                <button
                  type="button"
                  className="icon-btn danger"
                  title={t('del')}
                  onClick={async () => {
                    if (!(await confirmDialog({ message: t('deleteSkillConfirm', { name: s.name }), tone: 'danger' }))) return
                    void persist(skills.filter((x) => x.id !== s.id))
                  }}
                >
                  <IconTrash />
                </button>
                <button
                  type="button"
                  className={`switch ${s.enabled !== false ? 'on' : ''}`}
                  title={s.enabled !== false ? t('switchDisable') : t('switchEnable')}
                  onClick={() => toggleSkill(s)}
                />
              </div>
            </div>
          )
          return (
            <>
              {enabledList.length > 0 && <div className="model-list">{enabledList.map(renderItem)}</div>}
              {disabledList.length > 0 && (
                <>
                  <p className="disabled-group-label">{t('disabledGroup', { count: disabledList.length })}</p>
                  <div className="model-list disabled-list">{disabledList.map(renderItem)}</div>
                </>
              )}
            </>
          )
        })()
      )}
      {(showNew || editing) && (
        <SkillModal
          initial={editing ?? undefined}
          onSave={(s) => {
            const exists = skills.some((x) => x.id === s.id)
            void persist(exists ? skills.map((x) => (x.id === s.id ? s : x)) : [...skills, s])
            setShowNew(false)
            setEditing(null)
          }}
          onCancel={() => {
            setShowNew(false)
            setEditing(null)
          }}
        />
      )}
    </Section>
  )
}

/** 连接卡凭据字段定义（key 对应 config 内字段名；secret 控制已保存态打码） */
interface DocAppField {
  key: string
  label: string
  placeholder: string
  secret?: boolean
}

/** 连通性测试函数（各平台主进程 IPC 验证凭据） */
type DocAppTester = () => Promise<{ ok: boolean; message: string }>

/** 应用授权图标：官方应用 logo（白底瓷片衬底，深浅主题观感一致） */
function AuthAppIcon({ logo }: { logo: string }) {
  return (
    <span className="auth-app-icon">
      <img src={logo} alt="" draggable={false} />
    </span>
  )
}

/** 报告服务器图标（内部服务无品牌 logo，中性服务器图形 + 灰底瓷片） */
const ServerGlyph = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="7" rx="2" />
    <rect x="3" y="13" width="18" height="7" rx="2" />
    <line x1="7" y1="7.5" x2="7.01" y2="7.5" />
    <line x1="7" y1="16.5" x2="7.01" y2="16.5" />
  </svg>
)

/** 应用授权卡片：图标 + 名称 + 一行描述 + 绑定状态（点击弹窗设置 / 修改连接参数） */
function AuthAppCard({
  icon,
  title,
  desc,
  bound,
  link,
  linkTip,
  onOpen
}: {
  icon: ReactNode
  title: string
  desc: string
  bound: boolean
  /** 应用官网 / 开放平台链接（有值时点击 logo 直接打开，不再弹设置窗） */
  link?: string
  linkTip?: string
  onOpen: () => void
}) {
  const { t } = useTranslation('settings')
  const openLink = () => {
    void window.electronAPI.openBrowserWindow(link)
  }
  return (
    <button type="button" className="auth-card" onClick={onOpen}>
      {link ? (
        <span
          className="auth-icon-link"
          role="link"
          tabIndex={0}
          title={linkTip}
          aria-label={linkTip}
          onClick={(e) => {
            e.stopPropagation()
            openLink()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.stopPropagation()
              openLink()
            }
          }}
        >
          {icon}
        </span>
      ) : (
        icon
      )}
      <span className="auth-card-info">
        <span className="auth-card-head">
          <span className="auth-card-title">{title}</span>
          <span className={`auth-card-state${bound ? ' bound' : ''}`}>{bound ? t('authBound') : t('authNotBound')}</span>
        </span>
        <span className="auth-card-desc" title={desc}>{desc}</span>
      </span>
      <span className={`auth-card-go${bound ? '' : ' plus'}`}>{bound ? '›' : '+'}</span>
    </button>
  )
}

/** 禅道指派提醒状态快照（与主进程 zentaoWatch:getState 载荷一致） */
interface ZentaoWatchSnapshot {
  enabled: boolean
  intervalMin: number
  types: 'task' | 'bug' | 'both'
  lastCheckAt: number | null
  lastStatus: 'ok' | 'error' | 'auth' | 'paused' | null
  lastError: string
  authExpired: boolean
  pausedBySystem: boolean
  unread: number
}

/**
 * 禅道指派提醒设置面板（禅道授权弹窗扩展区）：独立开关 + 轮询间隔 + 监控范围 + 检查状态调试信息。
 * 变更即保存（走独立 zentaoWatch 配置键），与上方凭据「保存/测试」按钮互不影响；
 * 关闭状态下主进程不初始化轮询 worker、不发任何请求。
 */
function ZentaoWatchPanel() {
  const { t } = useTranslation('settings')
  const [state, setState] = useState<ZentaoWatchSnapshot | null>(null)

  useEffect(() => {
    window.electronAPI.zentaoWatchGetState().then((s) => setState(s))
    const off = window.electronAPI.zentaoWatchOnUpdate((payload) => setState(payload as ZentaoWatchSnapshot))
    return off
  }, [])

  const update = async (patch: { enabled?: boolean; intervalMin?: number; types?: 'task' | 'bug' | 'both' }) => {
    setState((prev) => (prev ? { ...prev, ...patch } : prev))
    await window.electronAPI.zentaoWatchSetConfig(patch)
  }

  const statusLabel = (s: ZentaoWatchSnapshot): { cls: string; text: string } => {
    if (s.authExpired || s.lastStatus === 'auth') return { cls: 'err', text: t('zwStatusAuth') }
    if (s.pausedBySystem) return { cls: '', text: t('zwPausedSystem') }
    if (s.lastStatus === 'paused') return { cls: '', text: t('zwStatusPaused') }
    if (s.lastStatus === 'error') return { cls: 'err', text: `${t('zwStatusError')}${s.lastError ? ` · ${s.lastError}` : ''}` }
    if (s.lastStatus === 'ok') return { cls: 'ok', text: t('zwStatusOk') }
    return { cls: '', text: t('zwNever') }
  }

  return (
    <div className="zw-panel">
      <div className="zw-panel-title">{t('zwSection')}</div>
      <p className="zw-panel-hint">{t('zwHint')}</p>
      <div className="zw-row">
        <span className="zw-row-label">{t('zwToggle')}</span>
        <button
          type="button"
          className={`zw-switch${state?.enabled ? ' on' : ''}`}
          onClick={() => void update({ enabled: !state?.enabled })}
          aria-pressed={state?.enabled ?? false}
        />
      </div>
      {state?.enabled ? (
        <>
          <div className="zw-row">
            <span className="zw-row-label">{t('zwInterval')}</span>
            <select
              className="input zw-select"
              value={state.intervalMin}
              onChange={(e) => void update({ intervalMin: Number(e.target.value) })}
            >
              <option value={3}>{t('zwIntervalMin', { n: 3 })}</option>
              <option value={5}>{t('zwIntervalMin', { n: 5 })}</option>
              <option value={10}>{t('zwIntervalMin', { n: 10 })}</option>
            </select>
          </div>
          <div className="zw-row">
            <span className="zw-row-label">{t('zwTypes')}</span>
            <select
              className="input zw-select"
              value={state.types}
              onChange={(e) => void update({ types: e.target.value as 'task' | 'bug' | 'both' })}
            >
              <option value="task">{t('zwTypesTask')}</option>
              <option value="bug">{t('zwTypesBug')}</option>
              <option value="both">{t('zwTypesBoth')}</option>
            </select>
          </div>
        </>
      ) : null}
      <div className="zw-status">
        <span className="zw-status-line">
          {t('zwLastCheck')}
          {state?.lastCheckAt ? ` ${new Date(state.lastCheckAt).toLocaleString()}` : ''}
        </span>
        {state ? (
          <span className={`zw-status-line ${statusLabel(state).cls}`}>{statusLabel(state).text}</span>
        ) : null}
      </div>
    </div>
  )
}

/** 应用授权设置弹窗：连接参数填写 / 修改 + 测试连接 */
function AuthAppModal({
  icon,
  title,
  configKey,
  fields,
  tester,
  extra,
  onClose,
  onSaved
}: {
  icon: ReactNode
  title: string
  configKey: string
  fields: DocAppField[]
  tester: DocAppTester
  /** 弹窗扩展区（如禅道指派提醒设置面板，与凭据保存按钮互不干扰） */
  extra?: ReactNode
  onClose: () => void
  /** 保存成功后回调（刷新卡片绑定状态） */
  onSaved: () => void
}) {
  const { t } = useTranslation('settings')
  const [cred, setCred] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** secret 字段显隐状态（默认全部打码，眼睛按钮切换查看） */
  const [shown, setShown] = useState<Record<string, boolean>>({})

  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      const f = (cfg[configKey] ?? {}) as Record<string, string | undefined>
      const next: Record<string, string> = {}
      fields.forEach((fd) => (next[fd.key] = f[fd.key] ?? ''))
      setCred(next)
    })
  }, [configKey, fields])

  // Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const save = async () => {
    await window.electronAPI.setConfig(configKey, cred)
    setMsg({ ok: true, text: t('saved') })
    onSaved()
  }

  const test = async () => {
    setMsg({ ok: true, text: t('testing') })
    try {
      await window.electronAPI.setConfig(configKey, cred)
      const res = await tester()
      setMsg({ ok: res.ok, text: res.message })
    } catch (err) {
      // 主进程/preload 改动后未重启应用时，新通道不存在（is not a function），给出明确指引
      const raw = err instanceof Error ? err.message : String(err)
      setMsg({
        ok: false,
        text: raw.includes('is not a function') ? t('channelMissing') : t('testFailMsg', { msg: raw })
      })
    }
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal auth-modal">
        <button type="button" className="auth-modal-close" onClick={onClose} aria-label={t('cancel')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
        <h3>
          {icon}
          <span>{title}</span>
        </h3>
        <p className="auth-modal-hint">{t('authModalHint')}</p>
        {fields.map((fd) => (
          <div className="auth-modal-field" key={fd.key}>
            <label className="field-label">{fd.label}</label>
            <div className={fd.secret ? 'auth-secret-wrap' : undefined}>
              <input
                className="input"
                placeholder={fd.placeholder}
                type={fd.secret && !shown[fd.key] ? 'password' : 'text'}
                autoComplete="off"
                value={cred[fd.key] ?? ''}
                onChange={(e) => setCred({ ...cred, [fd.key]: e.target.value })}
              />
              {fd.secret ? (
                <button
                  type="button"
                  className="auth-secret-toggle"
                  onClick={() => setShown((s) => ({ ...s, [fd.key]: !s[fd.key] }))}
                  aria-label={shown[fd.key] ? t('hideSecret') : t('showSecret')}
                  title={shown[fd.key] ? t('hideSecret') : t('showSecret')}
                >
                  {shown[fd.key] ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                      <circle cx="12" cy="12" r="3" />
                      <path d="m3 3 18 18" />
                    </svg>
                  )}
                </button>
              ) : null}
            </div>
          </div>
        ))}
        {extra}
        <div className="form-row settings-feishu-actions">
          <button className="btn-primary" onClick={save}>
            {t('save')}
          </button>
          <button className="btn-secondary" onClick={test}>
            {t('testConn')}
          </button>
          {msg ? (
            <span className={msg.ok ? 'ok-label' : 'model-test-msg err inline'}>{msg.text}</span>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** 应用授权：飞书 / 腾讯文档 / 金山文档 / 禅道 连接卡片网格（点击弹窗设置或修改连接参数） */
function AuthSection() {
  const { t } = useTranslation('settings')
  /** 各应用绑定状态（凭据必填项已保存即视为已绑定） */
  const [bound, setBound] = useState<Record<string, boolean>>({})
  /** 当前打开设置弹窗的应用 key */
  const [openKey, setOpenKey] = useState<string | null>(null)
  /** 禅道已绑定的服务地址（logo 直达用，未绑定时回退官网） */
  const [zentaoUrl, setZentaoUrl] = useState('')

  const reload = () => {
    window.electronAPI.getConfig().then((cfg) => {
      const isBound = (key: string, keys: string[]) => {
        const f = (cfg[key] ?? {}) as Record<string, string | undefined>
        return keys.every((k) => (f[k] ?? '').trim())
      }
      setBound({
        feishu: isBound('feishu', ['appId', 'appSecret']),
        tencentDocs: isBound('tencentDocs', ['clientId', 'accessToken', 'openId']),
        kingsoftDocs: isBound('kingsoftDocs', ['appId', 'appSecret']),
        zentao: isBound('zentao', ['baseUrl', 'account', 'password'])
      })
      const z = (cfg.zentao ?? {}) as Record<string, string | undefined>
      setZentaoUrl((z.baseUrl ?? '').trim())
    })
  }

  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 三平台连接卡字段（useMemo 保持引用稳定，避免弹窗 useEffect 反复重置输入）
  const feishuFields = useMemo<DocAppField[]>(
    () => [
      { key: 'appId', label: 'App ID', placeholder: t('feishuAppIdPlaceholder') },
      { key: 'appSecret', label: 'App Secret', placeholder: 'App Secret', secret: true }
    ],
    [t]
  )
  const tencentFields = useMemo<DocAppField[]>(
    () => [
      { key: 'clientId', label: 'Client ID', placeholder: t('tencentClientIdPlaceholder') },
      { key: 'accessToken', label: 'Access Token', placeholder: 'Access Token', secret: true },
      { key: 'openId', label: 'Open ID', placeholder: 'Open ID' }
    ],
    [t]
  )
  const kingsoftFields = useMemo<DocAppField[]>(
    () => [
      { key: 'appId', label: 'App ID', placeholder: 'App ID' },
      { key: 'appSecret', label: 'App Secret', placeholder: 'App Secret', secret: true }
    ],
    [t]
  )
  const zentaoFields = useMemo<DocAppField[]>(
    () => [
      { key: 'baseUrl', label: t('zentaoBaseUrl'), placeholder: t('zentaoBaseUrlPlaceholder') },
      { key: 'account', label: t('zentaoAccount'), placeholder: t('zentaoAccount') },
      { key: 'password', label: t('zentaoPassword'), placeholder: '********', secret: true }
    ],
    [t]
  )

  const apps: {
    key: string
    icon: ReactNode
    title: string
    desc: string
    fields: DocAppField[]
    tester: DocAppTester
    /** 应用官网 / 开放平台链接（卡片 logo 可点击直达） */
    link?: string
  }[] = [
    {
      key: 'feishu',
      icon: <AuthAppIcon logo={logoFeishuUrl} />,
      title: t('feishuTitle'),
      desc: t('feishuDesc'),
      fields: feishuFields,
      tester: () => window.electronAPI.feishuTest(),
      link: 'https://open.feishu.cn/'
    },
    {
      key: 'tencentDocs',
      icon: <AuthAppIcon logo={logoTencentUrl} />,
      title: t('tencentTitle'),
      desc: t('tencentDesc'),
      fields: tencentFields,
      tester: () => window.electronAPI.tencentTest(),
      link: 'https://docs.qq.com/open'
    },
    {
      key: 'kingsoftDocs',
      icon: <AuthAppIcon logo={logoWpsUrl} />,
      title: t('kingsoftTitle'),
      desc: t('kingsoftDesc'),
      fields: kingsoftFields,
      tester: () => window.electronAPI.kingsoftTest(),
      link: 'https://open.wps.cn/'
    },
    {
      key: 'zentao',
      icon: <AuthAppIcon logo={logoZentaoUrl} />,
      title: t('zentaoTitle'),
      desc: t('zentaoDesc'),
      fields: zentaoFields,
      tester: () => window.electronAPI.zentaoTest(),
      link: zentaoUrl || 'https://www.zentao.net/'
    }
  ]
  const openApp = apps.find((a) => a.key === openKey)

  return (
    <>
      <Section title={t('authSectionTitle')}>
        <div className="auth-grid">
          {apps.map((a) => (
            <AuthAppCard
              key={a.key}
              icon={a.icon}
              title={a.title}
              desc={a.desc}
              bound={bound[a.key] ?? false}
              link={a.link}
              linkTip={t('authLinkTip')}
              onOpen={() => setOpenKey(a.key)}
          />
        ))}
        </div>
      </Section>
      {openApp && (
        <AuthAppModal
          icon={openApp.icon}
          title={openApp.title}
          configKey={openApp.key}
          fields={openApp.fields}
          tester={openApp.tester}
          extra={openApp.key === 'zentao' ? <ZentaoWatchPanel /> : undefined}
          onClose={() => setOpenKey(null)}
          onSaved={reload}
        />
      )}
    </>
  )
}

/** 服务器配置：研发部报告服务器（HTML 报告打包 zip 上传，地址即上传接口，凭据走 Basic Auth）；与授权页一致的卡片 + 弹窗形态 */
function ServerSection() {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  /** 绑定状态：上传地址已保存即视为已绑定（用户名/密码选填） */
  const [bound, setBound] = useState(false)
  const serverFields = useMemo<DocAppField[]>(
    () => [
      { key: 'baseUrl', label: t('serverBaseUrl'), placeholder: t('serverBaseUrlPlaceholder') },
      { key: 'username', label: t('serverUsername'), placeholder: t('serverUsername') },
      { key: 'password', label: t('serverPassword'), placeholder: '********', secret: true }
    ],
    [t]
  )
  const icon = (
    <span className="auth-app-icon ic-server">
      <ServerGlyph />
    </span>
  )

  const reload = () => {
    window.electronAPI.getConfig().then((cfg) => {
      const f = (cfg.reportServer ?? {}) as Record<string, string | undefined>
      setBound(!!(f.baseUrl ?? '').trim())
    })
  }
  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <Section title={t('serverSectionTitle')} desc={t('serverSectionDesc')}>
        <div className="auth-grid">
          <AuthAppCard
            icon={icon}
            title={t('serverTitle')}
            desc={t('serverDesc')}
            bound={bound}
            onOpen={() => setOpen(true)}
          />
        </div>
      </Section>
      {open && (
        <AuthAppModal
          icon={icon}
          title={t('serverTitle')}
          configKey="reportServer"
          fields={serverFields}
          tester={() => window.electronAPI.reportServerTest()}
          onClose={() => setOpen(false)}
          onSaved={reload}
        />
      )}
    </>
  )
}

/** 浏览器：AI 任务默认浏览器（内置/系统）+ 独立开发浏览器窗口入口 + 清除浏览记录 */
function BrowserSection() {
  const { t } = useTranslation('settings')
  const [url, setUrl] = useState('')
  /** AI 任务默认浏览器：builtin = 内置浏览器；system = 系统浏览器。仅决定打开开发页面/报告的方式，
   *  自动走查采集标注始终走内置浏览器（需要 DOM/截图能力，系统浏览器无法采集） */
  const [browser, setBrowser] = useState<'builtin' | 'system'>('builtin')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    window.electronAPI.getConfig().then((c) => {
      setUrl((c.devBrowserUrl as string | undefined) ?? '')
      const saved = c.aiDefaultBrowser as string | undefined
      setBrowser(saved === 'system' ? 'system' : 'builtin')
    })
  }, [])

  const open = async () => {
    const raw = url.trim()
    if (!raw) return
    const full = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
    setUrl(full)
    void window.electronAPI.setConfig('devBrowserUrl', full)
    try {
      const res = await window.electronAPI.openDevBrowser(full)
      setMsg({ ok: res.ok, text: res.message })
    } catch (err) {
      setMsg({ ok: false, text: t('openFail', { msg: err instanceof Error ? err.message : String(err) }) })
    }
  }

  /** 清除内置浏览器保存的浏览数据（Cookies / 本地存储 / 缓存等），登录态将丢失 */
  const clearBrowserData = async () => {
    if (!(await confirmDialog({ message: t('clearConfirm'), tone: 'danger' }))) return
    setClearing(true)
    setMsg(null)
    try {
      const res = await window.electronAPI.clearBrowserData()
      setMsg({ ok: res.ok, text: res.message })
    } catch (err) {
      setMsg({ ok: false, text: t('clearFail', { msg: err instanceof Error ? err.message : String(err) }) })
    } finally {
      setClearing(false)
    }
  }

  return (
    <Section
      title={t('browserTitle')}
      desc={t('browserDesc')}
    >
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('defaultBrowserLabel')}</span>
          <span className="settings-gen-sub">
            {browser === 'builtin'
              ? t('browserBuiltinDesc')
              : t('browserSystemDesc')}
          </span>
        </div>
        <div className="segmented">
          {(['builtin', 'system'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`segment-item ${browser === m ? 'active' : ''}`}
              onClick={() => {
                setBrowser(m)
                void window.electronAPI.setConfig('aiDefaultBrowser', m)
              }}
            >
              {m === 'builtin' ? t('browser_builtin') : t('browser_system')}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-gen-row no-border">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('devBrowserLabel')}</span>
          <span className="settings-gen-sub">{t('devBrowserDesc')}</span>
        </div>
      </div>
      <div className="browser-open-row">
        <input
          className="input"
          placeholder={t('devUrlPlaceholder')}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void open()}
        />
        <button className="btn-primary" disabled={!url.trim()} onClick={() => void open()}>
          {t('openBrowser')}
        </button>
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('clearLabel')}</span>
          <span className="settings-gen-sub">
            {t('clearDesc')}
          </span>
        </div>
        <button className="btn-secondary" disabled={clearing} onClick={() => void clearBrowserData()}>
          {clearing ? t('clearing') : t('clearLabel')}
        </button>
      </div>
      {msg && <p className={`model-test-msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</p>}
    </Section>
  )
}

/** 关于页 Logo 雪碧图预载：本模块随应用启动即加载，此刻就开始拉取 4.8MB / 90 帧雪碧图，
 *  保证用户悬停 Logo 时动效层立即就绪（静态画面由内联小图垫底，不依赖此预载） */
let aboutSpriteReady = false
const aboutSpriteReadyPromise = new Promise<void>((resolve) => {
  const img = new Image()
  img.onload = () => {
    aboutSpriteReady = true
    resolve()
  }
  img.onerror = () => resolve() // 预载失败时保持小图兜底，不阻塞渲染
  img.src = aboutLogoSpriteUrl
})

/** 关于页功能亮点图标（参考稿裁切素材：3D 渐变方块图标，顺序与语言包 aboutFeats 一一对应） */
const ABOUT_FEAT_ICONS = [
  aboutFeatImportUrl,
  aboutFeatDevUrl,
  aboutFeatCompareUrl,
  aboutFeatAiUrl,
  aboutFeatAnnotateUrl,
  aboutFeatReportUrl,
  aboutFeatWorkflowUrl,
  aboutFeatLocalUrl,
  aboutFeatAssistantUrl
]

/** 关于应用 */
function AboutSection() {
  const { t } = useTranslation('settings')
  // 静态画面永久用内联小图（零加载瞬间呈现）；雪碧图仅作悬停动效上层，就绪后挂载（首帧与垫底图同画面，不闪白）
  const [spriteOn, setSpriteOn] = useState(aboutSpriteReady)
  useEffect(() => {
    void aboutSpriteReadyPromise.then(() => setSpriteOn(aboutSpriteReady))
  }, [])
  return (
    <>
      {/* 顶部横幅：独立成卡（与应用内其他 rv2-hero 横幅同构），整幅海报插画打底（浅/深双版随主题切换），
          左侧白色浮层承载 Logo / 名称 / 简介 */}
      <div className="about-hero">
        <div className="about-hero-card">
          {/* Logo：垫底层为内联 data URL 首帧（零网络零解码等待，瞬间呈现），雪碧图仅作悬停动效上层，任何时刻都不空白 */}
          <div className="about-logo" role="img" aria-label={t('aboutAlt')}>
            <div className="about-logo-frame" style={{ backgroundImage: `url(${aboutLogoFrameUrl})` }} />
            {spriteOn && <div className="about-logo-sprite" style={{ backgroundImage: `url(${aboutLogoSpriteUrl})` }} />}
          </div>
          <div className="about-info">
            <div className="about-name-row">
              <span className="about-name">{t('appName')}</span>
              <span className="about-ver-tag">v{pkg.version}</span>
            </div>
            <p className="settings-desc about-desc">
              {t('aboutDesc')}
            </p>
          </div>
        </div>
      </div>
      <Section>
        {/* 功能亮点：参考稿卡片网格（3D 图标裁切素材 + 加粗标题 + 灰描述），文案与图标按顺序对应 ABOUT_FEAT_ICONS */}
        <div className="about-feats-wrap">
          <div className="about-feats-head">
            <span className="about-feats-bar" aria-hidden="true" />
            <b>{t('aboutFeatsTitle')}</b>
          </div>
          <div className="about-feats">
            {(t('aboutFeats', { returnObjects: true }) as Array<{ title: string; desc: string }>).map((f, i) => (
              <div className="about-feat" key={f.title}>
                <span className="about-feat-ic" aria-hidden="true">
                  <img src={ABOUT_FEAT_ICONS[i]} alt="" draggable={false} />
                </span>
                <div className="about-feat-body">
                  <b className="about-feat-title">{f.title}</b>
                  <p className="about-feat-desc">{f.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </Section>
      {/* 作者 / 技术栈：独立成卡，与功能亮点分区相互隔离 */}
      <Section>
        <div>
          <div className="about-meta-line">
            <span className="about-meta-label">{t('author')}</span>
            <a className="settings-link" href="https://quweijia.is-a.dev/" target="_blank" rel="noreferrer" draggable={false}>
              Vic Qu ↗
            </a>
          </div>
          <div className="about-meta-line">
            <span className="about-meta-label">{t('techStack')}</span>
            <span>Electron · React · TypeScript · Dexie</span>
          </div>
        </div>
      </Section>
    </>
  )
}

/** AI 小助手管理：显隐开关 / 悬浮球图标大小 / 助手专用模型（改动即时生效） */
function AssistantSection() {
  const { t } = useTranslation('settings')
  const [visible, setVisible] = useState(true)
  const [fabSize, setFabSize] = useState(44)
  const [modelId, setModelId] = useState('')
  const [models, setModels] = useState<AIModel[]>([])
  const [defId, setDefId] = useState('')

  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      setVisible((cfg.aiAssistantVisible as boolean | undefined) ?? true)
      const size = Number(cfg.aiAssistantFabSize)
      setFabSize(Number.isFinite(size) && size >= 36 && size <= 96 ? size : 44)
      // 助手专用模型下拉：已停用的模型不显示；已选模型被停用时回退为跟随默认
      const modelList = ((cfg.aiModels as AIModel[] | undefined) ?? []).filter((m) => m.id && m.enabled !== false)
      setModels(modelList)
      const savedId = (cfg.aiAssistantModelId as string | undefined) ?? ''
      setModelId(savedId && modelList.some((m) => m.id === savedId) ? savedId : '')
      setDefId((cfg.aiDefaultModelId as string | undefined) ?? '')
    })
  }, [])

  /** 保存后广播：悬浮球监听事件即时刷新显隐与尺寸 */
  const notifyFab = () => window.dispatchEvent(new CustomEvent('ai-assistant-config-change'))

  return (
    <Section title={t('assistantTitle')} desc={t('assistantDesc')}>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('assistantShowLabel')}</span>
          <span className="settings-gen-sub">{t('assistantShowDesc')}</span>
        </div>
        <button
          type="button"
          className={`switch ${visible ? 'on' : ''}`}
          onClick={() => {
            const next = !visible
            setVisible(next)
            void window.electronAPI.setConfig('aiAssistantVisible', next).then(notifyFab)
          }}
        />
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('assistantSizeLabel')}</span>
          <span className="settings-gen-sub">{t('assistantSizeDesc', { size: fabSize })}</span>
        </div>
        <input
          type="range"
          min={36}
          max={96}
          step={2}
          value={fabSize}
          style={{ width: 200, accentColor: 'var(--primary)' }}
          onChange={(e) => setFabSize(Number(e.target.value))}
          onPointerUp={() => {
            void window.electronAPI.setConfig('aiAssistantFabSize', fabSize).then(notifyFab)
          }}
          onKeyUp={() => {
            void window.electronAPI.setConfig('aiAssistantFabSize', fabSize).then(notifyFab)
          }}
        />
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('assistantModelLabel')}</span>
          <span className="settings-gen-sub">{t('assistantModelDesc')}</span>
        </div>
        <USelect
          value={modelId}
          onChange={(v) => {
            setModelId(v)
            void window.electronAPI.setConfig('aiAssistantModelId', v)
          }}
          options={[
            { value: '', label: t('assistantModelFollow', { name: models.find((m) => m.id === defId)?.name ?? '—' }) },
            ...models.map((m) => ({ value: m.id, label: m.name }))
          ]}
        />
      </div>
      <div className="settings-gen-row">
        <div className="settings-gen-info">
          <span className="settings-gen-label">{t('assistantClearLabel')}</span>
          <span className="settings-gen-sub">{t('assistantClearDesc')}</span>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={async () => {
            if (!(await confirmDialog({ message: t('assistantClearConfirm'), tone: 'danger' }))) return
            void db.assistantMessages.clear().then(() => {
              // 通知打开中的助手面板刷新当前会话
              window.dispatchEvent(new CustomEvent('ai-assistant-history-clear'))
            })
          }}
        >
          {t('assistantClearBtn')}
        </button>
      </div>
    </Section>
  )
}

export default function Settings() {
  const { t } = useTranslation('settings')
  const navigate = useNavigate()
  const { tab } = useSettingsStore()
  // 报告服务器卡片仅走查模式展示（原独立分区 hiddenInProduct 语义保持不变）
  const productMode = useProductModeStore((s) => s.enabled)

  const goBack = () => {
    // 设计规范功能已关闭时不再退回规范页，直接回最近访问
    void window.electronAPI.getConfig().then((cfg) => {
      let prev = ''
      try {
        prev = sessionStorage.getItem('app-prev-path') ?? ''
      } catch {
        prev = ''
      }
      if (cfg.specMenuEnabled === false && (prev === '/specs' || prev.startsWith('/specs/'))) {
        navigate('/recent')
        return
      }
      if (window.history.length > 1) navigate(-1)
      else navigate('/')
    })
  }

  return (
    <div className="page">
      <div className="page-header">
        <div className="settings-head-left">
          <button type="button" className="settings-close" title={t('backTo')} onClick={goBack}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
          <h1>{t('backTo')}</h1>
        </div>
      </div>

      {tab === 'models' && <ModelsSection />}
      {tab === 'assistant' && <AssistantSection />}
      {tab === 'general' && <GeneralSection />}
      {tab === 'tolerance' && (
        <>
          <ToleranceSection />
          <LayeredToleranceSection />
        </>
      )}
      {tab === 'mcp' && <McpSection />}
      {tab === 'skills' && <SkillsSection />}
      {/* 应用授权 + 报告服务器同页（服务器卡片仅走查模式展示）；兼容旧存储的 tab='server' */}
      {(tab === 'auth' || tab === 'server') && (
        <>
          <AuthSection />
          {!productMode && <ServerSection />}
        </>
      )}
      {tab === 'browser' && <BrowserSection />}
      {tab === 'about' && <AboutSection />}
    </div>
  )
}
