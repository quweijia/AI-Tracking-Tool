import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, genId, softDeleteGroups, type Platform, type WalkthroughPage } from '../db'
import { PlatformIcon } from './PlatformBadge'
import LinkInputModal from './LinkInputModal'
import DevShotCapturer, { CAPTURE_GUARD_MS, type DevCaptureResult, type DevShotCapturerHandle } from './DevShotCapturer'
import { fetchDesignShot, fetchFrameSize, resolveDevUrl, resolveDevViewport } from '../utils/groupCapture'
import { showToast } from './Toast'

/** 组槽位图片草稿：relativePath 供落库，dataUrl 供预览 */
type SlotImage = { relativePath: string; dataUrl?: string }

/** 对比组草稿：gid 为 db 主键（新组为本地 genId，保存时落库） */
interface GroupDraft {
  gid: string
  name: string
  figmaUrl: string
  devUrl: string
  design: SlotImage | null
  screenshot: SlotImage | null
}

/** 已有组图片路径 → 槽位草稿（readImage 预览；文件缺失时仅保留 relativePath） */
const readImageRef = async (relPath: string): Promise<SlotImage> => ({
  relativePath: relPath,
  dataUrl: (await window.electronAPI.readImage(relPath)) ?? undefined
})

interface Props {
  page: WalkthroughPage
  /** 保存编辑后的页面信息：对比组由组件内部直接落库，页面级字段取首组内容同步
   *  （与新建页「首组内容写页面字段」口径一致；figmaUrl/devUrl 组内无链接时保留页面原值） */
  onSave: (fields: {
    pageName: string
    platform: Platform
    figmaUrl?: string
    devUrl?: string
    designImagePath?: string
    screenshotPath?: string
  }) => void
  onCancel: () => void
  /** 删除页面（含确认交互，由父级实现）；不传则不显示左下角删除按钮 */
  onDelete?: () => void
}

/** 编辑走查页面：页面名称、端类型 + 页面对比组模块（与新建页对比组模块同构：
 *  组名双态编辑、双槽位 选择图片/Figma 采集/开发 URL 采集、增删组，保存落库 compareGroups） */
