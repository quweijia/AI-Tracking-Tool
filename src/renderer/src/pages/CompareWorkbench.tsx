import { useLiveQuery } from 'dexie-react-hooks'
import { useParams, Link, useSearchParams, useLocation, useNavigate } from 'react-router-dom'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db, genId, recordVisit, touchPage, deleteIssuesCascade, softDeletePages, softDeleteGroups, ensurePageGroups, CATEGORY_UNSET, Issue, IssueAttachment, Category, Severity, TargetImage, AnnotationShape, CompareGroup, PLATFORM_LABELS, aiAnnotationsToIssues, isRegion, type WalkthroughPage, type Project, type Folder } from '../db'
import AnnotationCanvas, { NormalizedRect } from '../components/AnnotationCanvas'
import GroupWalkEngine, { PickElementIcon, type GroupWalkEngineHandle } from '../components/GroupWalkEngine'
import EditPageModal from '../components/EditPageModal'
import BindSpecModal from '../components/BindSpecModal'
import IssueEditorModal from '../components/IssueEditorModal'
import IssueDrawer from '../components/IssueDrawer'
import RegionNoteModal from '../components/RegionNoteModal'
import { confirmDialog } from '../components/ConfirmDialog'
import DevShotCapturer, { type DevCaptureResult, type DevShotCapturerHandle } from '../components/DevShotCapturer'
import { fetchDesignShot, fetchFrameSize, resolveDevUrl } from '../utils/groupCapture'
import { parseHeronZip, extractHeronFrame, HeronParseError, type HeronFrameOption, type HeronPackage } from '../utils/heronHandoff'
import { heronFrameCache, writeHeronFrameMeta } from '../utils/heronFrame'
import { showToast } from '../components/Toast'
import { tr } from '../i18n'
import ReverifyModal from '../components/ReverifyModal'
import { PlatformBadge } from '../components/PlatformBadge'
import { useAiTasksStore } from '../stores/aiTasks'
import { loadProjectSpecTokens, formatSpecSummary } from '../spec/specCheck'
import { usePointerGlow } from '../hooks/usePointerGlow'
import heroBannerArtUrl from '../assets/hero-banner-bz.png'
import heroBannerArtDarkUrl from '../assets/hero-banner-bz-dark.png'

type ViewMode = 'side-by-side' | 'onion' | 'slider' | 'blink'

/** 标注工具取值：hand 为抓手（平移浏览），不产生标注 */
type ToolValue = AnnotationShape | 'hand'

/** 标注历史操作（可逆）：add=新增 delete=删除 update=编辑/移动位置，用于撤销与重做 */
type HistoryOp =
  | { type: 'add'; issues: Issue[] }
  | { type: 'delete'; issues: Issue[] }
  | { type: 'update'; before: Issue; after: Issue }

/** SkillHub 技能（config.skills 存储结构） */
interface SkillItemLite {
  id: string
  name: string
  desc?: string
  url?: string
  /** Zip 包导入的指南文档内容 */
  guides?: string[]
  /** 启用开关：停用后 AI 识别技能选择列表不显示（undefined 视为启用） */
  enabled?: boolean
}

/** 绑定规范 icon（规范网格 + 加号） */
function SpecIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <path d="M17 13.5v6M14 16.5h6" />
    </svg>
  )
}

/** 工具图标（线性风格，随文字颜色继承） */
export function ToolIcon({ name }: { name: ToolValue }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true
  }
  switch (name) {
    case 'hand':
      return (
        <svg {...common}>
          <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
          <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
          <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
          <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
        </svg>
      )
    case 'point':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
        </svg>
      )
    case 'arrow':
      return (
        <svg {...common}>
          <path d="M5 19 19 5" />
          <path d="M13 5h6v6" />
        </svg>
      )
    case 'rect':
      return (
        <svg {...common}>
          <rect x="4" y="6" width="16" height="12" rx="1.5" strokeDasharray="4 3" />
        </svg>
      )
    case 'text':
      return (
        <svg {...common}>
          <path d="M5 6V4h14v2" />
          <path d="M12 4v16" />
          <path d="M9 20h6" />
        </svg>
      )
    case 'measure':
      return (
        <svg {...common}>
          <path d="M3 9.5 9.5 3l11 11L14 20.5z" />
          <path d="M7.2 8.3l1.7 1.7M10 5.5l1.7 1.7M11.5 12.6l1.7 1.7M14.3 9.8l1.7 1.7" />
        </svg>
      )
    case 'picker':
      return (
        <svg {...common}>
          <path d="m2 22 1-1h3l9-9" />
          <path d="M3 21v-3l9-9" />
          <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
        </svg>
      )
    case 'region':
      return (
        <svg {...common}>
          <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
          <path d="M12 8.5l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z" fill="currentColor" stroke="none" />
        </svg>
      )
  }
}

/** 顶部按钮 / 标题编辑 icon（线性风格，随文字颜色继承） */
function SparklesIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3.5l1.9 5 5 1.9-5 1.9-1.9 5-1.9-5-5-1.9 5-1.9z" />
      <path d="M18.8 15.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z" />
    </svg>
  )
}

function ListIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8 6h13M8 12h13M8 18h13" />
      <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
    </svg>
  )
}

export function ExportIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3v11" />
      <path d="m7.5 9.5 4.5 4.5 4.5-4.5" />
      <path d="M4 20h16" />
    </svg>
  )
}

function PencilIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
    </svg>
  )
}

function LinkIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </svg>
  )
}

/** 对比组管理栏「新增对比组」图标 */
function PlusIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

/** 该标注是否带坐标信息、需要渲染到图上（列表手加的问题无坐标不渲染） */
const renderOnCanvas = (i: Issue) =>
  i.shape === 'point' ||
  i.shape === 'text' ||
  i.shape === 'measure' ||
  i.shape === 'picker' ||
  i.width !== 0 ||
  i.height !== 0

/** rgb → #RRGGBB */
const rgbToHex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase()

/** 从配置中取 Figma PAT（与 GroupWalkEngine 同源逻辑：优先已启用 MCP 服务，回退旧版 figmaMcp 字段） */
function patFromConfig(cfg: Record<string, unknown>): string {
  const mcps = (cfg.mcps as { pat?: string; enabled?: boolean }[] | undefined) ?? []
  const withPat = mcps.find((m) => m.enabled !== false && m.pat && m.pat.trim())
  if (withPat) return withPat.pat!.trim()
  const legacy = cfg.figmaMcp as { pat?: string } | undefined
  return legacy?.pat?.trim() ?? ''
}

/** 切换对比组时上一组被终止的 AI 任务提示标记（跨组传递，新组挂载时消费一次） */
const GROUP_AI_INTERRUPT_FLAG = 'group-switch-ai-interrupted'/**
 * 工作台路由壳：同页只挂一个激活组画板；组 = 页面内实体（CompareGroup），切组不路由跳转。
 * - 跨页面切换（工作台路由内 pageId 变化）时终止上一页面仍在运行的 AI 任务并标记提示；
 *   跳往导出报告等页面属于组件卸载，不触发终止（后台任务继续、返回恢复——保持原有行为）
 * - 以 pageId 为 key 强制重挂载宿主：页面间标注/AI 候选/撤销栈等状态天然隔离
 */
export default function CompareWorkbench() {
  const { projectId, pageId } = useParams<{ projectId: string; pageId: string }>()
  const prevPageRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const prev = prevPageRef.current
    prevPageRef.current = pageId
    if (!prev || !pageId || prev === pageId) return
    const running = useAiTasksStore
      .getState()
      .tasks.filter((t) => t.pageId === prev && t.status === 'running')
    if (running.length) {
      running.forEach((t) => useAiTasksStore.getState().interrupt(t.id))
      sessionStorage.setItem(GROUP_AI_INTERRUPT_FLAG, '1')
    }
  }, [pageId, projectId])
  return <CompareWorkbenchHost key={pageId ?? 'none'} />
}

/** 组图 dataUrl 模块级缓存（路径 → dataUrl）：切组重挂载时首帧即可取到上次读过的 URL，
 *  横幅 AI 按钮 / 画布不闪加载态；重新上传后路径变化自然失效 */
const imageDataUrlCache = new Map<string, string>()

/** 组栏托管的工作台面板 props：组数据与组操作回调由宿主下发 */
interface WorkbenchPaneProps {
  /** 当前激活对比组（页面内多组对比的数据边界；manual/auto 两 tab 共用同一激活组） */
  group: CompareGroup
  /** 本页全部未删对比组（manual/auto 合一，按创建时间排序，组栏标签） */
  groups: CompareGroup[]
  /** 页面 / 项目 / 所在文件夹：宿主持有的跨组稳定数据，切组重挂载时首帧即有值（横幅不闪「...」） */
  page?: WalkthroughPage
  project?: Project
  parentFolder?: Folder
  /** 设计规范菜单开关：宿主持有（切组不重读 config），设置页「通用」切换后经事件同步 */
  specMenuOn: boolean
  onSwitchGroup: (groupId: string) => void
  /** 打开新建弹窗（双图 / Figma+开发链接二选一） */
  onOpenAddGroup: () => void
  /** 组标签右键菜单动作：作用于被右键的组（不一定是当前激活组） */
  onOpenRenameGroup: (group: CompareGroup) => void
  onOpenEditImages: (group: CompareGroup) => void
  /** 组右键「编辑链接」：组带 Figma/开发链接时显示，不限 auto 组 */
  onOpenEditLinks: (group: CompareGroup) => void
  onDeleteGroup: (group: CompareGroup) => void
}

/**
 * 对比组宿主：一个走查页面内可挂多组「UI 稿 + 开发截图」对比组（CompareGroup），组栏页内切换不路由跳转。
 * - 进入页面时 ensurePageGroups 幂等迁移默认组（旧数据/新建页面自动补组，存量标注挂默认组）
 * - 活跃组 state + 组失效回退；切组时终止上一组运行中的 AI 任务并标记提示（新组面板挂载时消费一次）
 * - 托管组新建 / 重命名 / 删除弹窗；组间标注、AI 候选、撤销栈等状态经 WorkbenchPane key 天然隔离
 */
function CompareWorkbenchHost() {
  const { t } = useTranslation('compareWorkbench')
  const { projectId, pageId } = useParams<{ projectId: string; pageId: string }>()
  const navigate = useNavigate()
  const page = useLiveQuery(() => db.pages.get(pageId!), [pageId])
  /** 跨组稳定数据：项目 / 页面所在文件夹（横幅返回链接用）；切组只重挂面板，横幅数据不闪空 */
  const project = useLiveQuery(() => db.projects.get(projectId!), [projectId])
  const parentFolder = useLiveQuery(
    () => (page?.folderId ? db.folders.get(page.folderId) : undefined),
    [page?.folderId]
  )
  /** 设计规范菜单开关：宿主持有（切组不重读 config），设置页切换后经 spec-menu-change 事件即时同步 */
  const [specMenuOn, setSpecMenuOn] = useState(true)
  useEffect(() => {
    const refresh = () => {
      void window.electronAPI.getConfig().then((cfg) => setSpecMenuOn(cfg.specMenuEnabled !== false))
    }
    refresh()
    window.addEventListener('spec-menu-change', refresh)
    return () => window.removeEventListener('spec-menu-change', refresh)
  }, [])
  /** 本页全部未删对比组（manual/auto 合一，按创建时间升序，首个为默认组） */
  const groups = useLiveQuery(
    async () =>
      (await db.compareGroups.where('pageId').equals(pageId!).toArray())
        .filter((g) => !g.deletedAt)
        .sort((a, b) => a.createdAt - b.createdAt),
    [pageId]
  )
  const allGroups = groups ?? []

  // 默认组幂等迁移：旧页面 / 新建页面首次进入时补默认组（双图复制页面字段，存量标注挂默认组）
  useEffect(() => {
    if (page?.id) void ensurePageGroups(page.id)
  }, [page?.id])

  /** 当前激活组 id（两域共用单状态）：优先恢复上次会话记忆，组失效/删光时回退到第一组 */
  const [activeGroupId, setActiveGroupIdRaw] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(`active-group:${projectId}/${pageId}`)
    } catch {
      return null
    }
  })
  /** 切组同时记忆到 sessionStorage：跳设置页/重启后返回本页恢复上次激活组 */
  const setActiveGroupId = (id: string | ((cur: string | null) => string | null)): void => {
    setActiveGroupIdRaw((cur) => {
      const next = typeof id === 'function' ? id(cur) : id
      if (next) {
        try {
          sessionStorage.setItem(`active-group:${projectId}/${pageId}`, next)
        } catch {
          /* 存储不可用时仅内存生效 */
        }
      }
      return next
    })
  }
  useEffect(() => {
    if (!allGroups.length) return
    if (!activeGroupId || !allGroups.some((g) => g.id === activeGroupId)) {
      setActiveGroupId(allGroups[0].id)
    }
  }, [allGroups, activeGroupId])
  const activeGroup = allGroups.find((g) => g.id === activeGroupId) ?? null

  // 切组（页面内）：终止上一组仍在运行的 AI 任务并标记提示，新组面板挂载时消费一次显示
  const prevGroupRef = useRef<string | null>(null)
  useEffect(() => {
    const prev = prevGroupRef.current
    prevGroupRef.current = activeGroupId
    if (!prev || !activeGroupId || prev === activeGroupId) return
    const running = useAiTasksStore
      .getState()
      .tasks.filter((t) => t.pageId === pageId && t.groupId === prev && t.status === 'running')
    if (running.length) {
      running.forEach((task) => useAiTasksStore.getState().interrupt(task.id))
      sessionStorage.setItem(GROUP_AI_INTERRUPT_FLAG, '1')
    }
  }, [activeGroupId, pageId])

  // ===== 组管理（新增 / 重命名 / 删除进回收站）=====
  const [groupCreateOpen, setGroupCreateOpen] = useState(false)
  /** 重命名目标组：组标签右键菜单触发（null 关闭弹窗） */
  const [renameTarget, setRenameTarget] = useState<CompareGroup | null>(null)
  /** 修改图片目标组：右键菜单「修改图片」触发（null 关闭弹窗） */
  const [imagesTarget, setImagesTarget] = useState<CompareGroup | null>(null)
  /** 编辑链接目标组：右键菜单「编辑链接」触发（null 关闭弹窗） */
  const [linksTarget, setLinksTarget] = useState<CompareGroup | null>(null)
  /** 新组默认名：对比组1、对比组2…（跳过本页已被占用的序号；manual/auto 组统一排号） */
  const nextGroupDefaultName = useMemo(() => {
    const used = new Set(allGroups.map((g) => g.name))
    let n = 1
    while (used.has(tr('groupDefaultName', 'compareWorkbench', { n }))) n += 1
    return tr('groupDefaultName', 'compareWorkbench', { n })
  }, [allGroups])
  /** 删除当前组：二次确认 → 软删进回收站（组内标注连带清除，可还原）→ 切到剩余第一组 */
  const handleDeleteGroup = async (target?: CompareGroup) => {
    const g = target ?? activeGroup
    if (!g || !projectId) return
    const ok = await confirmDialog({
      title: tr('deleteGroup', 'compareWorkbench'),
      message: tr('groupDeleteConfirm', 'compareWorkbench', { name: g.name }),
      tone: 'danger'
    })
    if (!ok) return
    await softDeleteGroups([g.id])
    showToast(tr('movedToTrash', 'common'), { tone: 'info' })
    // 回退到剩余首组；删除的是非激活组时不影响当前画板
    const rest = allGroups.filter((x) => x.id !== g.id)
    setActiveGroupId((cur) => (cur === g.id ? (rest[0]?.id ?? null) : cur))
  }

  // 页面本体不存在（已被删除/加载中）且始终无组：给返回出口，避免空白页
  if (!allGroups.length && !page) {
    return (
      <div className="page compare-page">
        <div className="compare-empty-state">
          <p>{t('pageGone')}</p>
          <button className="btn-primary" onClick={() => navigate(projectId ? `/project/${projectId}` : '/')}>
            {t('backToProject')}
          </button>
        </div>
      </div>
    )
  }

  // 无可用组：ensurePageGroups 迁移完成前短暂空态，保留新增组入口
  if (!allGroups.length) {
    return (
      <div className="page compare-page">
        <div className="compare-empty-state">
          <p>{t('noGroupsTip')}</p>
          <button className="btn-primary" onClick={() => setGroupCreateOpen(true)}>
            {t('addGroup')}
          </button>
        </div>
        {groupCreateOpen && pageId && (
          <CreateCompareGroupModal
            pageId={pageId}
            defaultName={nextGroupDefaultName}
            onCreated={(id) => {
              setGroupCreateOpen(false)
              setActiveGroupId(id)
            }}
            onCancel={() => setGroupCreateOpen(false)}
          />
        )}
      </div>
    )
  }

  // 活跃组尚未确定（组数据刚就绪、回退首个组的 effect 尚未提交）：空壳占位一帧，
  // 避免以 null 组挂载 WorkbenchPane（渲染期读取 group.id 直接崩溃 → 白屏）
  if (!activeGroup) {
    return <div className="page compare-page" />
  }

  return (
    <>
      <WorkbenchPane
        key={activeGroupId ?? 'none'}
        group={activeGroup}
        groups={allGroups}
        page={page}
        project={project}
        parentFolder={parentFolder}
        specMenuOn={specMenuOn}
        onSwitchGroup={setActiveGroupId}
        onOpenAddGroup={() => setGroupCreateOpen(true)}
        onOpenRenameGroup={(g) => setRenameTarget(g)}
        onOpenEditImages={(g) => setImagesTarget(g)}
        onOpenEditLinks={(g) => setLinksTarget(g)}
        onDeleteGroup={(g) => void handleDeleteGroup(g)}
      />
      {groupCreateOpen && pageId && (
        <CreateCompareGroupModal
          pageId={pageId}
          defaultName={nextGroupDefaultName}
          onCreated={(id) => {
            setGroupCreateOpen(false)
            setActiveGroupId(id)
          }}
          onCancel={() => setGroupCreateOpen(false)}
        />
      )}
      {renameTarget && (
        <GroupRenameModal
          group={renameTarget}
          existingNames={allGroups.filter((g) => g.id !== renameTarget.id).map((g) => g.name)}
          onCancel={() => setRenameTarget(null)}
        />
      )}
      {imagesTarget && <GroupEditImagesModal group={imagesTarget} onCancel={() => setImagesTarget(null)} />}
      {linksTarget && <GroupEditLinksModal group={linksTarget} onCancel={() => setLinksTarget(null)} />}
    </>
  )
}

