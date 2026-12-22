import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useMemo, useState, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db, Platform, PLATFORM_LABELS, platformList, bySort, softDeleteProjects, type Project } from '../db'
import ProjectModal from '../components/ProjectModal'
import { confirmDialog } from '../components/ConfirmDialog'
import { showToast } from '../components/Toast'
import { ProjectCard, ProjectRow, type CardDnd } from '../components/ProjectCard'
import heroBannerArtUrl from '../assets/hero-banner-xm.png'
import heroBannerArtDarkUrl from '../assets/hero-banner-xm-dark.png'

const PLATFORM_KEYS = Object.keys(PLATFORM_LABELS) as Platform[]

/** 1×1 透明 GIF：拖拽排序时替换浏览器默认的卡片拖影（与 PageGrid 一致） */
const TRANSPARENT_DRAG_IMG = (() => {
  const img = new Image(1, 1)
  img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  return img
})()

/** 首页统计：口径与报告一致，排除未审核 AI 候选 */
function useGlobalStats() {
  return useLiveQuery(async () => {
    const [projects, pages, issues] = await Promise.all([
      db.projects.toArray(),
      db.pages.toArray(),
      db.issues.toArray()
    ])
    const liveProjects = projects.filter((p) => !p.deletedAt)
    const livePages = pages.filter((p) => !p.deletedAt)
    const reportable = issues.filter((i) => !(i.isAISuggested && !i.aiConfirmed))
    const pending = reportable.filter((i) => i.status === 'pending')
    const resolved = reportable.filter((i) =>
      ['fixed', 'ignored', 'design-confirmed'].includes(i.status)
    )
    return {
      projectCount: liveProjects.length,
      platformCount: new Set(liveProjects.flatMap((p) => platformList(p.platform))).size,
      pendingCount: pending.length,
      resolvedTotal: resolved.length,
      pageCount: livePages.length
    }
  }, [])
}

function StatIcon({ kind }: { kind: 'projects' | 'pending' | 'resolved' | 'pages' }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true
  }
  if (kind === 'projects') {
    return (
      <svg {...common}>
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      </svg>
    )
  }
  if (kind === 'pending') {
    return (
      <svg {...common}>
        <path d="M3 12h4l2-6 4 12 2-6h6" />
      </svg>
    )
  }
  if (kind === 'resolved') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="9" />
        <path d="m8.5 12 2.5 2.5 4.5-5" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <path d="m12 3 9 5-9 5-9-5Z" />
      <path d="m3 14 9 5 9-5" />
    </svg>
  )
}