export default function EditPageModal({ page, onSave, onCancel, onDelete }: Props) {
  const { t: tp } = useTranslation('editPageModal')
  const { t: tg } = useTranslation('compareWorkbench')
  const { t: tn } = useTranslation('newWalkthrough')
  const [pageName, setPageName] = useState(page.pageName)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')

  /** 页面下全部对比组（软删过滤、按创建序），作为对比组模块初始数据 */
  const dbGroups = useLiveQuery(
    () => db.compareGroups.where('pageId').equals(page.id).filter((g) => !g.deletedAt).sortBy('createdAt'),
    [page.id]
  )
  /** 草稿列表：dbGroups 首次到达时初始化（读已有图为预览），此后与 db 脱钩，保存时统一落库 */
  const [drafts, setDrafts] = useState<GroupDraft[] | null>(null)
  useEffect(() => {
    if (!dbGroups || drafts) return
    void (async () => {
      const list = await Promise.all(
        dbGroups.map(async (g) => ({
          gid: g.id,
          name: g.name,
          figmaUrl: g.figmaUrl ?? '',
          devUrl: g.devUrl ?? '',
          design: g.designImagePath ? await readImageRef(g.designImagePath) : null,
          screenshot: g.screenshotPath ? await readImageRef(g.screenshotPath) : null
        }))
      )
      setDrafts(list)
    })()
  }, [dbGroups, drafts])

  /** 组名双态编辑：{gid, draft}；Enter/失焦确认、Esc 取消（同新建页交互） */
  const [nameEdit, setNameEdit] = useState<{ gid: string; draft: string } | null>(null)
  /** 拖拽悬停中的上传位（`${gid}#design|screenshot`），高亮边框 */
  const [dragTarget, setDragTarget] = useState('')

  /** 链接输入弹窗目标（figma / dev），采集互斥占位与错误提示 */
  const [linkModal, setLinkModal] = useState<{ gid: string; kind: 'figma' | 'dev' } | null>(null)
  const [capturing, setCapturing] = useState<{ gid: string; kind: 'figma' | 'dev' } | null>(null)
  const [captureErr, setCaptureErr] = useState('')
  /** Figma 画板尺寸（按组缓存）：开发采集对齐视口宽与整页基准高 */
  const frameSizeRef = useRef<Map<string, { width: number; height: number }>>(new Map())
  /** 开发页采集器挂载目标（单实例：capturing 互斥保证同时仅一组采集）+ 重挂载计数 */
  const [devCap, setDevCap] = useState<{ gid: string; url: string } | null>(null)
  const [devCapNonce, setDevCapNonce] = useState(0)
  const [devVp, setDevVp] = useState<{ width: number; height?: number }>({ width: 1440 })
  const capturerRef = useRef<DevShotCapturerHandle | null>(null)

  // Esc 关闭：链接弹窗打开 / 采集中 / 保存中禁用（避免误触中断输入或采集）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (linkModal || capturing || saving) return
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, linkModal, capturing, saving])

  /** 新组默认名：对比组1、对比组2…（与新建页同一文案） */
  const defaultGroupName = (i: number) => tn('groupNameN', { n: i + 1 })

  const updateGroup = (gid: string, patch: Partial<GroupDraft>) => {
    setDrafts((ds) => (ds ?? []).map((d) => (d.gid === gid ? { ...d, ...patch } : d)))
  }

  /** 提交组名编辑：非空且 trim 后写入；与其他组草稿重名时提示并不写入（drafts 已含已有组映射） */
  const commitGroupName = () => {
    if (!nameEdit) return
    const trimmed = nameEdit.draft.trim()
    if (trimmed) {
      const dup = (drafts ?? []).some((d) => d.gid !== nameEdit.gid && d.name.trim() === trimmed)
      if (dup) showToast(tg('groupCreateDuplicate'))
      else updateGroup(nameEdit.gid, { name: trimmed })
    }
    setNameEdit(null)
  }

  /** 新增一组：空白双槽位草稿（gid 本地生成，保存时落库） */
  const addGroup = () => {
    setDrafts((ds) => [
      ...(ds ?? []),
      { gid: genId(), name: '', figmaUrl: '', devUrl: '', design: null, screenshot: null }
    ])
  }

  /** 系统对话框选择图片，填充对应上传位（设计稿改为上传时清除该组画板尺寸基准） */
  const pickImage = async (gid: string, target: 'design' | 'screenshot') => {
    const result = await window.electronAPI.selectImage()
    if (!result) return
    setSaveErr('')
    if (target === 'design') frameSizeRef.current.delete(gid)
    updateGroup(gid, target === 'design' ? { design: result } : { screenshot: result })
  }

  /** 拖入/粘贴的图片落盘：dataUrl 经 saveDataUrl 换取 relativePath（与选择图片同契约；设计稿改为上传时清除该组画板尺寸基准） */
  const applyImage = async (gid: string, target: 'design' | 'screenshot', dataUrl: string) => {
    try {
      const relativePath = await window.electronAPI.saveDataUrl(dataUrl)
      setSaveErr('')
      if (target === 'design') frameSizeRef.current.delete(gid)
      updateGroup(gid, target === 'design' ? { design: { relativePath, dataUrl } } : { screenshot: { relativePath, dataUrl } })
    } catch {
      setCaptureErr(tg('groupPasteFailed'))
    }
  }

  /** 上传位粘贴：剪贴板图片项 → dataURL（点选上传位聚焦后 Cmd/Ctrl+V 触发） */
  const handleBoxPaste = (e: ClipboardEvent<HTMLDivElement>, gid: string, target: 'design' | 'screenshot') => {
    const item = Array.from(e.clipboardData?.items ?? []).find((it) => it.type.startsWith('image/'))
    if (!item) return
    e.preventDefault()
    const file = item.getAsFile()
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyImage(gid, target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /** 上传位拖拽放下：取首个图片文件 → dataURL，与粘贴共用同一落盘管线 */
  const handleBoxDrop = (e: DragEvent<HTMLDivElement>, gid: string, target: 'design' | 'screenshot') => {
    e.preventDefault()
    setDragTarget('')
    const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith('image/'))
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') void applyImage(gid, target, reader.result)
    }
    reader.readAsDataURL(file)
  }

  /** Figma 自动采集：预读画板尺寸（记录开发采集视口基准）→ 拉图落盘 → 回填设计稿槽位 */
  const captureDesign = (gid: string, url: string): void => {
    if (capturing) return
    setCapturing({ gid, kind: 'figma' })
    setCaptureErr('')
    void (async () => {
      try {
        const size = await fetchFrameSize(url)
        if (size?.width) frameSizeRef.current.set(gid, { width: size.width, height: size.height ?? 0 })
        const dataUrl = await fetchDesignShot(url)
        const relativePath = await window.electronAPI.saveDataUrl(dataUrl)
        updateGroup(gid, { design: { relativePath, dataUrl } })
      } catch (e) {
        setCaptureErr(e instanceof Error ? e.message : String(e))
      } finally {
        setCapturing(null)
      }
    })()
  }

  /** 链接弹窗确认（Figma）：记录来源链接并立即采集 */
  const confirmFigmaLink = (gid: string, url: string): void => {
    setLinkModal(null)
    updateGroup(gid, { figmaUrl: url })
    captureDesign(gid, url)
  }

  /** 链接弹窗确认（开发页）：记录来源链接后启动采集 */
  const confirmDevLink = (gid: string, url: string): void => {
    setLinkModal(null)
    updateGroup(gid, { devUrl: url })
    startDevCapture(gid, url)
  }

  /** 启动开发采集：占用采集互斥位后按设计稿槽位图片实际尺寸还原视口（读不到回退画板尺寸 / 1440），挂载采集器 */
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
      setCaptureErr(tg('capTimeout'))
      setCapturing(null)
    }, CAPTURE_GUARD_MS)
  }
  useEffect(() => disarmCapGuard, [])
  const startDevCapture = (gid: string, raw: string): void => {
    setCapturing({ gid, kind: 'dev' })
    setCaptureErr('')
    armCapGuard()
    void (async () => {
      const draft = (drafts ?? []).find((d) => d.gid === gid)
      const vp = await resolveDevViewport({
        designDataUrl: draft?.design?.dataUrl ?? null,
        figmaUrl: draft?.figmaUrl.trim() || null,
        cachedFrame: frameSizeRef.current.get(gid) ?? null
      })
      setDevVp(vp)
      setDevCap({ gid, url: resolveDevUrl(raw) ?? raw })
      setDevCapNonce((n) => n + 1)
    })()
  }

  /** 重新采集：总是弹链接输入框（预填该组上次链接），可改 URL 后重采 */
  const redoDevCapture = (gid: string): void => {
    if (capturing) return
    const draft = (drafts ?? []).find((d) => d.gid === gid)
    if (!draft?.design) {
      showToast(tg('capNeedDesignFirst'))
      return
    }
    setLinkModal({ gid, kind: 'dev' })
  }

  /** 开发页采集成功：落盘并回填开发截图槽位（采集器随空槽位条件收起） */
  const handleShotCaptured = (result: DevCaptureResult): void => {
    const gid = devCap?.gid
    if (!gid) return
    void (async () => {
      try {
        const relativePath = await window.electronAPI.saveDataUrl(result.dataUrl)
        updateGroup(gid, { screenshot: { relativePath, dataUrl: result.dataUrl } })
        setCaptureErr('')
      } catch (e) {
        setCaptureErr(e instanceof Error ? e.message : String(e))
      } finally {
        disarmCapGuard()
        setCapturing(null)
      }
    })()
  }

  /** 开发页采集失败：展示错误并保留采集器（可重试） */
  const handleShotFailed = (message: string): void => {
    disarmCapGuard()
    setCaptureErr(message)
    setCapturing(null)
  }

  /** 开发页重试：强制重挂载采集器重新采集（保持采集互斥占用，完成/失败后释放） */
  const retryShot = (): void => {
    if (!devCap) return
    setCaptureErr('')
    setCapturing({ gid: devCap.gid, kind: 'dev' })
    armCapGuard()
    setDevCapNonce((n) => n + 1)
  }

  /** 保存：页名非空 + 至少一组 + 每组双图完备；软删被移除的组、更新已有组、落库新组，
   *  页面级字段取首组内容同步（链接缺省保留页面原值），与新建页建页口径一致 */
  const canSave = pageName.trim().length > 0 && (drafts?.length ?? 0) >= 1 && (drafts ?? []).every((d) => d.design && d.screenshot)

  const handleSave = async () => {
    if (!canSave || saving) return
    const list = drafts ?? []
    setSaving(true)
    setSaveErr('')
    try {
      // 保存语义以草稿为准：草稿中被移除的组按软删落库（走查引擎按 deletedAt 过滤）
      const keep = new Set(list.map((d) => d.gid))
      const removed = (dbGroups ?? []).filter((g) => !keep.has(g.id)).map((g) => g.id)
      if (removed.length) await softDeleteGroups(removed)
      for (let i = 0; i < list.length; i++) {
        const d = list[i]
        const fig = d.figmaUrl.trim()
        const dev = d.devUrl.trim()
        const payload = {
          name: d.name.trim() || defaultGroupName(i),
          designImagePath: d.design!.relativePath,
          screenshotPath: d.screenshot!.relativePath,
          // 本地上传图无采集逻辑宽：清空字段，画布测量按图物理像素
          shotViewportWidth: undefined,
          ...(fig ? { figmaUrl: fig } : {}),
          ...(dev ? { devUrl: resolveDevUrl(dev) ?? dev } : {})
        }
        const exists = (dbGroups ?? []).some((g) => g.id === d.gid)
        if (exists) await db.compareGroups.update(d.gid, payload)
        else
          await db.compareGroups.add({
            id: d.gid,
            pageId: page.id,
            createdAt: Date.now() + i,
            ...payload
          })
      }
      const first = list[0]
      onSave({
        pageName: pageName.trim(),
        platform: page.platform,
        figmaUrl: first.figmaUrl.trim() || page.figmaUrl || undefined,
        devUrl: first.devUrl.trim() || page.devUrl || undefined,
        designImagePath: first.design!.relativePath,
        screenshotPath: first.screenshot!.relativePath
      })
      showToast(tg('groupSavedToast'), { tone: 'success' })
      onCancel()
    } catch (e) {
      setSaveErr(String(e))
      setSaving(false)
    }
  }

  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => e.target === e.currentTarget && !linkModal && !capturing && !saving && onCancel()}
    >
      <div className="modal group-slots-modal">
        <h3>{tp('title')}</h3>

        <label className="field-label">{tp('nameLabel')}</label>
        <input
          className="input"
          autoFocus
          placeholder={tp('namePlaceholder')}
          value={pageName}
          onChange={(e) => setPageName(e.target.value)}
        />

        <label className="field-label">{tp('platformLabel')}</label>
        {/* 端类型只读展示当前端（与新建走查端锁定提示同构）：页面端归属由所在端目录决定，弹窗内不提供切换 */}
        <div className="plat-inherit-hint">
          <PlatformIcon platform={page.platform} />
          <span className="pih-name">{tp(`platform_${page.platform}`)}</span>
        </div>

        {/* 页面对比组模块：与新建页对比组模块同构（组名双态、双槽位上传/采集、增删组）；
            来源链接采集在槽位按钮内完成，页面级链接由首组同步（不再单列输入框） */}
        <label className="field-label">{tn('groupsLabel')}</label>
        {(drafts ?? []).map((g, i) => (
          <div className="group-draft" key={g.gid}>
            <div className="group-draft-head">
              {/* 组名双态：显示态（默认名次色预览 + 悬停铅笔）→ 点击进入编辑态（Enter/失焦确认、Esc 取消） */}
              {nameEdit?.gid === g.gid ? (
                <input
                  className="group-draft-name-edit"
                  value={nameEdit.draft}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setNameEdit({ gid: g.gid, draft: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      commitGroupName()
                    } else if (e.key === 'Escape') {
                      setNameEdit(null)
                    }
                  }}
                  onBlur={() => {
                    if (nameEdit) commitGroupName()
                  }}
                  title={tn('groupNameTip')}
                  maxLength={40}
                  spellCheck={false}
                />
              ) : (
                <button
                  type="button"
                  className={`group-draft-name${g.name ? '' : ' is-default'}`}
                  title={tn('groupNameTip')}
                  onClick={() => setNameEdit({ gid: g.gid, draft: g.name })}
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
              {(drafts?.length ?? 0) > 1 && (
                <button
                  type="button"
                  className="group-draft-del"
                  title={tn('removeGroup')}
                  onClick={() => setDrafts((ds) => (ds ?? []).filter((x) => x.gid !== g.gid))}
                >
                  ×
                </button>
              )}
            </div>

            <div className="upload-row">
              {/* 设计稿槽位：选择图片 / Figma 链接采集 / 粘贴 / 拖拽 */}
              <div
                className={`upload-box${dragTarget === `${g.gid}#design` ? ' dragover' : ''}`}
                tabIndex={0}
                onPaste={(e) => handleBoxPaste(e, g.gid, 'design')}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragTarget(`${g.gid}#design`)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragTarget('')
                }}
                onDrop={(e) => handleBoxDrop(e, g.gid, 'design')}
              >
                <p className="field-label">{tg('groupDesignLabel')}</p>
                <div className="upload-actions">
                  <button className="btn-primary" onClick={() => void pickImage(g.gid, 'design')}>
                    {tg('groupChooseImage')}
                  </button>
                  <button
                    className="btn-secondary"
                    disabled={!!capturing}
                    title={g.figmaUrl.trim() || undefined}
                    onClick={() => {
                      if (!capturing) setLinkModal({ gid: g.gid, kind: 'figma' })
                    }}
                  >
                    {capturing?.gid === g.gid && capturing.kind === 'figma' ? tg('gcCapturing') : tg('gcCapFigma')}
                  </button>
                </div>
                <span className="upload-hint">{tg('groupUploadHint')}</span>
                {g.design && (
                  <div className="image-preview">
                    <img src={g.design.dataUrl} alt={tg('groupDesignLabel')} />
                    <span className="ok-label">{tg('groupUploaded')}</span>
                    <button
                      type="button"
                      className="preview-del"
                      title={tg('groupRemoveImage')}
                      onClick={() => {
                        frameSizeRef.current.delete(g.gid)
                        updateGroup(g.gid, { design: null })
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
              {/* 开发截图槽位：选择图片 / 开发 URL 采集（需先有设计稿基准）/ 粘贴 / 拖拽；
                  采集进行中实时画面嵌入本框内（采到图后收起） */}
              <div
                className={`upload-box${dragTarget === `${g.gid}#screenshot` ? ' dragover' : ''}`}
                tabIndex={0}
                onPaste={(e) => handleBoxPaste(e, g.gid, 'screenshot')}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragTarget(`${g.gid}#screenshot`)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragTarget('')
                }}
                onDrop={(e) => handleBoxDrop(e, g.gid, 'screenshot')}
              >
                <p className="field-label">{tg('groupShotLabel')}</p>
                <div className="upload-actions">
                  <button className="btn-primary" onClick={() => void pickImage(g.gid, 'screenshot')}>
                    {tg('groupChooseImage')}
                  </button>
                  <button
                    className="btn-secondary"
                    disabled={!!capturing}
                    title={g.devUrl.trim() || undefined}
                    onClick={() => redoDevCapture(g.gid)}
                  >
                    {capturing?.gid === g.gid && capturing.kind === 'dev'
                      ? tg('gcCapturing')
                      : g.screenshot
                        ? tg('gcCapRedo')
                        : tg('gcCapDev')}
                  </button>
                </div>
                <span className="upload-hint">{tg('groupUploadHint')}</span>
                {devCap?.gid === g.gid && ((capturing?.gid === g.gid && capturing.kind === 'dev') || !!captureErr) && (
                  <div className="gc-live">
                    <DevShotCapturer
                      key={devCapNonce}
                      ref={capturerRef}
                      devUrl={devCap.url}
                      viewportWidth={devVp.width}
                      designHeight={devVp.height}
                      onCaptured={handleShotCaptured}
                      onFail={handleShotFailed}
                    />
                  </div>
                )}
                {g.screenshot && (
                  <div className="image-preview">
                    <img src={g.screenshot.dataUrl} alt={tg('groupShotLabel')} />
                    <span className="ok-label">{tg('groupUploaded')}</span>
                    <button
                      type="button"
                      className="preview-del"
                      title={tg('groupRemoveImage')}
                      onClick={() => updateGroup(g.gid, { screenshot: null })}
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
          <button type="button" className="btn-text" onClick={addGroup}>
            ＋ {tg('addGroup')}
          </button>
        </div>
        {(captureErr || saveErr) && (
          <div className="capture-err">
            {captureErr || saveErr}
            {captureErr && devCap && !capturing && (
              <button type="button" className="btn-bare gc-dev-retry" onClick={retryShot}>
                {tg('capRetry')}
              </button>
            )}
          </div>
        )}

        <div className="modal-actions">
          {onDelete && (
            <button className="btn-danger" onClick={onDelete}>
              {tp('deletePage')}
            </button>
          )}
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel} disabled={saving}>
            {tp('cancel')}
          </button>
          <button className="btn-primary" disabled={!canSave || saving || !!capturing} onClick={() => void handleSave()}>
            {saving || !!capturing ? tp('saving') : tp('save')}
          </button>
        </div>
      </div>

      {/* 链接输入弹窗：Figma 自动采集 / 开发 URL 采集共用，确认后立即采集回填槽位 */}
      {linkModal && (
        <LinkInputModal
          title={linkModal.kind === 'figma' ? tg('linkFigmaTitle') : tg('linkDevTitle')}
          desc={linkModal.kind === 'figma' ? tg('linkFigmaDesc') : tg('linkDevDesc')}
          placeholder={linkModal.kind === 'figma' ? tg('linkFigmaPlaceholder') : tg('linkDevPlaceholder')}
          scheme={linkModal.kind === 'figma' ? 'https' : 'http'}
          initialValue={(() => {
            const g = (drafts ?? []).find((x) => x.gid === linkModal.gid)
            return (linkModal.kind === 'figma' ? g?.figmaUrl : g?.devUrl) ?? ''
          })()}
          confirmText={tg('linkConfirm')}
          cancelText={tp('cancel')}
          onConfirm={(url) => (linkModal.kind === 'figma' ? confirmFigmaLink(linkModal.gid, url) : confirmDevLink(linkModal.gid, url))}
          onCancel={() => setLinkModal(null)}
        />
      )}
    </div>
  )
}