function WorkbenchPane({ group, groups, page, project, parentFolder, specMenuOn, onSwitchGroup, onOpenAddGroup, onOpenRenameGroup, onOpenEditImages, onOpenEditLinks, onDeleteGroup }: WorkbenchPaneProps) {
  const { t } = useTranslation('compareWorkbench')
  const { projectId, pageId } = useParams<{ projectId: string; pageId: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  // page / project / parentFolder / specMenuOn 由宿主下发（跨组稳定）：横幅返回链接、平台徽标、
  // 绑定规范按钮等首帧即有值，切组重挂载不再闪「...」或按钮消失
  /** 组标签右键菜单：记录定位与目标组（重命名 / 修改图片 / 删除本组） */
  const [groupMenu, setGroupMenu] = useState<{ x: number; y: number; group: CompareGroup } | null>(null)

  /** 右键菜单打开期间：点击任意处 / 滚动 / 缩放 / Esc 均关闭；右键其他区域也关闭
      （右键组标签除外——那次 contextmenu 用于打开/切换菜单，若不放过会被全局监听立即关闭） */
  useEffect(() => {
    if (!groupMenu) return
    const close = (): void => setGroupMenu(null)
    const onCtx = (e: MouseEvent): void => {
      if ((e.target as HTMLElement | null)?.closest?.('.group-tab')) return
      close()
    }
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', onCtx)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', onCtx)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [groupMenu])
  /** 横幅返回链接目标与文案（文件夹已删除时兜底回项目根） */
  const backTarget = parentFolder ? `/project/${projectId}?f=${parentFolder.id}` : `/project/${projectId}`
  const backLabel = parentFolder?.name ?? project?.name ?? t('backToProject')
  // 本组标注：按当前激活组过滤（手动标注与走查采集结果共用同一清单，旧数据 groupId 为空时归入默认组）
  const issues = useLiveQuery(
    async () =>
      (await db.issues.where('pageId').equals(pageId!).toArray()).filter(
        (i) => (i.groupId ?? group.id) === group.id
      ),
    [pageId, group.id]
  )

  // ===== 视图状态按组持久化：切组后缩放/对比模式/滑块等自动恢复（键含组 ID，组间互不覆盖）=====
  interface WbViewState {
    zoom: number
    mode: ViewMode
    sliderPos: number
    showDivider: boolean
    syncScroll: boolean
    pickerSync: boolean
  }
  const wbViewKey = `wb-view:${projectId}/${pageId}/${group.id}`
  const savedWbView: Partial<WbViewState> = (() => {
    try {
      return JSON.parse(sessionStorage.getItem(wbViewKey) ?? '{}') as Partial<WbViewState>
    } catch {
      return {}
    }
  })()

  const [designUrl, setDesignUrl] = useState('')
  const [shotUrl, setShotUrl] = useState('')
  const [mode, setMode] = useState<ViewMode>(() => savedWbView.mode ?? 'side-by-side')
  /** 页面内全屏标注：仅切换本页布局（隐藏横幅/工具栏 + body class 折叠侧边栏），不调用 Electron 系统全屏。
   *  状态按页面记入 sessionStorage：跳转「导出报告」后返回本页仍恢复全屏；退出全屏或点返回项目即清除。 */
  const [isAnnotateFullscreen, setIsAnnotateFullscreen] = useState<boolean>(() =>
    sessionStorage.getItem(`annotate-fullscreen:${projectId}/${pageId}`) === '1'
  )
  const [zoom, setZoom] = useState(() => savedWbView.zoom ?? 1)
  const [syncScroll, setSyncScroll] = useState(() => savedWbView.syncScroll ?? true)
  /** 取色是否同步双图：开启时一次点击在设计稿与开发截图同一坐标各生成一条吸色标注 */
  const [pickerSync, setPickerSync] = useState(() => savedWbView.pickerSync ?? true)
  /** 吸色同步取样：正在悬停一侧的上报采样点（归一化 + 来源画布），对侧画布据此镜像放大镜 */
  const [pickerPixel, setPickerPixel] = useState<{ nx: number; ny: number; from: TargetImage } | null>(null)
  const [sliderPos, setSliderPos] = useState(() => savedWbView.sliderPos ?? 50)
  /** 滑块模式：是否显示分界线（隐藏后画布分界线与调整滑杆都收起） */
  const [showDivider, setShowDivider] = useState(() => savedWbView.showDivider ?? true)
  /** 当前标注工具，默认抓手（浏览/平移），选择标注工具后可直接绘制 */
  const [tool, setTool] = useState<ToolValue>('hand')
  /** 吸色工具 + 同步取样开启时才镜像放大镜；关闭（切工具/关同步）时清掉残留采样点 */
  const pickerSyncActive = pickerSync && tool === 'picker'
  useEffect(() => {
    if (!pickerSyncActive) setPickerPixel(null)
  }, [pickerSyncActive])
  // 视图状态变化即时写回 sessionStorage（切组后再回来仍保留本组的缩放/模式等）
  useEffect(() => {
    sessionStorage.setItem(
      wbViewKey,
      JSON.stringify({ zoom, mode, sliderPos, showDivider, syncScroll, pickerSync })
    )
  }, [wbViewKey, zoom, mode, sliderPos, showDivider, syncScroll, pickerSync])
  /** 问题清单抽屉 */
  const [drawerOpen, setDrawerOpen] = useState(false)
  // 问题清单点击卡片 → 画布上对应标注闪烁定位（约 2.2s 后自动清除）
  const [flashId, setFlashId] = useState<string | null>(null)
  const flashTimer = useRef<number | null>(null)
  /** 聚焦查看的问题：双图放大 2x 并滚动居中到该点位，其余标注隐藏（再点一次取消） */
  const [focusIssue, setFocusIssue] = useState<Issue | null>(null)
  // 聚焦问题被删除后（问题清单删除/编辑弹窗删除/批量清除）自动退出聚焦，避免画板残留聚焦态与顶栏聚焦条
  useEffect(() => {
    if (focusIssue && !(issues ?? []).some((i) => i.id === focusIssue.id)) setFocusIssue(null)
  }, [issues, focusIssue, setFocusIssue])
  /** 编辑页面信息弹窗 */
  const [editPageOpen, setEditPageOpen] = useState(false)
  /** 绑定规范弹窗（仅绑定规范，按当前页面端类型显示分类；项目编辑在项目详情页进行） */
  const [bindSpecOpen, setBindSpecOpen] = useState(false)
  /** 编辑中的已有问题 / 新建草稿（null = 弹窗关闭） */
  const [editingIssue, setEditingIssue] = useState<Issue | null>(null)

  /** 标注撤销/重做历史栈（手动标注的新增/删除/编辑共用，切组清空） */
  const [undoStack, setUndoStack] = useState<HistoryOp[]>([])
  const [redoStack, setRedoStack] = useState<HistoryOp[]>([])

  /** 在标注图上高亮闪烁指定标注（重复点击重置计时），并进入/退出聚焦查看 */
  const handleFlash = (issue: Issue) => {
    setFlashId(issue.id)
    if (flashTimer.current) window.clearTimeout(flashTimer.current)
    flashTimer.current = window.setTimeout(() => setFlashId(null), 2300)
    setFocusIssue((prev) => (prev?.id === issue.id ? null : issue))
  }

  // AI 识别后台任务：切页后返回时恢复结果提示；按钮不被进行中的任务禁用，可并行发起多个
  const aiTasks = useAiTasksStore((s) => s.tasks)
  const aiRunningCount = aiTasks.filter(
    (t) => t.pageId === pageId && t.groupId === group.id && t.status === 'running'
  ).length
  // 豆包下载按钮同款光晕交互：指针跟随光斑 + 空闲自动巡游
  const aiBtnGlowRef = usePointerGlow<HTMLButtonElement>()
  useEffect(() => {
    if (!pageId) return
    const finished = aiTasks.filter(
      (t) =>
        t.pageId === pageId &&
        t.groupId === group.id &&
        (t.status === 'done' || t.status === 'failed' || t.status === 'interrupted')
    )
    if (finished.length === 0) return
    const done = finished.filter((t) => t.status === 'done')
    const failed = finished.filter((t) => t.status === 'failed')
    const interrupted = finished.filter((t) => t.status === 'interrupted')
    let ok = true
    let text: string
    if (finished.length === 1) {
      text = finished[0].message
      ok = finished[0].status === 'done'
    } else {
      const parts: string[] = []
      if (done.length) parts.push(t('aiTasksDone', { n: done.length }))
      if (failed.length) parts.push(t('aiTasksFailed', { n: failed.length }))
      if (interrupted.length) parts.push(t('aiTasksInterrupted', { n: interrupted.length }))
      text = t('aiTasksSummary', { parts: parts.join(t('enumSep')) })
      ok = done.length > 0
    }
    setAiMsg({ ok, text })
    finished.forEach((t) => useAiTasksStore.getState().clear(t.id))
  }, [aiTasks, pageId])
  const [creating, setCreating] = useState<{
    rect: NormalizedRect
    targetImage: 'design' | 'screenshot'
    shape: AnnotationShape
  } | null>(null)
  /** 复验弹窗 */
  const [reverifyIssue, setReverifyIssue] = useState<Issue | null>(null)
  const [oldScreenshotUrl, setOldScreenshotUrl] = useState<string | null>(null)

  // ===== AI 识别 =====
  /** 默认 AI 模型（未配置为 null） */
  const [aiModel, setAiModel] = useState<{ id: string; name: string } | null>(null)
  const [aiMsg, setAiMsg] = useState<{ ok: boolean; text: string } | null>(null)
  // 从其他对比组切来：上一组进行中的 AI 任务已在切换瞬间终止，进入本组时提示一次
  useEffect(() => {
    if (sessionStorage.getItem(GROUP_AI_INTERRUPT_FLAG) !== '1') return
    sessionStorage.removeItem(GROUP_AI_INTERRUPT_FLAG)
    setAiMsg({ ok: false, text: t('aiInterruptedSwitch') })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [skills, setSkills] = useState<SkillItemLite[]>([])
  /** AI 识别前的技能选择弹窗（可多选） */
  const [skillPickOpen, setSkillPickOpen] = useState(false)
  const [pickedSkillIds, setPickedSkillIds] = useState<string[]>([])
  /** 已有识别进行中再次点击按钮的确认弹窗（继续 / 中断 / 重新开始） */
  const [runningConfirmOpen, setRunningConfirmOpen] = useState(false)

  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      // AI 模型列表（已停用的模型不参与识别）；默认优先，无则取第一个启用模型
      const models = ((cfg.aiModels as { id: string; name: string; enabled?: boolean }[] | undefined) ?? []).filter(
        (m) => m.enabled !== false
      )
      const defId = (cfg.aiDefaultModelId as string | undefined) ?? models[0]?.id ?? ''
      setAiModel(models.find((m) => m.id === defId) ?? models[0] ?? null)
      // SkillHub 技能列表：AI 识别时弹窗多选作为走查指引（已停用的技能不显示、不注入）
      setSkills(((cfg.skills as SkillItemLite[] | undefined) ?? []).filter((s) => s.enabled !== false))
    })
  }, [])

  // 记录一次页面访问（30 分钟去重），供「最近访问」页统计
  useEffect(() => {
    if (pageId && projectId) recordVisit(pageId, projectId)
  }, [pageId, projectId])

  const designRef = useRef<HTMLDivElement>(null)
  const shotRef = useRef<HTMLDivElement>(null)
  const overlayCanvasRef = useRef<HTMLDivElement>(null)
  /** 走查引擎句柄：横幅 AI 按钮（URL 组分流）与截图面板悬停菜单（重采/拾取/结构化比对）调用 */
  const engineRef = useRef<GroupWalkEngineHandle>(null)
  /** 叠加模式滚动容器（抓手/空格平移用） */
  const overlayPanelRef = useRef<HTMLDivElement>(null)

  // 聚焦查看（画布视图）：放大 2x，双图 / 叠加画布滚动居中到问题点位
  // 依赖不含 zoom：聚焦期间点画板放大/缩小应正常生效，不能因 zoom 变化重跑把画布拉回 2x
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!focusIssue) return
    setZoom(2)
    const raf = window.requestAnimationFrame(() => {
      for (const el of [designRef.current, shotRef.current, overlayPanelRef.current]) {
        if (!el) continue
        const img = el.querySelector('img')
        if (!img) continue
        const r = img.getBoundingClientRect()
        if (!r.width || !r.height) continue
        el.scrollLeft = (focusIssue.x + focusIssue.width / 2) * r.width - el.clientWidth / 2
        el.scrollTop = (focusIssue.y + focusIssue.height / 2) * r.height - el.clientHeight / 2
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [focusIssue])

  // 双图按当前组加载：组记录（designImagePath/screenshotPath）变化时刷新（新增/重传/重命名均走 liveQuery）。
  // 先取模块级缓存（命中则首帧即有图），再异步读取并回写缓存
  useEffect(() => {
    const designPath = group.designImagePath
    const shotPath = group.screenshotPath
    if (designPath) {
      const cached = imageDataUrlCache.get(designPath)
      if (cached) setDesignUrl(cached)
      window.electronAPI.readImage(designPath).then((url) => {
        const next = url ?? ''
        imageDataUrlCache.set(designPath, next)
        setDesignUrl(next)
      })
    }
    if (shotPath) {
      const cached = imageDataUrlCache.get(shotPath)
      if (cached) setShotUrl(cached)
      window.electronAPI.readImage(shotPath).then((url) => {
        const next = url ?? ''
        imageDataUrlCache.set(shotPath, next)
        setShotUrl(next)
      })
    }
  }, [group.designImagePath, group.screenshotPath])

  // ===== 重新上传本组设计稿 / 开发截图（更新组记录；旧图可能与页面默认组共享，不物理删除） =====
  const handleReupload = async (target: 'design' | 'screenshot') => {
    const result = await window.electronAPI.selectImage()
    if (!result || !pageId) return
    await db.compareGroups.update(
      group.id,
      target === 'design'
        ? { designImagePath: result.relativePath }
        : { screenshotPath: result.relativePath }
    )
  }

  // 设计稿重新上传弹窗：二选一（本地文件 / Figma 读取），error 展示在弹窗内
  const [reupDesignOpen, setReupDesignOpen] = useState(false)
  const [reupDesignBusy, setReupDesignBusy] = useState(false)
  const [reupDesignErr, setReupDesignErr] = useState('')

  /** 直接读取 Figma 设计稿：按页面绑定的 Figma 链接拉取画板截图，落盘替换当前设计稿 */
  const handleFigmaReupload = async () => {
    if (!pageId || reupDesignBusy) return
    const figUrl = (page?.figmaUrl ?? '').trim()
    if (!figUrl) {
      setReupDesignErr(t('reupDesignNoFigmaUrl'))
      return
    }
    setReupDesignBusy(true)
    setReupDesignErr('')
    try {
      const cfg = await window.electronAPI.getConfig()
      const pat = patFromConfig(cfg)
      if (!pat) {
        setReupDesignErr(t('reupDesignNoPat'))
        return
      }
      const fig = await window.electronAPI.figmaFetchDesign({ pat, figmaUrl: figUrl })
      if (!fig.ok || !fig.data?.screenshotDataUrl) {
        setReupDesignErr(fig.message || t('reupDesignFigmaFail'))
        return
      }
      const buf = await (await fetch(fig.data.screenshotDataUrl)).arrayBuffer()
      const relPath = await window.electronAPI.saveImage(buf, 'png')
      // 手动双图为组级数据：仅更新当前组的设计稿，页面字段与旧图不动（可能被默认组共享）
      await db.compareGroups.update(group.id, { designImagePath: relPath })
      setReupDesignOpen(false)
    } catch (e) {
      setReupDesignErr(e instanceof Error ? e.message : String(e))
    } finally {
      setReupDesignBusy(false)
    }
  }

  // 外部跳转 ?view=auto&autostart=1（新建页面仅填 Figma 链接 + 开发 URL 直达）：挂载即自动发起一次走查；
  // 参数消费后立即从 URL 移除，保证再次跳转仍能触发
  const viewParam = searchParams.get('view')
  const [walkAutoStart, setWalkAutoStart] = useState(false)
  useEffect(() => {
    if (viewParam !== 'auto') return
    if (searchParams.get('autostart') === '1') setWalkAutoStart(true)
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.delete('view')
        next.delete('autostart')
        return next
      },
      { replace: true }
    )
  }, [viewParam, searchParams, setSearchParams])

  // 自动发起为一次性标记：引擎挂载（其 effect 先于本 effect 执行）后立即清除，避免后续重渲染重复发起
  useEffect(() => {
    if (walkAutoStart && page) setWalkAutoStart(false)
  }, [walkAutoStart, page])

  // 从问题清单「定位」跳转：?issue=<id>，打开对应编辑弹窗
  const focusIssueId = searchParams.get('issue')
  useEffect(() => {
    if (!focusIssueId || !issues) return
    const target = issues.find((i) => i.id === focusIssueId)
    if (target) {
      setEditingIssue(target)
      setSearchParams({}, { replace: true })
    }
  }, [focusIssueId, issues, setSearchParams])

  // ===== 空格键按住 → 画布平移模式（仅并排、非标注时）=====
  const [spaceHeld, setSpaceHeld] = useState(false)
  useEffect(() => {
    const isTypingTarget = (t: EventTarget | null) => {
      const el = t as HTMLElement | null
      return !!el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)
    }
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return
      if (isTypingTarget(e.target)) return
      // 按住不放时浏览器会持续派发 repeat keydown 并触发页面滚动默认行为，必须一并阻止
      e.preventDefault()
      if (e.repeat) return
      setSpaceHeld(true)
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      setSpaceHeld(false)
    }
  }, [])

  // ===== 页面内全屏标注（仅本页布局切换，禁止调用 Electron 系统全屏 API） =====
  const toggleAnnotateFullscreen = () =>
    setIsAnnotateFullscreen((v) => {
      console.log(`[FULLSCREEN_ANNOTATE] ${!v ? 'enter' : 'exit'}`)
      return !v
    })

  // 全屏期间给 body 挂 class 折叠左侧侧边栏（纯 CSS 显隐，不改持久化折叠态），退出/离开页面自动还原
  useEffect(() => {
    if (!isAnnotateFullscreen) return
    document.body.classList.add('annotate-fullscreen')
    return () => document.body.classList.remove('annotate-fullscreen')
  }, [isAnnotateFullscreen])

  // 全屏状态同步到 sessionStorage（按页面隔离）：导出报告跳转后返回本页时经 state 初始化恢复全屏；
  // 退出全屏即清除记录；全屏状态下经非返回项目入口离开页面则保留记录，回到本页仍恢复
  useEffect(() => {
    const key = `annotate-fullscreen:${projectId}/${pageId}`
    if (isAnnotateFullscreen) sessionStorage.setItem(key, '1')
    else sessionStorage.removeItem(key)
  }, [isAnnotateFullscreen, projectId, pageId])

  // 全屏态 ESC 退出（输入类元素聚焦时让位，不劫持画布快捷键与弹窗内的 ESC）
  useEffect(() => {
    if (!isAnnotateFullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const el = e.target as HTMLElement | null
      if (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return
      console.log('[FULLSCREEN_ANNOTATE] exit via ESC')
      setIsAnnotateFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isAnnotateFullscreen])

  // 聚焦查看 ESC 退出（清单卡片点击聚焦后）：全屏态让位（先退全屏再退聚焦），输入类元素
  // 聚焦与任一弹窗打开时不劫持（.modal-mask 兜底覆盖 confirmDialog 等动态弹窗）
  useEffect(() => {
    if (!focusIssue) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const el = e.target as HTMLElement | null
      if (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return
      if (
        isAnnotateFullscreen ||
        editingIssue ||
        creating ||
        reverifyIssue ||
        editPageOpen ||
        bindSpecOpen ||
        reupDesignOpen ||
        skillPickOpen ||
        runningConfirmOpen ||
        document.querySelector('.modal-mask')
      )
        return
      setFocusIssue(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    focusIssue,
    isAnnotateFullscreen,
    editingIssue,
    creating,
    reverifyIssue,
    editPageOpen,
    bindSpecOpen,
    reupDesignOpen,
    skillPickOpen,
    runningConfirmOpen
  ])

  // 布局切换后画布容器尺寸变化：派发 resize 兜底触发依赖窗口尺寸的逻辑重算，并打印容器实测尺寸便于排查坐标偏移
  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.dispatchEvent(new Event('resize'))
      const rect = document.querySelector('.compare-body')?.getBoundingClientRect()
      console.log(
        `[FULLSCREEN_ANNOTATE] mode=${isAnnotateFullscreen ? 'fullscreen' : 'normal'} canvas=${Math.round(rect?.width ?? 0)}x${Math.round(rect?.height ?? 0)}`
      )
    }, 220)
    return () => window.clearTimeout(timer)
  }, [isAnnotateFullscreen])

  const handleScroll = (source: 'design' | 'shot') => {
    if (!syncScroll || mode !== 'side-by-side') return
    const from = source === 'design' ? designRef.current : shotRef.current
    const to = source === 'design' ? shotRef.current : designRef.current
    if (from && to) {
      to.scrollTop = from.scrollTop
      to.scrollLeft = from.scrollLeft
    }
  }

  // 按住空格或使用抓手工具时拖拽：把鼠标位移转成 scroll 位移（并排双图 / 叠加面板通用）
  const handlePanStart = (e: React.MouseEvent, source: 'design' | 'shot' | 'overlay') => {
    if (!spaceHeld && tool !== 'hand') return
    const el =
      source === 'design' ? designRef.current : source === 'shot' ? shotRef.current : overlayPanelRef.current
    if (!el) return
    e.preventDefault()
    const start = { x: e.clientX, y: e.clientY, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop }
    const move = (ev: MouseEvent) => {
      el.scrollLeft = start.scrollLeft - (ev.clientX - start.x)
      el.scrollTop = start.scrollTop - (ev.clientY - start.y)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // ===== 滑块模式：直接拖动分割线（阻止冒泡，不触发画布平移） =====
  const startSliderDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const canvas = overlayCanvasRef.current
    if (!canvas) return
    const move = (ev: MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      const pct = ((ev.clientX - rect.left) / rect.width) * 100
      setSliderPos(Math.min(100, Math.max(0, pct)))
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // 统一编号：画布与清单合流展示全部问题（手动标注 + 走查结果），按创建时间排序，与问题清单一致
  const issueNos = useMemo(() => {
    const m = new Map<string, number>()
    ;[...(issues ?? [])]
      .filter((i) => !isRegion(i))
      .sort((a, b) => a.createdAt - b.createdAt)
      .forEach((i, idx) => m.set(i.id, idx + 1))
    return m
  }, [issues])

  // 画布合流展示：手动标注与走查结果（imgSet='walk'）按所属图（设计稿/开发截图）同画布渲染
  const designIssues = (issues ?? []).filter((i) => i.targetImage === 'design' && renderOnCanvas(i))
  const shotIssues = (issues ?? []).filter((i) => i.targetImage === 'screenshot' && renderOnCanvas(i))

  // ===== 定点 AI 分析：画布上的分析区域框（shape=region），按创建顺序编号 =====
  /** 全部区域框（走查结果不产生区域框），按创建顺序即清单编号 */
  const regions = useMemo(
    () => (issues ?? []).filter((i) => isRegion(i)).sort((a, b) => a.createdAt - b.createdAt),
    [issues]
  )
  const regionNoOf = (i: Issue) => Math.max(1, regions.findIndex((r) => r.id === i.id) + 1)
  /** 正在编辑备注的区域框 */
  const [regionEditing, setRegionEditing] = useState<Issue | null>(null)
  /** 定点分析运行态：分析中的区域 id 集合；失败区域 id → 提示文案；进度（已完成/总数） */
  const [regionRunning, setRegionRunning] = useState<Set<string>>(new Set())
  const [regionErrors, setRegionErrors] = useState<Record<string, string>>({})
  const [regionProgress, setRegionProgress] = useState<{ done: number; total: number } | null>(null)
  /** 上次发起定点分析所用技能（失败区域重试沿用） */
  const lastSkillIdsRef = useRef<string[]>([])
  /** 画布区域框运行态（running / error） */
  const regionStates = useMemo(() => {
    const m: Record<string, 'running' | 'error'> = {}
    regionRunning.forEach((id) => (m[id] = 'running'))
    Object.keys(regionErrors).forEach((id) => {
      if (!m[id]) m[id] = 'error'
    })
    return m
  }, [regionRunning, regionErrors])
  /** 单击标注：区域框打开备注弹窗（备注随区域发给 AI），其余问题打开问题编辑弹窗 */
  const openIssueEditor = (issue: Issue) => (isRegion(issue) ? setRegionEditing(issue) : setEditingIssue(issue))
  /** 区域框分析失败后重试：沿用上次发起分析所用技能 */
  const retryRegion = (regionId: string) => void runRegionAnalysis([regionId], lastSkillIdsRef.current)

  // ===== 标注撤销 / 重做：基于可逆操作栈（新增/删除/编辑/移动），Cmd+Z 撤销、Cmd+Shift+Z 重做 =====
  /** 记录一步标注操作（入撤销栈并清空重做栈，上限 50 步） */
  const pushHistory = (op: HistoryOp) => {
    setUndoStack((s) => [...s.slice(-49), op])
    setRedoStack([])
  }

  /** 正/反向应用一步操作：add 正向=按原 id 恢复、反向=删除；delete 相反；update 按 before/after 整条还原 */
  const applyHistoryOp = async (op: HistoryOp, dir: 'undo' | 'redo') => {
    const forward = (op.type === 'add' && dir === 'redo') || (op.type === 'delete' && dir === 'undo')
    if (op.type === 'add' || op.type === 'delete') {
      if (forward) await db.issues.bulkPut(op.issues)
      else await db.issues.bulkDelete(op.issues.map((i) => i.id))
    } else {
      await db.issues.put(dir === 'undo' ? op.before : op.after)
    }
    if (pageId) void touchPage(pageId)
  }

  const undo = async () => {
    const op = undoStack[undoStack.length - 1]
    if (!op) return
    setUndoStack((s) => s.slice(0, -1))
    setRedoStack((r) => [...r, op])
    await applyHistoryOp(op, 'undo')
  }

  const redo = async () => {
    const op = redoStack[redoStack.length - 1]
    if (!op) return
    setRedoStack((s) => s.slice(0, -1))
    setUndoStack((s) => [...s, op])
    await applyHistoryOp(op, 'redo')
  }

  // 切换页面时清空历史（历史操作属于当前页标注）
  useEffect(() => {
    setUndoStack([])
    setRedoStack([])
  }, [pageId])

  // 快捷键：Mac Cmd+Z 撤销 / Cmd+Shift+Z 重做（Windows Ctrl 同理；输入框内交给原生撤销）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      e.preventDefault()
      if (e.shiftKey) void redo()
      else void undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const handleCreate = async (fields: {
    description: string
    severity: Issue['severity']
    category: Issue['category']
    status: Issue['status']
    targetImage: Issue['targetImage']
    color?: string
    attachments?: IssueAttachment[]
  }) => {
    if (!creating || !pageId) return
    const issue: Issue = {
      id: genId(),
      pageId,
      groupId: group.id,
      targetImage: creating.targetImage,
      x: creating.rect.x,
      y: creating.rect.y,
      width: creating.rect.width,
      height: creating.rect.height,
      shape: creating.shape,
      description: fields.description,
      severity: fields.severity,
      category: fields.category,
      status: 'pending',
      color: fields.color,
      attachments: fields.attachments,
      createdAt: Date.now()
    }
    await db.issues.add(issue)
    pushHistory({ type: 'add', issues: [issue] })
    void touchPage(pageId)
    setCreating(null)
  }

  // ===== 定点 AI 分析：区域框（shape=region）创建 / 备注 / 删除 =====
  /** 区域框创建即落库（不进问题清单），随后弹备注弹窗：备注选填，会随区域一同发给 AI 作为补充校验要求 */
  const handleRegionCreate = async (rect: NormalizedRect, targetImage: TargetImage) => {
    if (!pageId) return
    const region: Issue = {
      id: genId(),
      pageId,
      groupId: group.id,
      targetImage,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      shape: 'region',
      description: '',
      severity: 'suggestion',
      category: CATEGORY_UNSET,
      status: 'pending',
      createdAt: Date.now()
    }
    await db.issues.add(region)
    pushHistory({ type: 'add', issues: [region] })
    void touchPage(pageId)
    setRegionEditing(region)
  }

  const handleRegionSave = async (note: string) => {
    if (!regionEditing) return
    const after: Issue = { ...regionEditing, description: note }
    await db.issues.update(regionEditing.id, { description: note })
    pushHistory({ type: 'update', before: regionEditing, after })
    void touchPage(regionEditing.pageId)
    setRegionEditing(null)
  }

  /** 删除区域框：绑定在该区域上的定点分析结果一并删除（可撤销恢复） */
  const handleRegionDelete = async () => {
    if (!regionEditing) return
    const region = regionEditing
    const bound = (issues ?? []).filter((i) => i.regionId === region.id)
    if (
      bound.length &&
      !(await confirmDialog({ message: t('regionDeleteCascade', { n: bound.length }), tone: 'danger' }))
    ) {
      return
    }
    const all = [region, ...bound]
    pushHistory({ type: 'delete', issues: all })
    await deleteIssuesCascade(all)
    void touchPage(region.pageId)
    setRegionErrors((prev) => {
      const next = { ...prev }
      delete next[region.id]
      return next
    })
    setRegionEditing(null)
  }

  /** 画布绘制完成：区域框工具直接创建区域（不弹问题编辑弹窗），其余工具进入问题创建流程 */
  const handleCanvasCreate = (rect: NormalizedRect, target: TargetImage) => {
    if (activeTool === 'region') void handleRegionCreate(rect, target)
    else setCreating({ rect, targetImage: target, shape: activeTool! })
  }

  const handleUpdate = async (fields: {
    description: string
    severity: Issue['severity']
    category: Issue['category']
    status: Issue['status']
    targetImage: Issue['targetImage']
    color?: string
    measureValue?: string
    attachments?: IssueAttachment[]
  }) => {
    if (!editingIssue) return
    // 候选编辑保存即转正式；备选问题转正式时同时置 optionalChecked 生成画布标注（单条采纳为唯一确认入口）
    const confirmed = editingIssue.isAISuggested && !editingIssue.aiConfirmed
      ? { aiConfirmed: true, ...(editingIssue.level === 'optional' ? { optionalChecked: true } : {}) }
      : {}
    const after: Issue = { ...editingIssue, ...fields, ...confirmed }
    await db.issues.update(editingIssue.id, { ...fields, ...confirmed })
    pushHistory({ type: 'update', before: editingIssue, after })
    void touchPage(editingIssue.pageId)
    setEditingIssue(null)
  }

  // ===== 快速创建（不弹窗）：测量距离 / 吸色取样 =====
  // 吸色整图像素缓存：url → { 尺寸, ImageData 数组 }（一次性读取，取色只查数组）
  const sampleCacheRef = useRef<Map<string, { w: number; h: number; data: Uint8ClampedArray }>>(new Map())
  useEffect(() => {
    ;[designUrl, shotUrl].forEach((url) => {
      if (!url || sampleCacheRef.current.has(url)) return
      const img = new Image()
      img.src = url
      img.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) return
        try {
          ctx.drawImage(img, 0, 0)
          sampleCacheRef.current.set(url, {
            w: canvas.width,
            h: canvas.height,
            data: ctx.getImageData(0, 0, canvas.width, canvas.height).data
          })
        } catch {
          /* 跨域图片取不到像素时跳过 */
        }
      }
    })
  }, [designUrl, shotUrl])

  /** 在指定图片上取归一化坐标处的像素色（hex），缓存未就绪返回 null */
  const sampleColorAt = (url: string, nx: number, ny: number): string | null => {
    const entry = sampleCacheRef.current.get(url)
    if (!entry || !entry.w || !entry.h) return null
    const px = Math.min(entry.w - 1, Math.max(0, Math.round(nx * entry.w)))
    const py = Math.min(entry.h - 1, Math.max(0, Math.round(ny * entry.h)))
    const o = (py * entry.w + px) * 4
    return rgbToHex(entry.data[o], entry.data[o + 1], entry.data[o + 2])
  }

  const handleQuickCreate = async (
    rect: { x: number; y: number; width: number; height: number },
    target: 'design' | 'screenshot',
    data: { measurePx?: number; colorHex?: string }
  ) => {
    if (!pageId) return
    let issue: Issue
    if (data.measurePx !== undefined) {
      issue = {
        id: genId(),
        pageId,
        groupId: group.id,
        targetImage: target,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        shape: 'measure',
        description: `尺寸标注 ${Math.round(data.measurePx)}px`,
        severity: 'suggestion',
        category: 'spacing',
        status: 'pending',
        measureValue: `${Math.round(data.measurePx)}px`,
        createdAt: Date.now()
      }
    } else {
      // 吸色：默认同步取设计稿与开发截图同一坐标的颜色（双图各生成一条）；工具栏可关闭同步，只取当前点击的一侧
      const ownHex = data.colorHex ?? sampleColorAt(target === 'design' ? designUrl : shotUrl, rect.x, rect.y)
      const otherHex = pickerSync ? sampleColorAt(target === 'design' ? shotUrl : designUrl, rect.x, rect.y) : ''
      const now = Date.now()
      const rows: Issue[] = []
      if (ownHex) {
        rows.push({
          id: genId(),
          pageId,
          groupId: group.id,
          targetImage: target,
          x: rect.x,
          y: rect.y,
          width: 0,
          height: 0,
          shape: 'picker',
          description: ownHex,
          severity: 'suggestion',
          category: 'color',
          status: 'pending',
          ...(target === 'design' ? { sampleA: ownHex } : { sampleB: ownHex }),
          createdAt: now
        })
      }
      if (otherHex) {
        const otherTarget: TargetImage = target === 'design' ? 'screenshot' : 'design'
        rows.push({
          id: genId(),
          pageId,
          groupId: group.id,
          targetImage: otherTarget,
          x: rect.x,
          y: rect.y,
          width: 0,
          height: 0,
          shape: 'picker',
          description: otherHex,
          severity: 'suggestion',
          category: 'color',
          status: 'pending',
          ...(otherTarget === 'design' ? { sampleA: otherHex } : { sampleB: otherHex }),
          createdAt: now + 1
        })
      }
      if (rows.length) {
        await db.issues.bulkAdd(rows)
        pushHistory({ type: 'add', issues: rows })
        void touchPage(pageId)
      }
      return
    }
    await db.issues.add(issue)
    pushHistory({ type: 'add', issues: [issue] })
    void touchPage(pageId)
  }

  /** 拖拽移动标注后提交新位置 */
  const handleMove = async (issue: Issue, rect: NormalizedRect) => {
    await db.issues.update(issue.id, {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height
    })
    pushHistory({
      type: 'update',
      before: issue,
      after: { ...issue, x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    })
    void touchPage(issue.pageId)
  }

  const handleDelete = async () => {
    if (!editingIssue) return
    pushHistory({ type: 'delete', issues: [editingIssue] })
    await deleteIssuesCascade([editingIssue])
    void touchPage(editingIssue.pageId)
    setEditingIssue(null)
  }

  // 抽屉：快速添加问题
  const handleQuickAdd = (fields: { description: string; severity: Severity; category: Category; targetImage: TargetImage }) => {
    if (!pageId) return
    void db.issues.add({
      id: genId(),
      pageId,
      groupId: group.id,
      targetImage: fields.targetImage,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      description: fields.description,
      severity: fields.severity,
      category: fields.category,
      status: 'pending',
      createdAt: Date.now()
    })
    void touchPage(pageId)
  }

  // 抽屉：复验
  const openReverify = async (issue: Issue) => {
    setReverifyIssue(issue)
    setOldScreenshotUrl(null)
    // 复验基准图 = 当前组的开发截图（组级数据边界）
    if (group.screenshotPath) {
      const url = await window.electronAPI.readImage(group.screenshotPath)
      setOldScreenshotUrl(url)
    }
  }

  // ===== AI 自动识别走查问题（skillIds：弹窗多选的技能）；可并行发起多个任务 =====

  /** 中断当前组所有进行中的识别任务（等待中的识别结果将被丢弃） */
  const interruptPageTasks = () => {
    useAiTasksStore
      .getState()
      .tasks.filter((t) => t.pageId === pageId && t.groupId === group.id && t.status === 'running')
      .forEach((t) => useAiTasksStore.getState().interrupt(t.id))
  }

  const runAIAnnotate = async (skillIds: string[] = []) => {
    if (!pageId || !aiModel) return
    // 画布识别当前组双图（URL 组的全链路走查由引擎承担，此处仅处理上传图片组）
    if (!designUrl || !shotUrl) return
    // 覆盖确认：只针对未采纳的 AI 候选（定点分析结果绑定区域框，不随全图识别覆盖）
    const candidates = (issues ?? []).filter(
      (i) => i.isAISuggested && !i.aiConfirmed && i.source !== 'targeted'
    )
    if (
      candidates.length > 0 &&
      !(await confirmDialog({ message: t('aiOverwriteConfirm', { n: candidates.length }), tone: 'danger' }))
    ) {
      return
    }
    // 注册后台任务（stamp 当前组）：切换页面/组不影响识别，返回时从这里恢复状态；同组可再次点击并行发起
    const taskId = useAiTasksStore
      .getState()
      .start(pageId!, projectId!, page?.pageName ?? '', group.id)
    setAiMsg(null)
    try {
      // 多选技能说明作为走查指引注入请求（Zip 导入的指南文档一并注入，超长截断）
      const skillGuides = skills
        .filter((s) => skillIds.includes(s.id))
        .map((s) => {
          const base = `${s.name}${s.desc ? `：${s.desc}` : ''}${s.url ? `（参考：${s.url}）` : ''}`
          const guides = (s.guides ?? []).map((g) => g.slice(0, 2000)).join('\n\n')
          return guides ? `${base}\n技能指南：\n${guides}` : base
        })
      const res = await window.electronAPI.aiAnnotate({
        modelId: aiModel.id,
        pageName: page?.pageName ?? '',
        platformLabel: page ? PLATFORM_LABELS[page.platform] : '',
        designDataUrl: designUrl,
        shotDataUrl: shotUrl,
        skillGuides: skillGuides.length ? skillGuides : undefined,
        // 绑定规范 Token 摘要注入识别请求，让 AI 按规范值校验颜色/字号/间距等
        walkOptions: {
          specSummary: page
            ? await loadProjectSpecTokens(page.projectId, page.platform)
                .then((toks) => (toks.length ? formatSpecSummary(toks) : undefined))
                .catch(() => undefined)
            : undefined
        }
      })
      // 任务被用户中断：丢弃结果，不落库
      if (useAiTasksStore.getState().tasks.find((t) => t.id === taskId)?.status === 'interrupted') {
        useAiTasksStore.getState().clear(taskId)
        return
      }
      if (!res.ok) {
        useAiTasksStore.getState().finish(taskId, false, res.message)
        setAiMsg({ ok: false, text: res.message })
        return
      }
      // 覆盖旧候选（仅删除未采纳的）
      if (candidates.length) await db.issues.bulkDelete(candidates.map((i) => i.id))
      // AI 结果转 Issue：测量标注按图片原始尺寸换算 px，吸色标注双图取样
      const rows = await aiAnnotationsToIssues(pageId, res.issues ?? [], designUrl, shotUrl)
      // AI 结果归属当前组（自动走查结果同样 stamp 发起时所在组）
      if (rows.length) await db.issues.bulkAdd(rows.map((r) => ({ ...r, groupId: group.id })))
      if (rows.length) void touchPage(pageId)
      const doneText = rows.length
        ? t('aiDoneWithCount', { n: rows.length })
        : t('aiDoneNoDiff')
      useAiTasksStore.getState().finish(taskId, true, doneText)
      setAiMsg({ ok: true, text: doneText })
      if (rows.length) setDrawerOpen(true)
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err)
      useAiTasksStore.getState().finish(taskId, false, errText)
      setAiMsg({ ok: false, text: errText })
    }
  }

  // ===== 定点 AI 分析：仅校验画布上框选的区域（AI 识别按钮 → 勾选「根据手动标注区域进行对比走查」） =====
  // 每个区域单独一次请求（主进程按归一化矩形裁剪放大后送图），逐区域串行执行，单个失败不影响其他区域；
  // 结果以 source='targeted' + regionId 绑定到区域框，不参与全图识别的候选覆盖
  const runRegionAnalysis = async (regionIds: string[], skillIds: string[] = []) => {
    if (!pageId || !aiModel) return
    if (regionRunning.size) {
      setAiMsg({ ok: false, text: t('regionRunningBlock') })
      return
    }
    const targets = regions.filter((r) => regionIds.includes(r.id))
    if (!targets.length) return
    if (!designUrl || !shotUrl) {
      setAiMsg({ ok: false, text: t('regionNeedImages') })
      return
    }
    lastSkillIdsRef.current = skillIds
    setRegionErrors((prev) => {
      const next = { ...prev }
      targets.forEach((r) => delete next[r.id])
      return next
    })
    setRegionRunning(new Set(targets.map((r) => r.id)))
    setRegionProgress({ done: 0, total: targets.length })
    // 注册后台任务（stamp 当前组）：与其他识别任务共用进度/中断机制，切换页面/组后回来仍能看到状态
    const taskId = useAiTasksStore
      .getState()
      .start(pageId!, projectId!, page?.pageName ?? '', group.id)
    setAiMsg(null)
    let found = 0
    let failed = 0
    let interrupted = false
    try {
      const skillGuides = skills
        .filter((s) => skillIds.includes(s.id))
        .map((s) => {
          const base = `${s.name}${s.desc ? `：${s.desc}` : ''}${s.url ? `（参考：${s.url}）` : ''}`
          const guides = (s.guides ?? []).map((g) => g.slice(0, 2000)).join('\n\n')
          return guides ? `${base}\n技能指南：\n${guides}` : base
        })
      const specSummary = page
        ? await loadProjectSpecTokens(page.projectId, page.platform)
            .then((toks) => (toks.length ? formatSpecSummary(toks) : undefined))
            .catch(() => undefined)
        : undefined
      for (const [idx, region] of targets.entries()) {
        // 任务被用户中断：剩余区域不再分析，已完成区域的结果保留
        if (useAiTasksStore.getState().tasks.find((t) => t.id === taskId)?.status !== 'running') {
          interrupted = true
          break
        }
        setRegionRunning(new Set(targets.slice(idx).map((r) => r.id)))
        const no = regionNoOf(region)
        try {
          const res = await window.electronAPI.aiAnnotateRegion({
            modelId: aiModel.id,
            pageName: page?.pageName ?? '',
            platformLabel: page ? PLATFORM_LABELS[page.platform] : '',
            designDataUrl: designUrl,
            shotDataUrl: shotUrl,
            skillGuides: skillGuides.length ? skillGuides : undefined,
            walkOptions: { specSummary },
            region: {
              id: region.id,
              note: region.description || undefined,
              x: region.x,
              y: region.y,
              width: region.width,
              height: region.height
            }
          })
          if (useAiTasksStore.getState().tasks.find((t) => t.id === taskId)?.status !== 'running') {
            interrupted = true
            break
          }
          if (!res.ok) {
            failed++
            setRegionErrors((prev) => ({ ...prev, [region.id]: res.message }))
            continue
          }
          // 重跑同区域：仅替换该区域未被采纳的旧候选，已采纳（aiConfirmed）的结果保留
          const stale = (issues ?? []).filter((i) => i.regionId === region.id && i.isAISuggested && !i.aiConfirmed)
          if (stale.length) await db.issues.bulkDelete(stale.map((i) => i.id))
          const rows = await aiAnnotationsToIssues(pageId, res.issues ?? [], designUrl, shotUrl, {
            source: 'targeted',
            regionId: region.id
          })
          if (rows.length) {
            await db.issues.bulkAdd(rows.map((r) => ({ ...r, groupId: group.id })))
            found += rows.length
          }
        } catch (err) {
          failed++
          const errText = err instanceof Error ? err.message : String(err)
          setRegionErrors((prev) => ({ ...prev, [region.id]: errText }))
        } finally {
          if (!interrupted) setRegionProgress({ done: idx + 1, total: targets.length })
          console.log(`[ai-region] 区域 ${no} ${interrupted ? '中断' : '完成'}（累计发现 ${found} 条）`)
        }
      }
      if (interrupted) {
        useAiTasksStore.getState().clear(taskId)
        setAiMsg({ ok: false, text: t('regionInterrupted') })
        return
      }
      if (found) void touchPage(pageId)
      const doneText = failed
        ? t('regionDoneWithFail', { ok: targets.length - failed, n: found, failed })
        : t('regionDone', { total: targets.length, n: found })
      useAiTasksStore.getState().finish(taskId, true, doneText)
      setAiMsg({ ok: true, text: doneText })
      if (found) setDrawerOpen(true)
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err)
      useAiTasksStore.getState().finish(taskId, false, errText)
      setAiMsg({ ok: false, text: errText })
    } finally {
      setRegionRunning(new Set())
      setRegionProgress(null)
    }
  }

  const isOverlay = mode !== 'side-by-side'

  /** 抓手工具下仅平移浏览，不进入标注绘制态 */
  const activeTool: AnnotationShape | null = tool === 'hand' ? null : tool
  const panMode = tool === 'hand'
  /** 对比视图模式（文案随界面语言生成） */
  const VIEW_MODES: { value: ViewMode; label: string }[] = [
    { value: 'side-by-side', label: t('viewSideBySide') },
    { value: 'onion', label: t('viewOnion') },
    { value: 'slider', label: t('viewSlider') },
    { value: 'blink', label: t('viewBlink') }
  ]

  /** 标注工具（文案随界面语言生成）；region=定点 AI 分析的区域框 */
  const TOOLS: { value: ToolValue; label: string; hint: string }[] = [
    { value: 'hand', label: t('toolHand'), hint: t('toolHandHint') },
    { value: 'point', label: t('toolPoint'), hint: t('toolPointHint') },
    { value: 'arrow', label: t('toolArrow'), hint: t('toolArrowHint') },
    { value: 'rect', label: t('toolRect'), hint: t('toolRectHint') },
    { value: 'text', label: t('toolText'), hint: t('toolTextHint') },
    { value: 'measure', label: t('toolMeasure'), hint: t('toolMeasureHint') },
    { value: 'picker', label: t('toolPicker'), hint: t('toolPickerHint') },
    { value: 'region', label: t('toolRegion'), hint: t('toolRegionHint') }
  ]

  return (
    <div className="page compare-page">
      {/* 顶部横幅：返回上一级（页面在文件夹内时返回该文件夹视图，否则返回项目详情）+ 页面名 + 元信息 + 右上操作 + AI 插图（与其他页面横幅统一）；页面内全屏标注模式隐藏以最大化画布 */}
      {!isAnnotateFullscreen && (
      <div className="rv2-hero detail-hero">
        <div className="rv2-hero-main">
          <Link to={backTarget} className="back-link" draggable={false}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 18l-6-6 6-6" />
            </svg>
            {backLabel}
          </Link>
          <h1 className="rv2-title detail-title">
            <span className="detail-title-text">{page?.pageName ?? '...'}</span>
            <button
              className="title-edit-btn"
              onClick={() => setEditPageOpen(true)}
              disabled={!page}
              title={t('editPageInfo')}
            >
              <PencilIcon />
            </button>
          </h1>
          <div className="detail-meta">
            {page && <PlatformBadge platform={page.platform} />}
            {page?.figmaUrl && (
              <a className="figma-link" href={page.figmaUrl} target="_blank" rel="noreferrer" title={page.figmaUrl} draggable={false}>
                <LinkIcon />
                <span>{t('figmaDesign')}</span>
              </a>
            )}
          </div>
        </div>
        <div className="detail-actions">
          <button
            ref={aiBtnGlowRef}
            className={`btn-secondary btn-ai${aiRunningCount ? ' loading' : ''}`}
            onClick={() =>
              aiRunningCount
                ? setRunningConfirmOpen(true)
                : group.devUrl
                  ? engineRef.current?.openCheckOptions()
                  : setSkillPickOpen(true)
            }
            disabled={!aiModel || !designUrl || (!group.devUrl && !shotUrl)}
            title={
              !aiModel
                ? t('aiTitleNoModel')
                : !designUrl
                  ? t('errNoDesignImage', { ns: 'autoWalkPanel' })
                  : !group.devUrl && !shotUrl
                    ? t('aiTitleNeedImages')
                    : group.devUrl
                      ? t('aiTitleAuto')
                      : t('aiTitleManual')
            }
          >
            <span className="ai-glow" aria-hidden />
            <span className="ai-spark">
              <SparklesIcon />
            </span>
            {aiRunningCount
              ? aiTasks.find((t) => t.status === 'running' && t.pageId === pageId && t.groupId === group.id)
                  ?.message ?? t('aiRunning')
              : t('aiRecognize')}
          </button>
          {/* 绑定规范：复用项目编辑弹窗（内含按端分类的规范绑定选择器），置于问题清单左侧；设置页关闭设计规范菜单后隐藏 */}
          {project && specMenuOn && (
            <button className="btn-secondary" onClick={() => setBindSpecOpen(true)}>
              <SpecIcon />
              {t('bindSpec')}
            </button>
          )}
          <button
            className={`btn-secondary${drawerOpen ? ' active' : ''}`}
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            <ListIcon />
            {t('issueList')}
          </button>
          <Link to={`/project/${projectId}/page/${pageId}/export?group=${group.id}`} className="btn-primary" draggable={false}>
            <ExportIcon />
            {t('exportReport')}
          </Link>
        </div>
        {/* decoding=sync：切组重挂载时插图随首帧同步绘制（缓存图同步解码），不出现先空白后弹入的闪烁 */}
        <img className="rv2-hero-art" src={heroBannerArtUrl} alt={t('aiArtAlt')} draggable={false} decoding="sync" />
        <img className="rv2-hero-art-dark" src={heroBannerArtDarkUrl} alt="" draggable={false} decoding="sync" />
      </div>
      )}

      {/* 对比组管理栏：页面内多组对比——左侧标签页内切换组别（不改路由，仅 2 组及以上显示标签），
          右侧新增 / 重命名 / 删除当前组；标注、AI 结果、视图状态均按组隔离 */}
      {!isAnnotateFullscreen && (
        <div className="group-bar">
          {/* 组标题标签仅 2 组及以上显示（单组时页名即组名，无需重复）；「新增对比组」内联在标签区尾部；
              重命名 / 修改图片 / 删除收进标签右键菜单，不再展示独立按钮 */}
          <div className="group-bar-tabs">
            {groups.length > 1 &&
              groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className={`group-tab${g.id === group.id ? ' active' : ''}`}
                  title={g.name}
                  onClick={() => {
                    if (g.id !== group.id) onSwitchGroup(g.id)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setGroupMenu({ x: e.clientX, y: e.clientY, group: g })
                  }}
                >
                  {g.name}
                </button>
              ))}
            {/* 新增对比组：弹窗内双图 / Figma+开发链接二选一 */}
            <button
              type="button"
              className="group-add"
              title={t('addGroupTip')}
              onClick={onOpenAddGroup}
            >
              <PlusIcon />
              {t('addGroup')}
            </button>
          </div>
        </div>
      )}

      {/* 组标签右键菜单：重命名 / 修改图片·编辑链接（按组内已有资源显隐，可同时具备）/ 删除本组 */}
      {groupMenu && (
        <div className="ctx-menu" style={{ left: groupMenu.x, top: groupMenu.y }}>
          <button
            type="button"
            className="ctx-menu-item"
            onClick={() => {
              onOpenRenameGroup(groupMenu.group)
              setGroupMenu(null)
            }}
          >
            {t('ctxMenuRename')}
          </button>
          {/* 修改图片：组内已有双图（manual 组 / 混合组）时显示 */}
          {(groupMenu.group.designImagePath || groupMenu.group.screenshotPath) && (
            <button
              type="button"
              className="ctx-menu-item"
              onClick={() => {
                onOpenEditImages(groupMenu.group)
                setGroupMenu(null)
              }}
            >
              {t('ctxMenuEditImages')}
            </button>
          )}
          {/* 编辑链接：组内已有 Figma/开发链接（auto 组 / 混合组）时显示 */}
          {(groupMenu.group.figmaUrl || groupMenu.group.devUrl) && (
            <button
              type="button"
              className="ctx-menu-item"
              onClick={() => {
                onOpenEditLinks(groupMenu.group)
                setGroupMenu(null)
              }}
            >
              {t('ctxMenuEditLinks')}
            </button>
          )}
          <button
            type="button"
            className="ctx-menu-item danger"
            onClick={() => {
              onDeleteGroup(groupMenu.group)
              setGroupMenu(null)
            }}
          >
            {t('ctxMenuDelete')}
          </button>
        </div>
      )}

      {aiMsg && (
        <p className={`ai-msg ${aiMsg.ok ? 'ok' : 'err'}`}>
          {/* 前缀与正文包进同一 span，关闭按钮 flex 右贴边垂直居中 */}
          <span>
            {aiMsg.ok ? '✓ ' : '✕ '}
            {aiMsg.text}
          </span>
          {/* 识别完成/失败通知条支持手动关闭 */}
          <button
            type="button"
            className="auto-walk-msg-close"
            aria-label={t('close')}
            onClick={() => setAiMsg(null)}
          >
            ×
          </button>
        </p>
      )}

      {/* 定点分析进度条：逐区域串行分析，显示已完成 / 总数 */}
      {regionProgress && (
        <p className="ai-msg region-progress">
          <span>
            <i className="region-spin" aria-hidden />
            {t('regionProgress', { done: regionProgress.done, total: regionProgress.total })}
          </span>
        </p>
      )}

      {/* 聚焦查看提示条：画布只显示当前问题点位，可退出 */}
      {focusIssue && (
        <div className="aw-focus-bar">
          <span>
            {t('focusingOn', {
              desc:
                focusIssue.description.length > 32
                  ? `${focusIssue.description.slice(0, 32)}…`
                  : focusIssue.description
            })}
          </span>
          <button type="button" onClick={() => setFocusIssue(null)}>
            {t('exitFocus')}
          </button>
        </div>
      )}

      <div className="workbench-header">
        {/* 全屏标注模式：头部左侧 = 返回项目按钮 + 当前页面标题；点击返回属明确退出，清除全屏记录避免返回时误恢复 */}
        {isAnnotateFullscreen && (
          <div className="fs-head-left">
            <Link
              to={backTarget}
              className="seg-icon-btn"
              title={t('backToProject')}
              aria-label={t('backToProject')}
              draggable={false}
              onClick={() => sessionStorage.removeItem(`annotate-fullscreen:${projectId}/${pageId}`)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </Link>
            {/* 全屏标题显示当前对比组名（组即当前走查对象）；兜底页名 */}
            <span className="fs-page-title">{group.name || page?.pageName || '...'}</span>
          </div>
        )}
        <div className="workbench-tools">
          <>
              {!isOverlay && (
                <label className="inline-label">
                  <input
                    type="checkbox"
                    checked={syncScroll}
                    onChange={(e) => setSyncScroll(e.target.checked)}
                  />
                  {t('syncScroll')}
                </label>
              )}
              {mode === 'slider' && (
                <>
                  <label className="inline-label">
                    {t('divider')}
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={sliderPos}
                      onChange={(e) => setSliderPos(Number(e.target.value))}
                    />
                  </label>
                  <label className="inline-label">
                    <input
                      type="checkbox"
                      checked={showDivider}
                      onChange={(e) => setShowDivider(e.target.checked)}
                    />
                    {t('showDividerLabel')}
                  </label>
                </>
              )}
              <label className="inline-label zoom-label">
                {t('zoom')}
                <input
                  type="range"
                  min={0.25}
                  max={3}
                  step={0.05}
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
                {Math.round(zoom * 100)}%
              </label>
              <div className="segmented">
                {VIEW_MODES.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    className={`segment-item ${mode === m.value ? 'active' : ''}`}
                    onClick={() => setMode(m.value)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
          </>
          {aiRunningCount > 0 && (
            /* AI 识别进行中提示：与引擎消息槽同一行显示 */
            <span className="walk-running-hint">{t('aiTaskRunning', { ns: 'autoWalkPanel' })}</span>
          )}
          {/* 走查消息槽：采集/登录/完成等通知由 GroupWalkEngine 经 Portal 渲染到此处（常驻占位） */}
          <div id="walk-msg-slot" className="walk-msg-slot" />
          {/* 全屏标注模式：横幅右上操作以图标按钮形式并入工具行（Segmented 与全屏按钮之间），行为与横幅内一致 */}
          {isAnnotateFullscreen && (
            <>
              <button
                className={`seg-icon-btn${aiRunningCount ? ' loading' : ''}`}
                onClick={() =>
                  aiRunningCount
                    ? setRunningConfirmOpen(true)
                    : group.devUrl
                      ? engineRef.current?.openCheckOptions()
                      : setSkillPickOpen(true)
                }
                disabled={!aiModel || !designUrl || (!group.devUrl && !shotUrl)}
                title={
                  !aiModel
                    ? t('aiTitleNoModel')
                    : !designUrl
                      ? t('errNoDesignImage', { ns: 'autoWalkPanel' })
                      : !group.devUrl && !shotUrl
                        ? t('aiTitleNeedImages')
                        : group.devUrl
                          ? t('aiTitleAuto')
                          : t('aiTitleManual')
                }
              >
                <SparklesIcon />
              </button>
              <button
                className={`seg-icon-btn${drawerOpen ? ' active' : ''}`}
                onClick={() => setDrawerOpen(!drawerOpen)}
                title={t('issueList')}
              >
                <ListIcon />
              </button>
              <Link
                to={`/project/${projectId}/page/${pageId}/export?group=${group.id}`}
                className="seg-icon-btn"
                title={t('exportReport')}
                draggable={false}
              >
                <ExportIcon />
              </Link>
            </>
          )}
          <button
            type="button"
            className="seg-icon-btn"
            onClick={toggleAnnotateFullscreen}
            title={isAnnotateFullscreen ? t('fsAnnotateExit') : t('fsAnnotate')}
            aria-label={isAnnotateFullscreen ? t('fsAnnotateExit') : t('fsAnnotate')}
          >
            {/* 展开/收起图标：全屏激活时切换为收起样式 */}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              {isAnnotateFullscreen ? (
                <>
                  <path d="M4 14h6v6" />
                  <path d="m3 21 7-7" />
                  <path d="M20 10h-6V4" />
                  <path d="m14 10 7-7" />
                </>
              ) : (
                <>
                  <path d="M15 3h6v6" />
                  <path d="m21 3-7 7" />
                  <path d="M9 21H3v-6" />
                  <path d="m3 21 7-7" />
                </>
              )}
            </svg>
          </button>
        </div>
      </div>

      <div className="compare-body">
        {isOverlay ? (
          <div className="card overlay-panel">
            <div className="panel-title overlay-panel-title">
              {mode === 'onion' && t('onionPanelTitle')}
              {mode === 'slider' && t('sliderPanelTitle')}
              {mode === 'blink' && t('blinkPanelTitle')}
            </div>
            <div
              ref={overlayPanelRef}
              className={`overlay-canvas-viewport ${panMode ? 'hand-pan' : ''} ${spaceHeld ? 'space-pan' : ''}`}
              onMouseDown={(e) => handlePanStart(e, 'overlay')}
            >
              <div ref={overlayCanvasRef} className="overlay-canvas" style={{ width: `${zoom * 100}%` }}>
                {designUrl && <img src={designUrl} alt={t('altDesign')} className="overlay-base" />}
                {shotUrl && (
                  <img
                    src={shotUrl}
                    alt={t('altShot')}
                    className={
                      mode === 'onion'
                        ? 'overlay-top onion'
                        : mode === 'blink'
                          ? 'overlay-top blink-anim'
                          : 'overlay-top'
                    }
                    style={mode === 'slider' ? { clipPath: `inset(0 0 0 ${sliderPos}%)` } : undefined}
                  />
                )}
                {/* 叠加模式同样显示开发截图的标注，并可直接标注（坐标对齐开发截图图层） */}
                {shotUrl && (
                  <AnnotationCanvas
                    overlay
                    dataUrl={shotUrl}
                    alt={t('altShotAnnoLayer')}
                    issues={shotIssues}
                    tool={activeTool}
                    panMode={panMode}
                    spacePan={spaceHeld}
                    targetImage="screenshot"
                    noOf={(issue) => issueNos.get(issue.id) ?? 0}
                    onCreate={handleCanvasCreate}
                    onQuickCreate={handleQuickCreate}
                    onMove={handleMove}
                    onEdit={openIssueEditor}
                    regionStates={regionStates}
                    onRetryRegion={retryRegion}
                    regionNoOf={regionNoOf}
                    flashId={flashId}
                    focusId={focusIssue?.id ?? null}
                  />
                )}
                {mode === 'slider' && showDivider && (
                  <div
                    className="slider-divider"
                    style={{ left: `${sliderPos}%` }}
                    onMouseDown={startSliderDrag}
                  >
                    <div className="slider-handle" />
                  </div>
                )}
              </div>
            </div>
            <p className="annotation-hint">{t('overlayHint')}</p>
          </div>
        ) : (
          <div className="compare-container">
            <div className="compare-panel card">
              <div className="panel-title cw-panel-title">
                {t('panelDesign')}
                <span className="count count-accent panel-count">{t('annotationCount', { n: designIssues.length })}</span>
                <span className="panel-hist">
                  <button
                    type="button"
                    className="panel-hist-btn"
                    onClick={() => void undo()}
                    disabled={undoStack.length === 0}
                    title={`${t('undo')} (${navigator.platform.toLowerCase().includes('mac') ? '⌘' : 'Ctrl+'}Z)`}
                    aria-label={t('undo')}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M9 14 4 9l5-5" />
                      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="panel-hist-btn"
                    onClick={() => void redo()}
                    disabled={redoStack.length === 0}
                    title={`${t('redo')} (${navigator.platform.toLowerCase().includes('mac') ? '⇧⌘' : 'Ctrl+'}Z)`}
                    aria-label={t('redo')}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m15 14 5-5-5-5" />
                      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
                    </svg>
                  </button>
                </span>
                {/* 已有图才显示「重新上传」；空图时画板内展示上传引导按钮 */}
                {designUrl && (
                  <button
                    className="panel-upload"
                    onClick={() => {
                      setReupDesignErr('')
                      setReupDesignOpen(true)
                    }}
                    title={t('reuploadDesignTitle')}
                  >
                    {t('reupload')}
                  </button>
                )}
              </div>
              <div
                ref={designRef}
                className={`canvas-area ${panMode ? 'hand-pan' : ''} ${spaceHeld ? 'space-pan' : ''}`}
                onScroll={() => handleScroll('design')}
                onMouseDown={(e) => handlePanStart(e, 'design')}
              >
                {designUrl && (
                  <div style={{ width: `${zoom * 100}%` }}>
                    <AnnotationCanvas
                      dataUrl={designUrl}
                      alt="设计稿"
                      issues={designIssues}
                      tool={activeTool}
                      panMode={panMode}
                  spacePan={spaceHeld}
                      targetImage="design"
                      noOf={(issue) => issueNos.get(issue.id) ?? 0}
                      onCreate={handleCanvasCreate}
                      onQuickCreate={handleQuickCreate}
                      onMove={handleMove}
                      onEdit={openIssueEditor}
                      regionStates={regionStates}
                      onRetryRegion={retryRegion}
                      regionNoOf={regionNoOf}
                      flashId={flashId}
                      focusId={focusIssue?.id ?? null}
                      mirrorLoupe={pickerSyncActive && pickerPixel?.from === 'screenshot' ? pickerPixel : null}
                      onPickerPixel={pickerSyncActive ? (p) => setPickerPixel(p ? { ...p, from: 'design' } : null) : undefined}
                    />
                  </div>
                )}
                {!designUrl && (
                  <div className="canvas-empty">
                    <button
                      type="button"
                      className="canvas-upload-btn"
                      onClick={() => {
                        setReupDesignErr('')
                        setReupDesignOpen(true)
                      }}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M12 16V4" />
                        <path d="m6 10 6-6 6 6" />
                        <path d="M4 20h16" />
                      </svg>
                      {t('uploadDesignEmpty')}
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className="compare-panel card">
              <div className="panel-title cw-panel-title">
                {t('panelShot')}
                <span className="count count-accent panel-count">{t('annotationCount', { n: shotIssues.length })}</span>
                <span className="panel-hist">
                  <button
                    type="button"
                    className="panel-hist-btn"
                    onClick={() => void undo()}
                    disabled={undoStack.length === 0}
                    title={`${t('undo')} (${navigator.platform.toLowerCase().includes('mac') ? '⌘' : 'Ctrl+'}Z)`}
                    aria-label={t('undo')}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M9 14 4 9l5-5" />
                      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="panel-hist-btn"
                    onClick={() => void redo()}
                    disabled={redoStack.length === 0}
                    title={`${t('redo')} (${navigator.platform.toLowerCase().includes('mac') ? '⇧⌘' : 'Ctrl+'}Z)`}
                    aria-label={t('redo')}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m15 14 5-5-5-5" />
                      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
                    </svg>
                  </button>
                  {/* 走查操作（仅 URL 组）：重新采集 / 拾取元素落问题 / 结构化比对（引擎句柄） */}
                  {group.devUrl && (
                    <>
                      <button
                        type="button"
                        className="panel-hist-btn"
                        onClick={() => engineRef.current?.recaptureShot()}
                        title={t('recaptureShotTitle', { ns: 'autoWalkPanel' })}
                        aria-label={t('recaptureShot', { ns: 'autoWalkPanel' })}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                          <path d="M21 3v6h-6" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="panel-hist-btn"
                        onClick={() => engineRef.current?.startPickElement()}
                        title={t('walkPickElement', { ns: 'autoWalkPanel' })}
                        aria-label={t('walkPickElement', { ns: 'autoWalkPanel' })}
                      >
                        <PickElementIcon />
                      </button>
                      <button
                        type="button"
                        className="panel-hist-btn"
                        onClick={() => engineRef.current?.openAdvanced()}
                        title={t('walkStructuredCompare', { ns: 'autoWalkPanel' })}
                        aria-label={t('walkStructuredCompare', { ns: 'autoWalkPanel' })}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d="m12 2 9 5-9 5-9-5 9-5z" />
                          <path d="m3 12 9 5 9-5" />
                          <path d="m3 17 9 5 9-5" />
                        </svg>
                      </button>
                    </>
                  )}
                </span>
                {shotUrl && (
                  <button
                    className="panel-upload"
                    onClick={() => handleReupload('screenshot')}
                    title={t('reuploadShotTitle')}
                  >
                    {t('reupload')}
                  </button>
                )}
              </div>
              <div
                ref={shotRef}
                className={`canvas-area ${panMode ? 'hand-pan' : ''} ${spaceHeld ? 'space-pan' : ''}`}
                onScroll={() => handleScroll('shot')}
                onMouseDown={(e) => handlePanStart(e, 'shot')}
              >
                {shotUrl && (
                  <div style={{ width: `${zoom * 100}%` }}>
                    <AnnotationCanvas
                      dataUrl={shotUrl}
                      alt="开发截图"
                      issues={shotIssues}
                      tool={activeTool}
                      panMode={panMode}
                  spacePan={spaceHeld}
                      targetImage="screenshot"
                      noOf={(issue) => issueNos.get(issue.id) ?? 0}
                      onCreate={handleCanvasCreate}
                      onQuickCreate={handleQuickCreate}
                      onMove={handleMove}
                      onEdit={openIssueEditor}
                      regionStates={regionStates}
                      onRetryRegion={retryRegion}
                      regionNoOf={regionNoOf}
                      flashId={flashId}
                      focusId={focusIssue?.id ?? null}
                      mirrorLoupe={pickerSyncActive && pickerPixel?.from === 'design' ? pickerPixel : null}
                      onPickerPixel={pickerSyncActive ? (p) => setPickerPixel(p ? { ...p, from: 'screenshot' } : null) : undefined}
                    />
                  </div>
                )}
                {!shotUrl && (
                  <div className="canvas-empty">
                    <button
                      type="button"
                      className="canvas-upload-btn"
                      onClick={() => void handleReupload('screenshot')}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M12 16V4" />
                        <path d="m6 10 6-6 6 6" />
                        <path d="M4 20h16" />
                      </svg>
                      {t('uploadShotEmpty')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {drawerOpen && (
          <IssueDrawer
            issues={(issues ?? []).filter((i) => !isRegion(i))}
            onHighlight={handleFlash}
            onEdit={(issue) => setEditingIssue(issue)}
            onReverify={openReverify}
            onAdd={handleQuickAdd}
            onClose={() => setDrawerOpen(false)}
            specMenuOn={specMenuOn}
          />
        )}

        {/* 走查引擎：隐藏采集画板 + 走查链路 + 网页元素拾取（拾取/采集时网页视图覆盖截图槽位），
            走查结果与手动标注同画布合流展示；切组 key 重挂载刷新引擎状态 */}
        {page && (
          <GroupWalkEngine
            key={group.id}
            ref={engineRef}
            page={page}
            group={group}
            issues={issues ?? []}
            shotSlotRef={shotRef}
            onEditIssue={setEditingIssue}
            autoStart={walkAutoStart}
          />
        )}
      </div>

      <div className="anno-toolbar-wrap">
          <div className="anno-toolbar">
            {TOOLS.map((t) => (
              <button
                key={t.value}
                type="button"
                className={`anno-tool ${tool === t.value ? 'active' : ''}`}
                onClick={() => setTool(t.value)}
              >
                <ToolIcon name={t.value} />
                {t.label}
              </button>
            ))}
            {/* 取色同步开关：仅吸色工具激活时出现，激活态=双图同步取色 */}
            {tool === 'picker' && (
              <button
                type="button"
                className={`anno-tool${pickerSync ? ' active' : ''}`}
                title={t('pickerSyncHint')}
                onClick={() => setPickerSync((v) => !v)}
              >
                {t('pickerSync')}
              </button>
            )}
          </div>
          <p className="anno-toolbar-hint">
            {TOOLS.find((t) => t.value === tool)?.hint}
            {t('toolbarHintSuffix')}
          </p>
        </div>

      {creating && (
        <IssueEditorModal
          mode="create"
          issue={{
            id: '',
            pageId: pageId!,
            targetImage: creating.targetImage,
            x: creating.rect.x,
            y: creating.rect.y,
            width: creating.rect.width,
            height: creating.rect.height,
            description: '',
            severity: 'minor',
            category: CATEGORY_UNSET,
            status: 'pending',
            createdAt: 0
          }}
          onSave={handleCreate}
          onCancel={() => setCreating(null)}
        />
      )}

      {editingIssue && (
        <IssueEditorModal
          mode="edit"
          issue={editingIssue}
          onSave={handleUpdate}
          onDelete={handleDelete}
          onCancel={() => setEditingIssue(null)}
        />
      )}

      {/* 区域框备注弹窗：备注选填，随区域发给 AI 作为补充校验要求；可在此删除区域框 */}
      {regionEditing && (
        <RegionNoteModal
          regionNo={regionNoOf(regionEditing)}
          note={regionEditing.description}
          running={regionRunning.has(regionEditing.id)}
          onSave={handleRegionSave}
          onDelete={handleRegionDelete}
          onCancel={() => setRegionEditing(null)}
        />
      )}

      {reverifyIssue && (
        <ReverifyModal
          issue={reverifyIssue}
          oldScreenshotUrl={oldScreenshotUrl}
          onClose={() => setReverifyIssue(null)}
        />
      )}

      {editPageOpen && page && (
        <EditPageModal
          page={page}
          onSave={(fields) => {
            db.pages.update(pageId!, { ...fields, updatedAt: Date.now() })
            setEditPageOpen(false)
          }}
          onCancel={() => setEditPageOpen(false)}
          onDelete={async () => {
            const ok = await confirmDialog({ message: tr('deletePageConfirm', 'pageGrid', { name: page.pageName }), tone: 'danger' })
            if (!ok) return
            await softDeletePages([page.id])
            setEditPageOpen(false)
            navigate(backTarget)
            showToast(tr('movedToTrash', 'common'), { tone: 'info' })
          }}
        />
      )}

      {/* 绑定规范：仅绑定规范弹窗（只显示当前页面端类型的规范分类，不含项目编辑项） */}
      {bindSpecOpen && page && (
        <BindSpecModal
          projectId={projectId!}
          platform={page.platform}
          onDone={() => setBindSpecOpen(false)}
          onCancel={() => setBindSpecOpen(false)}
        />
      )}

      {/* 设计稿重新上传：选择本地文件或直接读取 Figma 设计稿 */}
      {reupDesignOpen && (
        <div className="modal-mask" onClick={() => !reupDesignBusy && setReupDesignOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('reupDesignTitle')}</h3>
            <div className="reup-opts">
              <button
                type="button"
                className="reup-opt"
                disabled={reupDesignBusy}
                onClick={() => {
                  setReupDesignOpen(false)
                  void handleReupload('design')
                }}
              >
                <span className="reup-opt-name">{t('reupDesignLocal')}</span>
                <span className="reup-opt-hint">{t('reupDesignLocalHint')}</span>
              </button>
              <button
                type="button"
                className="reup-opt"
                disabled={reupDesignBusy}
                onClick={() => void handleFigmaReupload()}
              >
                <span className="reup-opt-name">{t('reupDesignFigma')}</span>
                <span className="reup-opt-hint">{t('reupDesignFigmaHint')}</span>
              </button>
            </div>
            {reupDesignBusy && <p className="reup-err">{t('reupDesignFigmaBusy')}</p>}
            {reupDesignErr && <p className="reup-err">{reupDesignErr}</p>}
          </div>
        </div>
      )}

      {skillPickOpen && (
        <SkillPickModal
          skills={skills}
          initial={pickedSkillIds}
          regions={regions.map((r) => ({ id: r.id }))}
          targetedAvailable
          onCancel={() => setSkillPickOpen(false)}
          onConfirm={(ids, targeted) => {
            setPickedSkillIds(ids)
            setSkillPickOpen(false)
            // 勾选定点模式：按画板上框选的全部 AI 定点区走查；否则走原有全图识别（两套逻辑互不影响）
            if (targeted) void runRegionAnalysis(regions.map((r) => r.id), ids)
            else void runAIAnnotate(ids)
          }}
        />
      )}

      {runningConfirmOpen && (
        <RunningConfirmModal
          onContinue={() => setRunningConfirmOpen(false)}
          onInterrupt={() => {
            interruptPageTasks()
            setRunningConfirmOpen(false)
          }}
          onRestart={() => {
            interruptPageTasks()
            setRunningConfirmOpen(false)
            setSkillPickOpen(true)
          }}
        />
      )}
    </div>
  )
}

/** AI 识别前的技能选择弹窗：SkillHub 技能多选，确认后作为走查指引注入；
 *  可勾选「根据手动标注区域进行对比走查」进入定点分析模式：只校验画板上框选的全部区域，不做全图识别（无需自选区域） */
function SkillPickModal({
  skills,
  initial,
  regions,
  targetedAvailable,
  onConfirm,
  onCancel
}: {
  skills: SkillItemLite[]
  initial: string[]
  /** 画布上已框选的 AI 定点区（空数组 = 尚未框选：定点选项置灰并提示先框选）；勾选定点模式即分析全部区域 */
  regions: { id: string }[]
  /** 是否展示定点分析入口：仅画布视图（区域框只在手动双图上创建） */
  targetedAvailable: boolean
  onConfirm: (ids: string[], targeted: boolean) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('compareWorkbench')
  const [picked, setPicked] = useState<string[]>(initial)
  /** 定点分析模式：勾选后只校验画板上框选的全部 AI 定点区，不做全图识别 */
  const [targeted, setTargeted] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const toggle = (id: string): void =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const confirm = () => {
    if (targeted && !regions.length) return
    onConfirm(picked, targeted)
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{t('skillPickTitle')}</h3>
        <p className="settings-desc">{t('skillPickDesc')}</p>
        {/* 定点分析入口：有区域框时可勾选，勾选即按画板上全部 AI 定点区走查；无区域时置灰并提示先框选 */}
        {targetedAvailable && (
          <button
            type="button"
            className={`skill-pick-item skill-pick-mode${targeted ? ' active' : ''}${regions.length ? '' : ' disabled'}`}
            onClick={() => regions.length && setTargeted((v) => !v)}
            title={regions.length ? t('skillPickTargetedHint', { n: regions.length }) : t('regionNeedFirst')}
          >
            <span className="skill-pick-check">{targeted ? '✓' : ''}</span>
            <span className="skill-pick-body">
              <span className="skill-pick-name">{t('skillPickTargeted')}</span>
              <span className="skill-pick-desc">
                {regions.length ? t('skillPickTargetedHint', { n: regions.length }) : t('regionNeedFirst')}
              </span>
            </span>
          </button>
        )}
        <div className="skill-pick-section">
          <span>{t('skillPickSkillsTitle')}</span>
        </div>
        {skills.length === 0 ? (
          <p className="settings-empty">{t('skillPickEmpty')}</p>
        ) : (
          <div className="skill-pick-list">
            {skills.map((s) => {
              const active = picked.includes(s.id)
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`skill-pick-item ${active ? 'active' : ''}`}
                  onClick={() => toggle(s.id)}
                >
                  <span className="skill-pick-check">{active ? '✓' : ''}</span>
                  <span className="skill-pick-body">
                    <span className="skill-pick-name">{s.name}</span>
                    {s.desc && <span className="skill-pick-desc">{s.desc}</span>}
                  </span>
                </button>
              )
            })}
          </div>
        )}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            className="btn-primary"
            disabled={targeted && !regions.length}
            onClick={confirm}
          >
            {targeted
              ? t('startTargeted', { n: regions.length })
              : picked.length
                ? t('startWalkthrough')
                : t('walkWithoutSkill')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 识别进行中再次点击的确认弹窗：继续（关闭弹窗等待结果）/ 中断当前任务 / 中断并重新开始 */
function RunningConfirmModal({
  onContinue,
  onInterrupt,
  onRestart
}: {
  onContinue: () => void
  onInterrupt: () => void
  onRestart: () => void
}) {
  const { t } = useTranslation('compareWorkbench')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onContinue()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onContinue])

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onContinue()}>
      <div className="modal">
        <h3>{t('aiRunningDialogTitle')}</h3>
        <p className="settings-desc">{t('aiRunningDialogDesc')}</p>
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onContinue}>
            {t('aiRunningContinue')}
          </button>
          <button className="btn-danger" onClick={onInterrupt}>
            {t('aiRunningInterrupt')}
          </button>
          <button className="btn-primary" onClick={onRestart}>
            {t('aiRunningRestart')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** ===== 新增对比组弹窗：组名 + 设计稿/开发截图上传 =====
 *  组 = 页面内实体（CompareGroup），归属当前走查页面；创建成功后 onCreated 切到新组画板。 */
/** ===== 对比组弹窗共用：双图槽位状态与交互（选择 / 拖拽 / 粘贴 / 移除），创建与修改图片弹窗复用 ===== */
function useImageSlots() {
  const { t } = useTranslation('compareWorkbench')
  const [design, setDesign] = useState<{ relativePath: string; dataUrl?: string } | null>(null)
  const [screenshot, setScreenshot] = useState<{ relativePath: string; dataUrl?: string } | null>(null)
  /** 拖拽悬停中的上传位（design / screenshot），用于高亮边框 */
  const [dragTarget, setDragTarget] = useState<'' | 'design' | 'screenshot'>('')
  const [err, setErr] = useState('')

  /** 拖入/粘贴的图片落盘：dataUrl 经 saveDataUrl 换取 relativePath（与选择图片同契约） */
  const applyImage = async (target: 'design' | 'screenshot', dataUrl: string) => {
    try {
      const relativePath = await window.electronAPI.saveDataUrl(dataUrl)
      if (target === 'design') setDesign({ relativePath, dataUrl })
      else setScreenshot({ relativePath, dataUrl })
      setErr('')
    } catch {
      setErr(t('groupPasteFailed'))
    }
  }

  /** 系统对话框选择图片，填充对应上传位 */
  const pickImage = async (target: 'design' | 'screenshot') => {
    const result = await window.electronAPI.selectImage()
    if (!result) return
    setErr('')
    if (target === 'design') setDesign(result)
    else setScreenshot(result)
  }

  /** 上传位粘贴：剪贴板图片项 → dataURL（点选上传位聚焦后 Cmd/Ctrl+V 触发） */
  const handleCellPaste = (e: ClipboardEvent<HTMLDivElement>, target: 'design' | 'screenshot') => {
    const item = Array.from(e.clipboardData?.items ?? []).find((it) => it.type.startsWith('image/'))
    if (!item) return
    e.preventDefault()
    const file = item.getAsFile()
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyImage(target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /** 上传位拖拽放下：取首个图片文件 → dataURL，与粘贴共用同一落盘管线 */
  const handleCellDrop = (e: DragEvent<HTMLDivElement>, target: 'design' | 'screenshot') => {
    e.preventDefault()
    setDragTarget('')
    const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith('image/'))
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyImage(target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /** 移除指定上传位图片：清空恢复空态 */
  const removeImage = (target: 'design' | 'screenshot') => {
    setErr('')
    if (target === 'design') setDesign(null)
    else setScreenshot(null)
  }

  return {
    design,
    setDesign,
    screenshot,
    setScreenshot,
    dragTarget,
    setDragTarget,
    err,
    setErr,
    pickImage,
    handleCellPaste,
    handleCellDrop,
    removeImage
  }
}

/** ===== 对比组弹窗共用：单个图片槽位画板（预览 + 右上角移除 + 画板内选择/替换按钮 + 拖拽/粘贴） ===== */
function GroupImageCell({
  slots,
  target,
  label
}: {
  slots: ReturnType<typeof useImageSlots>
  target: 'design' | 'screenshot'
  label: string
}) {
  const { t } = useTranslation('compareWorkbench')
  const img = target === 'design' ? slots.design : slots.screenshot
  return (
    <div
      className={`gc-img-cell${slots.dragTarget === target ? ' dragover' : ''}`}
      tabIndex={0}
      onPaste={(e) => slots.handleCellPaste(e, target)}
      onDragOver={(e) => {
        e.preventDefault()
        slots.setDragTarget(target)
      }}
      onDragLeave={(e) => {
        // 仅在真正离开整个上传位时取消高亮（子元素间移动会误触发 dragleave）
        if (!e.currentTarget.contains(e.relatedTarget as Node)) slots.setDragTarget('')
      }}
      onDrop={(e) => slots.handleCellDrop(e, target)}
    >
      <div className="gc-img-preview">
        {img ? (
          <>
            <img src={img.dataUrl} alt={label} draggable={false} />
            {/* 右上角移除：清空该上传位恢复空态 */}
            <button
              type="button"
              className="gc-img-remove"
              title={t('groupRemoveImage')}
              aria-label={t('groupRemoveImage')}
              onClick={() => slots.removeImage(target)}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
            {/* 替换图片：嵌入画板底部居中 */}
            <button type="button" className="btn-secondary gc-img-replace" onClick={() => void slots.pickImage(target)}>
              {t('groupChangeImage')}
            </button>
          </>
        ) : (
          <span className="gc-img-empty">
            {label}
            <em className="gc-img-hint">{t('groupUploadHint')}</em>
            <button type="button" className="btn-secondary" onClick={() => void slots.pickImage(target)}>
              {t('groupChooseImage')}
            </button>
          </span>
        )}
      </div>
    </div>
  )
}

/** 弹窗内单张截图的采集状态：pending 等待 → running 采集 → done / skipped / failed */
type CapState = 'pending' | 'running' | 'done' | 'skipped' | 'failed'

/** ===== 新增对比组弹窗：Segmented 选「上传图片 / 输入 URL」；URL 建组后弹窗内自动采集双图 ===== */
function CreateCompareGroupModal({
  pageId,
  defaultName,
  onCreated,
  onCancel
}: {
  pageId: string
  defaultName: string
  onCreated: (groupId: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('compareWorkbench')
  const slots = useImageSlots()
  const [source, setSource] = useState<'upload' | 'url'>('upload')
  const [stage, setStage] = useState<'form' | 'capture'>('form')
  const [name, setName] = useState(defaultName)
  const [figmaUrl, setFigmaUrl] = useState('')
  const [devUrl, setDevUrl] = useState('')
  const [creating, setCreating] = useState(false)

  // ===== URL 采集阶段状态（stage==='capture'）=====
  const [designCap, setDesignCap] = useState<CapState>('pending')
  const [shotCap, setShotCap] = useState<CapState>('pending')
  const [designThumb, setDesignThumb] = useState('')
  const [shotThumb, setShotThumb] = useState('')
  const [capErr, setCapErr] = useState('')
  const [vpWidth, setVpWidth] = useState(1440)
  const [frameHeight, setFrameHeight] = useState<number | undefined>(undefined)
  const createdIdRef = useRef<string | null>(null)
  const designRelRef = useRef<string | null>(null)
  const shotRelRef = useRef<string | null>(null)
  const designSkipRef = useRef(false)
  const shotSkipRef = useRef(false)
  const finishedRef = useRef(false)
  const capturerRef = useRef<DevShotCapturerHandle | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 采集阶段禁用 ESC：避免误触中断落库流程（用「跳过并创建」显式退出）
      if (stage === 'capture') return
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, stage])

  /** 设计稿截图采集：Figma 拉图 → 落盘 → 缩略图 + done；失败置 failed（可重试/跳过） */
  const runDesignCapture = (): void => {
    const fig = figmaUrl.trim()
    if (!fig) return
    setDesignCap('running')
    setCapErr('')
    void (async () => {
      try {
        const dataUrl = await fetchDesignShot(fig)
        const rel = await window.electronAPI.saveDataUrl(dataUrl)
        designRelRef.current = rel
        setDesignThumb(dataUrl)
        setDesignCap('done')
      } catch (e) {
        setDesignCap('failed')
        setCapErr(e instanceof Error ? e.message : String(e))
      }
    })()
  }

  /** 开发页采集成功：落盘 + 缩略图 + done（已跳过则忽略迟到的回传） */
  const handleShotCaptured = (result: DevCaptureResult): void => {
    if (shotSkipRef.current) return
    void (async () => {
      try {
        const rel = await window.electronAPI.saveDataUrl(result.dataUrl)
        shotRelRef.current = rel
        setShotThumb(result.dataUrl)
        setShotCap('done')
      } catch (e) {
        setShotCap('failed')
        setCapErr(e instanceof Error ? e.message : String(e))
      }
    })()
  }

  /** 开发页采集失败：置 failed + 错误信息（已跳过则忽略） */
  const handleShotFailed = (message: string): void => {
    if (shotSkipRef.current) return
    setShotCap('failed')
    setCapErr(message)
  }

  const retryDesign = (): void => void runDesignCapture()
  const retryShot = (): void => {
    setShotCap('running')
    setCapErr('')
    capturerRef.current?.retry()
  }

  /** 跳过单项：标记后进入 skipped 态（开发页同时卸载采集器，迟到回传经 skipRef 丢弃） */
  const skipDesign = (): void => {
    designSkipRef.current = true
    setDesignCap('skipped')
  }
  const skipShot = (): void => {
    shotSkipRef.current = true
    setShotCap('skipped')
  }
  const skipAll = (): void => {
    if (designCap === 'pending' || designCap === 'running' || designCap === 'failed') skipDesign()
    if (shotCap === 'pending' || shotCap === 'running' || shotCap === 'failed') skipShot()
  }

  // 双图均定稿（done/skipped）→ 短暂停留后落库组图并关弹窗进画布
  const settled =
    (designCap === 'done' || designCap === 'skipped') && (shotCap === 'done' || shotCap === 'skipped')
  useEffect(() => {
    if (stage !== 'capture' || !settled || finishedRef.current) return
    finishedRef.current = true
    const timer = window.setTimeout(() => {
      void (async () => {
        const id = createdIdRef.current
        if (id) {
          const patch: Partial<CompareGroup> = {}
          if (designRelRef.current) patch.designImagePath = designRelRef.current
          if (shotRelRef.current) patch.screenshotPath = shotRelRef.current
          if (patch.designImagePath || patch.screenshotPath) await db.compareGroups.update(id, patch)
        }
        const complete = !!designRelRef.current && !!shotRelRef.current
        if (complete) {
          showToast(t('groupCreatedToast', { name: name.trim() }), { tone: 'success' })
        } else {
          showToast(t('capSkippedToast'))
        }
        if (id) onCreated(id)
      })()
    }, 500)
    return () => window.clearTimeout(timer)
  }, [stage, settled, t, name, onCreated])

  const create = async () => {
    const trimmed = name.trim()
    const fig = figmaUrl.trim()
    const dev = devUrl.trim()
    if (!trimmed) {
      slots.setErr(t('groupNeedName'))
      return
    }
    // 上传图片：双图必填，直接落库建组
    if (source === 'upload') {
      if (!slots.design || !slots.screenshot) {
        slots.setErr(t('groupNeedImages'))
        return
      }
      setCreating(true)
      try {
        const id = genId()
        await db.compareGroups.add({
          id,
          pageId,
          name: trimmed,
          designImagePath: slots.design.relativePath,
          screenshotPath: slots.screenshot.relativePath,
          createdAt: Date.now()
        })
        showToast(t('groupCreatedToast', { name: trimmed }), { tone: 'success' })
        onCreated(id)
      } catch (e) {
        slots.setErr(String(e))
        setCreating(false)
      }
      return
    }
    // 输入 URL：双链接必填 → 先建组（无图）→ 进入采集阶段自动拉双图
    if (!fig) {
      slots.setErr(t('autoNeedFigma'))
      return
    }
    if (!dev) {
      slots.setErr(t('autoNeedDev'))
      return
    }
    const resolvedDev = resolveDevUrl(dev)
    if (!resolvedDev) {
      slots.setErr(t('devUrlInvalid'))
      return
    }
    setCreating(true)
    try {
      const id = genId()
      createdIdRef.current = id
      await db.compareGroups.add({
        id,
        pageId,
        name: trimmed,
        figmaUrl: fig,
        devUrl: resolvedDev,
        createdAt: Date.now()
      })
      // 先读 Figma 画板尺寸定采集视口（避免 DevBrowser 视口中途变更），再进入采集阶段并行拉双图
      const size = await fetchFrameSize(fig)
      if (size?.width) setVpWidth(size.width)
      if (size?.height) setFrameHeight(size.height)
      setStage('capture')
      setCreating(false)
      runDesignCapture()
      setShotCap('running')
    } catch (e) {
      slots.setErr(String(e))
      setCreating(false)
    }
  }

  /** 采集条目状态文案（字面量分支，避免动态 key） */
  const capLabel = (s: CapState): string =>
    s === 'pending'
      ? t('capStPending')
      : s === 'running'
        ? t('capStRunning')
        : s === 'done'
          ? t('capStDone')
          : s === 'failed'
            ? t('capStFailed')
            : t('capStSkipped')

  return (
    <div className="modal-mask" onClick={() => stage !== 'capture' && !creating && onCancel()}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t('groupCreateTitle')}</h3>
        {stage === 'form' ? (
          <>
            <p className="settings-desc">{t('groupCreateUnifiedDesc')}</p>
            <div className="segmented group-src-seg">
              <button
                type="button"
                className={`segment-item${source === 'upload' ? ' active' : ''}`}
                onClick={() => {
                  setSource('upload')
                  slots.setErr('')
                }}
              >
                {t('srcUpload')}
              </button>
              <button
                type="button"
                className={`segment-item${source === 'url' ? ' active' : ''}`}
                onClick={() => {
                  setSource('url')
                  slots.setErr('')
                }}
              >
                {t('srcUrl')}
              </button>
            </div>
            <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
              <label className="field-label" style={{ minWidth: 70 }}>
                {t('groupNameLabel')}
              </label>
              <input
                className="input"
                value={name}
                autoFocus
                maxLength={60}
                onChange={(e) => {
                  setName(e.target.value)
                  slots.setErr('')
                }}
                placeholder={t('groupNamePlaceholder')}
              />
            </div>
            {source === 'upload' ? (
              <div className="field-row" style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
                <GroupImageCell slots={slots} target="design" label={t('groupDesignLabel')} />
                <GroupImageCell slots={slots} target="screenshot" label={t('groupShotLabel')} />
              </div>
            ) : (
              <>
                <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                  <label className="field-label" style={{ minWidth: 70 }}>
                    {t('autoFigmaLabel')}
                  </label>
                  <input
                    className="input"
                    value={figmaUrl}
                    autoFocus
                    onChange={(e) => {
                      setFigmaUrl(e.target.value)
                      slots.setErr('')
                    }}
                    placeholder={t('autoFigmaPlaceholder')}
                  />
                </div>
                <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                  <label className="field-label" style={{ minWidth: 70 }}>
                    {t('autoDevLabel')}
                  </label>
                  <input
                    className="input"
                    value={devUrl}
                    onChange={(e) => {
                      setDevUrl(e.target.value)
                      slots.setErr('')
                    }}
                    placeholder={t('autoDevPlaceholder')}
                  />
                </div>
              </>
            )}
            {slots.err && <p className="gc-error">{slots.err}</p>}
            <div className="modal-actions">
              <span className="modal-spacer" />
              <button type="button" className="btn-secondary" onClick={onCancel} disabled={creating}>
                {tr('cancel', 'common')}
              </button>
              <button type="button" className="btn-primary" onClick={() => void create()} disabled={creating}>
                {creating ? t('groupCreating') : t('groupCreateBtn')}
              </button>
            </div>
          </>
        ) : (
          <div className="gc-capture">
            <p className="settings-desc">{t('capStageDesc')}</p>
            <div className="gc-cap-row">
              <span className="gc-cap-label">{t('capDesignItem')}</span>
              <span className={`gc-cap-state st-${designCap}`}>{capLabel(designCap)}</span>
              {designThumb ? (
                <img className="gc-cap-thumb" src={designThumb} alt={t('capDesignItem')} draggable={false} />
              ) : (
                <span className="gc-cap-thumb gc-cap-thumb-empty" />
              )}
              <span className="gc-cap-act">
                {designCap === 'failed' && (
                  <button type="button" className="btn-bare" onClick={retryDesign}>
                    {t('capRetry')}
                  </button>
                )}
                {(designCap === 'pending' || designCap === 'running' || designCap === 'failed') && (
                  <button type="button" className="btn-bare" onClick={skipDesign}>
                    {t('capSkip')}
                  </button>
                )}
              </span>
            </div>
            <div className="gc-cap-row">
              <span className="gc-cap-label">{t('capShotItem')}</span>
              <span className={`gc-cap-state st-${shotCap}`}>{capLabel(shotCap)}</span>
              {shotThumb ? (
                <img className="gc-cap-thumb" src={shotThumb} alt={t('capShotItem')} draggable={false} />
              ) : (
                <span className="gc-cap-thumb gc-cap-thumb-empty" />
              )}
              <span className="gc-cap-act">
                {shotCap === 'failed' && (
                  <button type="button" className="btn-bare" onClick={retryShot}>
                    {t('capRetry')}
                  </button>
                )}
                {(shotCap === 'pending' || shotCap === 'running' || shotCap === 'failed') && (
                  <button type="button" className="btn-bare" onClick={skipShot}>
                    {t('capSkip')}
                  </button>
                )}
              </span>
            </div>
            {(shotCap === 'pending' || shotCap === 'running' || shotCap === 'failed') && (
              <div className="gc-preview">
                <DevShotCapturer
                  ref={capturerRef}
                  devUrl={devUrl}
                  viewportWidth={vpWidth}
                  designHeight={frameHeight}
                  onCaptured={handleShotCaptured}
                  onFail={handleShotFailed}
                />
              </div>
            )}
            {capErr && <p className="gc-error">{capErr}</p>}
            <div className="modal-actions">
              <span className="modal-spacer" />
              <button type="button" className="btn-secondary" onClick={skipAll} disabled={settled}>
                {t('capSkipAll')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** ===== 修改对比组图片弹窗：组标签右键菜单「修改图片」触发；预填当前组双图，保存更新组记录 ===== */
function GroupEditImagesModal({ group, onCancel }: { group: CompareGroup; onCancel: () => void }) {
  const { t } = useTranslation('compareWorkbench')
  const slots = useImageSlots()
  const [saving, setSaving] = useState(false)
  /** Heron 标注包（zip）导入：解析中禁用按钮；多画板时弹层选择后落设计稿槽位 */
  const [heronBusy, setHeronBusy] = useState(false)
  const [heronPending, setHeronPending] = useState<HeronPackage | null>(null)
  const heronInputRef = useRef<HTMLInputElement>(null)

  /** Heron 解析错误 → 提示文案（复用自动走查 ns 的错误语） */
  const heronErrMsg = (e: unknown) => {
    const code = e instanceof HeronParseError ? e.code : 'bad-zip'
    if (code === 'not-heron') return t('heronErrNotHeron', { ns: 'autoWalkPanel' })
    if (code === 'no-frame') return t('heronErrNoFrame', { ns: 'autoWalkPanel' })
    if (code === 'png-missing') return t('heronErrPngMissing', { ns: 'autoWalkPanel' })
    return t('heronErrBadZip', { ns: 'autoWalkPanel' })
  }

  /** 画板落设计稿槽位：底图存盘写入组设计稿，图层树/1x 尺寸写入共享缓存（走查引擎结构化比对按路径复用） */
  const applyHeronFrame = async (pkg: HeronPackage, frame: HeronFrameOption) => {
    slots.setErr('')
    try {
      const data = extractHeronFrame(pkg, frame.id)
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = () => reject(new Error('read png failed'))
        reader.readAsDataURL(new Blob([data.png], { type: 'image/png' }))
      })
      const relPath = await window.electronAPI.saveImage(await (await fetch(dataUrl)).arrayBuffer(), 'png')
      heronFrameCache.set(relPath, { designRoot: data.designRoot, frameSize: data.frameSize })
      writeHeronFrameMeta({ path: relPath, size: data.frameSize })
      imageDataUrlCache.set(relPath, dataUrl)
      slots.setDesign({ relativePath: relPath, dataUrl })
      setHeronPending(null)
    } catch (e) {
      slots.setErr(heronErrMsg(e))
    }
  }

  /** 解析 Heron 标注包 zip：单画板直接落到设计稿槽位，多画板弹层选择 */
  const handleHeronZip = async (file: File) => {
    setHeronBusy(true)
    slots.setErr('')
    try {
      const pkg = await parseHeronZip(await file.arrayBuffer())
      if (pkg.frames.length === 1) {
        await applyHeronFrame(pkg, pkg.frames[0])
      } else {
        setHeronPending(pkg)
      }
    } catch (e) {
      slots.setErr(heronErrMsg(e))
    } finally {
      setHeronBusy(false)
    }
  }

  // 初始读取当前组双图（模块级缓存命中则跳过 IPC，首帧即显）
  useEffect(() => {
    let alive = true
    void (async () => {
      const load = async (relPath: string): Promise<{ relativePath: string; dataUrl?: string }> => {
        const cached = imageDataUrlCache.get(relPath)
        const dataUrl = cached ?? (await window.electronAPI.readImage(relPath)) ?? undefined
        if (!cached && dataUrl) imageDataUrlCache.set(relPath, dataUrl)
        return { relativePath: relPath, dataUrl }
      }
      const [d, s] = await Promise.all([
        group.designImagePath ? load(group.designImagePath) : Promise.resolve(null),
        group.screenshotPath ? load(group.screenshotPath) : Promise.resolve(null)
      ])
      if (!alive) return
      if (d) slots.setDesign(d)
      if (s) slots.setScreenshot(s)
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const save = async () => {
    if (!slots.design || !slots.screenshot) {
      slots.setErr(t('groupNeedImages'))
      return
    }
    setSaving(true)
    try {
      await db.compareGroups.update(group.id, {
        designImagePath: slots.design.relativePath,
        screenshotPath: slots.screenshot.relativePath
      })
      showToast(t('groupSavedToast'), { tone: 'success' })
      onCancel()
    } catch (e) {
      slots.setErr(String(e))
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={() => !saving && onCancel()}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t('editImagesTitle', { name: group.name })}</h3>
        <p className="settings-desc">{t('groupCreateDesc')}</p>
        <div className="field-row" style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
          <GroupImageCell slots={slots} target="design" label={t('groupDesignLabel')} />
          <GroupImageCell slots={slots} target="screenshot" label={t('groupShotLabel')} />
        </div>
        {/* Heron 标注包导入：设计稿槽位支持 zip（底图 + 图层树），供走查引擎结构化比对/元素清单复用 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => heronInputRef.current?.click()}
            disabled={heronBusy || saving}
          >
            {heronBusy ? tr('loading', 'common') : t('heronImportBtn', { ns: 'autoWalkPanel' })}
          </button>
          <input
            ref={heronInputRef}
            type="file"
            accept=".zip,application/zip"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void handleHeronZip(file)
            }}
          />
        </div>
        {slots.err && <p className="gc-error">{slots.err}</p>}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
            {tr('cancel', 'common')}
          </button>
          <button type="button" className="btn-primary" onClick={() => void save()} disabled={saving}>
            {tr('save', 'common')}
          </button>
        </div>
        {/* Heron 多画板选择弹层 */}
        {heronPending && (
          <div className="modal-mask" onClick={() => setHeronPending(null)} style={{ zIndex: 60 }}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <h3>{t('heronPickFrame', { ns: 'autoWalkPanel' })}</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
                {heronPending.frames.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className="btn-secondary"
                    onClick={() => void applyHeronFrame(heronPending, f)}
                  >
                    {f.pageName ? `${f.pageName} / ${f.name}` : f.name}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** ===== 编辑链接弹窗：组标签右键菜单「编辑链接」触发（组带 Figma/开发链接即可用，不限 auto 组）；预填组内链接，保存更新组记录 ===== */
function GroupEditLinksModal({ group, onCancel }: { group: CompareGroup; onCancel: () => void }) {
  const { t } = useTranslation('compareWorkbench')
  const [figmaUrl, setFigmaUrl] = useState(group.figmaUrl ?? '')
  const [devUrl, setDevUrl] = useState(group.devUrl ?? '')
  const [err, setErr] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const save = async () => {
    const fig = figmaUrl.trim()
    const dev = devUrl.trim()
    if (!fig) {
      setErr(t('autoNeedFigma'))
      return
    }
    if (!dev) {
      setErr(t('autoNeedDev'))
      return
    }
    setSaving(true)
    try {
      await db.compareGroups.update(group.id, { figmaUrl: fig, devUrl: dev })
      showToast(t('groupSavedToast'), { tone: 'success' })
      onCancel()
    } catch (e) {
      setErr(String(e))
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={() => !saving && onCancel()}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t('editLinksTitle', { name: group.name })}</h3>
        <p className="settings-desc">{t('autoCreateDesc')}</p>
        <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
          <label className="field-label" style={{ minWidth: 70 }}>
            {t('autoFigmaLabel')}
          </label>
          <input
            className="input"
            value={figmaUrl}
            autoFocus
            onChange={(e) => {
              setFigmaUrl(e.target.value)
              setErr('')
            }}
            placeholder={t('autoFigmaPlaceholder')}
          />
        </div>
        <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
          <label className="field-label" style={{ minWidth: 70 }}>
            {t('autoDevLabel')}
          </label>
          <input
            className="input"
            value={devUrl}
            onChange={(e) => {
              setDevUrl(e.target.value)
              setErr('')
            }}
            placeholder={t('autoDevPlaceholder')}
          />
        </div>
        {err && <p className="gc-error">{err}</p>}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
            {tr('cancel', 'common')}
          </button>
          <button type="button" className="btn-primary" onClick={() => void save()} disabled={saving}>
            {tr('save', 'common')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** ===== 重命名对比组弹窗：仅改组名；与同页其他组重名时提示 ===== */
function GroupRenameModal({
  group,
  existingNames,
  onCancel
}: {
  group: CompareGroup
  existingNames: string[]
  onCancel: () => void
}) {
  const { t } = useTranslation('compareWorkbench')
  const [name, setName] = useState(group.name)
  const [err, setErr] = useState('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const save = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setErr(t('groupRenameNameRequired'))
      return
    }
    if (existingNames.includes(trimmed)) {
      setErr(t('groupRenameDuplicate'))
      return
    }
    await db.compareGroups.update(group.id, { name: trimmed })
    onCancel()
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{t('groupRenameTitle')}</h3>
        <div className="field-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
          <label className="field-label" style={{ minWidth: 70 }}>
            {t('groupNameLabel')}
          </label>
          <input
            className="input"
            value={name}
            autoFocus
            maxLength={60}
            onChange={(e) => {
              setName(e.target.value)
              setErr('')
            }}
            placeholder={t('groupNamePlaceholder')}
          />
        </div>
        {err && <p className="gc-error">{err}</p>}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel}>
            {tr('cancel', 'common')}
          </button>
          <button type="button" className="btn-primary" onClick={() => void save()}>
            {t('groupRenameSave')}
          </button>
        </div>
      </div>
    </div>
  )
}