export default function ProjectList() {
  const { t } = useTranslation('projectList')
  const { t: tModal } = useTranslation('projectModal')
  // 与侧边栏树排序保持一致：手动 sortNo 优先，未拖过的按创建时间（回收站中的项目不展示）
  const projects = useLiveQuery(async () => (await db.projects.toArray()).filter((p) => !p.deletedAt).sort(bySort), [])
  const stats = useGlobalStats()
  const [showNew, setShowNew] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [platformFilter, setPlatformFilter] = useState<Platform | 'all'>('all')
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  /** 卡片右键菜单（编辑/删除项目） */
  const [ctx, setCtx] = useState<{ x: number; y: number; project: Project } | null>(null)
  /** 右键「编辑项目」打开的项目编辑弹窗（ProjectModal 编辑模式） */
  const [editing, setEditing] = useState<Project | null>(null)

  // 点击任意处关闭右键菜单
  useEffect(() => {
    if (!ctx) return
    const close = () => setCtx(null)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [ctx])

  const openCtxMenu = (e: React.MouseEvent, project: Project) => {
    e.preventDefault()
    setCtx({ x: e.clientX, y: e.clientY, project })
  }

  /** 右键「删除项目」：确认后软删除进回收站（与编辑弹窗内删除一致） */
  const deleteFromCtx = async (project: Project) => {
    const ok = await confirmDialog({
      message: tModal('deleteConfirm', { name: project.name }),
      tone: 'danger'
    })
    if (ok !== 'ok') return
    await softDeleteProjects([project.id])
    showToast(t('common:movedToTrash'), { tone: 'info' })
  }

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return (projects ?? []).filter(
      (p) =>
        (platformFilter === 'all' || platformList(p.platform).includes(platformFilter)) &&
        (!kw || p.name.toLowerCase().includes(kw))
    )
  }, [projects, keyword, platformFilter])

  // ===== 拖拽排序：仅在未筛选时启用（避免筛选子集重排污染整体顺序） =====
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropHint, setDropHint] = useState<{ id: string; pos: 'before' | 'after' } | null>(null)
  const reorderable = !keyword.trim() && platformFilter === 'all'

  /** 拖动换位：整列重排 sortNo（步长 10），与侧边栏树排序口径一致 */
  const reorderProjects = async (fromId: string, toId: string, pos: 'before' | 'after') => {
    if (fromId === toId) return
    const ids = (projects ?? []).map((p) => p.id).filter((x) => x !== fromId)
    const i = ids.indexOf(toId)
    if (i < 0) return
    ids.splice(pos === 'before' ? i : i + 1, 0, fromId)
    for (let k = 0; k < ids.length; k++) {
      await db.projects.update(ids[k], { sortNo: (k + 1) * 10 })
    }
  }

  /** 卡片/行拖拽 props：axis 决定插入位置按横向（网格）还是纵向（列表）中点判断 */
  const cardDnd = (id: string, axis: 'x' | 'y'): CardDnd => {
    if (!reorderable) return {}
    return {
      dragging: dragId === id,
      dropPos: dropHint?.id === id ? dropHint.pos : null,
      handlers: {
        draggable: true,
        onDragStart: (e: DragEvent) => {
          setDragId(id)
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', id)
          e.dataTransfer.setDragImage(TRANSPARENT_DRAG_IMG, 0, 0)
        },
        onDragEnd: () => {
          setDragId(null)
          setDropHint(null)
        },
        onDragOver: (e: DragEvent) => {
          if (dragId === null || dragId === id) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          const rect = e.currentTarget.getBoundingClientRect()
          const pos =
            axis === 'x'
              ? e.clientX < rect.left + rect.width / 2
                ? ('before' as const)
                : ('after' as const)
              : e.clientY < rect.top + rect.height / 2
                ? ('before' as const)
                : ('after' as const)
          setDropHint((prev) => (prev?.id === id && prev.pos === pos ? prev : { id, pos }))
        },
        onDragLeave: (e: DragEvent) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return
          setDropHint((prev) => (prev?.id === id ? null : prev))
        },
        onDrop: (e: DragEvent) => {
          if (dragId === null || dragId === id) return
          e.preventDefault()
          const pos = dropHint?.pos ?? 'after'
          const fromId = dragId
          setDragId(null)
          setDropHint(null)
          void reorderProjects(fromId, id, pos)
        }
      }
    }
  }

  return (
    <div className="page project-list-page">
      {/* 顶部横幅（原型样式）：标题 + 副标题 + 右上新建按钮 + AI 插图 + 底部统计卡 */}
      <div className="rv2-hero projects-hero">
        <div className="rv2-hero-main">
          <h1 className="rv2-title">{t('title')}</h1>
          <p className="rv2-desc">{t('desc')}</p>
        </div>
        <button className="btn-primary projects-new-btn" onClick={() => setShowNew(true)}>
          {t('newProject')}
        </button>
        {/* AI 插图：浅色 / 深色双版本，absolute 贴右缘、尺寸固定不随窗口缩放 */}
        <img className="rv2-hero-art" src={heroBannerArtUrl} alt={t('artAlt')} draggable={false} />
        <img className="rv2-hero-art-dark" src={heroBannerArtDarkUrl} alt="" draggable={false} />
        <div className="projects-stat-row">
          <div className="projects-stat-card">
            <span className="stat-icon blue">
              <StatIcon kind="projects" />
            </span>
            <div className="projects-stat-body">
              <i>{t('allProjects')}</i>
              <b>
                {stats?.projectCount ?? 0}
                <small>{t('unitCount')}</small>
              </b>
            </div>
          </div>
          <div className="projects-stat-card">
            <span className="stat-icon orange">
              <StatIcon kind="pending" />
            </span>
            <div className="projects-stat-body">
              <i>{t('pendingAnnotations')}</i>
              <b>
                {stats?.pendingCount ?? 0}
                <small>{t('unitCount')}</small>
              </b>
            </div>
          </div>
          <div className="projects-stat-card">
            <span className="stat-icon green">
              <StatIcon kind="resolved" />
            </span>
            <div className="projects-stat-body">
              <i>{t('resolvedAnnotations')}</i>
              <b>
                {stats?.resolvedTotal ?? 0}
                <small>{t('unitCount')}</small>
              </b>
            </div>
          </div>
          <div className="projects-stat-card">
            <span className="stat-icon purple">
              <StatIcon kind="pages" />
            </span>
            <div className="projects-stat-body">
              <i>{t('pagesIncluded')}</i>
              <b>
                {stats?.pageCount ?? 0}
                <small>{t('unitCount')}</small>
              </b>
            </div>
          </div>
        </div>
      </div>

      <div className="filter-row">
        <div className="tabs">
          <button
            type="button"
            className={`tabs-item ${platformFilter === 'all' ? 'active' : ''}`}
            onClick={() => setPlatformFilter('all')}
          >
            {t('allPlatforms')}
          </button>
          {PLATFORM_KEYS.map((k) => (
            <button
              key={k}
              type="button"
              className={`tabs-item ${platformFilter === k ? 'active' : ''}`}
              onClick={() => setPlatformFilter(k)}
            >
              {t(`platform_${k}`)}
            </button>
          ))}
        </div>
        <div className="filter-right">
          <div className="filter-search">
            <span className="search-icon">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </span>
            <input
              className="input"
              placeholder={t('searchPlaceholder')}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
          </div>
          <div className="tabs tabs--icon">
            <button
              type="button"
              className={`tabs-item ${viewMode === 'grid' ? 'active' : ''}`}
              onClick={() => setViewMode('grid')}
              title={t('gridView')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="3" width="7" height="7" rx="1.5" />
                <rect x="14" y="3" width="7" height="7" rx="1.5" />
                <rect x="3" y="14" width="7" height="7" rx="1.5" />
                <rect x="14" y="14" width="7" height="7" rx="1.5" />
              </svg>
            </button>
            <button
              type="button"
              className={`tabs-item ${viewMode === 'list' ? 'active' : ''}`}
              onClick={() => setViewMode('list')}
              title={t('listView')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M8 6h13M8 12h13M8 18h13" />
                <circle cx="3.5" cy="6" r="1" fill="currentColor" stroke="none" />
                <circle cx="3.5" cy="12" r="1" fill="currentColor" stroke="none" />
                <circle cx="3.5" cy="18" r="1" fill="currentColor" stroke="none" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {viewMode === 'grid' ? (
        <div className="project-grid">
          {filtered.map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              dnd={cardDnd(p.id, 'x')}
              onContextMenu={(e) => openCtxMenu(e, p)}
            />
          ))}
        </div>
      ) : (
        <div className="project-rows">
          {filtered.map((p) => (
            <ProjectRow
              key={p.id}
              project={p}
              dnd={cardDnd(p.id, 'y')}
              onContextMenu={(e) => openCtxMenu(e, p)}
            />
          ))}
        </div>
      )}

      {projects?.length === 0 && !showNew && (
        <div className="empty-state">
          <p>{t('emptyNoProjects')}</p>
        </div>
      )}
      {!!projects?.length && filtered.length === 0 && (
        <div className="empty-state">
          <p>{t('emptyNoMatch')}</p>
        </div>
      )}

      {showNew && <ProjectModal onDone={() => setShowNew(false)} onCancel={() => setShowNew(false)} />}
      {editing && <ProjectModal project={editing} onDone={() => setEditing(null)} onCancel={() => setEditing(null)} />}

      {/* 卡片右键菜单：编辑项目 / 删除项目 */}
      {ctx && (
        <>
          <div
            className="modal-mask"
            style={{ position: 'fixed', zIndex: 9999, background: 'transparent' }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setCtx(null)
            }}
          />
          <div
            className="page-menu"
            style={{
              position: 'fixed',
              left: Math.min(ctx.x, window.innerWidth - 150),
              top: Math.min(ctx.y, window.innerHeight - 92),
              zIndex: 10000,
              minWidth: 132,
              background: 'var(--card-bg)',
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: 4,
              boxShadow: 'var(--shadow-pop)'
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="page-menu-item"
              style={ctxItemStyle(false)}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--fill-soft)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              onClick={() => {
                const p = ctx.project
                setCtx(null)
                setEditing(p)
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
              </svg>
              {t('editProject')}
            </button>
            <button
              className="page-menu-item"
              style={ctxItemStyle(true)}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--danger-soft)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              onClick={() => {
                const p = ctx.project
                setCtx(null)
                void deleteFromCtx(p)
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 6h18" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
              </svg>
              {t('deleteProject')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** 右键菜单项内联样式（.page-menu 无全局样式，与产品详情页 SetMenu 同款） */
function ctxItemStyle(danger: boolean): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    padding: '7px 10px',
    fontSize: 13,
    color: danger ? 'var(--danger)' : 'var(--text-2)',
    background: 'transparent',
    border: 'none',
    borderRadius: 7,
    cursor: 'pointer',
    textAlign: 'left'
  }
}
