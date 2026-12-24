import { useLiveQuery } from 'dexie-react-hooks'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db, genId, bySort, Platform, PLATFORM_LABELS, platformList, Folder } from '../db'
import DevBrowser, { type DevBrowserHandle } from '../components/DevBrowser'
import LinkInputModal from '../components/LinkInputModal'
import USelect from '../components/USelect'
import UTreeSelect, { type UTreeNode } from '../components/UTreeSelect'
import ProjectModal from '../components/ProjectModal'
import FolderModal from '../components/FolderModal'
import { SpecPlatIcon } from '../components/Layout'
import { FolderIconGlyph } from '../components/FolderIcon'
import { showToast } from '../components/Toast'
import { resolveDevViewport } from '../utils/groupCapture'

interface PickedImage {
  relativePath: string
  dataUrl: string
}

/** 对比组草稿（新建页多组创建）：每个槽位可上传图片，或经「Figma 自动采集 / 开发 URL 采集」
 *  弹窗输入链接即时采集回填；figmaUrl/devUrl 记录采集来源（有则随组落库供画布重新采集） */
interface GroupDraft {
  id: string
  /** 组名（可自定义）：空 = 未自定义，显示默认名预览并回退默认命名（首组页面名 / 其余「对比组 N」） */
  name: string
  /** Figma 采集来源链接（确认采集时写入；仅上传图片时为空） */
  figmaUrl: string
  /** 开发页采集来源链接（确认采集时写入；仅上传图片时为空） */
  devUrl: string
  design: PickedImage | null
  screenshot: PickedImage | null
}

/** 新建空白草稿：双槽位为空（上传或链接采集后即完备） */
const newGroupDraft = (): GroupDraft => ({
  id: genId(),
  name: '',
  figmaUrl: '',
  devUrl: '',
  design: null,
  screenshot: null
})

/** 文件夹下拉选项显示层级路径（如「设计规范 / AI 赋能」） */
function folderLabel(f: Folder, all: Folder[]): string {
  let label = f.name
  let cur = f
  const seen = new Set<string>()
  while (cur.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId)
    const parent = all.find((x) => x.id === cur.parentId)
    if (!parent) break
    label = `${parent.name} / ${label}`
    cur = parent
  }
  return label
}

/** 从应用配置读取 Figma PAT（与自动走查面板同源：启用中的 MCP 服务 → 旧版 figmaMcp 兜底） */
function patFromConfig(cfg: Record<string, unknown>): string {
  const mcps = (cfg.mcps as { pat?: string; enabled?: boolean }[] | undefined) ?? []
  // 仅读取已启用服务的 PAT（enabled 缺省视为启用）
  const withPat = mcps.find((m) => m.enabled !== false && m.pat && m.pat.trim())
  if (withPat) return withPat.pat!.trim()
  const legacy = cfg.figmaMcp as { pat?: string } | undefined
  return legacy?.pat?.trim() ?? ''
}

/** 等待隐藏采集画板挂载（首次点击后 React 提交 + webview 创建） */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

