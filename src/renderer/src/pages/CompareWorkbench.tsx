import { useLiveQuery } from 'dexie-react-hooks'
import { useParams, Link, useSearchParams, useLocation, useNavigate } from 'react-router-dom'
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { db, genId, recordVisit, touchPage, deleteIssuesCascade, softDeletePages, softDeleteGroups, permanentlyDeleteWalkPages, permanentlyDeleteWalkGroups, ensurePageGroups, CATEGORY_UNSET, Issue, IssueAttachment, Category, Severity, TargetImage, AnnotationShape, CompareGroup, PLATFORM_LABELS, aiAnnotationsToIssues, isRegion, type WalkthroughPage, type Project, type Folder, type Platform } from '../db'
import AnnotationCanvas, { NormalizedRect } from '../components/AnnotationCanvas'
import GroupWalkEngine, { PickElementIcon, type GroupWalkEngineHandle } from '../components/GroupWalkEngine'
import LinkInputModal from '../components/LinkInputModal'
import EditPageModal from '../components/EditPageModal'
import BindSpecModal from '../components/BindSpecModal'
import IssueEditorModal from '../components/IssueEditorModal'
import IssueDrawer from '../components/IssueDrawer'
import RegionNoteModal from '../components/RegionNoteModal'
import { confirmDialog } from '../components/ConfirmDialog'
import DevShotCapturer, { CAPTURE_GUARD_MS, type DevCaptureResult, type DevShotCapturerHandle } from '../components/DevShotCapturer'
import { fetchDesignShot, fetchFrameSize, resolveDevUrl, resolveDevViewport } from '../utils/groupCapture'
import { showToast } from '../components/Toast'
import { tr } from '../i18n'
import ReverifyModal from '../components/ReverifyModal'
import { PlatformBadge, PlatformIcon } from '../components/PlatformBadge'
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
  folderChain?: Folder[]
  /** 设计规范菜单开关：宿主持有（切组不重读 config），设置页「通用」切换后经事件同步 */
  specMenuOn: boolean
  /** 本面板是否为当前激活组（保活显隐切换沿）：激活瞬间需回放滚动位置（display:none 期间浏览器销毁布局框，滚动归零） */
  active: boolean
  onSwitchGroup: (groupId: string) => void
  /** 打开新建弹窗（双图 / Figma+开发链接二选一） */
  onOpenAddGroup: () => void
  /** 组标签右键菜单动作：作用于被右键的组（不一定是当前激活组） */
  onOpenRenameGroup: (group: CompareGroup) => void
  onOpenEditImages: (group: CompareGroup) => void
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
  /** 页面存在性哨兵：undefined=查询中 / 布尔=已确认（true=不存在）。「加载中」不能当「已删除」，
      否则从设置等页面返回本页首帧必误闪一次 pageGone 空态 */
  const pageMissing = useLiveQuery(async () => (await db.pages.get(pageId!)) === undefined, [pageId])
  /** 跨组稳定数据：项目 / 页面所在文件夹（横幅返回链接用）；切组只重挂面板，横幅数据不闪空。
      两者合成一次原子查询——分开查时项目先落库、文件夹后到，返回文案会先闪项目名再跳文件夹名。
      查询内先取页面再并行取项目/文件夹：若依赖外部 page?.folderId，首帧 page 未加载时
      查询会早产一次「只有项目名」的中间态，文案仍会闪一下 */
  const backCtx = useLiveQuery(async () => {
    const p = await db.pages.get(pageId!)
    const [project, allFolders] = await Promise.all([
      db.projects.get(projectId!),
      db.folders.where('projectId').equals(projectId!).toArray()
    ])
    /** 页面所属文件夹完整链（根级 → 直属父级）：横幅面包屑用；parentFolder 仍取直属父级（返回链接语义不变） */
    const folderChain: Folder[] = []
    if (p?.folderId) {
      const byId = new Map(allFolders.map((f) => [f.id, f]))
      let cur: Folder | undefined = byId.get(p.folderId)
      const seen = new Set<string>()
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        folderChain.unshift(cur)
        cur = cur.parentId ? byId.get(cur.parentId) : undefined
      }
    }
    return { project, parentFolder: folderChain[folderChain.length - 1], folderChain }
  }, [projectId, pageId])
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

  // 组图预取（宿主）：组清单就绪后把本页所有组的双图读进模块级缓存并预热解码。
  // 面板懒初始化直读缓存，任意组切换首帧即有完整画布，不闪「上传」空态
  useEffect(() => {
    for (const g of allGroups) {
      for (const p of [g.designImagePath, g.screenshotPath]) {
        if (!p || imageDataUrlCache.has(p)) continue
        void window.electronAPI.readImage(p).then((url) => {
          if (!url) return
          imageDataUrlCache.set(p, url)
          const img = new Image()
          img.src = url
          img.decode().catch(() => {})
        })
      }
    }
  }, [allGroups])

  // 切组先备图：目标组双图尚未进缓存（首次切到该组）时先读图 + 预热解码再切，
  // 新面板首帧即为完整画面；300ms 兜底超时不阻塞切换（读不到按无缓存路径挂载）
  const handleSwitchGroup = (id: string) => {
    const g = allGroups.find((x) => x.id === id)
    const paths = g ? ([g.designImagePath, g.screenshotPath].filter(Boolean) as string[]) : []
    const missing = paths.filter((p) => !imageDataUrlCache.get(p))
    if (!missing.length) {
      setActiveGroupId(id)
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      setActiveGroupId(id)
    }
    const fallback = window.setTimeout(finish, 300)
    void Promise.all(
      missing.map((p) =>
        window.electronAPI.readImage(p).then((url) => {
          if (!url) return
          imageDataUrlCache.set(p, url)
          const img = new Image()
          img.src = url
          img.decode().catch(() => {})
        })
      )
    ).then(() => {
      window.clearTimeout(fallback)
      finish()
    })
  }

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
  /** 新组默认名：对比组1、对比组2…（跳过本页已被占用的序号；manual/auto 组统一排号） */
  const nextGroupDefaultName = useMemo(() => {
    const used = new Set(allGroups.map((g) => g.name))
    let n = 1
    while (used.has(tr('groupDefaultName', 'compareWorkbench', { n }))) n += 1
    return tr('groupDefaultName', 'compareWorkbench', { n })
  }, [allGroups])
  /** 删除当前组：二次确认 → 默认软删进回收站（组内标注连带清除，可还原），可选「彻底删除」直接物理清除 → 切到剩余第一组 */
  const handleDeleteGroup = async (target?: CompareGroup) => {
    const g = target ?? activeGroup
    if (!g || !projectId) return
    const choice = await confirmDialog({
      title: tr('deleteGroup', 'compareWorkbench'),
      message: tr('groupDeleteConfirm', 'compareWorkbench', { name: g.name }),
      tone: 'danger',
      permanent: true
    })
    if (choice === 'cancel') return
    if (choice === 'permanent') await permanentlyDeleteWalkGroups([g.id], true)
    else await softDeleteGroups([g.id])
    showToast(tr(choice === 'permanent' ? 'deletedForever' : 'movedToTrash', 'common'), { tone: 'info' })
    // 回退到剩余首组；删除的是非激活组时不影响当前画板
    const rest = allGroups.filter((x) => x.id !== g.id)
    setActiveGroupId((cur) => (cur === g.id ? (rest[0]?.id ?? null) : cur))
  }

  // 组面板保活：最近访问的组常驻挂载（仅显隐切换），切组零重建 → 无闪白、滚动/撤销栈原位保留。
  // 上限 4 组：每组常驻一个隐藏采集 webview（about:blank 待命），超出后卸载最久未访问的组；
  // 卸载的组再次切到时按普通挂载路径走（首帧直读图片缓存，同样不闪空态）
  // 注意：hooks 必须在下方提前 return 之前无条件调用，否则首帧（数据未加载走提前 return）
  // 与次帧（数据就绪走完整渲染）hooks 数量不一致 → "Rendered more hooks" 崩溃白屏
  const keptGroupIdsRef = useRef<string[]>([])
  const keptGroupIds = useMemo(() => {
    if (!activeGroupId) return []
    const rest = keptGroupIdsRef.current.filter(
      (id) => id !== activeGroupId && allGroups.some((g) => g.id === id)
    )
    keptGroupIdsRef.current = [activeGroupId, ...rest].slice(0, 4)
    return keptGroupIdsRef.current
  }, [activeGroupId, allGroups])

  // 首帧加载中（从设置/导出等页面返回时 liveQuery 未就绪）：空壳占位，避免误闪
  // 「页面不存在或已删除」「暂无对比组」两个空态；数据就绪后直接渲染完整工作台
  if (pageMissing === undefined || groups === undefined) {
    return <div className="page compare-page" />
  }

  // 页面本体确认不存在（已被删除）且始终无组：给返回出口，避免空白页
  if (!allGroups.length && pageMissing) {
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
            existingNames={allGroups.map((g) => g.name)}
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
      {allGroups
        .filter((g) => keptGroupIds.includes(g.id))
        .map((g) => (
          <div
            key={g.id}
            style={{ display: g.id === activeGroupId ? 'contents' : 'none' }}
          >
            <WorkbenchPane
              active={g.id === activeGroupId}
              group={g}
              groups={allGroups}
              page={page}
              project={backCtx?.project}
              parentFolder={backCtx?.parentFolder}
              folderChain={backCtx?.folderChain}
              specMenuOn={specMenuOn}
              onSwitchGroup={handleSwitchGroup}
              onOpenAddGroup={() => setGroupCreateOpen(true)}
              onOpenRenameGroup={(g) => setRenameTarget(g)}
              onOpenEditImages={(g) => setImagesTarget(g)}
              onDeleteGroup={(g) => void handleDeleteGroup(g)}
            />
          </div>
        ))}
      {groupCreateOpen && pageId && (
        <CreateCompareGroupModal
          pageId={pageId}
          defaultName={nextGroupDefaultName}
          existingNames={allGroups.map((g) => g.name)}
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
    </>
  )
}

/** 横幅返回链接 + 面包屑/页名缓存（按页面 id）：数据查询落库前的首帧直接显示上次解析好的
    文案、目标、端类型、文件夹链与页名，消除「兜底文案 → 文件夹名」「... → 页名」的跳变
    （从导出报告/设置等页面返回再进同一页时零闪跳）；首次访问的页面无缓存，
    加载期横幅只显示返回箭头不显示文案 */
const backLinkCache = new Map<
  string,
  { label?: string; target: string; projectName?: string; platform?: Platform; folders?: Folder[]; pageName?: string }
>()

function WorkbenchPane({ group, groups, page, project, parentFolder, folderChain, specMenuOn, active, onSwitchGroup, onOpenAddGroup, onOpenRenameGroup, onOpenEditImages, onDeleteGroup }: WorkbenchPaneProps) {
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
  /** 横幅返回链接目标与文案（文件夹已删除时兜底回项目根）；解析成功后合并写入缓存供下次首帧直显 */
  const resolvedTarget = parentFolder ? `/project/${projectId}?f=${parentFolder.id}` : `/project/${projectId}`
  const resolvedLabel = parentFolder?.name ?? project?.name
  const cachedBack = pageId ? backLinkCache.get(pageId) : undefined
  useEffect(() => {
    if (!pageId) return
    const prev = backLinkCache.get(pageId)
    backLinkCache.set(pageId, {
      ...prev,
      target: resolvedTarget,
      ...(resolvedLabel ? { label: resolvedLabel } : null),
      ...(project?.name ? { projectName: project.name } : null),
      ...(page?.platform ? { platform: page.platform } : null),
      ...(folderChain ? { folders: folderChain } : null),
      ...(page?.pageName ? { pageName: page.pageName } : null)
    })
  }, [resolvedLabel, resolvedTarget, pageId, project, folderChain, page])
  const backTarget = resolvedLabel ? resolvedTarget : (cachedBack?.target ?? resolvedTarget)
  const backLabel = resolvedLabel ?? cachedBack?.label
  /** 面包屑端类型 / 文件夹链 / 页面名首帧兜底：查询未就绪时直显上次缓存，消除返回本页时的跳变 */
  const crumbPlatform = page?.platform ?? cachedBack?.platform
  const crumbFolders = folderChain ?? cachedBack?.folders ?? []
  const crumbPageName = page?.pageName ?? cachedBack?.pageName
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
    pickerSync: boolean
    /** 画布滚动位置（side-by-side 取设计稿容器，叠加模式取叠加容器）：切组回来恢复滚动 */
    scroll?: { left: number; top: number }
  }
  const wbViewKey = `wb-view:${projectId}/${pageId}/${group.id}`
  const savedWbView: Partial<WbViewState> = (() => {
    try {
      return JSON.parse(sessionStorage.getItem(wbViewKey) ?? '{}') as Partial<WbViewState>
    } catch {
      return {}
    }
  })()

  // 双图首帧直读模块级缓存（宿主已预取）：同步拿到 dataUrl，挂载首帧即渲染完整画布，
  // 不再先闪一帧「上传」空态；后续组记录变化仍走下方 effect 异步刷新
  const [designUrl, setDesignUrl] = useState(() =>
    group.designImagePath ? imageDataUrlCache.get(group.designImagePath) ?? '' : ''
  )
  const [shotUrl, setShotUrl] = useState(() =>
    group.screenshotPath ? imageDataUrlCache.get(group.screenshotPath) ?? '' : ''
  )
  const [mode, setMode] = useState<ViewMode>(() => savedWbView.mode ?? 'side-by-side')
  /** 页面内全屏标注：仅切换本页布局（隐藏横幅/工具栏 + body class 折叠侧边栏），不调用 Electron 系统全屏。
   *  状态按页面记入 sessionStorage：跳转「导出报告」后返回本页仍恢复全屏；退出全屏或点返回项目即清除。 */
  const [isAnnotateFullscreen, setIsAnnotateFullscreen] = useState<boolean>(() =>
    sessionStorage.getItem(`annotate-fullscreen:${projectId}/${pageId}`) === '1'
  )
  const [zoom, setZoom] = useState(() => savedWbView.zoom ?? 1)
  /** 缩放拖动快速调焦：记录按下起点与起始缩放，左右拖动 1px ≈ 1% */
  const zoomDragRef = useRef<{ startX: number; startZoom: number } | null>(null)
  /** 缩放统一边界（0.25x ~ 3x），步进按钮与拖动共用 */
  const clampZoom = (z: number) => Math.min(3, Math.max(0.25, z))
  /** 取色是否同步双图：开启时一次点击在设计稿与开发截图同一坐标各生成一条吸色标注 */
  const [pickerSync, setPickerSync] = useState(() => savedWbView.pickerSync ?? true)
  /** 吸色同步取样：正在悬停一侧的上报采样点（归一化 + 来源画布），对侧画布据此镜像放大镜 */
  const [pickerPixel, setPickerPixel] = useState<{ nx: number; ny: number; from: TargetImage } | null>(null)
  const [sliderPos, setSliderPos] = useState(() => savedWbView.sliderPos ?? 50)
  /** 滑块模式：是否显示分界线（沿用历史持久化值；显隐开关已从工具栏移除，分界线常显） */
  const [showDivider] = useState(() => savedWbView.showDivider ?? true)
  /** 当前标注工具，默认抓手（浏览/平移），选择标注工具后可直接绘制 */
  const [tool, setTool] = useState<ToolValue>('hand')
  /** 吸色工具 + 同步取样开启时才镜像放大镜；关闭（切工具/关同步）时清掉残留采样点 */
  const pickerSyncActive = pickerSync && tool === 'picker'
  useEffect(() => {
    if (!pickerSyncActive) setPickerPixel(null)
  }, [pickerSyncActive])
  // 画布滚动位置（切组回来恢复用）：滚动是高频事件，走 ref 暂存，随视图状态写回合并落盘
  const wbScrollRef = useRef<{ left: number; top: number }>(savedWbView.scroll ?? { left: 0, top: 0 })
  // 视图状态变化即时写回 sessionStorage（切组后再回来仍保留本组的缩放/模式等）
  useEffect(() => {
    sessionStorage.setItem(
      wbViewKey,
      JSON.stringify({ zoom, mode, sliderPos, showDivider, pickerSync, scroll: wbScrollRef.current })
    )
  }, [wbViewKey, zoom, mode, sliderPos, showDivider, pickerSync])

  // 挂载后恢复本组滚动位置：等画布图片解码完成（布局高度就位）再应用，最多等 600ms。
  // 仅挂载时执行一次——面板按组 key 重挂载，effect 作用域天然是单组生命周期
  useEffect(() => {
    let raf = 0
    const t0 = performance.now()
    const apply = () => {
      const panels = [designRef.current, shotRef.current, overlayPanelRef.current]
      const imgs = panels.flatMap((el) => (el ? Array.from(el.querySelectorAll('img')) : []))
      const ready = imgs.every((img) => img.complete)
      if (!ready && performance.now() - t0 < 600) {
        raf = requestAnimationFrame(apply)
        return
      }
      const { left, top } = wbScrollRef.current
      const targets = mode === 'side-by-side' ? [designRef.current, shotRef.current] : [overlayPanelRef.current]
      for (const el of targets) {
        if (!el) continue
        el.scrollLeft = left
        el.scrollTop = top
      }
    }
    raf = requestAnimationFrame(apply)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 保活激活回放：wrapper display:none 期间浏览器销毁布局框（滚动位置归零），
  // 挂载恢复 effect 只在挂载时执行一次（且挂载时若处于后台保活，那次恢复同样无效），
  // 故在「由隐藏变激活」的沿上按保存的视图状态重新应用滚动——切组回来画板原位不动
  const prevActiveRef = useRef(active)
  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!active || wasActive) return
    const { left, top } = wbScrollRef.current
    const targets = mode === 'side-by-side' ? [designRef.current, shotRef.current] : [overlayPanelRef.current]
    for (const el of targets) {
      if (!el) continue
      el.scrollLeft = left
      el.scrollTop = top
    }
  }, [active, mode])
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
  /** 元素拾取进行中：拾取按钮据此呈现开关态（拾取中再点一次取消） */
  const [pickingActive, setPickingActive] = useState(false)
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

  // 首组图片/链接变化时同步页面级字段（页面级 = 首组内容，与新建/编辑页口径一致）：
  // 网格封面、文件夹卡缩略、最近访问都读页面级 designImagePath/screenshotPath，只写组
  // （Figma 读取、本地重传、引擎采集成功）不同步会让封面停留在旧图或「暂无设计稿」。
  // 仅字段有实际变化时写入——无变化跳过，避免每次打开工作台刷新卡片「编辑于」时间
  useEffect(() => {
    if (!pageId) return
    let alive = true
    const designPath = group.designImagePath
    const shotPath = group.screenshotPath
    void (async () => {
      const [all, page] = await Promise.all([
        db.compareGroups.where('pageId').equals(pageId).toArray(),
        db.pages.get(pageId)
      ])
      if (!alive || !page) return
      const active = all.filter((g) => !g.deletedAt)
      if (!active.length) return
      const first = active.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b))
      if (first.id !== group.id) return
      const patch: Record<string, unknown> = {}
      if (designPath && page.designImagePath !== designPath) patch.designImagePath = designPath
      if (shotPath && page.screenshotPath !== shotPath) patch.screenshotPath = shotPath
      // 链接按 EditPageModal 口径：首组有值才覆盖页面级兜底，无值不清空
      if (group.figmaUrl && page.figmaUrl !== group.figmaUrl) patch.figmaUrl = group.figmaUrl
      if (group.devUrl && page.devUrl !== group.devUrl) patch.devUrl = group.devUrl
      if (Object.keys(patch).length) await db.pages.update(pageId, { ...patch, updatedAt: Date.now() })
    })().catch(() => {})
    return () => {
      alive = false
    }
  }, [group.designImagePath, group.screenshotPath, group.figmaUrl, group.devUrl, group.id, pageId])

  // ===== 重新上传本组设计稿 / 开发截图（更新组记录；旧图可能与页面默认组共享，不物理删除） =====
  const handleReupload = async (target: 'design' | 'screenshot') => {
    const result = await window.electronAPI.selectImage()
    if (!result || !pageId) return
    await db.compareGroups.update(
      group.id,
      target === 'design'
        ? { designImagePath: result.relativePath }
        : // 本地图替换开发截图：清空采集逻辑宽，测量回退按图物理像素
          { screenshotPath: result.relativePath, shotViewportWidth: undefined }
    )
  }

  // 设计稿重新上传弹窗：二选一（本地文件 / Figma 读取），error 展示在弹窗内
  const [reupDesignOpen, setReupDesignOpen] = useState(false)
  const [reupDesignBusy, setReupDesignBusy] = useState(false)
  const [reupDesignErr, setReupDesignErr] = useState('')
  // Figma 链接输入弹窗：叠于重传弹窗之上，链接按组独立（写入当前组，不再共用页面级链接）
  const [figmaLinkOpen, setFigmaLinkOpen] = useState(false)

  // 开发截图重新上传弹窗：二选一（本地文件 / 开发 URL 采集），error 展示在弹窗内
  const [reupShotOpen, setReupShotOpen] = useState(false)
  const [reupShotErr, setReupShotErr] = useState('')
  // 工作台内嵌开发 URL 采集：链接输入弹窗 + 采集互斥位/错误/视口/实时画面 key
  const [devLinkOpen, setDevLinkOpen] = useState(false)
  const [capBusy, setCapBusy] = useState<'dev' | null>(null)
  const [capErr, setCapErr] = useState('')
  const [devVp, setDevVp] = useState<{ width: number; height?: number }>({ width: 1440 })
  const [devCapUrl, setDevCapUrl] = useState('')
  const [devCapNonce, setDevCapNonce] = useState(0)
  const capturerRef = useRef<DevShotCapturerHandle | null>(null)

  /** 读取 Figma 设计稿：链接由弹窗输入（预填本组链接，缺省回填页面链接），确认后写入当前组并拉取画板截图落盘 */
  const handleFigmaReupload = async (figUrl: string) => {
    if (!pageId || reupDesignBusy || !figUrl) return
    setReupDesignBusy(true)
    setReupDesignErr('')
    armCapGuard()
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
      // 手动双图为组级数据：仅更新当前组的设计稿与本组 Figma 链接（组间独立），页面字段与旧图不动
      await db.compareGroups.update(group.id, { figmaUrl: figUrl, designImagePath: relPath })
      setReupDesignOpen(false)
    } catch (e) {
      setReupDesignErr(e instanceof Error ? e.message : String(e))
    } finally {
      disarmCapGuard()
      setReupDesignBusy(false)
    }
  }

  /** Figma 链接弹窗确认：收起输入框，携带链接进入读取流程（读取中状态/错误仍展示在重传弹窗内） */
  const confirmFigmaLink = (url: string): void => {
    setFigmaLinkOpen(false)
    void handleFigmaReupload(url)
  }

  // ===== 工作台内嵌开发 URL 采集（与修改图片弹窗采集同构）：保险丝 + 视口对齐 + 成功落盘写组 =====
  const capGuardRef = useRef<number | null>(null)
  const disarmCapGuard = (): void => {
    if (capGuardRef.current !== null) {
      window.clearTimeout(capGuardRef.current)
      capGuardRef.current = null
    }
  }
  // 采集保险丝：任何原因导致的挂起（如登录页拦截未触发回调）2 分钟后强制释放互斥位
  // （幂等覆盖两套互斥位：弹窗/开发采集用 capBusy，工作台 Figma 重传用 reupDesignBusy）
  const armCapGuard = (): void => {
    disarmCapGuard()
    capGuardRef.current = window.setTimeout(() => {
      capGuardRef.current = null
      setCapErr(t('capTimeout'))
      setCapBusy(null)
      setReupDesignErr(t('capTimeout'))
      setReupDesignBusy(false)
    }, CAPTURE_GUARD_MS)
  }
  useEffect(() => disarmCapGuard, [])

  /** 启动开发采集：视口对齐当前设计稿（无图回退 1440），挂载采集器实时画面 */
  const startDevCapture = (raw: string): void => {
    setCapBusy('dev')
    setCapErr('')
    armCapGuard()
    void (async () => {
      const vp = await resolveDevViewport({
        designDataUrl: designUrl || null,
        figmaUrl: ((group.figmaUrl ?? '') || (page?.figmaUrl ?? '')).trim() || null,
        cachedFrame: null
      })
      setDevVp(vp)
      setDevCapUrl(resolveDevUrl(raw) ?? raw)
      setDevCapNonce((n) => n + 1)
    })()
  }

  /** 链接弹窗确认：来源链接写入组记录（AI 识别可用）后立即采集 */
  const confirmDevLink = (url: string): void => {
    const norm = resolveDevUrl(url) ?? url
    setDevLinkOpen(false)
    void db.compareGroups.update(group.id, { devUrl: norm })
    startDevCapture(norm)
  }

  /** 采集成功：落盘写入组记录（liveQuery 自动刷新画布），实时画面随 shotUrl 有值收起 */
  const handleShotCaptured = (result: DevCaptureResult): void => {
    void (async () => {
      try {
        const rel = await window.electronAPI.saveDataUrl(result.dataUrl)
        // 开发截图按设备像素比落盘：记录采集逻辑宽（CSS px），画布测量与 AI 测量换算回逻辑尺寸
        await db.compareGroups.update(group.id, {
          screenshotPath: rel,
          shotViewportWidth: result.viewport.width
        })
        setCapErr('')
      } catch (e) {
        setCapErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapBusy(null)
      }
    })()
  }

  /** 采集失败：展示错误并保留实时画面（可重试/取消） */
  const handleShotFailed = (message: string): void => {
    disarmCapGuard()
    setCapErr(message)
    setCapBusy(null)
  }

  /** 重试：强制重挂载采集器重新采集 */
  const retryShot = (): void => {
    setCapErr('')
    setCapBusy('dev')
    armCapGuard()
    setDevCapNonce((n) => n + 1)
  }

  /** 放弃本次 URL 采集：清错误与实时画面，回到上传按钮 */
  const cancelShotCapture = (): void => {
    disarmCapGuard()
    setCapErr('')
    setCapBusy(null)
    setDevCapUrl('')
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
    // 双图恒同步滚动（并排模式）：一侧滚动另一侧跟随，不再提供开关
    if (mode !== 'side-by-side') return
    const from = source === 'design' ? designRef.current : shotRef.current
    const to = source === 'design' ? shotRef.current : designRef.current
    if (from && to) {
      to.scrollTop = from.scrollTop
      to.scrollLeft = from.scrollLeft
    }
    // 记录滚动位置供切组后恢复（写 ref，随视图状态 effect 落盘）
    if (from) wbScrollRef.current = { left: from.scrollLeft, top: from.scrollTop }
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
      // 两端各留 0.5% 余量：拖到贴边时手柄不会被画布裁掉，始终可以抓回来
      setSliderPos(Math.min(99.5, Math.max(0.5, pct)))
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
  /** 连续拾取桥接：打开编辑弹窗并等其关闭（保存/取消/删除都置空 editingIssue → resolve），
   *  引擎收到 resolve 后自动恢复拾取等待下一次点击。拾取标注恒为矩形框（非区域），只走 editingIssue */
  const editorCloseResolveRef = useRef<(() => void) | null>(null)
  const openIssueEditorWait = useCallback(
    (issue: Issue) =>
      new Promise<void>((resolve) => {
        editorCloseResolveRef.current = resolve
        openIssueEditor(issue)
      }),
    []
  )
  useEffect(() => {
    if (editingIssue || !editorCloseResolveRef.current) return
    const resolve = editorCloseResolveRef.current
    editorCloseResolveRef.current = null
    resolve()
  }, [editingIssue])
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
      const rows = await aiAnnotationsToIssues(pageId, res.issues ?? [], designUrl, shotUrl, {
        shotLogicalWidth: group.shotViewportWidth
      })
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

  // ===== 多组 AI 识别：弹窗勾选多个对比组（或非当前组）时，串行逐组全图识别 =====
  // 每组独立注册后台任务（stamp 各自组）与候选覆盖，读取各组已落库双图发起请求；缺双图的组跳过并汇总提示
  const runAIAnnotateGroups = async (groupIds: string[], skillIds: string[] = []) => {
    if (!pageId || !aiModel) return
    // 多选技能说明作为走查指引注入请求（与单组识别同源组装）；规范 Token 摘要整页相同，循环外取一次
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
    let done = 0
    let skipped = 0
    for (const gid of groupIds) {
      const g = groups.find((x) => x.id === gid)
      const designPath = g?.designImagePath
      const shotPath = g?.screenshotPath
      if (!g || !designPath || !shotPath) {
        skipped++
        continue
      }
      const taskId = useAiTasksStore.getState().start(pageId!, projectId!, page?.pageName ?? '', g.id)
      try {
        const [designDataUrl, shotDataUrl] = await Promise.all([
          window.electronAPI.readImage(designPath),
          window.electronAPI.readImage(shotPath)
        ])
        if (!designDataUrl || !shotDataUrl) {
          useAiTasksStore.getState().finish(taskId, false, t('aiGroupsReadFail'))
          skipped++
          continue
        }
        const res = await window.electronAPI.aiAnnotate({
          modelId: aiModel.id,
          pageName: page?.pageName ?? '',
          platformLabel: page ? PLATFORM_LABELS[page.platform] : '',
          designDataUrl,
          shotDataUrl,
          skillGuides: skillGuides.length ? skillGuides : undefined,
          walkOptions: { specSummary }
        })
        // 任务被用户中断：丢弃结果并停止后续组
        if (useAiTasksStore.getState().tasks.find((tk) => tk.id === taskId)?.status === 'interrupted') {
          useAiTasksStore.getState().clear(taskId)
          return
        }
        if (!res.ok) {
          useAiTasksStore.getState().finish(taskId, false, res.message)
          skipped++
          continue
        }
        // 覆盖该组旧候选（仅删除未采纳的），识别结果归属该组
        const olds = (issues ?? []).filter(
          (i) => i.isAISuggested && !i.aiConfirmed && i.source !== 'targeted' && (i.groupId ?? '') === g.id
        )
        if (olds.length) await db.issues.bulkDelete(olds.map((i) => i.id))
        const rows = await aiAnnotationsToIssues(pageId, res.issues ?? [], designDataUrl, shotDataUrl, {
          shotLogicalWidth: g.shotViewportWidth
        })
        if (rows.length) await db.issues.bulkAdd(rows.map((r) => ({ ...r, groupId: g.id })))
        if (rows.length) void touchPage(pageId)
        useAiTasksStore
          .getState()
          .finish(taskId, true, rows.length ? t('aiDoneWithCount', { n: rows.length }) : t('aiDoneNoDiff'))
        done++
      } catch (err) {
        useAiTasksStore.getState().finish(taskId, false, err instanceof Error ? err.message : String(err))
        skipped++
      }
    }
    setAiMsg({
      ok: true,
      text: t('aiGroupsDone', { n: done }) + (skipped ? t('aiGroupsDoneSkip', { n: skipped }) : '')
    })
    if (done) setDrawerOpen(true)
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
            regionId: region.id,
            shotLogicalWidth: group.shotViewportWidth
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
          {/* 面包屑：项目名 / 端类型 / 各级文件夹（首颗带返回箭头回项目根，端类型与文件夹层级可点击直达项目详情对应视图；当前页名由下方标题展示，不入面包屑） */}
          <div className="hero-crumb">
            <Link to={`/project/${projectId}`} className="back-link hero-crumb-pill has-icon" draggable={false}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M15 18l-6-6 6-6" />
              </svg>
              <span className="crumb-pill-text">{project?.name || cachedBack?.projectName || backLabel}</span>
            </Link>
            {crumbPlatform && (
              <Link to={`/project/${projectId}?p=${crumbPlatform}`} className="back-link hero-crumb-pill" draggable={false}>
                <span className={`crumb-plat-ico platform-${crumbPlatform}`}>
                  <PlatformIcon platform={crumbPlatform} size={12} />
                </span>
                <span className="crumb-pill-text">{PLATFORM_LABELS[crumbPlatform]}</span>
              </Link>
            )}
            {crumbFolders.map((f) => (
              <Link key={f.id} to={`/project/${projectId}?f=${f.id}`} className="back-link hero-crumb-pill" draggable={false}>
                <span className="crumb-pill-text">{f.name}</span>
              </Link>
            ))}
          </div>
          <h1 className="rv2-title detail-title">
            <span className="detail-title-text">{crumbPageName ?? '...'}</span>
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
          {/* 组标签 + 新增对比组：同一行置于端标签 / Figma 设计稿标签下方；
              标签仅 2 组及以上显示（单组时页名即组名），重命名/修改图片/删除收进标签右键菜单 */}
          <div className="detail-meta-sub">
            {groups.length > 1 && (
              <div className="group-bar-tabs">
                {groups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={`group-tab${g.id === group.id ? ' active' : ''}`}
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
              </div>
            )}
            {/* 拾取模式的 webview 活动层是原生合成，永远压过 DOM 弹窗：开组管理弹窗前先退出拾取 */}
            <button type="button" className="group-add" title={t('addGroupTip')} onClick={() => { engineRef.current?.exitPickMode(); onOpenAddGroup() }}>
              <PlusIcon />
              {t('addGroup')}
            </button>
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

      {/* 对比组切换标签已并入顶部横幅（「新增对比组」左侧同一行）：切组不改路由，
          标注、AI 结果、视图状态均按组隔离 */}

      {/* 组标签右键菜单：重命名 / 修改图片（统一入口：选图 + Figma 链接采集 + 开发 URL 采集）/ 删除本组 */}
      {groupMenu && (
        <div className="ctx-menu" style={{ left: groupMenu.x, top: groupMenu.y }}>
          <button
            type="button"
            className="ctx-menu-item"
            onClick={() => {
              engineRef.current?.exitPickMode()
              onOpenRenameGroup(groupMenu.group)
              setGroupMenu(null)
            }}
          >
            {t('ctxMenuRename')}
          </button>
          {/* 修改图片：统一弹窗（同新增对比组），任何组均可进入 */}
          <button
            type="button"
            className="ctx-menu-item"
            onClick={() => {
              engineRef.current?.exitPickMode()
              onOpenEditImages(groupMenu.group)
              setGroupMenu(null)
            }}
          >
            {t('ctxMenuEditImages')}
          </button>
          <button
            type="button"
            className="ctx-menu-item danger"
            onClick={() => {
              engineRef.current?.exitPickMode()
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

      {/* 聚焦查看：画布直接定位高亮标注，顶部不再显示聚焦提示条 */}

      <div className="workbench-header">
        {/* 走查消息槽：采集/登录/完成等通知由 GroupWalkEngine 经 Portal 渲染到此处；
            置于工具行之外、头部行最左侧展示（常驻占位，无消息时不可见） */}
        <div id="walk-msg-slot" className="walk-msg-slot" />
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
              {/* AI 识别进行中提示：工具行最左侧（视图模式按钮之前） */}
              {aiRunningCount > 0 && (
                <span className="walk-running-hint">{t('aiTaskRunning', { ns: 'autoWalkPanel' })}</span>
              )}
              {/* 滑块模式：分割线直接在画布上拖动调整，顶部不再放滑杆/显隐开关 */}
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
              {/* 缩放步进器：置于 Segmented 与全屏按钮之间；数值区支持按住左右拖动快速缩放，高度与 Segmented 严格等高（34px） */}
              <div
                className="zoom-stepper"
                onPointerDown={(e) => {
                  // +/- 按钮保留点击步进；其余区域（数值）按下即进入拖动调焦
                  if ((e.target as HTMLElement).closest('.zoom-step-btn')) return
                  zoomDragRef.current = { startX: e.clientX, startZoom: zoom }
                  e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerMove={(e) => {
                  const d = zoomDragRef.current
                  if (!d) return
                  setZoom(clampZoom(d.startZoom + (e.clientX - d.startX) / 100))
                }}
                onPointerUp={() => {
                  if (!zoomDragRef.current) return
                  zoomDragRef.current = null
                  // 松手对齐 1%，避免残留小数与持久化值膨胀
                  setZoom((z) => Math.round(z * 100) / 100)
                }}
                onPointerCancel={() => {
                  zoomDragRef.current = null
                }}
              >
                <button
                  type="button"
                  className="zoom-step-btn"
                  aria-label={t('zoomOut')}
                  title={t('zoomOut')}
                  disabled={zoom <= 0.25}
                  onClick={() => setZoom((z) => clampZoom(Math.round((z - 0.1) * 100) / 100))}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
                    <path d="M5 12h14" />
                  </svg>
                </button>
                <span className="zoom-step-val" title={t('zoomDragHint')}>{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="zoom-step-btn"
                  aria-label={t('zoomIn')}
                  title={t('zoomIn')}
                  disabled={zoom >= 3}
                  onClick={() => setZoom((z) => clampZoom(Math.round((z + 0.1) * 100) / 100))}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
                    <path d="M12 5v14" />
                    <path d="M5 12h14" />
                  </svg>
                </button>
              </div>
          </>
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
              onScroll={(e) => {
                wbScrollRef.current = { left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop }
              }}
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
                    // 开发截图按设备像素比落盘：传采集逻辑宽把测量换算回 CSS px（手动上传图无此值按图物理像素）
                    logicalWidth={group.shotViewportWidth}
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
                        className={`panel-hist-btn ${pickingActive ? 'active' : ''}`}
                        onClick={() => {
                          // 开关式拾取：未拾取 → 开始；拾取中 → 取消（等同页内 ESC）
                          if (pickingActive) engineRef.current?.cancelPickElement()
                          else engineRef.current?.startPickElement()
                        }}
                        title={t('walkPickElement', { ns: 'autoWalkPanel' })}
                        aria-label={t('walkPickElement', { ns: 'autoWalkPanel' })}
                        aria-pressed={pickingActive}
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
                    onClick={() => {
                      // 统一弹二选一菜单（上传本地图 / URL 采集）：URL 组选采集时预填上次链接，可改后重采
                      // 拾取激活时先退出：网页视图 overlay 收起，避免残留层与弹窗叠加
                      engineRef.current?.exitPickMode()
                      setReupShotErr('')
                      setReupShotOpen(true)
                    }}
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
                {devCapUrl && (capBusy === 'dev' || !!capErr) ? (
                  <div className="canvas-empty">
                    <div className="cw-cap-wrap">
                      <div className="cw-capture-live">
                        <DevShotCapturer
                          key={devCapNonce}
                          ref={capturerRef}
                          devUrl={devCapUrl}
                          viewportWidth={devVp.width}
                          designHeight={devVp.height}
                          onCaptured={handleShotCaptured}
                          onFail={handleShotFailed}
                        />
                      </div>
                      {capBusy === null && (
                        <p className="cw-cap-foot">
                          {capErr && <span className="cw-cap-err">{capErr}</span>}
                          {capErr && (
                            <button type="button" className="btn-bare gc-dev-retry" onClick={retryShot}>
                              {t('capRetry')}
                            </button>
                          )}
                          <button type="button" className="btn-bare cw-cap-cancel" onClick={cancelShotCapture}>
                            {t('capCancel')}
                          </button>
                        </p>
                      )}
                    </div>
                  </div>
                ) : shotUrl ? (
                  <div style={{ width: `${zoom * 100}%` }}>
                    <AnnotationCanvas
                      dataUrl={shotUrl}
                      alt="开发截图"
                      // 开发截图按设备像素比落盘：传采集逻辑宽把测量换算回 CSS px（手动上传图无此值按图物理像素）
                      logicalWidth={group.shotViewportWidth}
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
                ) : (
                  <div className="canvas-empty">
                    <button
                      type="button"
                      className="canvas-upload-btn"
                      onClick={() => {
                        // 统一弹二选一菜单（上传本地图 / URL 采集）：URL 组选采集时预填上次链接，可改后重采
                        // 拾取激活时先退出：网页视图 overlay 收起，避免残留层与弹窗叠加
                        engineRef.current?.exitPickMode()
                        setReupShotErr('')
                        setReupShotOpen(true)
                      }}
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
            zoom={zoom}
            onPickingChange={setPickingActive}
            onEditIssue={setEditingIssue}
            onEditIssueWait={openIssueEditorWait}
            autoStart={walkAutoStart}
          />
        )}
      </div>

      <div className="anno-toolbar-wrap">
          <div className="anno-toolbar">
            {TOOLS.map((ti) => (
              <button
                key={ti.value}
                type="button"
                className={`anno-tool ${tool === ti.value ? 'active' : ''}`}
                onClick={() => setTool(ti.value)}
              >
                <ToolIcon name={ti.value} />
                {ti.label}
                {/* 吸色激活时内嵌「同步取样」开关：点主体选工具，点开关切同步，不再独立占位 */}
                {ti.value === 'picker' && tool === 'picker' && (
                  <span
                    className={`picker-sync${pickerSync ? ' on' : ''}`}
                    role="switch"
                    aria-checked={pickerSync}
                    title={t('pickerSyncHint')}
                    onClick={(e) => {
                      e.stopPropagation()
                      setPickerSync((v) => !v)
                    }}
                  >
                    {t('pickerSync')}
                    <span className="ps-track" aria-hidden>
                      <span className="ps-knob" />
                    </span>
                  </span>
                )}
              </button>
            ))}
          </div>
          <p className="anno-toolbar-hint">
            {tool === 'picker'
              ? t(pickerSync ? 'toolPickerHintSync' : 'toolPickerHint')
              : TOOLS.find((ti) => ti.value === tool)?.hint}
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
          no={issueNos.get(editingIssue.id)}
          onSave={handleUpdate}
          onDelete={handleDelete}
          onCancel={() => {
            // 拾取桥接期间（openIssueEditorWait 等待关闭中）取消 = 丢弃刚落的临时标注：
            // 拾取流程先落库再弹窗补充说明，取消应整体撤销，否则元素上残留标注框；
            // 常规编辑（非桥接）取消仅关闭弹窗。删除完成后再置空（引擎在弹窗关闭后复查
            // 存在性校正 saved 计数，需保证删除已生效）
            if (editorCloseResolveRef.current && editingIssue) {
              void db.issues.delete(editingIssue.id).then(() => setEditingIssue(null))
              return
            }
            setEditingIssue(null)
          }}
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
            const choice = await confirmDialog({
              message: tr('deletePageConfirm', 'pageGrid', { name: page.pageName }),
              tone: 'danger',
              permanent: true
            })
            if (choice === 'cancel') return
            if (choice === 'permanent') await permanentlyDeleteWalkPages([page.id], true)
            else await softDeletePages([page.id])
            setEditPageOpen(false)
            navigate(backTarget)
            showToast(tr(choice === 'permanent' ? 'deletedForever' : 'movedToTrash', 'common'), { tone: 'info' })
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
                onClick={() => setFigmaLinkOpen(true)}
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

      {/* 开发截图重新上传弹窗：二选一（本地文件 / 开发 URL 采集），与设计稿弹窗同构 */}
      {reupShotOpen && (
        <div className="modal-mask" onClick={() => setReupShotOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('reupShotTitle')}</h3>
            <div className="reup-opts">
              <button
                type="button"
                className="reup-opt"
                onClick={() => {
                  setReupShotOpen(false)
                  void handleReupload('screenshot')
                }}
              >
                <span className="reup-opt-name">{t('reupShotLocal')}</span>
                <span className="reup-opt-hint">{t('reupShotLocalHint')}</span>
              </button>
              <button
                type="button"
                className="reup-opt"
                onClick={() => {
                  setReupShotOpen(false)
                  // 始终弹 URL 输入弹窗：回填上次使用的开发 URL，可修改后重新采集
                  setDevLinkOpen(true)
                }}
              >
                <span className="reup-opt-name">{t('reupShotUrl')}</span>
                <span className="reup-opt-hint">{t('reupShotUrlHint')}</span>
              </button>
            </div>
            {reupShotErr && <p className="reup-err">{reupShotErr}</p>}
          </div>
        </div>
      )}

      {/* Figma 链接输入弹窗（重新上传设计稿的 Figma 入口触发）：链接按组独立，叠于重传弹窗之上 */}
      {figmaLinkOpen && (
        <LinkInputModal
          title={t('linkFigmaTitle')}
          desc={t('linkFigmaDesc')}
          placeholder={t('linkFigmaPlaceholder')}
          scheme="https"
          initialValue={(group.figmaUrl ?? page?.figmaUrl ?? '').trim()}
          confirmText={t('linkConfirm')}
          cancelText={t('cancel', { ns: 'common' })}
          onConfirm={confirmFigmaLink}
          onCancel={() => setFigmaLinkOpen(false)}
        />
      )}

      {/* 开发 URL 链接输入弹窗（工作台空槽/重新上传入口触发） */}
      {devLinkOpen && (
        <LinkInputModal
          title={t('linkDevTitle')}
          desc={t('linkDevDesc')}
          placeholder={t('linkDevPlaceholder')}
          scheme="http"
          initialValue={(group.devUrl ?? '').trim()}
          confirmText={t('linkConfirm')}
          cancelText={t('cancel', { ns: 'common' })}
          onConfirm={confirmDevLink}
          onCancel={() => setDevLinkOpen(false)}
        />
      )}

      {skillPickOpen && (
        <SkillPickModal
          skills={skills}
          initial={pickedSkillIds}
          regions={regions.map((r) => ({ id: r.id }))}
          targetedAvailable
          groups={groups.map((g) => ({ id: g.id, name: g.name }))}
          currentGroupId={group.id}
          onCancel={() => setSkillPickOpen(false)}
          onConfirm={(ids, targeted, groupIds) => {
            setPickedSkillIds(ids)
            setSkillPickOpen(false)
            // 勾选定点模式：按画板上框选的全部 AI 定点区走查（仅当前组）；否则按勾选的组识别——
            // 单当前组走原有全图识别，多组/他组走串行逐组识别（两套逻辑互不影响）
            if (targeted) void runRegionAnalysis(regions.map((r) => r.id), ids)
            else if (groupIds.length === 1 && groupIds[0] === group.id) void runAIAnnotate(ids)
            else void runAIAnnotateGroups(groupIds, ids)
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

/** AI 识别弹窗：第一部分选择 AI 走查的页面（多组对比时可勾选要对哪些组识别，单组不显示）；
 *  第二部分选择走查技能：SkillHub 技能多选，确认后作为走查指引注入；
 *  可勾选「根据手动标注区域进行对比走查」进入定点分析模式：只校验画板上框选的全部区域，不做全图识别（无需自选区域） */
function SkillPickModal({
  skills,
  initial,
  regions,
  targetedAvailable,
  groups,
  currentGroupId,
  onConfirm,
  onCancel
}: {
  skills: SkillItemLite[]
  initial: string[]
  /** 画布上已框选的 AI 定点区（空数组 = 尚未框选：定点选项置灰并提示先框选）；勾选定点模式即分析全部区域 */
  regions: { id: string }[]
  /** 是否展示定点分析入口：仅画布视图（区域框只在手动双图上创建） */
  targetedAvailable: boolean
  /** 页面全部对比组：多于 1 组时顶部显示「选择 AI 走查的页面」勾选区（单组不显示） */
  groups: { id: string; name: string }[]
  /** 默认勾选的当前组 */
  currentGroupId: string
  onConfirm: (ids: string[], targeted: boolean, groupIds: string[]) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('compareWorkbench')
  const [picked, setPicked] = useState<string[]>(initial)
  /** 定点分析模式：勾选后只校验画板上框选的全部 AI 定点区，不做全图识别 */
  const [targeted, setTargeted] = useState(false)
  /** 选中的走查组（默认当前组；仅多组时显示勾选区，定点模式固定分析当前组不受此影响） */
  const [pickedGroups, setPickedGroups] = useState<string[]>([currentGroupId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const toggle = (id: string): void =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const toggleGroup = (id: string): void =>
    setPickedGroups((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const confirm = () => {
    if (targeted && !regions.length) return
    if (!targeted && !pickedGroups.length) return
    onConfirm(picked, targeted, pickedGroups)
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{t('skillPickTitle')}</h3>
        <p className="settings-desc">{t('skillPickDesc')}</p>
        {/* 第一部分：选择 AI 走查的页面（对比组）。单组对比时不显示；多组时可勾选要对哪些组识别（默认当前组） */}
        {groups.length > 1 && (
          <>
            <div className="skill-pick-section">
              <span>{t('aiPickGroupsTitle')}</span>
            </div>
            {/* 横向流式 chips：多组时只占 1~2 行，避免纵向撑高弹窗 */}
            <div className="ai-group-chips">
              {groups.map((g) => {
                const active = pickedGroups.includes(g.id)
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`ai-group-chip ${active ? 'active' : ''}`}
                    onClick={() => toggleGroup(g.id)}
                  >
                    <span className="ai-group-chip-check">{active ? '✓' : ''}</span>
                    {g.name}
                  </button>
                )
              })}
            </div>
            {targeted && <p className="settings-desc walk-opt-hint">{t('aiPickGroupsTargetedHint')}</p>}
          </>
        )}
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
            disabled={(targeted && !regions.length) || (!targeted && !pickedGroups.length)}
            onClick={confirm}
          >
            {targeted
              ? t('startTargeted', { n: regions.length })
              : pickedGroups.length > 1
                ? t('startGroups', { n: pickedGroups.length })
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
  const [screenshot, setScreenshot] = useState<{ relativePath: string; dataUrl?: string; viewportWidth?: number } | null>(
    null
  )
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

/** ===== 对比组弹窗共用：单个图片槽位（与新建页上传框同构 .upload-box：标题 + 选择/采集按钮横排 + 粘贴提示 + 已传预览） ===== */
function GroupImageCell({
  slots,
  target,
  label,
  capture,
  live
}: {
  slots: ReturnType<typeof useImageSlots>
  target: 'design' | 'screenshot'
  label: string
  /** 槽位采集入口（可选）：如「Figma 自动采集 / 开发 URL 采集」，点击弹链接输入弹窗确认后采集；
   *  locked=前置条件未满足（视觉弱化但可点击，由 onClick 给提示） */
  capture?: { label: string; busy?: boolean; locked?: boolean; title?: string; onClick: () => void }
  /** 槽位实时采集画面（可选）：开发 URL 采集进行中嵌入本框内显示（采到图后随空槽位收起） */
  live?: ReactNode
}) {
  const { t } = useTranslation('compareWorkbench')
  const img = target === 'design' ? slots.design : slots.screenshot
  const capBtn = capture && (
    <button
      type="button"
      className={`btn-secondary${capture.locked ? ' is-locked' : ''}`}
      disabled={capture.busy}
      title={capture.title}
      onClick={capture.onClick}
    >
      {capture.label}
    </button>
  )
  return (
    <div
      className={`upload-box${slots.dragTarget === target ? ' dragover' : ''}`}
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
      <p className="field-label">{label}</p>
      <div className="upload-actions">
        <button type="button" className="btn-primary" onClick={() => void slots.pickImage(target)}>
          {t('groupChooseImage')}
        </button>
        {capBtn}
      </div>
      <span className="upload-hint">{t('groupUploadHint')}</span>
      {/* 开发 URL 采集进行中：实时画面嵌入本框内（替代整行外置预览） */}
      {live && <div className="gc-live">{live}</div>}
      {img && (
        <div className="image-preview">
          <img src={img.dataUrl} alt={label} draggable={false} />
          <span className="ok-label">{t('groupUploaded')}</span>
          {/* 右上角移除：清空该上传位恢复空态 */}
          <button
            type="button"
            className="preview-del"
            title={t('groupRemoveImage')}
            aria-label={t('groupRemoveImage')}
            onClick={() => slots.removeImage(target)}
          >
            ×
          </button>
        </div>
      )}
    </div>
  )
}

/** ===== 新增对比组弹窗：组名 + 双图槽位（选择图片或链接采集），与新建页组卡片交互一致 ===== */
function CreateCompareGroupModal({
  pageId,
  defaultName,
  existingNames,
  onCreated,
  onCancel
}: {
  pageId: string
  defaultName: string
  /** 本页已有组名集合：创建时组名互斥校验 */
  existingNames: string[]
  onCreated: (groupId: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('compareWorkbench')
  const slots = useImageSlots()
  const [name, setName] = useState(defaultName)
  const [creating, setCreating] = useState(false)
  /** 组名校验错误：红边框高亮输入框 + 内联提示（随输入即时消除）；shaking 控制一次性抖动 */
  const [nameErr, setNameErr] = useState('')
  const [shaking, setShaking] = useState(false)
  /** 已确认的采集来源链接（创建时随组落库，供画布重新采集与自动走查） */
  const [figmaUrl, setFigmaUrl] = useState('')
  const [devUrl, setDevUrl] = useState('')
  /** 链接输入弹窗目标：figma=设计稿 / dev=开发截图 */
  const [linkModal, setLinkModal] = useState<'figma' | 'dev' | null>(null)
  /** 进行中的采集目标（按钮回显「采集中…」，双采集互斥） */
  const [capBusy, setCapBusy] = useState<'figma' | 'dev' | null>(null)
  const [capErr, setCapErr] = useState('')
  /** Figma 画板尺寸：设计稿采集时记录，开发采集对齐视口宽与整页基准高 */
  const frameSizeRef = useRef<{ width: number; height: number } | null>(null)
  /** 开发页采集器挂载 URL + 重挂载计数（同链接重采经 key 强制重新采集） */
  const [devCapUrl, setDevCapUrl] = useState('')
  const [devCapNonce, setDevCapNonce] = useState(0)
  const [devVp, setDevVp] = useState<{ width: number; height?: number }>({ width: 1440 })
  const capturerRef = useRef<DevShotCapturerHandle | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 链接弹窗打开 / 创建或采集中禁用 ESC：避免误触中断输入或采集
      if (linkModal || creating || capBusy) return
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, linkModal, creating, capBusy])

  /** Figma 自动采集：预读画板尺寸（校验链接 + 记录视口基准）→ 拉图落盘 → 回填设计稿槽位 */
  const captureDesign = (url: string): void => {
    if (capBusy) return
    setCapBusy('figma')
    setCapErr('')
    armCapGuard()
    void (async () => {
      try {
        const size = await fetchFrameSize(url)
        if (size?.width) frameSizeRef.current = { width: size.width, height: size.height ?? 0 }
        const dataUrl = await fetchDesignShot(url)
        const rel = await window.electronAPI.saveDataUrl(dataUrl)
        slots.setDesign({ relativePath: rel, dataUrl })
        slots.setErr('')
      } catch (e) {
        setCapErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapBusy(null)
      }
    })()
  }

  /** 链接弹窗确认（Figma）：记录来源链接并立即采集 */
  const confirmFigmaLink = (url: string): void => {
    setLinkModal(null)
    setFigmaUrl(url)
    captureDesign(url)
  }

  /** 链接弹窗确认（开发页）：记录来源链接，视口对齐画板尺寸（缺省轻量读 Figma / 1440）后挂载采集器 */
  const confirmDevLink = (url: string): void => {
    setLinkModal(null)
    setDevUrl(url)
    startDevCapture(url)
  }

  /** 启动开发采集：占用采集互斥位后按设计稿槽位图片实际尺寸还原视口（@2x 稿除以画板
      逻辑宽换算；读不到回退画板尺寸 → 1440），挂载采集器 */
  const capGuardRef = useRef<number | null>(null)
  const disarmCapGuard = (): void => {
    if (capGuardRef.current !== null) {
      window.clearTimeout(capGuardRef.current)
      capGuardRef.current = null
    }
  }
  // 采集保险丝：任何原因导致的挂起（如登录页拦截未触发回调）2 分钟后强制释放互斥位，避免保存永久禁用
  const armCapGuard = (): void => {
    disarmCapGuard()
    capGuardRef.current = window.setTimeout(() => {
      capGuardRef.current = null
      setCapErr(t('capTimeout'))
      setCapBusy(null)
    }, CAPTURE_GUARD_MS)
  }
  useEffect(() => disarmCapGuard, [])
  const startDevCapture = (raw: string): void => {
    setCapBusy('dev')
    setCapErr('')
    armCapGuard()
    void (async () => {
      const vp = await resolveDevViewport({
        designDataUrl: slots.design?.dataUrl ?? null,
        figmaUrl: figmaUrl.trim() || null,
        cachedFrame: frameSizeRef.current
      })
      setDevVp(vp)
      setDevCapUrl(resolveDevUrl(raw) ?? raw)
      setDevCapNonce((n) => n + 1)
    })()
  }

  /** 重新采集：总是弹链接输入框（预填上次链接），可改 URL 后重采 */
  const redoDevCapture = (): void => {
    if (capBusy) return
    if (!slots.design) {
      showToast(t('capNeedDesignFirst'))
      return
    }
    setLinkModal('dev')
  }

  /** 开发页采集成功：落盘并回填开发截图槽位（采集器随后随槽位有图而收起） */
  const handleShotCaptured = (result: DevCaptureResult): void => {
    void (async () => {
      try {
        const rel = await window.electronAPI.saveDataUrl(result.dataUrl)
        // 槽位记录采集逻辑宽（CSS px），保存时随组落库供测量换算回逻辑尺寸
        slots.setScreenshot({ relativePath: rel, dataUrl: result.dataUrl, viewportWidth: result.viewport.width })
        slots.setErr('')
        setCapErr('')
      } catch (e) {
        setCapErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapBusy(null)
      }
    })()
  }

  /** 开发页采集失败：展示错误并保留采集器（可重试） */
  const handleShotFailed = (message: string): void => {
    disarmCapGuard()
    setCapErr(message)
    setCapBusy(null)
  }

  /** 开发页重试：强制重挂载采集器重新采集（保持采集互斥占用，完成/失败后释放） */
  const retryShot = (): void => {
    setCapErr('')
    setCapBusy('dev')
    armCapGuard()
    setDevCapNonce((n) => n + 1)
  }

  /** 创建：双图槽位必填（上传或采集落盘均可）；来源链接有则随组落库（供画布重新采集与自动走查） */
  const create = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setNameErr(t('groupNeedName'))
      setShaking(true)
      return
    }
    // 组名与本页其他组互斥：重复时红框高亮输入框并停留弹窗
    if (existingNames.includes(trimmed)) {
      setNameErr(t('groupCreateDuplicate'))
      setShaking(true)
      return
    }
    if (!slots.design || !slots.screenshot) {
      slots.setErr(t('groupNeedImages'))
      return
    }
    setCreating(true)
    try {
      const id = genId()
      const fig = figmaUrl.trim()
      const dev = devUrl.trim()
      await db.compareGroups.add({
        id,
        pageId,
        name: trimmed,
        designImagePath: slots.design.relativePath,
        screenshotPath: slots.screenshot.relativePath,
        // 开发页采集的截图记录逻辑宽（本地上传无此值 → 测量按图物理像素）
        ...(slots.screenshot.viewportWidth ? { shotViewportWidth: slots.screenshot.viewportWidth } : {}),
        ...(fig ? { figmaUrl: fig } : {}),
        ...(dev ? { devUrl: resolveDevUrl(dev) ?? dev } : {}),
        createdAt: Date.now()
      })
      showToast(t('groupCreatedToast', { name: trimmed }), { tone: 'success' })
      onCreated(id)
    } catch (e) {
      slots.setErr(String(e))
      setCreating(false)
    }
  }

  return (
    <div className="modal-mask" onClick={() => !linkModal && !creating && !capBusy && onCancel()}>
      <div className="modal group-slots-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t('groupCreateTitle')}</h3>
        <p className="settings-desc">{t('groupCreateUnifiedDesc')}</p>
        <div className="field-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 12 }}>
          <label className="field-label" style={{ minWidth: 70, marginTop: 8 }}>
            {t('groupNameLabel')}
          </label>
          <div className="gc-name-field">
            <input
              className={`input${nameErr ? ' is-invalid' : ''}${shaking ? ' is-shaking' : ''}`}
              value={name}
              autoFocus
              maxLength={60}
              onChange={(e) => {
                const v = e.target.value
                setName(v)
                // 实时查重名：与已有组重复立即红框提示（抖动仅提交时触发）
                const trimmed = v.trim()
                setNameErr(trimmed && existingNames.includes(trimmed) ? t('groupCreateDuplicate') : '')
                slots.setErr('')
              }}
              onAnimationEnd={() => setShaking(false)}
              placeholder={t('groupNamePlaceholder')}
            />
            {nameErr && (
              <p className="gc-name-err" role="alert">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                {nameErr}
              </p>
            )}
          </div>
        </div>
        <div className="field-row" style={{ display: 'flex', alignItems: 'stretch', gap: 12, marginBottom: 12 }}>
          <GroupImageCell
            slots={slots}
            target="design"
            label={t('groupDesignLabel')}
            capture={{
              label: capBusy === 'figma' ? t('gcCapturing') : t('gcCapFigma'),
              busy: capBusy === 'figma',
              title: figmaUrl.trim() || undefined,
              onClick: () => {
                // 双采集互斥：任一采集进行中不再弹链接输入
                if (!capBusy) setLinkModal('figma')
              }
            }}
          />
          <GroupImageCell
            slots={slots}
            target="screenshot"
            label={t('groupShotLabel')}
            capture={{
              label: capBusy === 'dev' ? t('gcCapturing') : slots.screenshot ? t('gcCapRedo') : t('gcCapDev'),
              busy: capBusy === 'dev',
              // 开发页采集依赖设计稿基准（视口对齐/长图高度）：未采集设计稿时锁定并提示
              locked: !slots.design,
              title: devUrl.trim() || undefined,
              onClick: redoDevCapture
            }}
            live={
              /* 开发 URL 采集进行中/失败待重试：实时画面嵌入开发截图框内（完成回填后收起，重采时重新展开） */
              devCapUrl && (capBusy === 'dev' || !!capErr) ? (
                <DevShotCapturer
                  key={devCapNonce}
                  ref={capturerRef}
                  devUrl={devCapUrl}
                  viewportWidth={devVp.width}
                  designHeight={devVp.height}
                  onCaptured={handleShotCaptured}
                  onFail={handleShotFailed}
                />
              ) : undefined
            }
          />
        </div>
        {(capErr || slots.err) && (
          <p className="gc-error">
            {capErr || slots.err}
            {capErr && devCapUrl && capBusy === null && (
              <button type="button" className="btn-bare gc-dev-retry" onClick={retryShot}>
                {t('capRetry')}
              </button>
            )}
          </p>
        )}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={creating}>
            {tr('cancel', 'common')}
          </button>
          <button type="button" className="btn-primary" onClick={() => void create()} disabled={creating || !!capBusy}>
            {creating ? t('groupCreating') : t('groupCreateBtn')}
          </button>
        </div>
      </div>
      {linkModal && (
        <LinkInputModal
          title={linkModal === 'figma' ? t('linkFigmaTitle') : t('linkDevTitle')}
          desc={linkModal === 'figma' ? t('linkFigmaDesc') : t('linkDevDesc')}
          placeholder={linkModal === 'figma' ? t('linkFigmaPlaceholder') : t('linkDevPlaceholder')}
          scheme={linkModal === 'figma' ? 'https' : 'http'}
          initialValue={linkModal === 'figma' ? figmaUrl : devUrl}
          confirmText={t('linkConfirm')}
          cancelText={tr('cancel', 'common')}
          onConfirm={linkModal === 'figma' ? confirmFigmaLink : confirmDevLink}
          onCancel={() => setLinkModal(null)}
        />
      )}
    </div>
  )
}

/** ===== 修改对比组图片弹窗（统一入口）：组标签右键菜单触发；预填当前组双图与来源链接，
 *  支持选择图片 / Figma 链接采集（设计稿）/ 开发 URL 采集（开发截图），保存更新组记录 ===== */
function GroupEditImagesModal({ group, onCancel }: { group: CompareGroup; onCancel: () => void }) {
  const { t } = useTranslation('compareWorkbench')
  const slots = useImageSlots()
  const [saving, setSaving] = useState(false)
  /** 组内已有来源链接（编辑保存时随图更新；仅换图则保持原值） */
  const [figmaUrl, setFigmaUrl] = useState(group.figmaUrl ?? '')
  const [devUrl, setDevUrl] = useState(group.devUrl ?? '')
  /** 链接输入弹窗目标：figma=设计稿 / dev=开发截图 */
  const [linkModal, setLinkModal] = useState<'figma' | 'dev' | null>(null)
  /** 进行中的采集目标（按钮回显「采集中…」，双采集互斥） */
  const [capBusy, setCapBusy] = useState<'figma' | 'dev' | null>(null)
  const [capErr, setCapErr] = useState('')
  /** Figma 画板尺寸：设计稿采集时记录，开发采集对齐视口宽与整页基准高 */
  const frameSizeRef = useRef<{ width: number; height: number } | null>(null)
  /** 开发页采集器挂载 URL + 重挂载计数（同链接重采经 key 强制重新采集） */
  const [devCapUrl, setDevCapUrl] = useState('')
  const [devCapNonce, setDevCapNonce] = useState(0)
  const [devVp, setDevVp] = useState<{ width: number; height?: number }>({ width: 1440 })
  const capturerRef = useRef<DevShotCapturerHandle | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 链接弹窗打开 / 采集中禁用 ESC：避免误触中断输入或采集
      if (linkModal || capBusy) return
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, linkModal, capBusy])

  /** Figma 自动采集：预读画板尺寸（校验链接 + 记录视口基准）→ 拉图落盘 → 回填设计稿槽位 */
  const captureDesign = (url: string): void => {
    if (capBusy) return
    setCapBusy('figma')
    setCapErr('')
    armCapGuard()
    void (async () => {
      try {
        const size = await fetchFrameSize(url)
        if (size?.width) frameSizeRef.current = { width: size.width, height: size.height ?? 0 }
        const dataUrl = await fetchDesignShot(url)
        const rel = await window.electronAPI.saveDataUrl(dataUrl)
        slots.setDesign({ relativePath: rel, dataUrl })
        slots.setErr('')
      } catch (e) {
        setCapErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapBusy(null)
      }
    })()
  }

  /** 链接弹窗确认（Figma）：记录来源链接并立即采集 */
  const confirmFigmaLink = (url: string): void => {
    setLinkModal(null)
    setFigmaUrl(url)
    captureDesign(url)
  }

  /** 链接弹窗确认（开发页）：记录来源链接，视口对齐画板尺寸（缺省读组内 Figma / 1440）后挂载采集器 */
  const confirmDevLink = (url: string): void => {
    setLinkModal(null)
    setDevUrl(url)
    startDevCapture(url)
  }

  /** 启动开发采集：占用采集互斥位后按设计稿槽位图片实际尺寸还原视口（@2x 稿除以画板
      逻辑宽换算；读不到回退画板尺寸 → 1440），挂载采集器 */
  const capGuardRef = useRef<number | null>(null)
  const disarmCapGuard = (): void => {
    if (capGuardRef.current !== null) {
      window.clearTimeout(capGuardRef.current)
      capGuardRef.current = null
    }
  }
  // 采集保险丝：任何原因导致的挂起（如登录页拦截未触发回调）2 分钟后强制释放互斥位，避免保存永久禁用
  const armCapGuard = (): void => {
    disarmCapGuard()
    capGuardRef.current = window.setTimeout(() => {
      capGuardRef.current = null
      setCapErr(t('capTimeout'))
      setCapBusy(null)
    }, CAPTURE_GUARD_MS)
  }
  useEffect(() => disarmCapGuard, [])
  const startDevCapture = (raw: string): void => {
    setCapBusy('dev')
    setCapErr('')
    armCapGuard()
    void (async () => {
      const vp = await resolveDevViewport({
        designDataUrl: slots.design?.dataUrl ?? null,
        figmaUrl: figmaUrl.trim() || null,
        cachedFrame: frameSizeRef.current
      })
      setDevVp(vp)
      setDevCapUrl(resolveDevUrl(raw) ?? raw)
      setDevCapNonce((n) => n + 1)
    })()
  }

  /** 重新采集：总是弹链接输入框（预填上次链接），可改 URL 后重采 */
  const redoDevCapture = (): void => {
    if (capBusy) return
    if (!slots.design) {
      showToast(t('capNeedDesignFirst'))
      return
    }
    setLinkModal('dev')
  }

  /** 开发页采集成功：落盘并回填开发截图槽位（采集器随后随槽位有图而收起） */
  const handleShotCaptured = (result: DevCaptureResult): void => {
    void (async () => {
      try {
        const rel = await window.electronAPI.saveDataUrl(result.dataUrl)
        // 槽位记录采集逻辑宽（CSS px），保存时随组落库供测量换算回逻辑尺寸
        slots.setScreenshot({ relativePath: rel, dataUrl: result.dataUrl, viewportWidth: result.viewport.width })
        slots.setErr('')
        setCapErr('')
      } catch (e) {
        setCapErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapBusy(null)
      }
    })()
  }

  /** 开发页采集失败：展示错误并保留采集器（可重试） */
  const handleShotFailed = (message: string): void => {
    disarmCapGuard()
    setCapErr(message)
    setCapBusy(null)
  }

  /** 开发页重试：强制重挂载采集器重新采集（保持采集互斥占用，完成/失败后释放） */
  const retryShot = (): void => {
    setCapErr('')
    setCapBusy('dev')
    armCapGuard()
    setDevCapNonce((n) => n + 1)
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

  /** 保存：双图必填；来源链接有则随保存更新（供画布重新采集与自动走查），无则保持原值 */
  const save = async () => {
    if (!slots.design || !slots.screenshot) {
      slots.setErr(t('groupNeedImages'))
      return
    }
    setSaving(true)
    try {
      const fig = figmaUrl.trim()
      const dev = devUrl.trim()
      await db.compareGroups.update(group.id, {
        designImagePath: slots.design.relativePath,
        screenshotPath: slots.screenshot.relativePath,
        // 采集截图写入/更新逻辑宽；本地上传（viewportWidth 缺省）时清空，测量回退按图物理像素
        shotViewportWidth: slots.screenshot.viewportWidth,
        ...(fig ? { figmaUrl: fig } : {}),
        ...(dev ? { devUrl: resolveDevUrl(dev) ?? dev } : {})
      })
      showToast(t('groupSavedToast'), { tone: 'success' })
      onCancel()
    } catch (e) {
      slots.setErr(String(e))
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={() => !linkModal && !saving && !capBusy && onCancel()}>
      <div className="modal group-slots-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{t('editImagesTitle', { name: group.name })}</h3>
        <p className="settings-desc">{t('groupCreateUnifiedDesc')}</p>
        <div className="field-row" style={{ display: 'flex', alignItems: 'stretch', gap: 12, marginBottom: 12 }}>
          <GroupImageCell
            slots={slots}
            target="design"
            label={t('groupDesignLabel')}
            capture={{
              label: capBusy === 'figma' ? t('gcCapturing') : t('gcCapFigma'),
              busy: capBusy === 'figma',
              title: figmaUrl.trim() || undefined,
              onClick: () => {
                // 双采集互斥：任一采集进行中不再弹链接输入
                if (!capBusy) setLinkModal('figma')
              }
            }}
          />
          <GroupImageCell
            slots={slots}
            target="screenshot"
            label={t('groupShotLabel')}
            capture={{
              label: capBusy === 'dev' ? t('gcCapturing') : slots.screenshot ? t('gcCapRedo') : t('gcCapDev'),
              busy: capBusy === 'dev',
              // 开发页采集依赖设计稿基准（视口对齐/长图高度）：未采集设计稿时锁定并提示
              locked: !slots.design,
              title: devUrl.trim() || undefined,
              onClick: redoDevCapture
            }}
            live={
              /* 开发 URL 采集进行中/失败待重试：实时画面嵌入开发截图框内（完成回填后收起，重采时重新展开） */
              devCapUrl && (capBusy === 'dev' || !!capErr) ? (
                <DevShotCapturer
                  key={devCapNonce}
                  ref={capturerRef}
                  devUrl={devCapUrl}
                  viewportWidth={devVp.width}
                  designHeight={devVp.height}
                  onCaptured={handleShotCaptured}
                  onFail={handleShotFailed}
                />
              ) : undefined
            }
          />
        </div>
        {(capErr || slots.err) && (
          <p className="gc-error">
            {capErr || slots.err}
            {capErr && devCapUrl && capBusy === null && (
              <button type="button" className="btn-bare gc-dev-retry" onClick={retryShot}>
                {t('capRetry')}
              </button>
            )}
          </p>
        )}
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
            {tr('cancel', 'common')}
          </button>
          <button type="button" className="btn-primary" onClick={() => void save()} disabled={saving || !!capBusy}>
            {tr('save', 'common')}
          </button>
        </div>
      </div>
      {linkModal && (
        <LinkInputModal
          title={linkModal === 'figma' ? t('linkFigmaTitle') : t('linkDevTitle')}
          desc={linkModal === 'figma' ? t('linkFigmaDesc') : t('linkDevDesc')}
          placeholder={linkModal === 'figma' ? t('linkFigmaPlaceholder') : t('linkDevPlaceholder')}
          scheme={linkModal === 'figma' ? 'https' : 'http'}
          initialValue={linkModal === 'figma' ? figmaUrl : devUrl}
          confirmText={t('linkConfirm')}
          cancelText={tr('cancel', 'common')}
          onConfirm={linkModal === 'figma' ? confirmFigmaLink : confirmDevLink}
          onCancel={() => setLinkModal(null)}
        />
      )}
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
  /** 组名校验错误：红边框高亮输入框 + 内联提示（随输入即时消除）；shaking 控制一次性抖动 */
  const [err, setErr] = useState('')
  const [shaking, setShaking] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const save = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setErr(t('groupRenameNameRequired'))
      setShaking(true)
      return
    }
    if (existingNames.includes(trimmed)) {
      setErr(t('groupRenameDuplicate'))
      setShaking(true)
      return
    }
    await db.compareGroups.update(group.id, { name: trimmed })
    onCancel()
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{t('groupRenameTitle')}</h3>
        <div className="field-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 12 }}>
          <label className="field-label" style={{ minWidth: 70, marginTop: 8 }}>
            {t('groupNameLabel')}
          </label>
          <div className="gc-name-field">
            <input
              className={`input${err ? ' is-invalid' : ''}${shaking ? ' is-shaking' : ''}`}
              value={name}
              autoFocus
              maxLength={60}
              onChange={(e) => {
                const v = e.target.value
                setName(v)
                // 实时查重名：与已有组重复立即红框提示（抖动仅提交时触发）
                const trimmed = v.trim()
                setErr(trimmed && existingNames.includes(trimmed) ? t('groupRenameDuplicate') : '')
              }}
              onAnimationEnd={() => setShaking(false)}
              placeholder={t('groupNamePlaceholder')}
            />
            {err && (
              <p className="gc-name-err" role="alert">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                {err}
              </p>
            )}
          </div>
        </div>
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
