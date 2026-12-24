import { useLiveQuery } from 'dexie-react-hooks'
import { useNavigate, useParams, Link, useSearchParams } from 'react-router-dom'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  db,
  platformList,
  bySort,
  Folder,
  type Platform,
  PLATFORM_LABELS,
  ensureFolderPlatforms,
  setFolderPlatformCascade
} from '../db'
import { pushUndo } from '../dndUndo'
import { emitGridDrag } from '../gridDragBus'
import PageGrid from '../components/PageGrid'
import { PlatformIcon } from '../components/PlatformBadge'
import { ProjectLogo } from '../components/ProjectCard'
import ProjectModal from '../components/ProjectModal'
import FolderModal from '../components/FolderModal'
import { confirmDialog } from '../components/ConfirmDialog'
import { FolderIconGlyph } from '../components/FolderIcon'
import heroBannerArtUrl from '../assets/hero-banner-xmxq.png'
import heroBannerArtDarkUrl from '../assets/hero-banner-xmxq-dark.png'

/** 标题右侧编辑 icon（悬停卡片时显示） */
function PencilIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

/** 批量管理 icon（勾选方块） */
function BatchIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <path d="m8.5 12.2 2.6 2.6 4.9-5.2" />
    </svg>
  )
}

/** 文件夹 icon（新建文件夹按钮） */
function FolderPlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="M12 10v6M9 13h6" />
    </svg>
  )
}

/** 横幅首帧缓存（按文件夹 id）：项目名 + 完整层级链（含当前文件夹）。文件夹/项目查询未就绪时
    横幅用它直显上次解析好的面包屑与标题，消除从工作台返回上级文件夹/切换层级时的闪跳根视图 */
const folderHeroCache = new Map<string, { projectName?: string; chain: Folder[] }>()