export default function NewWalkthrough() {
  const { t } = useTranslation('newWalkthrough')
  /** 路由携带项目时（/project/:projectId/new）为指定项目；/new 为通用入口（需先选择项目） */
  const routeProjectId = useParams<{ projectId: string }>().projectId
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const initialFolderId = searchParams.get('folderId') ?? ''

  const projects = useLiveQuery(async () => (await db.projects.toArray()).filter((p) => !p.deletedAt), [])
  const [projectId, setProjectId] = useState(routeProjectId ?? '')
  const effectiveProjectId = routeProjectId ?? projectId

  // ===== 端继承（项目端分类改造）：端视图入口 ?p=<端> 时端锁定；否则端选项限定项目声明端 =====
  const routePlatformParam = (searchParams.get('p') ?? '') as Platform
  const platInherited = !!routePlatformParam && (Object.keys(PLATFORM_LABELS) as Platform[]).includes(routePlatformParam)
  /** 当前所选项目的声明端（未声明端的旧项目回退全量端选项） */
  const curProject = useMemo(() => projects?.find((p) => p.id === effectiveProjectId), [projects, effectiveProjectId])
  const declaredPlats = useMemo(() => platformList(curProject?.platform), [curProject?.platform])
  const platOptions = declaredPlats.length ? declaredPlats : (Object.keys(PLATFORM_LABELS) as Platform[])

  // 端继承时端固定为入口端
  useEffect(() => {
    if (platInherited) setPlatform(routePlatformParam)
  }, [platInherited, routePlatformParam])

  // 选择项目/端选项变化时，当前端不在选项内则回退第一端（默认值跟随项目声明端）
  useEffect(() => {
    if (!platOptions.includes(platform)) setPlatform(platOptions[0])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveProjectId, declaredPlats.join(',')])

  const folders = useLiveQuery(
    async () =>
      effectiveProjectId
        ? (await db.folders.where('projectId').equals(effectiveProjectId).toArray()).filter((f) => !f.deletedAt)
        : [],
    [effectiveProjectId]
  )

  const [folderId, setFolderId] = useState(initialFolderId)
  const [pageName, setPageName] = useState('')
  const [platform, setPlatform] = useState<Platform>('h5')

  // 端跟随文件夹（页面端归属由所在端目录决定，与编辑弹窗端类型只读口径一致）：
  // 选择/切换文件夹时端同步为该文件夹生效端（直属 → 祖先根的端），避免 PC 端目录下建出移动端页面
  useEffect(() => {
    if (!folderId || !folders?.length) return
    let cur = folders.find((f) => f.id === folderId)
    const seen = new Set<string>()
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = folders.find((f) => f.id === cur!.parentId)
    }
    const folderPlat = cur?.platform as Platform | undefined
    if (folderPlat && folderPlat !== platform) setPlatform(folderPlat)
  }, [folderId, folders, platform])
  /** 对比组草稿（多组创建）：双槽位上传或链接采集，提交时按序落库 compareGroups，
   *  首组内容同步写页面级字段（旧读取路径兼容） */
  const [groups, setGroups] = useState<GroupDraft[]>([newGroupDraft()])
  /** 局部更新某组草稿（上传图片 / 确认采集链接 / 组名编辑） */
  const updateGroup = (gid: string, patch: Partial<GroupDraft>) =>
    setGroups((gs) => gs.map((g) => (g.id === gid ? { ...g, ...patch } : g)))
  /** 组名编辑态（点击组名进入编辑，Enter/失焦确认、Esc 取消）：目标组 + 编辑中的草稿值 */
  const [nameEdit, setNameEdit] = useState<{ gid: string; draft: string } | null>(null)
  /** 默认组名预览：首组跟随页面名（未填时按序号），其余按序号命名 */
  const defaultGroupName = (i: number) =>
    i === 0 ? pageName.trim() || t('groupNameN', { n: 1 }) : t('groupNameN', { n: i + 1 })
  /** 提交组名编辑：非空才写入（避免误触清空自定义名）；与其他组草稿重名时提示并不写入 */
  const commitNameEdit = () => {
    if (!nameEdit) return
    const trimmed = nameEdit.draft.trim()
    if (trimmed) {
      const dup = groups.some((g) => g.id !== nameEdit.gid && g.name.trim() === trimmed)
      if (dup) showToast(t('groupNameDuplicate'))
      else updateGroup(nameEdit.gid, { name: trimmed })
    }
    setNameEdit(null)
  }
  /** 下拉内快捷新建：项目 / 文件夹弹窗开关（创建成功后自动选中最新一条） */
  const [creatingProject, setCreatingProject] = useState(false)
  const [creatingFolder, setCreatingFolder] = useState(false)
  /** 新建文件夹的父级：节点「+」带入当前文件夹 id，footer 快捷新建为根级 */
  const [createParentId, setCreateParentId] = useState<string>()

  /** 项目弹窗保存完成：自动选中刚创建（createdAt 最新）的项目 */
  const afterProjectCreated = async () => {
    setCreatingProject(false)
    // Table.orderBy 需索引字段（createdAt 未建索引会抛错致选中失效），Table 也无 sortBy，故全量取出后按 createdAt 排序取最新
    const all = await db.projects.toArray()
    const latest = all.sort((a, b) => a.createdAt - b.createdAt)[all.length - 1]
    if (latest) setProjectId(latest.id)
  }

  /** 文件夹弹窗保存完成：自动选中当前项目下刚创建（createdAt 最新）的文件夹 */
  const afterFolderCreated = async () => {
    setCreatingFolder(false)
    if (!effectiveProjectId) return
    const created = await db.folders.where('projectId').equals(effectiveProjectId).sortBy('createdAt')
    const latest = created[created.length - 1]
    if (latest) setFolderId(latest.id)
  }

  /** 通用入口切换项目时清空文件夹选择（避免残留其他项目的文件夹） */
  useEffect(() => {
    setFolderId(routeProjectId ? initialFolderId : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveProjectId])

  /** 文件夹树形选项：同层按 bySort 排序、按 parentId 递归组树，首项为「未分组」；
   *  端分组项目按当前端过滤（端选择位于文件夹上方，旧数据文件夹无端字段时兜底项目第一端） */
  const folderTree = useMemo<UTreeNode[]>(() => {
    const sorted = [...(folders ?? [])].sort(bySort)
    const curPlat = platInherited ? routePlatformParam : platform
    const first = declaredPlats[0]
    const inPlat = (f: Folder) => !first || (f.platform ?? first) === curPlat
    const build = (parentId?: string): UTreeNode[] =>
      sorted
        .filter((f) => (f.parentId ?? undefined) === parentId && inPlat(f))
        .map((f) => {
          const children = build(f.id)
          return {
            value: f.id,
            label: f.name,
            icon: (
              // 无自定义色时回退 primary，与文件夹卡片（.folder-glyph）保持一致
              <span style={{ color: f.color ?? 'var(--primary)' }}>
                <FolderIconGlyph icon={f.icon} size={14} color={f.color} />
              </span>
            ),
            children: children.length ? children : undefined
          }
        })
    return [{ value: '', label: t('ungroupedOption') }, ...build(undefined)]
  }, [folders, t, declaredPlats, platInherited, routePlatformParam, platform])

  /** 按钮回显沿用层级全路径文案（如「设计规范 / AI 赋能」） */
  const selectedFolder = (folders ?? []).find((f) => f.id === folderId)
  const folderDisplay = selectedFolder ? folderLabel(selectedFolder, folders ?? []) : undefined

  /** 点击「选择图片」按钮：系统文件选择器，选中后立即落盘并回填对应组（设计稿改为上传时清除画板尺寸基准） */
  const pickImage = async (gid: string, target: 'design' | 'screenshot') => {
    const result = await window.electronAPI.selectImage()
    if (!result) return
    if (target === 'design') figmaFrameSizeRef.current.delete(gid)
    updateGroup(gid, target === 'design' ? { design: result } : { screenshot: result })
  }

  /** 拖拽悬停中的上传位（`${gid}#design` / `${gid}#screenshot`），用于高亮边框 */
  const [dragTarget, setDragTarget] = useState('')

  /** 粘贴图片落到指定组的上传位：dataUrl 经 saveDataUrl 落盘 images/ 换取 relativePath（与选择图片同契约；设计稿改为上传时清除画板尺寸基准） */
  const applyPastedImage = async (gid: string, target: 'design' | 'screenshot', dataUrl: string) => {
    try {
      const relativePath = await window.electronAPI.saveDataUrl(dataUrl)
      if (target === 'design') figmaFrameSizeRef.current.delete(gid)
      updateGroup(gid, target === 'design' ? { design: { relativePath, dataUrl } } : { screenshot: { relativePath, dataUrl } })
    } catch {
      setCaptureErr(t('pasteFailed'))
    }
  }

  /** 上传区粘贴：剪贴板中的图片项 → dataURL，填充对应上传位（点选上传区聚焦后 Cmd/Ctrl+V 触发） */
  const handleBoxPaste = (e: ClipboardEvent<HTMLDivElement>, gid: string, target: 'design' | 'screenshot') => {
    const item = Array.from(e.clipboardData?.items ?? []).find((it) => it.type.startsWith('image/'))
    if (!item) return
    e.preventDefault()
    const file = item.getAsFile()
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyPastedImage(gid, target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /** 上传区拖拽放下：取首个图片文件 → dataURL，与粘贴共用同一落盘管线 */
  const handleBoxDrop = (e: DragEvent<HTMLDivElement>, gid: string, target: 'design' | 'screenshot') => {
    e.preventDefault()
    setDragTarget('')
    const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith('image/'))
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyPastedImage(gid, target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /* ===== 自动采集（选择图片按钮右侧）===== */
  const devRef = useRef<DevBrowserHandle | null>(null)
  /** Figma 自动采集成功时记录画板尺寸，供开发 URL 采集对齐视口宽与整页基准高 */
  const figmaFrameSizeRef = useRef(new Map<string, { width: number; height: number }>())
  /** 进行中的采集（组 + 目标）：同时仅允许一个采集任务，按钮按组回显「采集中…」 */
  const [capturing, setCapturing] = useState<{ gid: string; kind: 'figma' | 'dev' } | null>(null)
  const [captureErr, setCaptureErr] = useState('')
  /** 链接输入弹窗：记录目标组与采集目标（figma=设计稿 / dev=开发截图），确认后写链接并立即采集 */
  const [linkModal, setLinkModal] = useState<{ gid: string; kind: 'figma' | 'dev' } | null>(null)
  /** 首次点击「开发 URL 采集」后挂载的隐藏采集画板（fixed + 透明 + 不挡交互，采集管线与自动走查一致） */
  const [devCaptureUrl, setDevCaptureUrl] = useState('')
  const [devViewport, setDevViewport] = useState({ width: 1440, height: 900 })
  /** 窗口可视尺寸（resize 同步）：webview 元素超出窗口的部分不参与合成，capturePage 只能
      截到合成区内容 → 拼接把切片拉伸到声明尺寸 → 内容整体放大且模糊（自动走查面板同款机制） */
  const [stageWin, setStageWin] = useState({ w: window.innerWidth, h: window.innerHeight })
  useEffect(() => {
    const onResize = (): void => setStageWin({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  /** 画板视觉缩放：容器与 webview 元素按 devViewport × stageScale 摆放（完整落在窗口合成区内），
      guest 内容经 zoom=stageScale 缩小渲染，布局宽仍等于设计基准宽 */
  const devStageScale = useMemo(
    () => Math.min(1, stageWin.w / devViewport.width, stageWin.h / devViewport.height),
    [stageWin, devViewport]
  )

  /** Figma 自动采集：按链接拉取画板截图落盘并回填该组设计稿（链接经弹窗确认后传入并写入草稿） */
  const captureDesign = async (gid: string, urlRaw: string) => {
    const g = groups.find((x) => x.id === gid)
    const figRaw = urlRaw.trim()
    if (!g || !figRaw || capturing) return
    setCaptureErr('')
    setCapturing({ gid, kind: 'figma' })
    try {
      const cfg = await window.electronAPI.getConfig()
      const pat = patFromConfig(cfg)
      if (!pat) throw new Error(t('errNoPat'))
      const figmaUrl2 = /^https?:\/\//i.test(figRaw) ? figRaw : `https://${figRaw}`
      const res = await window.electronAPI.figmaFetchDesign({ pat, figmaUrl: figmaUrl2 })
      if (!res.ok || !res.data) throw new Error(res.message || t('captureFailed'))
      const buf = await (await fetch(res.data.screenshotDataUrl)).arrayBuffer()
      const relPath = await window.electronAPI.saveImage(buf, 'png')
      const fs = res.data.frameSize
      if (fs?.width) figmaFrameSizeRef.current.set(gid, fs)
      updateGroup(gid, { design: { relativePath: relPath, dataUrl: res.data.screenshotDataUrl } })
    } catch (e) {
      setCaptureErr(e instanceof Error ? e.message : t('captureFailed'))
    } finally {
      setCapturing(null)
    }
  }

  /** 开发 URL 自动采集：隐藏挂载 DevBrowser 加载页面 → runCapture 整页截图（视口按设计稿图片
      实际尺寸还原，缺省 1440×900），按组落图（链接经弹窗确认后传入并写入草稿） */
  const captureDevShot = async (gid: string, urlRaw: string) => {
    const g = groups.find((x) => x.id === gid)
    const raw = urlRaw.trim()
    if (!g || !raw || capturing) return
    setCaptureErr('')
    setCapturing({ gid, kind: 'dev' })
    try {
      // 视口按设计稿图片实际尺寸还原（@2x 稿除以画板逻辑宽换算）；读不到回退画板尺寸 → 1440
      const vp = await resolveDevViewport({
        designDataUrl: g.design?.dataUrl ?? null,
        figmaUrl: g.figmaUrl.trim() || null,
        cachedFrame: figmaFrameSizeRef.current.get(gid) ?? null
      })
      // 视口高钳到窗口可视高（单片高度只影响切片大小，整页总高由设计基准高独立控制，
      // 与自动走查面板 stageVp 同口径）；整页基准高仍传 vp.height
      setDevViewport({ width: vp.width, height: Math.min(900, stageWin.h) })
      setDevCaptureUrl(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`)
      // 首次采集需等 React 提交 + webview 创建；页面就绪由 runCapture 内部等待（20s 超时）
      for (let i = 0; i < 100 && !devRef.current; i++) await wait(100)
      const browser = devRef.current
      if (!browser) throw new Error(t('captureFailed'))
      const cap = await browser.runCapture(true, vp.height || undefined)
      if (!cap.screenshotDataUrl) throw new Error(t('captureFailed'))
      const buf = await (await fetch(cap.screenshotDataUrl)).arrayBuffer()
      const relPath = await window.electronAPI.saveImage(buf, 'png')
      updateGroup(gid, { screenshot: { relativePath: relPath, dataUrl: cap.screenshotDataUrl } })
    } catch (e) {
      setCaptureErr(e instanceof Error ? e.message : t('captureFailed'))
    } finally {
      setCapturing(null)
    }
  }

  /** 组内容完备：双槽位均有图（上传或采集落盘均可）；所有组完备才可创建 */
  const groupReady = (g: GroupDraft) => g.design !== null && g.screenshot !== null

  /** 链接弹窗确认：写入对应来源链接并立即采集（图与链接同步落草稿） */
  const confirmLink = (url: string) => {
    if (!linkModal) return
    const { gid, kind } = linkModal
    setLinkModal(null)
    updateGroup(gid, kind === 'figma' ? { figmaUrl: url } : { devUrl: url })
    void (kind === 'figma' ? captureDesign(gid, url) : captureDevShot(gid, url))
  }

  /** 同层级命名查重：同一项目、同一文件夹下的其他页面同名时提示并支持跳转 */
  const duplicatePage = useLiveQuery(() => {
    const t = pageName.trim()
    if (!effectiveProjectId || !t) return undefined
    return db.pages
      .filter(
        (p) =>
          !p.deletedAt && // 回收站软删页面不占用名称（同名页面可再建；回收站行删除时自动加序号后缀）
          p.projectId === effectiveProjectId &&
          (p.folderId ?? '') === (folderId || '') &&
          p.pageName === t
      )
      .first()
  }, [pageName, effectiveProjectId, folderId])

  const canSubmit =
    effectiveProjectId !== '' && pageName.trim() !== '' && !duplicatePage && groups.every(groupReady)

  /** 提交时归一化链接：未带协议时按用途补协议头（Figma 用 https，开发页面用 http） */
  const normUrl = (raw: string, scheme: 'https' | 'http') => {
    const v = raw.trim()
    return v && !/^https?:\/\//i.test(v) ? `${scheme}://${v}` : v
  }

  const handleSubmit = async () => {
    if (!effectiveProjectId || !canSubmit) return
    const pageId = genId()
    const first = groups[0]
    const base = Date.now()
    // 页面级字段写入首组内容（图片路径与采集链接有则写）：旧读取路径（导出报告、默认组兜底迁移等）继续可用
    await db.pages.add({
      id: pageId,
      folderId: folderId || undefined,
      projectId: effectiveProjectId,
      pageName: pageName.trim(),
      platform,
      figmaUrl: first.figmaUrl.trim() ? normUrl(first.figmaUrl, 'https') : undefined,
      devUrl: first.devUrl.trim() ? normUrl(first.devUrl, 'http') : undefined,
      designImagePath: first.design!.relativePath,
      screenshotPath: first.screenshot!.relativePath,
      status: 'reviewing',
      createdAt: base
    })
    // 对比组按草稿顺序落库：createdAt 递增保证首组为所在域最早（工作台默认激活第一组）；
    // 双图路径必写，采集来源链接有则随组写入（供画布重新采集与自动走查）；
    // 组名取自定义名，未填时首组沿用页面名、其余按序号命名，与工作台内建组口径一致
    await db.compareGroups.bulkAdd(
      groups.map((g, i) => ({
        id: genId(),
        pageId,
        name: g.name.trim() || (i === 0 ? pageName.trim() : t('groupNameN', { n: i + 1 })),
        designImagePath: g.design!.relativePath,
        screenshotPath: g.screenshot!.relativePath,
        ...(g.figmaUrl.trim() ? { figmaUrl: normUrl(g.figmaUrl, 'https') } : {}),
        ...(g.devUrl.trim() ? { devUrl: normUrl(g.devUrl, 'http') } : {}),
        createdAt: base + i
      }))
    )
    // 全部组均带双采集链接（图片来自自动采集）：直达自动走查并自动发起，免二次点击「开始走查」
    const autoWalk = groups.every((g) => g.figmaUrl.trim() !== '' && g.devUrl.trim() !== '')
    navigate(`/project/${effectiveProjectId}/page/${pageId}${autoWalk ? '?view=auto&autostart=1' : ''}`)
  }

  return (
    <div className="page">
      <div className="page-header">
        <div className="settings-head-left">
          {/* 返回按钮：样式与设置页一致，返回进入前的页面（如最近访问） */}
          <button type="button" className="settings-close" title={t('back')} onClick={() => navigate(-1)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
          <h1>{t('title')}</h1>
        </div>
      </div>

      <div className="card wizard-body">
        {/* 通用入口（/new）：先选择项目（下拉底部可快捷新建），再选择所属文件夹 */}
        {!routeProjectId && (
          <>
            <label className="field-label">{t('projectLabel')}</label>
            <USelect
              value={projectId}
              onChange={setProjectId}
              placeholder={t('selectProjectFirst')}
              options={[
                { value: '', label: t('selectProjectFirst') },
                ...[...(projects ?? [])].sort(bySort).map((p) => ({ value: p.id, label: p.name }))
              ]}
              footer={
                <button type="button" className="btn-text u-select-create" onClick={() => setCreatingProject(true)}>
                  ＋ {t('createProject')}
                </button>
              }
            />
          </>
        )}

        <label className="field-label">{t('platformLabel')}</label>
        {platInherited ? (
          // 端视图进入：端跟随项目端分类入口锁定，不再手动选择
          <div className="plat-inherit-hint">
            <SpecPlatIcon platformKey={routePlatformParam} />
            <span className="pih-name">{t(`platform_${routePlatformParam}`)}</span>
            <span className="pih-desc">{t('platformInherited')}</span>
          </div>
        ) : (
          <div className="segmented">
            {platOptions.map((k) => (
              <button
                key={k}
                type="button"
                className={`segment-item${platform === k ? ' active' : ''}`}
                onClick={() => {
                  if (k === platform) return
                  setPlatform(k)
                  // 切端后文件夹树按当前端过滤，原文件夹不属于新端时清空选择
                  const f = (folders ?? []).find((x) => x.id === folderId)
                  if (f && declaredPlats.length && (f.platform ?? declaredPlats[0]) !== k) setFolderId('')
                }}
              >
                <SpecPlatIcon platformKey={k} />
                {t(`platform_${k}`)}
              </button>
            ))}
          </div>
        )}

        <label className="field-label">{t('folderLabel')}</label>
        <UTreeSelect
          value={folderId}
          onChange={setFolderId}
          placeholder={effectiveProjectId ? t('ungrouped') : t('selectProjectFirst')}
          displayLabel={folderDisplay}
          nodes={folderTree}
          // 节点右侧「+」：在当前文件夹下新建子文件夹（footer 快捷新建为根级）
          onNodeCreate={(v) => {
            setCreateParentId(v)
            setCreatingFolder(true)
          }}
          footer={
            <button
              type="button"
              className="btn-text u-select-create"
              disabled={!effectiveProjectId}
              title={effectiveProjectId ? undefined : t('selectProjectFirst')}
              onClick={() => {
                setCreateParentId(undefined)
                setCreatingFolder(true)
              }}
            >
              ＋ {t('createFolder')}
            </button>
          }
        />

        <label className="field-label">{t('pageNameLabel')}</label>
        <input
          className="input"
          placeholder={t('pageNamePlaceholder')}
          value={pageName}
          onChange={(e) => setPageName(e.target.value)}
        />
        {duplicatePage && (
          <div className="dup-hint">
            <span>{t('duplicatePageMsg')}</span>
            <button
              type="button"
              className="btn-text"
              onClick={() => navigate(`/project/${effectiveProjectId}/page/${duplicatePage.id}`)}
            >
              {t('openPage')}
            </button>
          </div>
        )}

        <label className="field-label">{t('groupsLabel')}</label>
        {groups.map((g, i) => (
          <div className="group-draft" key={g.id}>
            <div className="group-draft-head">
              {/* 组名双态：显示态（默认名次色预览 + 悬停铅笔）→ 点击进入编辑态（Enter/失焦确认、Esc 取消） */}
              {nameEdit?.gid === g.id ? (
                <input
                  className="group-draft-name-edit"
                  value={nameEdit.draft}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setNameEdit({ gid: g.id, draft: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitNameEdit()
                    else if (e.key === 'Escape') setNameEdit(null)
                  }}
                  onBlur={commitNameEdit}
                  title={t('groupNameTip')}
                  maxLength={40}
                  spellCheck={false}
                />
              ) : (
                <button
                  type="button"
                  className={`group-draft-name${g.name ? '' : ' is-default'}`}
                  title={t('groupNameTip')}
                  onClick={() => setNameEdit({ gid: g.id, draft: g.name })}
                >
                  <span className="gdn-text">{g.name || defaultGroupName(i)}</span>
                  <svg
                    className="gdn-pencil"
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
                    <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                  </svg>
                </button>
              )}
              {groups.length > 1 && (
                <button
                  type="button"
                  className="group-draft-del"
                  title={t('removeGroup')}
                  onClick={() => setGroups((gs) => gs.filter((x) => x.id !== g.id))}
                >
                  ×
                </button>
              )}
            </div>

            <div className="upload-row">
                <div
                  className={`upload-box${dragTarget === `${g.id}#design` ? ' dragover' : ''}`}
                  tabIndex={0}
                  onPaste={(e) => handleBoxPaste(e, g.id, 'design')}
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragTarget(`${g.id}#design`)
                  }}
                  onDragLeave={(e) => {
                    // 只在真正拖出上传区时清除高亮（划过内部子元素会触发 dragleave，按 relatedTarget 过滤）
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragTarget('')
                  }}
                  onDrop={(e) => handleBoxDrop(e, g.id, 'design')}
                >
                  <p className="field-label">{t('designLabel')}</p>
                  <div className="upload-actions">
                    <button className="btn-primary" onClick={() => pickImage(g.id, 'design')}>
                      {t('chooseImage')}
                    </button>
                    {/* Figma 自动采集：弹窗输入画板链接，确认后即时采集并回填设计稿 */}
                    <button
                      className="btn-secondary"
                      disabled={!!capturing}
                      title={g.figmaUrl.trim() || undefined}
                      onClick={() => setLinkModal({ gid: g.id, kind: 'figma' })}
                    >
                      {capturing?.gid === g.id && capturing.kind === 'figma' ? t('capturing') : t('captureFromFigma')}
                    </button>
                  </div>
                  <span className="upload-hint">{t('uploadHint')}</span>
                  {g.design && (
                    <div className="image-preview">
                      <img src={g.design.dataUrl} alt={t('designAlt')} />
                      <span className="ok-label">{t('uploaded')}</span>
                      <button
                        type="button"
                        className="preview-del"
                        title={t('removeImage')}
                        onClick={() => {
                          figmaFrameSizeRef.current.delete(g.id)
                          updateGroup(g.id, { design: null })
                        }}
                      >
                        ×
                      </button>
                    </div>
                  )}
                </div>
                <div
                  className={`upload-box${dragTarget === `${g.id}#screenshot` ? ' dragover' : ''}`}
                  tabIndex={0}
                  onPaste={(e) => handleBoxPaste(e, g.id, 'screenshot')}
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragTarget(`${g.id}#screenshot`)
                  }}
                  onDragLeave={(e) => {
                    // 只在真正拖出上传区时清除高亮（划过内部子元素会触发 dragleave，按 relatedTarget 过滤）
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragTarget('')
                  }}
                  onDrop={(e) => handleBoxDrop(e, g.id, 'screenshot')}
                >
                  <p className="field-label">{t('screenshotLabel')}</p>
                  <div className="upload-actions">
                    <button className="btn-primary" onClick={() => pickImage(g.id, 'screenshot')}>
                      {t('chooseImage')}
                    </button>
                    {/* 开发 URL 采集：弹窗输入页面链接，确认后走与自动走查同一采集管线；
                        需先有设计稿（视口对齐/长图基准），缺失时提示先采集设计稿 */}
                    <button
                      className="btn-secondary"
                      disabled={!!capturing}
                      title={g.devUrl.trim() || undefined}
                      onClick={() => {
                        if (!g.design) {
                          showToast(t('devNeedDesignFirst'))
                          return
                        }
                        setLinkModal({ gid: g.id, kind: 'dev' })
                      }}
                    >
                      {capturing?.gid === g.id && capturing.kind === 'dev' ? t('capturing') : t('captureFromDev')}
                    </button>
                  </div>
                  <span className="upload-hint">{t('uploadHint')}</span>
                  {g.screenshot && (
                    <div className="image-preview">
                      <img src={g.screenshot.dataUrl} alt={t('screenshotAlt')} />
                      <span className="ok-label">{t('uploaded')}</span>
                      <button
                        type="button"
                        className="preview-del"
                        title={t('removeImage')}
                        onClick={() => updateGroup(g.id, { screenshot: null })}
                      >
                        ×
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
        ))}
        {/* 追加一组：空白双槽位草稿 */}
        <div>
          <button type="button" className="btn-text" onClick={() => setGroups((gs) => [...gs, newGroupDraft()])}>
            ＋ {t('addGroupDraft')}
          </button>
        </div>
        {captureErr && <div className="capture-err">{captureErr}</div>}

        <div className="wizard-actions">
          <button className="btn-secondary" onClick={() => navigate(-1)}>
            {t('cancel')}
          </button>
          <button className="btn-primary" onClick={handleSubmit} disabled={!canSubmit}>
            {t('startWalkthrough')}
          </button>
        </div>
      </div>

      {/* 下拉内快捷新建：复用项目 / 文件夹完整创建弹窗，成功后自动选中新条目 */}
      {creatingProject && (
        <ProjectModal onDone={afterProjectCreated} onCancel={() => setCreatingProject(false)} />
      )}
      {creatingFolder && effectiveProjectId && (
        <FolderModal
          projectId={effectiveProjectId}
          parentId={createParentId}
          platform={platInherited ? routePlatformParam : platform}
          platforms={declaredPlats.length ? declaredPlats : undefined}
          onDone={afterFolderCreated}
          onCancel={() => setCreatingFolder(false)}
        />
      )}

      {/* 链接输入弹窗：Figma 自动采集 / 开发 URL 采集共用，确认后立即采集回填槽位 */}
      {linkModal && (
        <LinkInputModal
          title={linkModal.kind === 'figma' ? t('linkFigmaTitle') : t('linkDevTitle')}
          desc={linkModal.kind === 'figma' ? t('linkFigmaDesc') : t('linkDevDesc')}
          placeholder={linkModal.kind === 'figma' ? t('linkFigmaPlaceholder') : t('linkDevPlaceholder')}
          scheme={linkModal.kind === 'figma' ? 'https' : 'http'}
          initialValue={(() => {
            const g = groups.find((x) => x.id === linkModal.gid)
            return (linkModal.kind === 'figma' ? g?.figmaUrl : g?.devUrl) ?? ''
          })()}
          confirmText={t('linkConfirm')}
          cancelText={t('cancel')}
          onConfirm={confirmLink}
          onCancel={() => setLinkModal(null)}
        />
      )}

      {/* 隐藏采集画板：开发 URL 自动采集用。容器与 webview 元素按 devViewport × stageScale 摆放
          （元素完整落在窗口合成区内——超窗部分不参与合成，capturePage 截不到），guest 内容经
          zoom=stageScale 缩小渲染，布局宽仍为设计基准宽，与自动走查隐藏画板同一套已验证配置。
          采集走 DevBrowser 内置管线（整页拼接 / guest 布局自校正），加载失败透传到采集错误提示 */}
      {devCaptureUrl && (
        <div
          aria-hidden
          style={{
            position: 'fixed',
            left: 0,
            top: 0,
            width: devViewport.width * devStageScale,
            height: devViewport.height * devStageScale,
            opacity: 0,
            pointerEvents: 'none',
            zIndex: -1,
            overflow: 'hidden'
          }}
        >
          <DevBrowser
            ref={devRef}
            url={devCaptureUrl}
            viewport={devViewport}
            displayScale={devStageScale}
            hideBar
            hideScrollbar
            onFail={setCaptureErr}
          />
        </div>
      )}
    </div>
  )
}