export default function ProjectDetail() {
  const { t } = useTranslation('projectDetail')
  const { projectId } = useParams<{ projectId: string }>()
  const navigate = useNavigate()
  const [editing, setEditing] = useState(false)
  /** 新建 / 编辑文件夹弹窗（新建文件夹、重命名、换 icon 颜色、删除均收进弹窗） */
  const [folderModal, setFolderModal] = useState<{ mode: 'create' | 'edit'; folder?: Folder } | null>(null)
  /** 批量管理模式（按钮在横幅操作区，与 PageGrid 网格联动） */
  const [batchMode, setBatchMode] = useState(false)

  const project = useLiveQuery(() => db.projects.get(projectId!), [projectId])
  // 项目下全部文件夹（含各层，用于面包屑与子级筛选；回收站中的不参与），手动 sortNo 优先
  const allFolders = useLiveQuery(
    async () =>
      (await db.folders.where('projectId').equals(projectId!).toArray())
        .filter((f) => !f.deletedAt)
        .sort(bySort),
    [projectId]
  )

  // 切换项目（侧边栏跳转其它项目）时关闭弹窗，避免残留到新项目页
  useEffect(() => {
    setEditing(false)
    setFolderModal(null)
    setBatchMode(false)
  }, [projectId])

  // 路由 ?f=<folderId> 决定当前层级：空为项目根，否则进入文件夹视图
  const [searchParams, setSearchParams] = useSearchParams()
  const activeFolderId = searchParams.get('f')
  /** 当前层文件夹：undefined=查询中 / null=根视图或文件夹已删除 / Folder=就绪。
      「查询中」不能落进根视图分支渲染，否则从工作台返回上级文件夹时横幅必闪一次根视图 */
  const activeFolder = useLiveQuery(
    async () => (activeFolderId ? ((await db.folders.get(activeFolderId)) ?? null) : null),
    [activeFolderId]
  )

  // ===== 端分类：横幅端类型标签筛选（?p=<platform> 过滤根级列表；端内建文件夹/页面自动继承所在端） =====
  const { t: tPlat } = useTranslation('platformBadge')
  const activePlatformParam = (searchParams.get('p') ?? '') as Platform | 'all'
  /** 项目全部页面（端标签计数 + 端并集兜底用；回收站中的不参与） */
  const projectAllPages = useLiveQuery(
    async () =>
      projectId
        ? (await db.pages.where('projectId').equals(projectId).toArray()).filter((p) => !p.deletedAt)
        : [],
    [projectId]
  )
  /** 项目第一个声明端（旧数据文件夹端归属的兜底） */
  const firstPlat = platformList(project?.platform)[0]
  /** 项目声明端列表：端 chip 渲染与「全部」计数用；未声明端的旧项目保留兼容 */
  const declaredPlats = platformList(project?.platform)
  /** 端入口列表：项目声明端在前，实际内容里出现过但未声明的端补在后面（旧数据兜底不丢内容） */
  const platformOrder = useMemo<Platform[]>(() => {
    const set: Platform[] = [...platformList(project?.platform)]
    for (const pg of projectAllPages ?? []) if (!set.includes(pg.platform)) set.push(pg.platform)
    for (const f of allFolders ?? []) {
      const fp = f.platform ?? firstPlat
      if (fp && !set.includes(fp)) set.push(fp)
    }
    const idx = (p: Platform) => {
      const i = Object.keys(PLATFORM_LABELS).indexOf(p)
      return i < 0 ? 99 : i
    }
    return [...set].sort((a, b) => idx(a) - idx(b))
  }, [project?.platform, projectAllPages, allFolders, firstPlat])
  /** 当前选中的端筛选（?p= 有效且不在文件夹视图）。
   *  ?p=all / 无参数 = 全部视图（不过滤端）：点击项目卡进入详情默认全部；
   *  仅显式 ?p=<端> 时按端过滤（兼容旧数据隐式默认端的入口） */
  const activePlatform = activeFolderId
    ? undefined
    : activePlatformParam === 'all'
      ? undefined
      : activePlatformParam && platformOrder.includes(activePlatformParam as Platform)
        ? activePlatformParam
        : undefined

  /** 当前层的子文件夹（根级 = parentId 为空；选中端筛选时按端过滤根级） */
  const subFolders = useMemo(
    () =>
      (allFolders ?? []).filter((f) => {
        const atLevel = activeFolderId ? f.parentId === activeFolderId : !f.parentId
        if (!atLevel) return false
        if (activePlatform && (f.platform ?? firstPlat) !== activePlatform) return false
        return true
      }),
    [allFolders, activeFolderId, activePlatform, firstPlat]
  )
  /** 当前层页面（根级 = 未分组页面；选中端筛选时按端过滤根级） */
  const levelPages = useLiveQuery(
    async () => {
      if (!projectId) return []
      if (activeFolderId) {
        return (await db.pages.where('folderId').equals(activeFolderId).toArray())
          .filter((p) => !p.deletedAt)
          .sort(bySort)
      }
      const root = (await db.pages.where('projectId').equals(projectId).toArray()).filter(
        (p) => !p.folderId && !p.deletedAt
      )
      if (activePlatform) return root.filter((p) => p.platform === activePlatform).sort(bySort)
      return root.sort(bySort)
    },
    [projectId, activeFolderId, activePlatform]
  )

  // 进入项目时归一化旧数据文件夹的端归属（幂等），确保按端分组查询完整
  useEffect(() => {
    if (projectId) void ensureFolderPlatforms(projectId)
  }, [projectId])

  /** 面包屑链：从当前文件夹沿 parentId 回溯到根（根在前） */
  const breadcrumb = useMemo(() => {
    if (!activeFolderId || !allFolders) return []
    const chain: Folder[] = []
    let cur = allFolders.find((f) => f.id === activeFolderId)
    const seen = new Set<string>()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      chain.unshift(cur)
      cur = cur.parentId ? allFolders.find((f) => f.id === cur!.parentId) : undefined
    }
    return chain
  }, [activeFolderId, allFolders])

  // 解析成功后写入横幅缓存（项目名 + 完整链，含当前文件夹），供下次返回本层首帧直显
  useEffect(() => {
    if (!activeFolderId || !activeFolder) return
    folderHeroCache.set(activeFolderId, { projectName: project?.name, chain: [...breadcrumb, activeFolder] })
  }, [activeFolderId, activeFolder, breadcrumb, project?.name])

  /** 文件夹视图所在端（沿父链回溯到顶层文件夹取其端；旧数据兜底项目第一个端） */
  const folderPlat = useMemo(() => {
    if (!activeFolderId) return undefined
    let cur = (allFolders ?? []).find((f) => f.id === activeFolderId)
    const seen = new Set<string>()
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = (allFolders ?? []).find((f) => f.id === cur!.parentId)
    }
    return cur?.platform ?? firstPlat
  }, [activeFolderId, allFolders, firstPlat])

  /** 横幅展示口径（含首帧兜底）：文件夹/项目查询未就绪时回退缓存直显，数据到齐后无缝替换 */
  const cachedHero = activeFolderId ? folderHeroCache.get(activeFolderId) : undefined
  const dispFolder = activeFolder ?? cachedHero?.chain[cachedHero.chain.length - 1]
  const dispAncestors = activeFolder ? breadcrumb.slice(0, -1) : (cachedHero?.chain.slice(0, -1) ?? [])
  const dispProjectName = project?.name ?? cachedHero?.projectName
  const dispPlat = folderPlat ?? dispFolder?.platform ?? firstPlat

  /** 面包屑路径段：文件夹层或端节点（id 以 p: 前缀标识端） */
  type CrumbSeg = { id: string; name: string; platform?: Platform }
  /** 文件夹视图时横幅内的路径胶囊：项目根 + 所属端 + 当前层之上的各层（当前层显示在下方大标题，不重复） */
  const crumbTrail = useMemo<CrumbSeg[]>(() => {
    const platSeg: Platform | undefined = activeFolderId ? dispPlat : undefined
    return [
      { id: '', name: dispProjectName ?? t('defaultName') },
      ...(platSeg ? [{ id: `p:${platSeg}`, name: tPlat(`platform_${platSeg}`), platform: platSeg }] : []),
      ...(activeFolderId ? dispAncestors : [])
    ]
  }, [activeFolderId, dispPlat, dispAncestors, dispProjectName, t, tPlat])

  /** 跳转：'' = 项目根（端分类项目保持当前端上下文），p:<端> = 根级按端筛选，其它 = 文件夹层 */
  const jumpToFolder = (id: string) => {
    setBatchMode(false)
    if (id.startsWith('p:')) {
      setSearchParams({ p: id.slice(2) })
      return
    }
    if (id) {
      setSearchParams({ f: id })
      return
    }
    // 回项目根：端分类项目带上当前端参数（无「全部」视图，避免落到别的端）
    const keepPlat = activeFolderId ? folderPlat : activePlatform
    setSearchParams(keepPlat ? { p: keepPlat } : {})
  }

  // ===== 网格拖拽 → 面包屑放置：拖住页面/文件夹到路径胶囊上释放，即移动到该层（最高到项目根） =====
  type GridDrag = { kind: 'page' | 'folder'; id: string }
  const [gridDrag, setGridDragState] = useState<GridDrag | null>(null)
  /** 当前拖拽悬停的路径胶囊 id（高亮提示） */
  const [crumbDrop, setCrumbDrop] = useState<string | null>(null)
  /** 当前拖拽悬停的端筛选标签（高亮提示） */
  const [platDrop, setPlatDrop] = useState<Platform | null>(null)

  const setGridDrag = (d: GridDrag | null) => {
    setGridDragState(d)
    // 拖拽结束（含中途取消释放）时同步清除悬停高亮
    if (!d) {
      setCrumbDrop(null)
      setPlatDrop(null)
    }
    // 广播给侧边栏树（Layout）：网格卡片可拖到左侧文件夹/项目根节点放置
    emitGridDrag(d ? { mode: 'walk', kind: d.kind, id: d.id, projectId: projectId!, parentId: activeFolderId || undefined } : null)
  }

  /** 从文件夹 id 沿父链回溯到一级（顶层）文件夹（本身无父级时返回自身） */
  const topFolderOfId = (id: string): Folder | undefined => {
    let cur = (allFolders ?? []).find((f) => f.id === id)
    const seen = new Set<string>()
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = (allFolders ?? []).find((f) => f.id === cur!.parentId)
    }
    return cur
  }

  /** 文件夹生效端：一级 = 自身端；子文件夹 = 跟随一级祖先端（旧数据兜底项目首个声明端） */
  const folderEffectivePlat = (f: Folder): Platform =>
    (topFolderOfId(f.id)?.platform ?? f.platform ?? firstPlat) as Platform

  /** id 是否为 ancestorId 的子孙文件夹（沿 parentId 上溯，防环） */
  const folderIsDescendant = (ancestorId: string, id: string): boolean => {
    let cur = (allFolders ?? []).find((f) => f.id === id)
    const seen = new Set<string>()
    while (cur?.parentId) {
      if (cur.parentId === ancestorId) return true
      if (seen.has(cur.parentId)) return false
      seen.add(cur.parentId)
      cur = (allFolders ?? []).find((f) => f.id === cur!.parentId)
    }
    return false
  }

  /** 拖到路径胶囊释放：移动到该层末尾（'' = 项目根，写回无 parentId/folderId 的初始态）；
   *  目标层为另一端的文件夹时需二次确认，确认后端随新父级迁移（页面改端 / 文件夹子树级联改端） */
  const moveToCrumb = async (targetFolderId: string, d: GridDrag) => {
    const platLabel = (p: Platform) => t(`platformBadge:platform_${p}`)
    const tf = targetFolderId ? (allFolders ?? []).find((x) => x.id === targetFolderId) : undefined
    // 目标层端 = 其一级祖先端（一级目标取自身端，旧数据兜底项目首个声明端）
    const to = tf ? folderEffectivePlat(tf) : undefined
    let crossPlat: Platform | undefined
    if (to && d.kind === 'page') {
      const pg = (levelPages ?? []).find((p) => p.id === d.id)
      if (pg && pg.platform !== to) {
        const choice = await confirmDialog({
          title: t('crossPlatMoveTitle'),
          message: t('crossPlatMovePage', { name: pg.pageName, from: platLabel(pg.platform), to: platLabel(to) })
        })
        if (choice !== 'ok') return
        crossPlat = to
      }
    }
    if (to && d.kind === 'folder') {
      const f = (allFolders ?? []).find((x) => x.id === d.id)
      if (f) {
        const from = folderEffectivePlat(f)
        if (from !== to) {
          const choice = await confirmDialog({
            title: t('crossPlatMoveTitle'),
            message: t('crossPlatMoveFolder', { name: f.name, from: platLabel(from), to: platLabel(to) })
          })
          if (choice !== 'ok') return
        }
      }
    }
    if (d.kind === 'page') {
      const pg = (levelPages ?? []).find((p) => p.id === d.id)
      const target = targetFolderId || undefined
      if (!pg || pg.folderId === target) return
      await pushUndo('walk')
      const siblings = targetFolderId
        ? await db.pages.where('folderId').equals(targetFolderId).toArray()
        : (await db.pages.where('projectId').equals(projectId!).toArray()).filter((p) => !p.folderId)
      const maxSort = siblings.reduce((m, p) => Math.max(m, p.sortNo ?? 0), 0)
      await db.pages.update(d.id, { folderId: target, sortNo: maxSort + 10, ...(crossPlat ? { platform: crossPlat } : {}) })
    } else {
      const f = (allFolders ?? []).find((x) => x.id === d.id)
      const target = targetFolderId || undefined
      if (!f || f.parentId === target) return
      // 防环：不允许放入自己或自己的子孙（路径层正常操作下不可能是子孙，仍兜底拒绝）
      if (targetFolderId && (targetFolderId === d.id || folderIsDescendant(d.id, targetFolderId))) return
      await pushUndo('walk')
      const siblings = targetFolderId
        ? await db.folders.where('parentId').equals(targetFolderId).toArray()
        : (allFolders ?? []).filter((x) => !x.parentId)
      const maxSort = siblings.reduce((m, x) => Math.max(m, x.sortNo ?? 0), 0)
      await db.folders.update(d.id, { parentId: target, sortNo: maxSort + 10 })
      // 端继承：移动后整棵子树跟随新一级祖先端（移到项目根 = 自身升为一级，子树随自身端并归一旧数据）
      await setFolderPlatformCascade(d.id, to ?? ((f.platform ?? firstPlat) as Platform))
    }
  }

  /** 拖到横幅端标签/侧边栏端分组行释放：跨端迁移。页面置该端根级（改端 + 清空所属文件夹）；
      文件夹连子树整体改端并置于该端顶层（子文件夹跟随顶层祖先所在端） */
  const moveToPlat = async (plat: Platform, d: GridDrag) => {
    if (!projectId) return
    const platLabel = (p: Platform) => t(`platformBadge:platform_${p}`)
    if (d.kind === 'page') {
      const pg = await db.pages.get(d.id)
      if (!pg || pg.projectId !== projectId || pg.deletedAt) return
      if (pg.platform === plat && !pg.folderId) return
      // 跨端拖放需二次确认（同端仅调整层级，不打扰）
      if (pg.platform !== plat) {
        const choice = await confirmDialog({
          title: t('crossPlatMoveTitle'),
          message: t('crossPlatMovePage', { name: pg.pageName, from: platLabel(pg.platform), to: platLabel(plat) })
        })
        if (choice !== 'ok') return
      }
      await pushUndo('walk')
      const siblings = (await db.pages.where('projectId').equals(projectId).toArray()).filter(
        (p) => !p.folderId && !p.deletedAt && p.platform === plat
      )
      const maxSort = siblings.reduce((m, p) => Math.max(m, p.sortNo ?? 0), 0)
      await db.pages.update(d.id, { platform: plat, folderId: undefined, sortNo: maxSort + 10 })
    } else {
      const f = await db.folders.get(d.id)
      if (!f || f.projectId !== projectId || f.deletedAt) return
      // 生效端（一级 = 自身端，子文件夹跟随一级祖先端）
      const eff = folderEffectivePlat(f)
      if (eff === plat && !f.parentId) return
      // 跨端拖放需二次确认（子树随顶层端级联迁移；同端子文件夹升到该端顶层仅调层级不打扰）
      if (eff !== plat) {
        const choice = await confirmDialog({
          title: t('crossPlatMoveTitle'),
          message: t('crossPlatMoveFolder', { name: f.name, from: platLabel(eff), to: platLabel(plat) })
        })
        if (choice !== 'ok') return
      }
      await pushUndo('walk')
      const siblings = (allFolders ?? []).filter(
        (x) => !x.parentId && (x.platform ?? firstPlat) === plat
      )
      const maxSort = siblings.reduce((m, x) => Math.max(m, x.sortNo ?? 0), 0)
      await db.folders.update(d.id, { parentId: undefined, sortNo: maxSort + 10 })
      await setFolderPlatformCascade(d.id, plat)
    }
  }

  /** 新建走查页链接：文件夹视图带 folderId；端视图/文件夹视图带 p=<端>（端内建页默认继承所在端） */
  const newPageLink = useMemo(() => {
    const params = new URLSearchParams()
    if (activeFolderId) params.set('folderId', activeFolderId)
    const plat = activePlatform ?? folderPlat
    if (plat) params.set('p', plat)
    const qs = params.toString()
    return `/project/${projectId}/new${qs ? `?${qs}` : ''}`
  }, [activeFolderId, activePlatform, folderPlat, projectId])

  /** 端筛选标签数据：该端根级文件夹数 + 根级页面数（与筛选结果口径一致，文件夹端兜底 firstPlat） */
  const platChips = useMemo(
    () =>
      platformOrder.map((plat) => ({
        platform: plat,
        count:
          (allFolders ?? []).filter((f) => !f.parentId && (f.platform ?? firstPlat) === plat).length +
          (projectAllPages ?? []).filter((p) => !p.folderId && p.platform === plat).length
      })),
    [platformOrder, allFolders, projectAllPages, firstPlat]
  )
  /** 「全部」标签计数：各端根级文件夹与页面之和（与端标签同口径） */
  const platAllCount = useMemo(() => platChips.reduce((n, c) => n + c.count, 0), [platChips])

  /** 路径胶囊链（文件夹/端视图共用）：每层可点击直达；拖住网格卡片悬停高亮，释放移动到该层/该端 */
  const renderCrumb = () => (
    <div className="hero-crumb">
      {crumbTrail.map((seg, i) => (
        <button
          key={seg.id || 'root'}
          type="button"
          className={`back-link hero-crumb-pill${i === 0 ? ' has-icon' : ''}${crumbDrop === seg.id ? ' crumb-drop' : ''}`}
          onClick={() => jumpToFolder(seg.id)}
          title={seg.name}
          onDragOver={(e) => {
            if (!gridDrag) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            setCrumbDrop((prev) => (prev === seg.id ? prev : seg.id))
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node)) return
            setCrumbDrop((prev) => (prev === seg.id ? null : prev))
          }}
          onDrop={(e) => {
            e.preventDefault()
            const d = gridDrag
            setGridDrag(null)
            if (!d) return
            if (seg.id.startsWith('p:') && seg.platform) void moveToPlat(seg.platform, d)
            else void moveToCrumb(seg.id, d)
          }}
        >
          {i === 0 && (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 18l-6-6 6-6" />
            </svg>
          )}
          {/* 端 icon 只标在端类型胶囊上（id 带 p: 前缀）；文件夹段虽含 platform 数据但不重复展示 */}
          {seg.id.startsWith('p:') && seg.platform && (
            <span className={`crumb-plat-ico platform-${seg.platform}`}>
              <PlatformIcon platform={seg.platform} size={12} />
            </span>
          )}
          <span className="crumb-pill-text">{seg.name}</span>
        </button>
      ))}
    </div>
  )

  /** 文件夹弹窗关闭：编辑模式若文件夹已被删除且是当前层，退回项目根 */
  const closeFolderModal = async () => {
    const edited = folderModal?.folder
    setFolderModal(null)
    if (edited && edited.id === activeFolderId) {
      const still = await db.folders.get(edited.id)
      if (!still) setSearchParams({}, { replace: true })
    }
  }

  /** 是否处于文件夹视图（activeFolderId 有效且文件夹存在） */
  const inFolderView = Boolean(activeFolderId && activeFolder)

  return (
    <div className="page">
      {/* 顶部横幅：文件夹视图显示路径导航 + 当前文件夹名；根视图显示返回 + 项目名 */}
      <div className="rv2-hero detail-hero">
        <div className="rv2-hero-main">
          {activeFolderId && activeFolder !== null ? (
            <>
              {/* 路径胶囊链：项目根 → 端 → 各层文件夹，点击直达当前层之上的层级。
                  拖住网格内的页面/文件夹悬停到胶囊上高亮，释放即移动到该层/该端 */}
              {renderCrumb()}
              <h1 className="rv2-title detail-title">
                <span
                  className="folder-title-glyph"
                  style={dispFolder?.color ? { color: dispFolder.color } : undefined}
                >
                  <FolderIconGlyph icon={dispFolder?.icon} size={30} color={dispFolder?.color} />
                </span>
                <span className="detail-title-text">{dispFolder?.name ?? ''}</span>
                <button
                  className="title-edit-btn"
                  onClick={() => activeFolder && setFolderModal({ mode: 'edit', folder: activeFolder })}
                  disabled={!activeFolder}
                  title={t('editFolder')}
                >
                  <PencilIcon />
                </button>
              </h1>
            </>
          ) : (
            <>
              <Link to="/" className="back-link" draggable={false}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M15 18l-6-6 6-6" />
                </svg>
                {t('backToProjects')}
              </Link>
              <h1 className="rv2-title detail-title">
                {project && <ProjectLogo project={project} size={40} />}
                <span className="detail-title-text">{project?.name ?? ''}</span>
                {project && (
                  <button className="title-edit-btn" onClick={() => setEditing(true)} title={t('editProject')}>
                    <PencilIcon />
                  </button>
                )}
              </h1>
              {/* 端筛选标签行：点端标签切换根级列表的端筛选；拖住网格卡片悬停高亮，释放即迁移到该端。
                  「全部」= 不限端的总览（计数为各端根级之和）；未声明端旧项目保留无计数兼容 */}
              {platChips.length > 0 && (
                <div className="plat-filter-bar">
                  <button
                    type="button"
                    className={`plat-filter-chip${activePlatformParam === 'all' || !activePlatformParam ? ' active' : ''}`}
                    onClick={() => setSearchParams(declaredPlats.length ? { p: 'all' } : {})}
                  >
                    {t('platAll')}
                    {declaredPlats.length > 0 && <span className="plat-chip-count">{platAllCount}</span>}
                  </button>
                  {platChips.map((c) => (
                    <button
                      key={c.platform}
                      type="button"
                      className={`plat-filter-chip platform-${c.platform}${activePlatform === c.platform ? ' active' : ''}${platDrop === c.platform ? ' drop-in' : ''}`}
                      onClick={() => setSearchParams({ p: c.platform })}
                      onDragOver={(e) => {
                        if (!gridDrag) return
                        e.preventDefault()
                        e.dataTransfer.dropEffect = 'move'
                        setPlatDrop((prev) => (prev === c.platform ? prev : c.platform))
                      }}
                      onDragLeave={(e) => {
                        if (e.currentTarget.contains(e.relatedTarget as Node)) return
                        setPlatDrop((prev) => (prev === c.platform ? null : prev))
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        const d = gridDrag
                        setGridDrag(null)
                        if (!d) return
                        void moveToPlat(c.platform, d)
                      }}
                    >
                      <span className="plat-chip-ico">
                        <PlatformIcon platform={c.platform} size={13} />
                      </span>
                      <span className="plat-chip-name">{tPlat(`platform_${c.platform}`)}</span>
                      <span className="plat-chip-count">{c.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="detail-actions">
          {/* 批量管理：入口统一收进横幅，置于「新建文件夹」左侧；当前层有文件夹或页面即可用 */}
          {(levelPages?.length ?? 0) + subFolders.length > 0 && (
            <button
              className={`btn-secondary batch-toggle${batchMode ? ' active' : ''}`}
              onClick={() => setBatchMode(!batchMode)}
            >
              <BatchIcon />
              {batchMode ? t('exitBatch') : t('batchMode')}
            </button>
          )}
          {/* 新建文件夹：全部视图下弹窗内可选所属端；端筛选视图下自动继承所选端 */}
          <button className="btn-secondary" onClick={() => setFolderModal({ mode: 'create' })}>
            <FolderPlusIcon />
            {t('newFolder')}
          </button>
          <button className="btn-primary" onClick={() => navigate(newPageLink)}>
            <PlusIcon />
            {t('newPage')}
          </button>
        </div>
        <img className="rv2-hero-art" src={heroBannerArtUrl} alt={t('artAlt')} draggable={false} />
        <img className="rv2-hero-art-dark" src={heroBannerArtDarkUrl} alt="" draggable={false} />
      </div>

      {/* 当前层级：根级文件夹行 + 页面行（已按端筛选标签过滤）。key 含层级/筛选端，切换时重置批量选中 */}
      <PageGrid
        key={`${projectId}-${activeFolderId ?? activePlatform ?? 'root'}`}
        projectId={projectId!}
        firstPlat={firstPlat}
        pages={levelPages ?? []}
        folders={subFolders}
        onOpenFolder={(f) => jumpToFolder(f.id)}
        onCreateFolder={() => setFolderModal({ mode: 'create' })}
        addLink={newPageLink}
        batchMode={batchMode}
        onToggleBatch={() => setBatchMode(!batchMode)}
        onDragChange={setGridDrag}
      />

      {allFolders !== undefined &&
        levelPages !== undefined &&
        subFolders.length === 0 &&
        levelPages.length === 0 && (
          <div className="empty-state">
            <p>{t('emptyState')}</p>
          </div>
        )}

      {editing && project && (
        <ProjectModal
          project={project}
          onDone={() => setEditing(false)}
          onCancel={() => setEditing(false)}
        />
      )}

      {folderModal && projectId && (
        <FolderModal
          projectId={projectId}
          parentId={activeFolderId || undefined}
          platform={activeFolderId ? folderPlat : activePlatform}
          platforms={platformOrder}
          folder={folderModal.folder}
          onDone={closeFolderModal}
          onCancel={() => setFolderModal(null)}
        />
      )}
    </div>
  )
}
