import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { LayeredRunSummary, LayeredToleranceConfig, StructuredChecksConfig, StyleDiff, StyleNode, ToleranceConfig, WalkCheckOptions } from '../../../shared/types'
import {
  DEFAULT_STRUCTURED_CHECKS,
  DEFAULT_TOLERANCE,
  DEFAULT_WALK_CHECK_OPTIONS,
  LAYERED_TOLERANCE_KEY,
  STRUCTURED_CHECKS_KEY,
  WALK_ANALYSES,
  WALK_DIMENSIONS,
  A11Y_OPTIONAL_REASON,
  MISSING_OPTIONAL_REASON,
  applyWalkIssueLevels,
  normalizeLayeredTolerance,
  normalizeStructuredChecks,
  normalizeWalkCheckOptions
} from '../../../shared/types'
import {
  CATEGORY_UNSET,
  db,
  genId,
  isRegion,
  touchPage,
  aiAnnotationsToIssues,
  type CompareGroup,
  type Issue,
  type WalkthroughPage
} from '../db'
import { confirmDialog } from './ConfirmDialog'
import DevBrowser, { type DevBrowserHandle, isLoginUrl, MIN_GUEST_ZOOM } from './DevBrowser'
import MatchConfirmDrawer, { type PendingPair } from './MatchConfirmDrawer'
import ExemptResultDrawer from './ExemptResultDrawer'
import LayeredResultDrawer from './LayeredResultDrawer'
import { WalkCheckOptionsModal, WalkAdvancedModal } from './WalkOptionsModal'
import { buildSkillGuides, type SkillItemLite } from '../utils/skillGuide'
import SkillStatsPanel from './SkillStatsPanel'
import { appendWalkRun, readWalkRuns, type WalkRunRecord } from '../utils/skillStats'
import { deleteWalkSnapshot, loadWalkSnapshot, saveWalkSnapshot } from '../utils/walkSnapshotCache'
import {
  checkSpec,
  formatSpecSummary,
  loadProjectSpecTokens,
  type SpecCheckToken,
  type SpecViolation
} from '../spec/specCheck'
import { checkElements, type ElementFinding } from '../spec/elementCheck'
import { refineAiRects } from '../spec/aiRectRefine'
import { checkA11y, type A11yFinding } from '../spec/a11yCheck'
import { useAiTasksStore } from '../stores/aiTasks'
import { heronFrameCache, readHeronFrameMeta } from '../utils/heronFrame'

/** 自动走查技能选择持久化：last=上次选用的技能集（优先），default=全局默认绑定技能集（兜底） */
const SKILL_LAST_KEY = 'walkLastSkillIds'
const SKILL_DEFAULT_KEY = 'walkDefaultSkillIds'

/** 读取本地存储的技能 id 列表（JSON 字符串数组，异常时返回空） */
function readStoredSkillIds(key: string): string[] {
  try {
    const raw = localStorage.getItem(key)
    const arr = raw ? (JSON.parse(raw) as unknown) : null
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 低置信度阈值：低于该值的匹配对进入人工确认 */
const CONFIRM_THRESHOLD = 0.6

/** 走查视口高度（页面高度设置项已移除，采集时整页自动适配，预览用固定基准高度） */
const WALK_VP_HEIGHT = 900

/** 最近一次自动走查的采集缓存（按组缓存：双图 + 程序轨校验所需的设计稿/页面 DOM 根节点，应用重启后失效） */
type LastRunCache = {
  designDataUrl: string
  shotDataUrl: string
  designRoot?: unknown
  domRoot?: unknown
  viewport?: { width: number; height: number }
  /** 设计稿 Frame 尺寸（元素清单校验的设计稿坐标映射用） */
  frameSize?: { width: number; height: number }
}
const walkRunCache = new Map<string, LastRunCache>()

/** 弹窗回传的采集结果 */
interface WalkCapture {
  domRoot: { root: unknown } | unknown
  screenshotDataUrl: string
  viewport: { width: number; height: number }
  collected: number
  skipped: number
}

/** 弹窗回传监听器（模块级）：切换页面（组件卸载）后回传仍可达，后台任务继续处理 */
const walkHandlerRef: { current: ((cap: WalkCapture) => void) | null } = { current: null }
let walkListenerRegistered = false
function ensureWalkListener(): void {
  if (walkListenerRegistered) return
  walkListenerRegistered = true
  window.electronAPI.walkOnResult((cap) => walkHandlerRef.current?.(cap))
}

/** 登录流程结果监听器（模块级）：success=登录窗口已保存会话；closed=登录窗口被手动/超时关闭 */
const loginHandlerRef: { current: ((type: 'success' | 'closed') => void) | null } = { current: null }
let loginListenerRegistered = false
function ensureLoginListener(): void {
  if (loginListenerRegistered) return
  loginListenerRegistered = true
  window.electronAPI.walkOnLoginResult((type) => loginHandlerRef.current?.(type))
}

/** 从配置中取 Figma PAT（复用 MCP 管理的令牌字段） */
function patFromConfig(cfg: Record<string, unknown>): string {
  const mcps = (cfg.mcps as { pat?: string; enabled?: boolean }[] | undefined) ?? []
  // 仅读取已启用服务的 PAT（enabled 缺省视为启用）
  const withPat = mcps.find((m) => m.enabled !== false && m.pat && m.pat.trim())
  if (withPat) return withPat.pat!.trim()
  const legacy = cfg.figmaMcp as { pat?: string } | undefined
  return legacy?.pat?.trim() ?? ''
}

function toleranceFromConfig(cfg: Record<string, unknown>): ToleranceConfig {
  return { ...DEFAULT_TOLERANCE, ...((cfg.walkTolerance as Partial<ToleranceConfig>) ?? {}) }
}

function checkOptionsFromConfig(cfg: Record<string, unknown>): WalkCheckOptions {
  return normalizeWalkCheckOptions(cfg.walkCheckOptions as Partial<WalkCheckOptions> | undefined)
}

/** dataUrl → ArrayBuffer（保存截图到本地数据目录用） */
function dataUrlToBuffer(dataUrl: string): ArrayBuffer {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

/** 从 dataUrl 读取图片原始尺寸（手动上传设计稿作为采集视口基准用） */
function readImageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => reject(new Error('invalid image'))
    img.src = dataUrl
  })
}

/** 加载图片（失败返回 null：拾取内容校验的容错路径，取不到即视为校验不可用） */
function loadImageOrNull(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = dataUrl
  })
}

/** 图片指定区域重采样为 32×32 灰度阵列（0-1）：拾取内容比对的统一基准（消除分辨率差异） */
function regionGray32(img: HTMLImageElement, sx: number, sy: number, sw: number, sh: number): Float32Array | null {
  const N = 32
  try {
    const cv = document.createElement('canvas')
    cv.width = N
    cv.height = N
    const ctx = cv.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, N, N)
    const px = ctx.getImageData(0, 0, N, N).data
    const gray = new Float32Array(N * N)
    for (let i = 0; i < gray.length; i++) {
      const o = i * 4
      gray[i] = (0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2]) / 255
    }
    return gray
  } catch {
    return null
  }
}

/** 区域钳制到图片边界，越界后不足 8px 返回 null（区域不可信，跳过比对） */
function clampRegion(
  natW: number,
  natH: number,
  x: number,
  y: number,
  w: number,
  h: number
): [number, number, number, number] | null {
  const x1 = Math.max(0, x)
  const y1 = Math.max(0, y)
  const x2 = Math.min(natW, x + w)
  const y2 = Math.min(natH, y + h)
  if (x2 - x1 < 8 || y2 - y1 < 8) return null
  return [x1, y1, x2 - x1, y2 - y1]
}

/** 拾取内容一致性校验：拾取元素的 live 画面区域与截图同位置区域做像素比对（32×32 灰度
 *  平均绝对差，0-1）。页面在采集后发生变化（内容增删/位移）时两图错位，差异显著超渲染
 *  噪声基线（~0.02-0.05），阈值 0.12 判不一致。返回 false=不一致（仅提示重新采集，不拦截
 *  落库）；任一侧取不到、区域越界过小、绘制失败均视为一致（校验不可用 ≠ 内容不一致）。
 *  basisW 为截图侧布局宽（group.shotViewportWidth，采集时刻真实布局宽），frameBasisW 为
 *  live 帧侧布局宽（拾取基准宽，缺省与截图侧同）——两者可不同（采集窗口边框差 4px 等） */
async function verifyPickContent(
  shotUrl: string,
  frameUrl: string,
  basisW: number,
  el: { docRect: { left: number; top: number; width: number; height: number }; scroll: { x: number; y: number } },
  frameBasisW?: number
): Promise<boolean> {
  try {
    if (!shotUrl || !frameUrl || !(basisW > 0)) return true
    const [shot, frame] = await Promise.all([loadImageOrNull(shotUrl), loadImageOrNull(frameUrl)])
    if (!shot || !frame) return true
    // 截图侧：截图像素宽 / 截图布局宽 = 像素密度，文档坐标 × 密度 = 图内区域
    const ks = shot.naturalWidth / basisW
    const shotReg = clampRegion(
      shot.naturalWidth,
      shot.naturalHeight,
      el.docRect.left * ks,
      el.docRect.top * ks,
      el.docRect.width * ks,
      el.docRect.height * ks
    )
    if (!shotReg) return true
    // live 帧侧：帧覆盖拾取时刻 guest 视口（布局宽 = 拾取基准宽），文档坐标 − 滚动 = 视口坐标
    const kf = frame.naturalWidth / (frameBasisW && frameBasisW > 0 ? frameBasisW : basisW)
    const frameReg = clampRegion(
      frame.naturalWidth,
      frame.naturalHeight,
      (el.docRect.left - el.scroll.x) * kf,
      (el.docRect.top - el.scroll.y) * kf,
      el.docRect.width * kf,
      el.docRect.height * kf
    )
    if (!frameReg) return true
    const g1 = regionGray32(shot, shotReg[0], shotReg[1], shotReg[2], shotReg[3])
    const g2 = regionGray32(frame, frameReg[0], frameReg[1], frameReg[2], frameReg[3])
    if (!g1 || !g2) return true
    let sum = 0
    for (let i = 0; i < g1.length; i++) sum += Math.abs(g1[i] - g2[i])
    return sum / g1.length < 0.12
  } catch {
    return true
  }
}

/** 在采集时刻 DOM 快照（与开发截图同一次采集、同一文档坐标系）中找拾取元素的最佳匹配节点。
 *  动态站点拾取时活页已相对截图重排（deepseek 实测数十秒页脚位移 109px），活页 docRect 落到
 *  截图上必然偏移——此前「拾取标注偏下/偏移」的真正根因；快照节点坐标与截图严格同源，命中即
 *  精确对齐。策略：同标签（name 前缀）+ 宽度不离谱（防错配容器/兄弟节点）+ 位置就近
 *  （|Δx|+|Δy| ≤ 150）或文本互相包含（动态重排下文本是更强的身份信号，阈值放宽到 800）。
 *  未命中返回 null（调用方回落活页 docRect）。快照节点 x/y 为文档绝对坐标（采集时页面已滚动
 *  置顶，getBoundingClientRect + scrollX/Y） */
function matchSnapshotRect(
  root: unknown,
  tag: string,
  docRect: { left: number; top: number; width: number; height: number },
  text: string
): { x: number; y: number; width: number; height: number } | null {
  try {
    const t = tag.toLowerCase()
    const want = (text || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    let best: { score: number; x: number; y: number; width: number; height: number } | null = null
    const walk = (n: unknown): void => {
      const node = n as {
        name?: string
        text?: string
        x?: number
        y?: number
        width?: number
        height?: number
        children?: unknown[]
      }
      if (!node || typeof node !== 'object') return
      if (
        typeof node.name === 'string' &&
        typeof node.x === 'number' &&
        typeof node.y === 'number' &&
        typeof node.width === 'number' &&
        typeof node.height === 'number' &&
        node.width > 0 &&
        node.height > 0 &&
        node.name.toLowerCase().split('.')[0] === t
      ) {
        const sizeOk = node.width >= docRect.width / 3 - 8 && node.width <= docRect.width * 3 + 8
        if (sizeOk) {
          const d = Math.abs(node.x - docRect.left) + Math.abs(node.y - docRect.top)
          const nodeText = (node.text || '').replace(/\s+/g, ' ').trim()
          const textEq =
            want.length > 0 &&
            nodeText.length > 0 &&
            (nodeText === want || nodeText.includes(want) || want.includes(nodeText))
          const score = textEq ? d - 10_000 : d
          if ((textEq ? d <= 800 : d <= 150) && (!best || score < best.score)) {
            best = { score, x: node.x, y: node.y, width: node.width, height: node.height }
          }
        }
      }
      if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(root)
    // best 在闭包内赋值，TS 收窄不到非空类型，此处显式断言
    const hit = best as { score: number; x: number; y: number; width: number; height: number } | null
    return hit ? { x: hit.x, y: hit.y, width: hit.width, height: hit.height } : null
  } catch {
    return null
  }
}

/** 归一化矩形重叠度（IoU） */
function rectIoU(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

/** 元素清单发现类型 → 描述 i18n key */
const ELEMENT_DESC_KEY: Record<ElementFinding['kind'], string> = {
  'img-broken': 'elImgBroken',
  'element-missing': 'elMissing',
  'text-mismatch': 'elTextMismatch'
}

/** 无障碍发现类型 → 描述 i18n key */
const A11Y_DESC_KEY: Record<A11yFinding['kind'], string> = {
  'img-alt-missing': 'a11yImgAlt',
  'contrast-low': 'a11yContrast',
  'font-too-small': 'a11yFontSmall',
  'tap-target-small': 'a11yTapTarget',
  'input-no-label': 'a11yInputLabel'
}

/** 网页元素拾取 icon：光标箭头（工作台截图面板悬停菜单复用） */
export function PickElementIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z" />
      <path d="M13 13l6 6" />
    </svg>
  )
}

/** 引擎句柄：宿主（CompareWorkbench）横幅 AI 按钮与截图面板悬停菜单通过 ref 调用 */
export interface GroupWalkEngineHandle {
  /** 打开自定义检查项弹窗（AI 走查入口） */
  openCheckOptions: () => void
  /** 打开高级调试（结构化比对）弹窗 */
  openAdvanced: () => void
  /** 重采开发截图 */
  recaptureShot: () => void
  /** 开始走查（采集 + 校验 + AI 识别全链路） */
  startWalk: () => void
  /** 进入网页元素拾取模式（网页视图覆盖截图槽位，点选元素落库为问题） */
  startPickElement: () => void
  /** 取消元素拾取（等同页内 ESC）：宿主拾取按钮开关态的「关」路径 */
  cancelPickElement: () => void
  /** 统一退出拾取：同步复位引擎 overlay（picking/pickHold）+ 结束拾取脚本轮询（弹窗/采集类入口前置调用） */
  exitPickMode: () => void
}

interface GroupWalkEngineProps {
  page: WalkthroughPage
  /** 所属对比组：走查双图与链接按组存储（group.designImagePath/screenshotPath/figmaUrl/devUrl） */
  group: CompareGroup
  /** 组内现有问题（含手动标注与走查结果；引擎只读写 imgSet='walk' 的行） */
  issues: Issue[]
  /** 开发截图画布容器 ref（网页视图 overlay / 拾取模式 / 隐藏采集画板定位测量用） */
  shotSlotRef: RefObject<HTMLDivElement | null>
  /** 宿主画布缩放：拾取覆盖视图跟随该比例，避免拾取时右图视觉从放大态缩回 100% */
  zoom?: number
  /** 拾取元素落库后回调：宿主打开问题编辑弹窗 */
  onEditIssue: (issue: Issue) => void
  /** 拾取元素落库后回调（连续拾取用）：打开编辑弹窗并等待其关闭（保存/取消/删除均算关闭），
   *  resolve 后引擎自动恢复拾取等待下一次点击；未提供时退回 onEditIssue 不等待 */
  onEditIssueWait?: (issue: Issue) => Promise<void>
  /** 拾取模式变化外报：宿主拾取按钮据此切换开/关态 */
  onPickingChange?: (picking: boolean) => void
  /** 挂载后自动发起一次走查（导出报告等入口直达），只触发一次 */
  autoStart?: boolean
}

/**
 * 走查引擎（组域）：
 * 隐藏采集画板 + 登录会话流 + 走查主链路（采集 → Figma 设计稿 → 程序轨校验 + AI 识别落库）+ 网页元素拾取 + 结构化比对抽屉；
 * 走查结果（imgSet='walk'）与手动标注同画布合流展示，本组件不再渲染结果视图，由宿主主画布与问题清单承担。
 */
const GroupWalkEngine = forwardRef<GroupWalkEngineHandle, GroupWalkEngineProps>(function GroupWalkEngine(
  { page, group, issues, shotSlotRef, onEditIssue, onEditIssueWait, onPickingChange, autoStart = false, zoom = 1 },
  ref
) {
  const { t } = useTranslation('autoWalkPanel')
  // 弹窗回传监听只注册一次（模块级），页面切换后回传仍可达
  ensureWalkListener()
  // 登录流程结果监听只注册一次（模块级），页面切换后回传仍可达
  ensureLoginListener()

  // 初始留空：DevBrowser 以 about:blank 挂载，待 beforeLoad 注入会话 profile 后再经 doLoad 加载真实地址
  const [loadedUrl, setLoadedUrl] = useState('')
  const [running, setRunning] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** 工具行消息槽（CompareWorkbench「展开设置」按钮左侧）：挂载后捕获 DOM 节点，消息经 Portal 渲染到该行 */
  const [msgSlot, setMsgSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setMsgSlot(document.getElementById('walk-msg-slot'))
  }, [])
  const [pendingPairs, setPendingPairs] = useState<PendingPair[] | null>(null)
  /** 内嵌 webview 页面加载完成（自动触发送走查的前提） */
  const [pageLoaded, setPageLoaded] = useState(false)
  /** pageLoaded 的实时镜像：onLoadingChange 在 React 渲染周期外回调，startWalk 跨 await
   *  （getConfig + Figma 画板尺寸，可达数秒）恢复时闭包里的 state 是发起那次渲染的旧值
   *  （autoStart 挂载即发起走查，旧值恒为 false），按 ref 判断才反映真实加载状态 */
  const pageLoadedRef = useRef(false)
  /** 内嵌采集中（防重复点击） */
  const [embedSending, setEmbedSending] = useState(false)
  /** 内嵌画板中 DevBrowser 句柄（reload / runCapture） */
  const devBrowserRef = useRef<DevBrowserHandle | null>(null)
  /** 待采集守卫：'walk'=完整走查采集（重拉 Figma + 校验 + AI），'shot'=仅重采开发截图；页面就绪即按模式发起（空态不自动预览/走查） */
  const pendingCaptureRef = useRef<'walk' | 'shot' | null>(null)
  /** 登录等待中（检测到登录页唤起登录窗口后）：banner 倒计时，超时取消本次走查 */
  const [loginWait, setLoginWait] = useState<{ until: number } | null>(null)
  const [loginLeftSec, setLoginLeftSec] = useState(0)
  const loginWaitRef = useRef(false)
  const loginTimerRef = useRef<number | null>(null)
  /** 登录页二次探测定时器与已重探标记（SPA 首屏跳转中间态不误判） */
  const probeTimerRef = useRef<number | null>(null)
  const probeRetryRef = useRef(false)
  /** 自定义检查项与容差（config 持久化） */
  const [checkOptions, setCheckOptions] = useState<WalkCheckOptions>(DEFAULT_WALK_CHECK_OPTIONS)
  /** 走查执行链读检查项走 ref：弹窗「开始 AI 走查」保存后立即发起，直接读 state 会命中批处理前的旧闭包 */
  const checkOptionsRef = useRef<WalkCheckOptions>(DEFAULT_WALK_CHECK_OPTIONS)
  const [tolerance, setTolerance] = useState<ToleranceConfig>(DEFAULT_TOLERANCE)
  const [checkOpen, setCheckOpen] = useState(false)
  const [tolOpen, setTolOpen] = useState(false)
  /** 自动走查技能集（模块1）：可选技能 + 本次选中（入口在自定义检查项弹窗内）；选中技能以指引文本注入 AI 识别 */
  const [skills, setSkills] = useState<SkillItemLite[]>([])
  const [skillIds, setSkillIds] = useState<string[]>([])
  /** 高级调试子开关（结构化尺寸 diff，默认关闭，config 持久化） */
  const [advancedDebug, setAdvancedDebug] = useState(false)
  /** 分层还原度判定开关（增量旁路，默认关闭，config 持久化） */
  const [layeredEnabled, setLayeredEnabled] = useState(false)
  /** 最近一次走查的分层旁路摘要（随消息条存活，不落库）；layeredOpen 控制明细抽屉显隐（关闭后可从消息条再次打开） */
  const [layeredResult, setLayeredResult] = useState<LayeredRunSummary | null>(null)
  const [layeredOpen, setLayeredOpen] = useState(false)
  /** 结构化对比增强配置（圆角 computed/父级追溯开关 + Hug 文本宽度判定模式，config 持久化） */
  const [structuredChecks, setStructuredChecks] = useState<StructuredChecksConfig>(DEFAULT_STRUCTURED_CHECKS)
  /** 最近一次结构化分析的圆角父级裁剪豁免项（随消息条存活，只读抽屉展示，不落库不进报告） */
  const [exemptDiffs, setExemptDiffs] = useState<StyleDiff[] | null>(null)
  const [exemptOpen, setExemptOpen] = useState(false)
  /** 自动走查独立双图（tab 内展示，与手动上传隔离） */
  const [walkDesignUrl, setWalkDesignUrl] = useState('')
  const [walkShotUrl, setWalkShotUrl] = useState('')
  /** 匹配到的 Figma 画板宽度（进入面板自动读取，内嵌画板视口跟随；未读到前为 null 兜底 1440） */
  const [figmaWidth, setFigmaWidth] = useState<number | null>(null)
  /** 匹配到的 Figma 画板高度（进入面板自动读取，内嵌画板视口高度默认取画板原始尺寸） */
  const [figmaHeight, setFigmaHeight] = useState<number | null>(null)
  /** 设计图原始尺寸（Figma 尺寸缺失/读取失败时的采集基准兜底；Heron 底图按 1x 元数据还原），随组设计图变化重读 */
  const [designSize, setDesignSize] = useState<{ width: number; height: number } | null>(null)
  /** 最近一次走查的采集缓存（程序轨校验复用，按组缓存），design 在前 */
  const lastRunRef = useRef<LastRunCache | null>(walkRunCache.get(group.id) ?? null)
  /** 技能效果统计面板展开开关 */
  const [statsOpen, setStatsOpen] = useState(false)
  /** 自动走查运行记录（localStorage 元信息，统计面板联查当前问题库） */
  const [walkRuns, setWalkRuns] = useState<WalkRunRecord[]>(() => readWalkRuns())
  /** 网页视图槽位：开发截图画布区的视口矩形（fixed overlay 定位用；webview DOM 节点不可 reparent，仅改容器定位） */
  const [webSlotRect, setWebSlotRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  /** 元素拾取进行中（拾取时网页视图以 overlay 覆盖截图槽位） */
  const [picking, setPicking] = useState(false)
  /** 拾取暂停：拾取标注的编辑弹窗打开期间置位——overlay 让位给弹窗（点击穿透到 modal-mask，
   *  层级压到 mask 之下），弹窗关闭后恢复拾取继续下一次点选 */
  const [pickHold, setPickHold] = useState(false)
  /** 拾取覆盖层标注回显用：整页拼接截图覆盖的文档高（截图像素反推，渲染态缓存） */
  const [shotDocH, setShotDocH] = useState(0)
  /** 拾取期间 guest 滚动位置（doc px，轮询同步）：覆盖层内回显标注需随滚动平移才与 live 页面对齐 */
  const [pickScrollY, setPickScrollY] = useState(0)
  /** 拾取状态外报给宿主：拾取按钮据此切换开/关样式与点击行为 */
  const onPickingChangeRef = useRef(onPickingChange)
  onPickingChangeRef.current = onPickingChange
  useEffect(() => {
    onPickingChangeRef.current?.(picking)
  }, [picking])
  /** 拾取期间宿主层 ESC 兜底退出：页内 ESC 依赖 webview 键盘焦点（未点击过画布时不聚焦），
   *  宿主监听保证任何焦点状态下都能退出拾取；编辑弹窗打开期间不接管（弹窗自身 ESC=关闭弹窗恢复拾取） */
  useEffect(() => {
    if (!picking || pickHold) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      devBrowserRef.current?.cancelPick()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [picking, pickHold])
  /** 拾取期间轮询 guest 滚动位置：覆盖层回显标注随滚动平移与 live 页面对齐（导航/重载后归零自动收敛） */
  useEffect(() => {
    if (!picking) {
      setPickScrollY(0)
      return
    }
    let alive = true
    const tick = () => {
      devBrowserRef.current
        ?.evaluate('window.scrollY||0')
        .then((v) => {
          if (alive) setPickScrollY(Number(v) || 0)
        })
        .catch(() => {})
    }
    tick()
    const timer = window.setInterval(tick, 200)
    return () => {
      alive = false
      window.clearInterval(timer)
      setPickScrollY(0)
    }
    // zoom/webSlotRect 变化（画布缩放）→ webFitScale 变 → webview 元素表面重设 bounds
    // （guest 布局尺寸不变），缩放瞬间仍可能触发滚动锚定调整；依赖它们让缩放变化时立即
    // 重取滚动位置，避免回显框暂态错位
  }, [picking, zoom, webSlotRect])

  // 组的 devUrl 变化（新建/编辑链接）：同步加载 URL 并清除待采集守卫
  useEffect(() => {
    setLoadedUrl(group.devUrl ?? '')
    pendingCaptureRef.current = null
    pageLoadedRef.current = false
    setPageLoaded(false)
  }, [group.devUrl, group.id])

  // 进入组 / 切换组：读取设计基准尺寸。优先 Figma 画板尺寸（视口宽度匹配）；
  // 无 Figma 链接 / 无 PAT / 读取失败时回退设计图原始尺寸（designSize），不阻断走查
  useEffect(() => {
    let cancelled = false
    setFigmaWidth(null)
    setFigmaHeight(null)
    const figUrl = (group.figmaUrl ?? '').trim()
    if (!figUrl) return
    void (async () => {
      try {
        const cfg = await window.electronAPI.getConfig()
        if (cancelled) return
        const pat = patFromConfig(cfg)
        if (!pat) {
          setMsg({ ok: false, text: t('errNoPat') })
          return
        }
        const size = await window.electronAPI.figmaNodeSize({ pat, figmaUrl: figUrl })
        if (cancelled) return
        if (size.ok && size.width) {
          setFigmaWidth(size.width)
          if (size.height) setFigmaHeight(size.height)
        } else {
          // 读取失败（链接无法识别/缺 node-id/图层无效等）：提示但走设计图尺寸兜底，不阻断
          setMsg({ ok: false, text: size.message })
        }
      } catch {
        // 请求异常（网络受限/超时）：静默走设计图尺寸兜底
      }
    })()
    return () => {
      cancelled = true
    }
  }, [group.figmaUrl, group.id, t])

  // ===== 初始化：读取配置 + 加载走查双图 =====
  useEffect(() => {
    void window.electronAPI.getConfig().then((c) => {
      checkOptionsRef.current = checkOptionsFromConfig(c)
      setCheckOptions(checkOptionsRef.current)
      setTolerance(toleranceFromConfig(c))
      setAdvancedDebug(c.walkAdvancedDebug === true)
      setLayeredEnabled(
        normalizeLayeredTolerance(c.walkLayeredTolerance as Partial<LayeredToleranceConfig> | undefined).enabled
      )
      setStructuredChecks(
        normalizeStructuredChecks(c.walkStructuredChecks as Partial<StructuredChecksConfig> | undefined)
      )
      // 加载技能列表 + 恢复上次选用的技能集（无记录回退全局默认绑定），过滤已删除 / 已停用的技能
      const skillList = ((c.skills as SkillItemLite[] | undefined) ?? []).filter((s) => s.enabled !== false)
      setSkills(skillList)
      const lastIds = readStoredSkillIds(SKILL_LAST_KEY).filter((id) => skillList.some((s) => s.id === id))
      setSkillIds(
        lastIds.length ? lastIds : readStoredSkillIds(SKILL_DEFAULT_KEY).filter((id) => skillList.some((s) => s.id === id))
      )
    })
  }, [])

  // 组走查双图路径变化（含首次进入）时加载；设计图同步读取原始尺寸作为采集基准兜底
  //（Heron 标注包底图为 2x PNG：优先按上传时持久化的 1x 逻辑尺寸还原，避免 readImageSize 误读）
  useEffect(() => {
    if (group.designImagePath) {
      void window.electronAPI.readImage(group.designImagePath).then((url) => setWalkDesignUrl(url ?? ''))
      const meta = readHeronFrameMeta()
      if (meta && meta.path === group.designImagePath) {
        setDesignSize(meta.size)
      } else {
        void window.electronAPI
          .readImage(group.designImagePath)
          .then((url) => (url ? readImageSize(url) : Promise.resolve(null)))
          .then((s) => setDesignSize(s))
          .catch(() => setDesignSize(null))
      }
    } else {
      setWalkDesignUrl('')
      setDesignSize(null)
    }
    if (group.screenshotPath) {
      void window.electronAPI.readImage(group.screenshotPath).then((url) => setWalkShotUrl(url ?? ''))
    } else {
      setWalkShotUrl('')
    }
  }, [group.designImagePath, group.screenshotPath, group.id])

  /** 走查轨问题（imgSet='walk'，与手动标注同画布合流展示，引擎只读写本轨） */
  const walkIssues = useMemo(() => issues.filter((i) => i.imgSet === 'walk'), [issues])
  /** 拾取产生的标注（elementSource='picker'）：拾取覆盖层内回显，避免重复拾取同一元素。
   *  num = 全量 issues 序号（过滤区域框后按创建时间排序，与画布/清单编号口径一致） */
  const pickMarks = useMemo(() => {
    const order = new Map(
      [...issues]
        .filter((i) => !isRegion(i))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((i, ix) => [i.id, ix + 1])
    )
    return walkIssues
      .filter((i) => i.elementSource === 'picker' && i.targetImage === 'screenshot' && i.shape === 'rect')
      .map((i) => ({ issue: i, num: order.get(i.id) ?? 0 }))
  }, [issues, walkIssues])

  /** 内嵌画板视口：宽度取 Figma 画板尺寸（未读到时回退设计图原始宽），高度取画板原始高度（未匹配回退设计图高/固定基准） */
  const previewVp = useMemo(() => {
    // designSize 是设计图 PNG 物理像素：2x Retina 导出（如 3848）在 Figma 尺寸未就绪/获取
    // 失败时被当布局宽兜底，guest 按物理像素重排 → 采集/拾取与既有截图坐标系整体错位。
    // 截图侧记录宽是采集时刻真实布局宽（截图即证据），兜底宽与之偏差超 1.5 倍时以记录为准
    const shotW = group.shotViewportWidth && group.shotViewportWidth > 0 ? group.shotViewportWidth : 0
    const fallbackW = designSize?.width ?? 1440
    return {
      width: figmaWidth ?? (shotW > 0 && fallbackW / shotW > 1.5 ? shotW : fallbackW),
      height: figmaHeight ?? designSize?.height ?? WALK_VP_HEIGHT
    }
  }, [figmaWidth, figmaHeight, designSize, group.shotViewportWidth])
  /** 采集目标高度：取 Figma 画板高度，未取到时回退设计图高度（仍无则由采集侧回退文档实际高度） */
  const captureTargetHeight = figmaHeight ?? designSize?.height ?? undefined

  /** 隐藏采集画板的窗口可视尺寸（resize 同步）：webview 元素可视范围若超出窗口，
   *  超出部分不参与合成，capturePage 只能截到合成区内容 → 拼接把视口内容拉伸到声明
   *  尺寸 → 整图畸变 → 标注错位。因此元素「视觉呈现」必须缩放钳制在窗口可视区内
   *  （stageScale），而 guest 视口尺寸保持设计基准（stageVp） */
  const [stageWin, setStageWin] = useState({ w: window.innerWidth, h: window.innerHeight })
  useEffect(() => {
    const onResize = (): void => setStageWin({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  /** 采集画板视口（隐藏画板容器与 DevBrowser viewport 均用它）：宽度必须等于设计基准宽——
   *  若钳制到窗口可视宽，页面会按窗口宽重排 → 内容相对设计稿整体放大、固定宽度布局右侧被裁、
   *  输出宽度 ≠ 设计稿宽度（实测：上传设计稿宽于窗口时开发截图呈「放大后裁剪」）。
   *  超窗部分由 stageScale 等比缩小视觉呈现解决；高度仍钳制到窗口可视高：超高 guest 表面可能
   *  超 GPU 纹理上限，且拼接总高已由设计基准高独立控制，视口高度只影响单片大小 */
  const stageVp = useMemo(
    () => ({ width: previewVp.width, height: Math.min(previewVp.height, stageWin.h) }),
    [previewVp, stageWin]
  )

  /** 画板视觉缩放：webview 元素布局尺寸 = stageVp（transform 不改变布局尺寸，guest 视口仍为
   *  设计基准尺寸），经 CSS transform 等比缩小到窗口可视区内——元素可视范围完整落在窗口合成区，
   *  capturePage 才能截到完整 guest 表面（与 BrowserPopupPage 缩放显示下整页截图同一机制） */
  const stageScale = useMemo(
    () => Math.min(1, stageWin.w / stageVp.width, stageWin.h / stageVp.height),
    [stageWin, stageVp]
  )
  /** 拼接截图覆盖文档高（渲染态）：拾取回显标注按「文档 px × webFitScale」定位需要此真源 */
  useEffect(() => {
    if (!walkShotUrl) {
      setShotDocH(0)
      return
    }
    let alive = true
    const img = new Image()
    img.onload = () => {
      if (alive) setShotDocH(img.naturalWidth > 0 ? (img.naturalHeight * stageVp.width) / img.naturalWidth : 0)
    }
    img.onerror = () => {
      if (alive) setShotDocH(0)
    }
    img.src = walkShotUrl
    return () => {
      alive = false
    }
  }, [walkShotUrl, stageVp.width])

  /** 批量落库（imgSet='walk'），并按来源去重：程序校验结果（Token/元素清单/a11y）优先，AI 视觉仅保留未被覆盖的 */
  const saveIssues = async (
    diffs: StyleDiff[],
    /** AI 视觉候选：已经 aiAnnotationsToIssues 转换为 Issue 行（测量换算 px、吸色已取样） */
    visualCandidates: Issue[],
    /** 额外去重基准：本次走查已先行落库的程序校验行（先于视觉轨落库） */
    specBase: Issue[] = []
  ): Promise<{ structured: number; visual: number; visualSaved: Issue[] }> => {
    const now = Date.now()
    const rows: Issue[] = diffs.map((d, i) => ({
      id: genId(),
      pageId: page.id,
      groupId: group.id,
      targetImage: 'screenshot',
      x: d.rect.x,
      y: d.rect.y,
      width: d.rect.width,
      height: d.rect.height,
      shape: d.colorHex ? 'picker' : 'rect',
      color: d.colorHex,
      description: d.description,
      severity: d.severity,
      category: d.category,
      status: 'pending',
      source: 'structured',
      imgSet: 'walk',
      figmaNodeId: d.figmaNodeId,
      domPath: d.domPath,
      matchConfidence: d.matchConfidence,
      createdAt: now + i
    }))
    const structuredRows = rows
    // 去重基准：结构化差异 + 已落库的规范校验行（同类别 + 区域重叠视为已覆盖）
    const dedupBase = [...structuredRows, ...specBase]
    // 视觉候选：与结构化差异（同类别 + 区域重叠）去重后保留
    for (const v of visualCandidates) {
      const covered = dedupBase.some((s) => s.category === v.category && rectIoU(s, v) > 0.2)
      if (covered) continue
      rows.push({ ...v, groupId: group.id })
    }
    if (rows.length) {
      await db.issues.bulkAdd(rows)
      void touchPage(page.id)
    }
    return {
      structured: structuredRows.length,
      visual: rows.length - structuredRows.length,
      /** 本次实际落库的视觉问题行（模块3 运行记录联查用） */
      visualSaved: rows.slice(structuredRows.length)
    }
  }

  /** 采集缓存惰性恢复：内存缓存缺失（应用重启）时从持久化快照回填 lastRunRef / walkRunCache。
   *  恢复的快照与开发截图严格同源（同一次采集）：拾取坐标锚定（matchSnapshotRect）、归一化
   *  基准（viewport）、直识程序校验在重启后继续可用，动态页面活页坐标漂移不再直接落库。
   *  返回当前可用缓存（无任何快照时返回原内存值，可能为 null） */
  const ensureWalkCache = async (): Promise<LastRunCache | null> => {
    const hit = walkRunCache.get(group.id) ?? null
    if (hit?.domRoot) return hit
    const persisted = await loadWalkSnapshot(group.id)
    if (!persisted?.domRoot) return hit
    // 单位污染检测：快照 viewport 必须与截图侧记录的逻辑宽同源（同一次采集）。实测设计图为
    // 2x 导出且 Figma 尺寸未就绪时采集，布局宽会落到设计图物理像素（3848 vs 记录 1924），
    // 快照整棵 DOM 树坐标系随之污染；重启后回填会让拾取把页面强制重排到错误宽度（画板尺寸
    // 突变、与截图不统一）。偏差超阈值时弃用并清除毒快照，回退到 figmaWidth/记录宽链条
    const shotW = group.shotViewportWidth && group.shotViewportWidth > 0 ? group.shotViewportWidth : 0
    if (shotW > 0 && persisted.viewport?.width && Math.abs(persisted.viewport.width - shotW) > 4) {
      void deleteWalkSnapshot(group.id)
      return hit
    }
    const merged: LastRunCache = {
      designDataUrl: hit?.designDataUrl || walkDesignUrl || '',
      shotDataUrl: hit?.shotDataUrl || walkShotUrl || '',
      designRoot: persisted.designRoot,
      domRoot: persisted.domRoot,
      viewport: persisted.viewport ?? hit?.viewport,
      frameSize: persisted.frameSize ?? hit?.frameSize
    }
    lastRunRef.current = merged
    walkRunCache.set(group.id, merged)
    return merged
  }

  // ===== 走查（横幅 AI 按钮 / 自动直达）：校验 → 加载页面 → 自动采集 =====
  const startWalk = async () => {
    // 采集进行中仍禁止；AI 识别中放行（确认后先中断旧任务再重走）
    if (embedSending) return
    // 拾取激活时先退出：采集/识别都与拾取会话互斥，overlay 不收起会残留叠加
    if (picking) exitPickMode()
    // 双图直识：组内双图已就位（创建/采集成功后落盘、上一轮走查结果）→ 不重读 Figma 设计稿、
    // 不重采开发 URL，直接复用采集快照跑程序轨校验 + AI 识别（快照随采集持久化，重启后仍可用）
    if (walkDesignUrl && walkShotUrl) {
      if (!(await confirmDialog({ message: t('rewalkConfirm'), tone: 'danger' }))) {
        return
      }
      // 中断本页进行中的 AI 任务（等待中的识别结果将被丢弃），避免旧结果写回新一轮
      useAiTasksStore
        .getState()
        .tasks.filter((tk) => tk.pageId === page.id && tk.status === 'running')
        .forEach((tk) => useAiTasksStore.getState().interrupt(tk.id))
      setRunning(true)
      setMsg({ ok: true, text: t('aiRunning') })
      try {
        const cfg = await window.electronAPI.getConfig()
        const cached = await ensureWalkCache()
        const lastRun: LastRunCache = {
          designDataUrl: walkDesignUrl,
          shotDataUrl: walkShotUrl,
          designRoot: cached?.designRoot,
          domRoot: cached?.domRoot,
          viewport:
            cached?.viewport ??
            {
              width: group.shotViewportWidth && group.shotViewportWidth > 0 ? group.shotViewportWidth : stageVp.width,
              height: stageVp.height
            },
          frameSize: designSize ?? cached?.frameSize
        }
        lastRunRef.current = lastRun
        walkRunCache.set(group.id, lastRun)
        // 程序轨校验：快照可用时直接复算（不重新采集）；快照缺失（旧数据未存档）时仅 AI 识别
        const prog = lastRun.domRoot
          ? await runProgramChecks(lastRun, cfg)
          : { specRows: [] as Issue[], elementRows: [] as Issue[], a11yRows: [] as Issue[], specToks: [] as SpecCheckToken[] }
        await runAiVisual(lastRun, cfg, [...prog.specRows, ...prog.elementRows, ...prog.a11yRows], prog.specToks)
      } finally {
        setRunning(false)
      }
      return
    }
    const devUrl = resolveDevUrl(group.devUrl ?? '')
    if (!devUrl) {
      setMsg({ ok: false, text: t('errNoDevUrl') })
      return
    }
    const figUrl = group.figmaUrl?.trim() ?? ''
    // 设计稿来源：优先 Figma 画板（每次重取最新设计稿）；无 Figma 链接 / 读取失败时
    // 回退组内已有设计图（新建组时自动采集 / 修改图片弹窗手动上传）
    if (!figUrl && !walkDesignUrl) {
      setMsg({ ok: false, text: t('errNoFigmaUrl') })
      return
    }
    if (walkDesignUrl || walkShotUrl) {
      if (!(await confirmDialog({ message: t('rewalkConfirm'), tone: 'danger' }))) {
        return
      }
    }
    // 识别中重新走查：先中断本页进行中的 AI 任务（等待中的识别结果将被丢弃），避免旧结果写回新一轮
    useAiTasksStore
      .getState()
      .tasks.filter((t) => t.pageId === page.id && t.status === 'running')
      .forEach((t) => useAiTasksStore.getState().interrupt(t.id))
    setRunning(true)
    setMsg({ ok: true, text: figUrl ? t('readingFigma') : t('readingManual') })
    try {
      const cfg = await window.electronAPI.getConfig()
      const pat = patFromConfig(cfg)
      if (!pat && figUrl) {
        setMsg({ ok: false, text: t('errNoPat') })
        return
      }
      // 重新走查：立即清空旧图（Figma 模式重取设计稿；回退模式保留组内设计图），新采集落库后由 effect 回填
      if (figUrl) setWalkDesignUrl('')
      setWalkShotUrl('')
      // 清空本组上一轮自动走查产出的全部标注问题（imgSet='walk'，含 AI 候选与拾取结果），
      // 新一轮从零重新标注；手动标注与定点分析（imgSet 缺省/manual）不受影响。
      // 后续各轨的「删旧插新」逻辑在此口径下自然变为空操作，无冲突。
      if (walkIssues.length) await db.issues.bulkDelete(walkIssues.map((i) => i.id))
      if (figUrl) {
        // 1. 轻量读取画板宽度（视口宽度自动匹配）；读取失败不阻断：回退组内设计图尺寸继续走查
        const size = await window.electronAPI.figmaNodeSize({ pat, figmaUrl: figUrl })
        if (!size.ok || !size.width) {
          if (!walkDesignUrl) {
            setMsg({ ok: false, text: size.message })
            return
          }
          setMsg({ ok: false, text: size.message })
        } else {
          setFigmaWidth(size.width)
          if (size.height) setFigmaHeight(size.height)
        }
      }
      // 2. 保存（规范化后的）链接到当前组，在下方内嵌画板加载页面后自动采集
      await db.compareGroups.update(group.id, figUrl ? { figmaUrl: figUrl, devUrl } : { devUrl })
      // 全局标记采集窗口（换 URL / 已加载 / 未加载三路发起共用）：从现在到采集回传之间按钮显示
      // 「正在走查中」，期间离开再返回也不会落回可重复点击的「开始走查」
      useAiTasksStore.getState().beginCapture(page.id)
      // 分支按 ref 判断而非闭包 state：autoStart 在挂载 effect 发起走查，await 画板尺寸期间
      // 上侧 effect 已写入 loadedUrl、页面可能已加载完成——按闭包旧值（loadedUrl=''/pageLoaded=false）
      // 会误入「换 URL」分支：setLoadedUrl 值不变不触发重新加载，pageLoaded 被置 false 后不再有
      // 加载完成事件 → 待采集守卫永远挂起（按钮卡「正在走查中」、banner 卡「正在读取画板尺寸」）
      if (devUrl !== loadedUrlRef.current) {
        // 换 URL：重新加载，pageLoaded 后由待采集 effect 接手
        pendingCaptureRef.current = 'walk'
        pageLoadedRef.current = false
        setPageLoaded(false)
        setLoadedUrl(devUrl)
      } else if (pageLoadedRef.current) {
        // 同一页面已加载：直接采集
        void runEmbeddedCapture()
      } else {
        // 同一页面未加载完成：reload，加载完成后由待采集 effect 接手
        pendingCaptureRef.current = 'walk'
        devBrowserRef.current?.reload()
      }
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setRunning(false)
    }
  }

  // 自动直达：autoStart=true 挂载即发起一次走查（ref 守卫防重复；前置校验复用 startWalk，
  // 缺设计稿来源等会以消息提示而非静默失败）
  const autoStartFired = useRef(false)
  useEffect(() => {
    if (!autoStart || autoStartFired.current) return
    autoStartFired.current = true
    void startWalk()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart])

  /** 规范校验违例 → 问题行（描述按当前语言拼装；坐标已归一化 0~1，与画布口径一致） */
  const violationToIssue = (v: SpecViolation, i: number): Issue => {
    const delta =
      v.deltaKind === 'deltaE'
        ? t('deltaE', { v: (v.deltaValue ?? 0).toFixed(1) })
        : v.deltaKind === 'px'
          ? t('deltaPx', { v: Math.round(Math.abs(v.deltaValue ?? 0)) })
          : t('styleMismatch')
    return {
      id: genId(),
      pageId: page.id,
      targetImage: 'screenshot',
      x: v.rect.x,
      y: v.rect.y,
      width: v.rect.width,
      height: v.rect.height,
      shape: 'rect',
      description: t('specIssueDesc', {
        prop: t(v.propKey),
        actual: v.actualText,
        token: v.tokenName,
        expected: v.expectedText,
        delta
      }),
      severity: v.severity,
      category: v.category,
      status: 'pending',
      source: 'spec',
      imgSet: 'walk',
      domPath: v.node.domPath,
      createdAt: Date.now() + i
    }
  }

  /** 元素清单发现 → 问题行（缺失元素框选在设计稿上，其余在开发截图；坐标已归一化 0~1） */
  const elementFindingToIssue = (f: ElementFinding, i: number): Issue => ({
    id: genId(),
    pageId: page.id,
    targetImage: f.targetImage,
    x: f.rect.x,
    y: f.rect.y,
    width: f.rect.width,
    height: f.rect.height,
    shape: 'rect',
    description: t(ELEMENT_DESC_KEY[f.kind], {
      text: f.designText ?? '',
      design: f.designText ?? '',
      dom: f.domText ?? ''
    }),
    severity: f.severity,
    category: f.category,
    status: 'pending',
    source: 'element',
    imgSet: 'walk',
    // 「组件缺失」类识别易误判 → 归入备选（P3）：默认不生成画布标注，勾选后加入清单；图片加载失败/文案不一致保持必标
    ...(f.kind === 'element-missing' ? { level: 'optional' as const, levelReason: MISSING_OPTIONAL_REASON } : {}),
    domPath: f.domPath ?? f.node?.domPath ?? f.designNode?.domPath,
    createdAt: Date.now() + i
  })

  /** 无障碍发现 → 问题行（统一标注在开发截图上） */
  const a11yFindingToIssue = (f: A11yFinding, i: number): Issue => ({
    id: genId(),
    pageId: page.id,
    targetImage: 'screenshot',
    x: f.rect.x,
    y: f.rect.y,
    width: f.rect.width,
    height: f.rect.height,
    shape: 'rect',
    description: t(A11Y_DESC_KEY[f.kind], { actual: f.actualText ?? '', expected: f.expectedText ?? '' }),
    severity: f.severity,
    category: f.category,
    status: 'pending',
    source: 'a11y',
    imgSet: 'walk',
    // 无障碍提示整体归入备选（P3）：设计稿与开发图视觉一致时属设计选型，仅作评审参考；该轨受检查项开关控制默认关闭
    level: 'optional',
    levelReason: A11Y_OPTIONAL_REASON,
    domPath: f.domPath ?? f.node.domPath,
    createdAt: Date.now() + i
  })

  /**
   * AI 视觉走查阶段：模型校验 → 注册后台任务 → aiAnnotate → 去重落库 → 收尾。
   * 完整采集链路（handleCaptured，携带程序轨三校验结果）与「双图直识」（startWalk 内组内双图已就位时，
   * 不重读 Figma 设计稿、不重采开发 URL）共用；progRows 传程序轨已落库问题行、specToks 传规范 Token。
   */
  const runAiVisual = async (
    lastRun: {
      designDataUrl: string
      shotDataUrl: string
      designRoot?: unknown
      domRoot?: unknown
      viewport?: { width: number; height: number }
      frameSize?: { width: number; height: number }
    },
    cfg: Record<string, unknown>,
    progRows: Issue[],
    specToks: SpecCheckToken[]
  ) => {
    /** 后台任务 id（注册前出错时为 null，catch 里按需上报失败） */
    let taskId: string | null = null
    try {
      // AI 视觉走查：按自定义检查项注入 prompt，标注设计规范问题（已停用的模型不参与）
      const models = ((cfg.aiModels as { id: string; enabled?: boolean }[] | undefined) ?? []).filter(
        (m) => m.enabled !== false
      )
      const modelId = (cfg.aiDefaultModelId as string | undefined) ?? models[0]?.id ?? ''
      if (!modelId) {
        const progCount = progRows.length
        setMsg({
          ok: false,
          text: progCount ? `${t('errNoModel')} ${t('progFound', { count: progCount })}` : t('errNoModel')
        })
        return
      }
      // 注册后台任务：切换页面不影响识别，返回页面时从这里恢复状态
      taskId = useAiTasksStore.getState().start(page.id, page.projectId, page.pageName, group.id)
      setMsg({ ok: true, text: t('aiRunning') })
      // 自动走查技能集：与手动标注页同一套拼接规则，把选中技能转为指引文本注入识别请求
      const skillGuides = buildSkillGuides(skills, skillIds)
      const res = await window.electronAPI.aiAnnotate({
        modelId,
        pageName: page.pageName,
        platformLabel: '',
        designDataUrl: lastRun.designDataUrl,
        shotDataUrl: lastRun.shotDataUrl,
        walkOptions: {
          dimensionLabels: WALK_DIMENSIONS.filter((d) => checkOptionsRef.current.dimensions.includes(d.key)).map(
            (d) => d.label
          ),
          depth: checkOptionsRef.current.depth,
          analysisLabels: WALK_ANALYSES.filter((a) => checkOptionsRef.current.analysis.includes(a.key)).map(
            (a) => a.label
          ),
          style: checkOptionsRef.current.style,
          specSummary: specToks.length ? formatSpecSummary(specToks) : undefined
        },
        skillGuides: skillGuides.length ? skillGuides : undefined
      })
      // 任务被用户中断：丢弃结果，不落库
      if (useAiTasksStore.getState().tasks.find((tk) => tk.id === taskId)?.status === 'interrupted') {
        useAiTasksStore.getState().clear(taskId)
        return
      }
      if (!res.ok) {
        // 失败信息由工作台顶部通知条（aiTasks 任务恢复提示）展示，卡片下不再重复提示
        useAiTasksStore.getState().finish(taskId, false, res.message)
        // 高级调试开启时，AI 失败也补跑一次结构化 diff（有精确还原调试需求的开发用）
        if (cfg.walkAdvancedDebug === true) await runStructured({ force: true })
        return
      }
      // 覆盖未审核的旧视觉候选后落库
      const unconfirmed = walkIssues.filter((i) => i.source === 'visual' && i.isAISuggested && !i.aiConfirmed)
      if (unconfirmed.length) await db.issues.bulkDelete(unconfirmed.map((i) => i.id))
      // 分级兜底：AI 显式 level 优先保留；缺失/对比度关键词兜底归入备选（P3，默认不生成画布标注）
      const leveled = applyWalkIssueLevels(res.issues ?? [])
      const optionalCount = leveled.filter((i) => i.level === 'optional').length
      if (leveled.length) {
        console.log(
          `[ISSUE_LEVEL] visual 轨分级：共 ${leveled.length} 条，其中 ${optionalCount} 条归入备选（默认不生成画布标注，勾选后加入清单）`
        )
      }
      // AI 结果转 Issue：测量标注换算 px、吸色标注双图取样，再与结构化差异去重落库
      const visualRows = await aiAnnotationsToIssues(
        page.id,
        leveled,
        lastRun.designDataUrl,
        lastRun.shotDataUrl,
        { imgSet: 'walk', shotLogicalWidth: lastRun.viewport?.width }
      )
      // AI 视觉框吸附到 DOM/Figma 真实元素矩形，消除模型坐标估算偏移
      refineAiRects(visualRows, {
        domRoot: lastRun.domRoot as StyleNode | null,
        viewport: lastRun.viewport,
        designRoot: lastRun.designRoot as StyleNode | null,
        frameSize: lastRun.frameSize
      })
      const { visual, visualSaved } = await saveIssues([], visualRows, progRows)
      const total = res.issues?.length ?? 0
      let doneText = total ? t('visualDone', { count: visual, dup: total - visual }) : t('visualDoneNone')
      const specCount = progRows.filter((r) => r.source === 'spec').length
      const elementCount = progRows.filter((r) => r.source === 'element').length
      const a11yCount = progRows.filter((r) => r.source === 'a11y').length
      if (specCount) doneText += ` ${t('specFound', { count: specCount })}`
      if (elementCount) doneText += ` ${t('elementFound', { count: elementCount })}`
      if (a11yCount) doneText += ` ${t('a11yFound', { count: a11yCount })}`
      useAiTasksStore.getState().finish(taskId, true, doneText)
      // 完成通知只保留工作台顶部通知条（随 finish 消息展示）；卡片下运行中提示清除，避免结果重复出现两条
      setMsg(null)
      // 记录本次走查运行元信息（模块3 技能效果统计：localStorage，问题本体联查当前问题库）
      setWalkRuns(
        appendWalkRun({
          ts: Date.now(),
          pageId: page.id,
          pageName: page.pageName,
          skillUsed: skillGuides.length > 0,
          skillNames: skills.filter((s) => skillIds.includes(s.id)).map((s) => s.name),
          issueIds: visualSaved.map((i) => i.id)
        })
      )
      // 高级调试开启时，AI 完成后自动补跑一次结构化 diff
      if (cfg.walkAdvancedDebug === true) await runStructured({ force: true })
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err)
      // 已注册后台任务的异常由顶部通知条展示；未注册时保留卡片下提示
      if (taskId) useAiTasksStore.getState().finish(taskId, false, errText)
      else setMsg({ ok: false, text: errText })
    } finally {
      setRunning(false)
    }
  }

  /** 拾取标注重锚定：新采集替换开发截图后，旧归一化坐标在新截图上必然偏移（动态页面多次
   *  采集间内容会重排，deepseek 实测分钟级页脚位移 109px）。快照与截图同源，命中即把旧标注
   *  锚到新截图对应内容；未命中（文本/位置都对不上）保留原坐标不动。失败不阻断主流程。
   *  必须在「保留历史标注」的截图替换路径调用（重新采集）；完整重新走查会先清空旧标注，
   *  该路径调用为空操作，仅为兜底保留 */
  const reanchorPickIssues = async (cap: WalkCapture): Promise<void> => {
    try {
      if (!cap.domRoot || cap.viewport.width <= 0) return
      const picks = walkIssues.filter(
        (i) => i.groupId === group.id && i.elementSource === 'picker' && !!i.element?.docRect
      )
      if (!picks.length) return
      const dim = await readImageSize(cap.screenshotDataUrl).catch(() => null)
      const newDocH =
        dim && dim.width > 0 ? (dim.height * cap.viewport.width) / dim.width : 0
      const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))
      for (const iss of picks) {
        const e = iss.element
        if (!e?.docRect) continue
        const m = matchSnapshotRect(cap.domRoot, e.tag, e.docRect, e.label || e.text || '')
        if (!m) continue
        const vpH2 =
          newDocH || e.docSize?.height || e.docRect.top + e.docRect.height
        await db.issues.update(iss.id, {
          x: clamp01(m.x / cap.viewport.width),
          y: clamp01(m.y / vpH2),
          width: clamp01(m.width / cap.viewport.width),
          height: clamp01(m.height / vpH2)
        })
      }
    } catch {
      // 重锚定失败不阻断走查主流程
    }
  }

  /** 程序轨三校验（Token 规范 / 元素清单 / 可选 a11y）：完整采集链路与「双图直识」共用。
   *  各轨独立删旧插新、失败互不影响也不阻断 AI 走查；specToks 同时供 AI 阶段规范摘要使用。
   *  lastRun 为采集时刻缓存（直识路径经持久化快照恢复，与截图同源） */
  const runProgramChecks = async (
    lastRun: {
      designRoot?: unknown
      domRoot?: unknown
      viewport?: { width: number; height: number }
      frameSize?: { width: number; height: number }
    },
    cfg: Record<string, unknown>
  ): Promise<{ specRows: Issue[]; elementRows: Issue[]; a11yRows: Issue[]; specToks: SpecCheckToken[] }> => {
    // 采集链路必有 viewport；直识路径快照缺失时按舞台视口兜底（仅影响校验的视口相关判定）
    const vp = lastRun.viewport ?? { width: stageVp.width, height: stageVp.height }
    let specRows: Issue[] = []
    let elementRows: Issue[] = []
    let a11yRows: Issue[] = []
    let specToks: SpecCheckToken[] = []
    // ===== 程序轨：设计规范 Token 校验（只依赖页面 DOM 与绑定规范，先独立落库；AI 失败也不影响）=====
    try {
      // 「设计 Token 合规校验」开关（自定义检查项）：关闭时跳过 Token 读取，规范校验与 AI prompt 规范摘要一并停用；
      // 设计规范功能整体关闭（设置页「通用」）时同样跳过——自动走查只对比开发稿与设计稿，不做规范校验
      const specCheckOn = checkOptionsRef.current.specCheck && cfg.specMenuEnabled !== false
      if (specCheckOn) specToks = await loadProjectSpecTokens(page.projectId, page.platform)
      if (specToks.length && lastRun.domRoot) {
        const violations = checkSpec(lastRun.domRoot as StyleNode, specToks, vp, toleranceFromConfig(cfg))
        if (violations.length) {
          // 覆盖上一轮规范校验结果（程序生成行无人工确认态，状态随重跑重置）
          const oldSpec = walkIssues.filter((i) => i.source === 'spec')
          if (oldSpec.length) await db.issues.bulkDelete(oldSpec.map((i) => i.id))
          specRows = violations.map(violationToIssue)
          await db.issues.bulkAdd(specRows.map((r) => ({ ...r, groupId: group.id })))
          void touchPage(page.id)
        }
      }
    } catch {
      // 规范校验失败不阻断走查主流程
    }
    // ===== 程序轨：元素清单一致性校验（图片加载失败 / 元素缺失 / 文案不一致）=====
    try {
      if (lastRun.designRoot && lastRun.domRoot) {
        const findings = checkElements(
          lastRun.designRoot as StyleNode,
          lastRun.domRoot as StyleNode,
          lastRun.frameSize ?? vp,
          vp
        )
        // 「组件缺失」类识别易误判：受「组件存在性识别校验」开关控制（默认关闭），关闭时不产出该类发现
        const kept = checkOptionsRef.current.componentCheck
          ? findings
          : findings.filter((f) => f.kind !== 'element-missing')
        if (findings.length) {
          // 覆盖上一轮元素清单结果（程序生成行无人工确认态，状态随重跑重置；旧行删除保持全量，不按开关过滤）
          const oldElement = walkIssues.filter((i) => i.source === 'element')
          if (oldElement.length) await db.issues.bulkDelete(oldElement.map((i) => i.id))
          elementRows = kept.map(elementFindingToIssue)
          await db.issues.bulkAdd(elementRows.map((r) => ({ ...r, groupId: group.id })))
          void touchPage(page.id)
        }
      }
    } catch {
      // 元素清单校验失败不阻断走查主流程
    }
    // ===== 程序轨：无障碍 a11y 检查（默认关闭，自定义检查项中按需开启）=====
    try {
      if (checkOptionsRef.current.a11y && lastRun.domRoot) {
        const findings = checkA11y(lastRun.domRoot as StyleNode, vp)
        if (findings.length) {
          const oldA11y = walkIssues.filter((i) => i.source === 'a11y')
          if (oldA11y.length) await db.issues.bulkDelete(oldA11y.map((i) => i.id))
          a11yRows = findings.map(a11yFindingToIssue)
          await db.issues.bulkAdd(a11yRows.map((r) => ({ ...r, groupId: group.id })))
          void touchPage(page.id)
        }
      }
    } catch {
      // a11y 检查失败不阻断走查主流程
    }
    return { specRows, elementRows, a11yRows, specToks }
  }

  // ===== 采集回传 → 保存双图 → 程序轨校验（Token / 元素清单 / 可选 a11y）→ AI 视觉走查 =====
  const handleCaptured = async (cap: WalkCapture) => {
    // 采集窗口结束（此后由 AI 任务状态接管按钮进行中显示）
    useAiTasksStore.getState().endCapture(page.id)
    setRunning(true)
    setMsg({ ok: true, text: t('capturedReading') })
    try {
      const cfg = await window.electronAPI.getConfig()
      /** 设计侧数据：优先 Figma 画板截图与结构树；无 Figma 链接 / 拉取失败回退组内设计图（新建时自动采集 / 手动上传） */
      let designDataUrl: string = ''
      let designRoot: StyleNode | null = null
      let frameSize: { width: number; height: number } | undefined
      let designFromGroup = false
      const pat = patFromConfig(cfg)
      const figUrl = group.figmaUrl?.trim() || ''
      const fetchFigma = async (): Promise<boolean> => {
        if (!pat || !figUrl) return false
        const fig = await window.electronAPI.figmaFetchDesign({ pat, figmaUrl: figUrl })
        if (!fig.ok || !fig.data) {
          // 拉取失败：提示后回退组内设计图，不阻断走查
          setMsg({ ok: false, text: fig.message })
          return false
        }
        designDataUrl = fig.data.screenshotDataUrl
        designRoot = fig.data.root
        frameSize = fig.data.frameSize
        return true
      }
      if (!(await fetchFigma())) {
        if (!walkDesignUrl || !group.designImagePath) throw new Error(t('errNoDesignImage'))
        designFromGroup = true
        designDataUrl = walkDesignUrl
        frameSize = designSize ?? undefined
        // 修改图片弹窗上传 Heron 标注包后缓存了归一化图层树：按路径注入 designRoot 放开结构化比对
        const heron = heronFrameCache.get(group.designImagePath)
        if (heron) {
          designRoot = heron.designRoot
          frameSize = heron.frameSize
        }
      }
      // 保存走查双图到组：Figma 模式重存设计稿并清理旧图；回退模式保留组内设计图不动，仅替换开发截图
      const oldPaths = [
        ...(designFromGroup ? [] : [group.designImagePath ?? '']),
        group.screenshotPath ?? ''
      ].filter(Boolean)
      const designPath = designFromGroup
        ? group.designImagePath!
        : await window.electronAPI.saveImage(dataUrlToBuffer(designDataUrl), 'png')
      const shotPath = await window.electronAPI.saveImage(dataUrlToBuffer(cap.screenshotDataUrl), 'png')
      for (const p of oldPaths) await window.electronAPI.deleteImage(p).catch(() => undefined)
      await db.compareGroups.update(group.id, {
        designImagePath: designPath,
        screenshotPath: shotPath,
        shotViewportWidth: cap.viewport.width
      })
      const lastRun = {
        designDataUrl,
        shotDataUrl: cap.screenshotDataUrl,
        designRoot,
        domRoot: cap.domRoot,
        viewport: cap.viewport,
        frameSize
      }
      lastRunRef.current = lastRun
      walkRunCache.set(group.id, lastRun)
      // 采集快照持久化（IndexedDB）：重启后拾取锚定 / 双图直识程序校验仍可用（失败静默）
      void saveWalkSnapshot(group.id, { domRoot: cap.domRoot, designRoot, viewport: cap.viewport, frameSize })
      // 重新走查已先清空旧标注，此处一般为空操作（兜底：未来采集路径若不清空标注即自动重锚定）
      void reanchorPickIssues(cap)
      // ===== 程序轨：Token / 元素清单 / a11y 三校验（与双图直识共用实现）=====
      const { specRows, elementRows, a11yRows, specToks } = await runProgramChecks(lastRun, cfg)
      // AI 视觉走查：与「双图直识」（startWalk 组内双图已就位时，不重读 Figma / 不重采开发 URL）共用阶段函数
      await runAiVisual(lastRun, cfg, [...specRows, ...elementRows, ...a11yRows], specToks)
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err)
      // 未注册后台任务（加载页面 / 采集阶段失败）的异常保留卡片下提示
      setMsg({ ok: false, text: errText })
    } finally {
      setRunning(false)
    }
  }

  // 弹窗回传 → 面板处理（handler 挂模块级 ref，规避闭包过期；卸载不清除，后台任务继续）
  const capturedRef = useRef(handleCaptured)
  capturedRef.current = handleCaptured
  walkHandlerRef.current = (cap) => void capturedRef.current(cap)

  // ===== 低置信度确认：加入选中差异（结果留在当前页查看，不跳转） =====
  const handleConfirmPairs = async (picked: PendingPair[]) => {
    const all: StyleDiff[] = picked.flatMap((p) => p.diffs)
    const fresh = await filterNewDiffs(all)
    if (!fresh.length) {
      setPendingPairs(null)
      setMsg({ ok: true, text: t('dupNone') })
      return
    }
    const { structured } = await saveIssues(fresh, [])
    setPendingPairs(null)
    setMsg({ ok: true, text: t('confirmAdded', { count: structured }) })
  }

  /** 结构化差异去重：与已落库的 walk 结构化问题按（图层节点 + DOM 路径 + 分类 + 描述）比对，跳过重复项 */
  const filterNewDiffs = async (diffs: StyleDiff[]): Promise<StyleDiff[]> => {
    const existing = walkIssues.filter((i) => i.source === 'structured')
    const keyOf = (d: { figmaNodeId?: string; domPath?: string; category: string; description: string }) =>
      `${d.figmaNodeId ?? ''}|${d.domPath ?? ''}|${d.category}|${d.description}`
    const seen = new Set(existing.map(keyOf))
    return diffs.filter((d) => {
      const k = keyOf(d)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }

  // ===== 高级调试：结构化尺寸 diff（默认关闭；弹窗手动运行，或开启后随走查自动补跑） =====
  const runStructured = async (opts?: { force?: boolean }) => {
    if (!opts?.force && running) return
    const run = lastRunRef.current
    if (!run || !run.designRoot || !run.domRoot) {
      setMsg({ ok: false, text: t('structuredStale') })
      return
    }
    setRunning(true)
    setMsg({ ok: true, text: t('matching') })
    // 重跑时清空上一次分层旁路摘要与抽屉，避免残留
    setLayeredResult(null)
    setLayeredOpen(false)
    // 同步清空上一次圆角豁免项与抽屉
    setExemptDiffs(null)
    setExemptOpen(false)
    try {
      const cfg = await window.electronAPI.getConfig()
      // 检查深度映射：容差倍率（宽松 ×2 / 标准 ×1 / 严格 ÷2）；宽高与内边距/间距仅严格模式比对
      const factor = checkOptionsRef.current.depth === 'loose' ? 2 : checkOptionsRef.current.depth === 'strict' ? 0.5 : 1
      const base = toleranceFromConfig(cfg)
      const tolerance = {
        size: base.size * factor,
        typography: base.typography * factor,
        spacing: base.spacing * factor,
        radius: base.radius * factor,
        border: base.border * factor,
        color: base.color * factor
      }
      const cmp = await window.electronAPI.walkthroughCompare({
        designRoot: run.designRoot as never,
        domRoot: run.domRoot as never,
        tolerance,
        viewport: run.viewport ?? { width: figmaWidth ?? 1440, height: figmaHeight ?? WALK_VP_HEIGHT },
        includeSizeSpacing: checkOptionsRef.current.depth === 'strict'
      })
      // 分层旁路结果：仅摘要展示与明细抽屉（不落库、不进问题清单、不进报告）
      const layered = cmp.layered?.enabled ? cmp.layered : null
      if (layered) setLayeredResult(layered)
      // 圆角父级裁剪豁免项：仅摘要展示与只读抽屉（不落库、不进问题清单、不进报告）
      const exempt = cmp.exemptDiffs?.length ? cmp.exemptDiffs : null
      if (exempt) setExemptDiffs(exempt)
      // 拆分：高置信度自动落库；低置信度进人工确认
      const autoDiffs = cmp.diffs.filter((d) => d.matchConfidence >= CONFIRM_THRESHOLD)
      const pending: PendingPair[] = cmp.pairs
        .filter((p) => p.confidence < CONFIRM_THRESHOLD)
        .map((p) => ({
          pair: p,
          diffs: cmp.diffs.filter(
            (d) =>
              d.matchConfidence < CONFIRM_THRESHOLD &&
              d.figmaNodeId === p.design.figmaNodeId &&
              d.domPath === p.dom.domPath
          )
        }))
        .filter((it) => it.diffs.length > 0)
      // 高置信度自动落库（去重后追加）；低置信度进人工确认
      const freshAuto = await filterNewDiffs(autoDiffs)
      const { structured } = await saveIssues(freshAuto, [])
      const parts = [
        structured
          ? freshAuto.length < autoDiffs.length
            ? t('structuredSkipped', { count: structured, skipped: autoDiffs.length - freshAuto.length })
            : t('structuredAdded', { count: structured })
          : autoDiffs.length
            ? t('structuredDup')
            : t('structuredNone'),
        pending.length ? t('pendingConfirm', { count: pending.length }) : '',
        t('unmatched', { d: cmp.unmatchedDesignCount, e: cmp.unmatchedDomCount }),
        layered
          ? t('layeredSummary', {
              score: Math.round(layered.score),
              moduleAbsorbed: layered.moduleAbsorbed,
              elementReported: layered.elementReported
            })
          : '',
        exempt ? t('exemptSummary', { count: exempt.length }) : ''
      ].filter(Boolean)
      setMsg({ ok: true, text: parts.join(t('sep')) })
      if (pending.length) setPendingPairs(pending)
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setRunning(false)
    }
  }

  /** 解析并校验开发页面 URL：拦截应用自身地址（加载会导致内置浏览器嵌套假死） */
  const resolveDevUrl = (raw: string): string | null => {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const url = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
    try {
      if (new URL(url).origin === window.location.origin) {
        setMsg({ ok: false, text: t('selfUrlErr') })
        return null
      }
    } catch {
      // 非法 URL 交给页面加载流程报错
    }
    return url
  }

  /** 内嵌画板采集：直接调用 DevBrowser 采集 DOM + 截图，走弹窗同一条回传处理链路 */
  const runEmbeddedCapture = async (): Promise<void> => {
    if (!devBrowserRef.current || embedSending) return
    setEmbedSending(true)
    try {
      // 采集尺寸按设计基准：手动设计稿取上传图高度，否则取 Figma 画板高度（未取到时回退文档实际高度）
      const cap = await devBrowserRef.current.runCapture(true, captureTargetHeight)
      void capturedRef.current(cap)
    } catch (err) {
      // 采集失败：结束采集窗口标记，按钮回落可点击（否则会卡「正在走查中」直到超时）
      useAiTasksStore.getState().endCapture(page.id)
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setEmbedSending(false)
    }
  }

  /** 仅重采开发截图：保存截图后只更新走查开发截图与程序轨缓存（不重拉 Figma、不重跑校验与 AI，设计稿画板不动）；
      识别中（running）也允许重采——AI 比对用启动时的开发截图快照，本次结果不受影响，重采后提示结束后需重新走查 */
  const runShotCaptureNow = async (): Promise<void> => {
    if (!devBrowserRef.current || embedSending) return
    setEmbedSending(true)
    setMsg({ ok: true, text: t('recapturing') })
    try {
      const cap = await devBrowserRef.current.runCapture(true, captureTargetHeight)
      // 替换组内开发截图文件（清理旧图，设计稿路径不动）
      const oldShot = group.screenshotPath
      const shotPath = await window.electronAPI.saveImage(dataUrlToBuffer(cap.screenshotDataUrl), 'png')
      if (oldShot && oldShot !== shotPath) await window.electronAPI.deleteImage(oldShot).catch(() => undefined)
      await db.compareGroups.update(group.id, { screenshotPath: shotPath, shotViewportWidth: cap.viewport.width })
      // 程序轨采集缓存同步更新（设计稿侧数据保持不变；重启后无缓存时以当前展示的设计稿兜底）
      const prev = lastRunRef.current
      const next = {
        designDataUrl: prev?.designDataUrl ?? walkDesignUrl ?? '',
        shotDataUrl: cap.screenshotDataUrl,
        designRoot: prev?.designRoot,
        domRoot: cap.domRoot,
        viewport: cap.viewport,
        frameSize: prev?.frameSize
      }
      lastRunRef.current = next
      walkRunCache.set(group.id, next)
      // 重采后的新快照持久化（新截图与新 DOM 严格同源，重启后拾取锚定不失效）
      void saveWalkSnapshot(group.id, {
        domRoot: cap.domRoot,
        designRoot: prev?.designRoot,
        viewport: cap.viewport,
        frameSize: prev?.frameSize
      })
      // 重采保留历史标注：换新截图后立即重锚定拾取标注，否则旧标注整体偏移（本路径是
      // 重锚定的主生效场景，与完整重新走查的区别就是不清空标注）
      void reanchorPickIssues(cap)
      // 走查进行中重采属"打断提示"：本次走查仍基于原开发截图，走查结束后需重新走查以应用新截图
      setMsg({ ok: true, text: runningRef.current ? t('shotRecapturedRunning') : t('recaptureDone') })
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setEmbedSending(false)
    }
  }

  /** 手动入口统一退出拾取：同步复位引擎 overlay（picking/pickHold）+ 结束拾取脚本轮询。
      只调 DevBrowser.cancelPick 不够——引擎 picking state 不复位会让网页视图层残留铺在截图
      槽位上，与弹窗/采集画面叠加错乱。startPickElement 的轮询经 cancelled 分支收尾，其
      finally 复位与本函数幂等 */
  const exitPickMode = (): void => {
    setPicking(false)
    setPickHold(false)
    devBrowserRef.current?.cancelPick()
  }

  /** 重新采集开发截图入口：按页面加载状态选择直接采集 / 重载后由待采集 effect 接手（shot 模式）；
      识别中（running）也允许点击：页面就绪则直接采集，否则由待采集 effect 顺延到走查结束后采集 */
  const recaptureShot = (): void => {
    if (embedSending) return
    // 拾取激活时先退出：overlay 立即收起，避免网页视图层残留与采集画面叠加
    if (picking) exitPickMode()
    const devUrl = resolveDevUrl(group.devUrl ?? '')
    if (!devUrl) {
      setMsg({ ok: false, text: t('errNoDevUrl') })
      return
    }
    if (devUrl !== loadedUrlRef.current) {
      // 换 URL：重新加载，pageLoaded 后由待采集 effect 接手（shot 模式）
      pendingCaptureRef.current = 'shot'
      pageLoadedRef.current = false
      setPageLoaded(false)
      setLoadedUrl(devUrl)
    } else if (pageLoadedRef.current) {
      // 同一页面已加载：直接采集
      void runShotCaptureNow()
    } else {
      // 同一页面未加载完成：reload，加载完成后由待采集 effect 接手
      pendingCaptureRef.current = 'shot'
      devBrowserRef.current?.reload()
    }
  }

  // ===== 自动走查登录态管理 =====
  // 检测到登录页 → 唤起登录窗口手动登录 → 命中「登录成功标识」抓取 webview 上下文
  // （cookies / localStorage / sessionStorage / indexedDB）加密保存为该域名会话 profile；
  // 后续同域名走查优先加载 profile 注入 webview，直接以登录态加载目标页。

  /** 最新渲染值经 ref 转发（模块级登录回调/异步探测中读取，避免闭包过期） */
  const loadedUrlRef = useRef(loadedUrl)
  loadedUrlRef.current = loadedUrl
  const pageDevUrlRef = useRef(group.devUrl ?? '')
  pageDevUrlRef.current = group.devUrl ?? ''
  const runningRef = useRef(false)
  runningRef.current = running

  /** 结束登录等待（成功/超时/取消共用清理） */
  const finishLoginWait = (): void => {
    loginWaitRef.current = false
    setLoginWait(null)
    if (loginTimerRef.current !== null) {
      clearInterval(loginTimerRef.current)
      loginTimerRef.current = null
    }
  }

  /** 登录成功恢复走查：内嵌 webview 与登录窗口共用 persist:walkthrough 分区已处登录态，
   *  重新加载目标页，pageLoaded 后由待采集 effect 自动接手采集 */
  const resumeAfterLogin = (): void => {
    finishLoginWait()
    probeRetryRef.current = false
    setMsg({ ok: true, text: t('loginSuccess') })
    const devUrl = resolveDevUrl(pageDevUrlRef.current)
    pendingCaptureRef.current = 'walk'
    pageLoadedRef.current = false
    setPageLoaded(false)
    if (!devUrl) return
    if (devUrl === loadedUrlRef.current) devBrowserRef.current?.reload()
    else setLoadedUrl(devUrl)
  }

  /** 检测到登录页：唤起登录窗口等待用户手动登录（默认 5 分钟超时，config.walkLoginTimeoutMin 可调） */
  const startLoginFlow = async (): Promise<void> => {
    if (loginWaitRef.current) return
    const devUrl = resolveDevUrl(pageDevUrlRef.current)
    if (!devUrl) return
    const cfg = await window.electronAPI.getConfig().catch(() => ({}) as Record<string, unknown>)
    const minutes = Number(cfg['walkLoginTimeoutMin']) > 0 ? Number(cfg['walkLoginTimeoutMin']) : 5
    const until = Date.now() + minutes * 60_000
    loginWaitRef.current = true
    setLoginWait({ until })
    setLoginLeftSec(minutes * 60)
    setMsg({ ok: true, text: t('loginDetected') })
    // 倒计时先行启动（按 until 绝对时间计算剩余）：不依赖登录窗口唤起结果，invoke 挂起时横幅也不会卡死
    loginTimerRef.current = window.setInterval(() => {
      const left = Math.max(0, Math.round((until - Date.now()) / 1000))
      setLoginLeftSec(left)
      if (left <= 0) {
        // 超时：关闭登录窗口，终止本次自动走查（窗口 closed 事件由 onLoginResult 消费，此处不重复提示）
        finishLoginWait()
        void window.electronAPI.closeLoginWindow().catch(() => undefined)
        setMsg({ ok: false, text: t('loginTimeout', { min: minutes }) })
      }
    }, 1000)
    // 唤起登录窗口（5s 超时保护：IPC 异常挂起时也落到失败分支而非永久等待）
    const opened = await Promise.race([
      window.electronAPI.openLoginWindow(devUrl).catch(
        (err: unknown): { ok: boolean; message: string } => ({ ok: false, message: String((err as Error)?.message || err) })
      ),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 5000))
    ])
    if (!opened || !opened.ok) {
      // 唤起登录窗口失败（preload/主进程未重启、URL 非法、IPC 挂起超时等）：终止等待并显示原因
      finishLoginWait()
      probeRetryRef.current = false
      setMsg({ ok: false, text: t('loginWindowFail', { msg: opened ? opened.message || 'unknown' : 'invoke timeout (5s)' }) })
    }
  }

  /** 取消登录等待（banner 按钮） */
  const cancelLogin = (): void => {
    finishLoginWait()
    probeRetryRef.current = false
    void window.electronAPI.closeLoginWindow().catch(() => undefined)
    setMsg({ ok: false, text: t('loginCanceled') })
  }

  /** 剩余等待时长 mm:ss */
  const fmtLeft = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

  // 模块级登录结果回调（页面切换后仍可达）：success → 恢复走查；closed → 终止等待。
  // 仅「本引擎正处于登录等待」时接管模块级回传：工作台按组保活多面板共存，
  // 其它面板重渲染不得抢占归属（否则登录结果路由到错误引擎，等待横幅卡死）
  if (loginWaitRef.current) {
    loginHandlerRef.current = (type) => {
      if (!loginWaitRef.current) return
      if (type === 'success') resumeAfterLogin()
      else {
        finishLoginWait()
        probeRetryRef.current = false
        setMsg({ ok: false, text: t('loginClosed') })
      }
    }
  }

  /** 同域名走查优先加载会话 profile：Cookie 注入 walkthrough 分区 + CDP 文档创建前恢复 Web 存储 */
  const injectWalkSession = async (): Promise<void> => {
    const devUrl = resolveDevUrl(pageDevUrlRef.current)
    if (!devUrl) return
    const res = await window.electronAPI.walkSessionLoad(devUrl)
    if (!res?.found || !res.profile) return
    await window.electronAPI.walkSessionInjectCookies(res.profile)
    const wcId = devBrowserRef.current?.getWebContentsId() ?? -1
    if (wcId > 0) await window.electronAPI.walkSessionInitStorage(wcId, res.profile)
  }
  const injectWalkSessionRef = useRef<() => Promise<void>>(async () => undefined)
  injectWalkSessionRef.current = injectWalkSession

  /** 登录页二次探测：URL 命中后等 2.5s 复查仍停留在登录 URL 才判为登录页（首屏跳转中间态不误判） */
  const probeLoginUrl = async (): Promise<void> => {
    if (loginWaitRef.current || !devBrowserRef.current) return
    try {
      const cur = devBrowserRef.current.getUrl()
      if (!cur || !isLoginUrl(cur)) return
      if (!probeRetryRef.current) {
        probeRetryRef.current = true
        probeTimerRef.current = window.setTimeout(() => void probeLoginUrl(), 2500)
        return
      }
      probeRetryRef.current = false
      await startLoginFlow()
    } catch {
      // webview 未就绪等异常：跳过本次探测
    }
  }

  /** 站内导航回调（仅自动走查过程中检测登录页跳转） */
  const handleNavigated = (url: string): void => {
    if (!url || url.startsWith('about:blank')) return
    if ((!pendingCaptureRef.current && !runningRef.current) || loginWaitRef.current) return
    if (!isLoginUrl(url)) return
    if (probeTimerRef.current !== null) clearTimeout(probeTimerRef.current)
    probeTimerRef.current = window.setTimeout(() => void probeLoginUrl(), 1500)
  }

  // 面板卸载（切页）：若仍在等待登录则关闭登录窗口，定时器一并清理
  useEffect(() => {
    return () => {
      if (loginTimerRef.current !== null) clearInterval(loginTimerRef.current)
      if (probeTimerRef.current !== null) clearTimeout(probeTimerRef.current)
      if (loginWaitRef.current) void window.electronAPI.closeLoginWindow().catch(() => undefined)
      loginWaitRef.current = false
    }
  }, [])

  /** 弹窗主按钮「开始 AI 走查」：保存自定义检查项并立即以该配置发起走查 */
  const saveAndStartWalk = (opts: WalkCheckOptions) => {
    checkOptionsRef.current = opts
    setCheckOptions(opts)
    void window.electronAPI.setConfig('walkCheckOptions', opts)
    setCheckOpen(false)
    void startWalk()
  }

  /** 保存容差（仅作用于高级调试的结构化 diff） */
  const saveTolerance = (t: ToleranceConfig) => {
    setTolerance(t)
    void window.electronAPI.setConfig('walkTolerance', t)
    setTolOpen(false)
  }

  /** 切换高级调试子开关（结构化尺寸 diff，config 持久化） */
  const toggleAdvancedDebug = (v: boolean) => {
    setAdvancedDebug(v)
    void window.electronAPI.setConfig('walkAdvancedDebug', v)
  }

  /** 切换分层还原度判定开关：只翻 enabled，写回前重读配置合并，避免覆盖 Settings 页修改的容差/权重 */
  const toggleLayered = async (v: boolean) => {
    setLayeredEnabled(v)
    const cfg = await window.electronAPI.getConfig()
    const cur = normalizeLayeredTolerance(cfg.walkLayeredTolerance as Partial<LayeredToleranceConfig> | undefined)
    void window.electronAPI.setConfig(LAYERED_TOLERANCE_KEY, { ...cur, enabled: v })
  }

  /** 修改结构化对比增强配置（独立配置键，整对象直写即可） */
  const changeStructuredChecks = (v: StructuredChecksConfig) => {
    setStructuredChecks(v)
    void window.electronAPI.setConfig(STRUCTURED_CHECKS_KEY, v)
  }

  /** 开发画布槽位测量：拾取模式把同一 webview 实例 overlay 到宿主截图画布槽位上，需跟随布局
   *  变化（窗口缩放/面板滚动/兄弟面板伸缩/画布缩放/截图重采）实时同步该区域的视口矩形。
   *  测量目标优先取槽位内的开发截图 img 元素矩形（已含 zoom 缩放与居中偏移），拾取覆盖层
   *  与截图/设计稿逐像素重合、尺寸一致；无图（空态/采集态）时回退槽位容器矩形。
   *  ResizeObserver 管尺寸（容器与 img 分别观察）、window scroll（capture 捕获所有滚动容器）
   *  + resize 管位移，统一 rAF 合帧后测量 */
  useEffect(() => {
    const el = shotSlotRef.current
    if (!el) return
    let raf = 0
    const measure = (): void => {
      const img = el.querySelector('.img-wrap img')
      const r = (img ?? el).getBoundingClientRect()
      setWebSlotRect({ left: r.left, top: r.top, width: r.width, height: r.height })
    }
    const schedule = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }
    measure()
    const ro = new ResizeObserver(schedule)
    ro.observe(el)
    const img = el.querySelector('.img-wrap img')
    if (img) ro.observe(img)
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return () => {
      ro.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      if (raf) cancelAnimationFrame(raf)
    }
    // zoom（画布缩放改变 img 显示尺寸）与 walkShotUrl（重采换图改变纵横比）变化时重测
  }, [shotSlotRef, zoom, walkShotUrl])

  /** 网页视图激活：仅元素拾取模式——同一 webview 实例 overlay 到宿主截图画布槽位上供点选；
   *  采集/走查强制回隐匿几何（displayScale 回 stageScale），保证截图链路视口与旧版逐像素一致 */
  const webViewActive = picking

  /** 拾取视图缩放：guest 布局宽保持设计基准宽。槽位矩形已是开发截图 img 的显示矩形
   *  （自带宿主画布 zoom 与居中偏移），显示比例 = img 显示宽 / 基准宽，拾取视图与截图/
   *  设计稿同宽同位，开关切换前后视觉一致（拾取坐标以 docRect 文档 px 归一化落库，与
   *  显示比例无关）。无测量时回退 stageScale */
  const webFitScale = useMemo(() => {
    if (!webSlotRect) return stageScale
    const s = webSlotRect.width / stageVp.width
    return Math.max(Math.min(s, 9), 0.05)
  }, [webSlotRect, stageVp, stageScale])
  /** 回显/页面内容的统一显示标尺：webview 实际渲染 zoom 有 Chromium 下限钳制
   *  （displayScale < 0.25 时 guest 仍按 0.25 渲染、元素超出舞台被裁切），
   *  回显框必须用同一标尺，否则缩小画布进入钳制区间后标注与页面元素错位 */
  const pickDispScale = Math.max(webFitScale, MIN_GUEST_ZOOM)

  /** 采集开始时强制中止拾取：webview 即将回隐匿几何，页内点击不再可达 */
  useEffect(() => {
    if (embedSending) devBrowserRef.current?.cancelPick()
  }, [embedSending])

  /** 元素拾取（连续模式）：hover 高亮 → 点击取元素载荷，落库后弹编辑框补充说明，弹窗关闭
   *  （保存/取消/删除）自动恢复拾取等待下一次点击；ESC（页内或宿主兜底）或再次点击拾取按钮
   *  退出。docRect 为 guest 文档 px（布局自校正保证 guest innerWidth == 采集基准宽，与开发
   *  截图逻辑坐标系一致），按截图视口宽/整页高归一化落库为问题标注（source='manual' +
   *  elementSource='picker'，imgSet='walk'，与主画布走查轨合流展示） */
  const startPickElement = async (): Promise<void> => {
    // let 而非 const：setPickBasisW 触发重渲染后 handle 重建（闭包 viewport 更新），校准前重取
    let dev = devBrowserRef.current
    if (!dev || embedSending) return
    setPicking(true)
    try {
      let saved = 0
      // 采集缓存恢复：重启后内存失效时从持久化快照回填 lastRunRef（快照与截图同源），
      // 拾取锚定与归一化基准在重启后继续精确；无快照（旧数据未存档）时维持原回退链
      await ensureWalkCache()
      // ===== 尺寸三统一：拾取态页面 = 开发截图采集 = 设计稿基准，全部使用 stageVp =====
      // 拾取校验基准 = stageVp.width（与拾取视口/校准目标同源，校验必过）。zoom 与 webview
      // 元素尺寸的更新链路存在亚秒级错配窗口，入口校准通过后仍可能在此窗口内拾取（实测
      // innerWidth 可瞬时至基准 2 倍），由拾取脚本在同一 tick 内兜底拒存
      const basisW = stageVp.width
      // 截图侧布局宽：采集时刻真实布局宽。统一基准下若历史截图按旧基准采集（shotViewportWidth
      // ≠ stageVp.width，如 1924≠1920）或快照/截图缺失，坐标系与拾取视口不同源——先自动重采
      // 对齐（拾取态视口 = stageVp 下 boost 采集），让截图/快照/活页三者同基准；重采失败才提示
      let shotBasisW =
        group.shotViewportWidth && group.shotViewportWidth > 0 ? group.shotViewportWidth : basisW
      // 拾取会话内的开发截图（dataUrl）：拾取校验发现内容漂移时自动重采并刷新此变量，
      // 本条与后续拾取的内容校验/坐标归一化全部切到新截图（walkShotUrl 为 state 只读快照）
      let shotUrlNow = walkShotUrl
      // 当前截图磁盘路径（group 为渲染闭包快照，多次重采时用它跟踪最新路径再清理旧图）
      let currentShotPath = group.screenshotPath
      // 自动整页重采（stageVp 视口下 boost 采集）：替换截图/程序轨缓存/DOM 快照/截图侧记录，
      // 新截图与拾取视口、设计稿基准严格同源。返回是否成功
      const doRecapture = async (): Promise<boolean> => {
        try {
          const cap = await devBrowserRef.current?.runCapture(true, captureTargetHeight)
          if (!cap) return false
          const shotPath = await window.electronAPI.saveImage(
            dataUrlToBuffer(cap.screenshotDataUrl),
            'png'
          )
          if (currentShotPath && currentShotPath !== shotPath)
            await window.electronAPI.deleteImage(currentShotPath).catch(() => undefined)
          currentShotPath = shotPath
          await db.compareGroups.update(group.id, {
            screenshotPath: shotPath,
            shotViewportWidth: cap.viewport.width
          })
          // 程序轨采集缓存同步更新（设计稿侧数据保持不变），后续拾取校验与新截图比对
          const prev = lastRunRef.current
          const next = {
            designDataUrl: prev?.designDataUrl ?? walkDesignUrl ?? '',
            shotDataUrl: cap.screenshotDataUrl,
            designRoot: prev?.designRoot,
            domRoot: cap.domRoot,
            viewport: cap.viewport,
            frameSize: prev?.frameSize
          }
          lastRunRef.current = next
          walkRunCache.set(group.id, next)
          // 新快照持久化（新截图与新 DOM 严格同源），重启后锚定/归一化继续可用
          void saveWalkSnapshot(group.id, {
            domRoot: cap.domRoot,
            designRoot: prev?.designRoot,
            viewport: cap.viewport,
            frameSize: prev?.frameSize
          })
          shotUrlNow = cap.screenshotDataUrl
          setWalkShotUrl(cap.screenshotDataUrl)
          shotBasisW = cap.viewport.width > 0 ? cap.viewport.width : shotBasisW
          return true
        } catch {
          return false
        }
      }
      // 统一基准重采判定：快照缺失 / 截图侧记录宽 ≠ 基准 / 快照视口宽 ≠ 基准（任一），
      // 说明现有截图/快照与拾取视口不同坐标系（历史遗留或动态漂移），拾取坐标直落库必偏；
      // 重采一次全部刷新到 stageVp 基准，之后锚定/归一化/校验全程同源。无截图时不重采
      // （拾取坐标以拾取时刻文档为真源直落库）
      const snapW = lastRunRef.current?.viewport?.width ?? 0
      const basisMismatch =
        !lastRunRef.current?.domRoot ||
        (shotBasisW > 0 && Math.abs(shotBasisW - basisW) > 2) ||
        (snapW > 0 && Math.abs(snapW - basisW) > 2)
      if (basisMismatch && shotUrlNow) {
        const ok = await doRecapture()
        if (!ok) setMsg({ ok: false, text: t('pickStaleShot') })
      }
      // 拾取门禁：docRect 与截图坐标系一致的前提是 guest 布局宽 == 采集基准宽。dom-ready 时
      // 的一次性自校正可能未收敛（慢样式/懒加载）且失败后不再重试，布局停在错误宽度会让
      // 所有拾取标注整体偏移（历史上 1884≠1920 的偏移事故即此根因），拾取前强制重校准；
      // 重取 handle 确保闭包 viewport 是当前渲染值
      dev = devBrowserRef.current ?? dev
      const calibrated = await dev.recalibrate()
      if (!calibrated) {
        setPicking(false)
        setMsg({ ok: false, text: t('pickCalibFailed') })
        return
      }
      let contentDiffSeen = false
      for (;;) {
        const out = await dev.startPick(basisW)
        if (out.status !== 'picked') {
          if (out.status === 'mismatch') {
            // 布局失配且页内等待收敛（≤600ms）后仍未对齐：拒存、留在拾取模式让用户直接重试
            setMsg({
              ok: false,
              text: t('pickMismatch', {
                actual: Math.round(out.innerWidth),
                expected: Math.round(basisW)
              })
            })
            continue
          }
          if (out.status === 'navigated') {
            setMsg({ ok: false, text: t('pickNavAborted') })
          } else if (contentDiffSeen) {
            // 退出时保留内容漂移警告：成功提示（「已保存 N 个」）不得覆盖它——
            // 此前警告只存留在状态条且被退出消息顶掉，用户全程看不到漂移风险
            setMsg({ ok: false, text: t('pickContentDiff') })
          } else {
            setMsg({ ok: true, text: saved > 0 ? t('pickDone', { count: saved }) : t('pickCancelled') })
          }
          break
        }
        const el = out.element
        // 归一化基准兜底链（采集缓存重启后失效 / 手动上传设计稿无 Figma 尺寸时也允许拾取，
        // 落库坐标以拾取时刻文档为真源）：宽 = 截图侧布局宽（会话内重采后已刷新，与当前
        // 截图严格同源；group 是渲染闭包快照，重采落库后其 shotViewportWidth 仍是旧值，
        // 必须用 shotBasisW）→ 采集缓存视口 → Figma 画板宽 → 拾取时刻文档宽 → stageVp；
        // 高 = 截图覆盖高（shotDocH 截图像素反推）→ 采集整页高 → 拾取时刻文档高 → 元素底部。
        // 高度分母必须是「截图覆盖的文档高」：docSize 为拾取时刻文档实际总高，懒加载/动态
        // 内容下 ≠ 截图覆盖高，用它归一化标注会整体偏移
        const vp = lastRunRef.current?.viewport
        // 归一化分母与锚定宽同源（截图侧记录优先）：截图覆盖文档高的换算（shotDocH）也按
        // 截图布局宽映射，分母错一格整体坐标都会系统性偏移
        const vpW =
          (shotBasisW > 0 ? shotBasisW : vp?.width) ??
          ((figmaWidth && figmaWidth > 0 ? figmaWidth : 0) || el.docSize?.width || stageVp.width)
        // 拾取坐标取值：优先「采集时刻 DOM 快照」（与开发截图同一次采集、同一文档坐标系）。
        // 动态站点拾取时活页已相对截图重排（deepseek 实测公告条增删导致全页 ±64px 位移），
        // 活页 docRect 落到截图上必然偏移（此前标注偏移的根因）；快照节点坐标与截图严格
        // 同源，命中即精确对齐。未命中（快照缺失的旧数据 / 元素是采集后才出现的）回落活页 docRect
        const domRoot = lastRunRef.current?.domRoot
        const snapRect = domRoot
          ? matchSnapshotRect(domRoot, el.tag, el.docRect, el.label || el.text || '')
          : null
        // 内容一致性校验：快照命中时标注已锚定截图内容，活页再怎么漂移都不构成本条偏移，
        // 不提示不重采；仅在未命中时校验，确已漂移则自动整页重采（元素不在截图中，换新截图
        // 是让标注落对的唯一方式）并持久化（截图文件/shotViewportWidth/程序轨缓存/画布预览）。
        // 无截图/抓帧失败视为校验不可用，不触发
        let contentDiff = false
        if (shotUrlNow && !snapRect) {
          const frameUrl = await dev.captureFrame()
          if (frameUrl) {
            contentDiff = !(await verifyPickContent(shotUrlNow, frameUrl, shotBasisW, el, basisW))
            if (contentDiff) contentDiffSeen = true
          }
        }
        let recaptured = false
        if (contentDiff) {
          // 自动重采复用入口闭包（doRecapture）；失败保留 contentDiff/contentDiffSeen，
          // 按原链路落库原坐标并提示内容漂移
          recaptured = await doRecapture()
          if (recaptured) {
            contentDiff = false
            contentDiffSeen = false
          }
        }
        // 截图像素反推：整页截图像素宽 = 截图布局宽（shotViewportWidth）× 像素密度（dpr×zoom），
        // 像素高同理 → 覆盖文档高 = 图像素高 × 截图布局宽 ÷ 图像素宽（采集缓存失效时的真源兜底）；
        // 置于自动重采之后读取——重采成功时 shotUrlNow/shotBasisW 已刷新，此处即新截图覆盖高
        const shotDocH = shotUrlNow
          ? await new Promise<number>((resolve) => {
              const img = new Image()
              img.onload = () =>
                resolve(img.naturalWidth > 0 ? (img.naturalHeight * shotBasisW) / img.naturalWidth : 0)
              img.onerror = () => resolve(0)
              img.src = shotUrlNow
            })
          : 0
        // 高度归一化基准：整页拼接截图实际覆盖的文档高优先（shotDocH 由截图像素反推，含背景
        // 填充到设计高度的部分）。采集视口高（vp.height）只是滚动切片的单屏高，≠ 拼接图覆盖
        // 高——用它除会整体放大 y 坐标（标注系统性下移），此前拾取标注偏下即此根因；
        // 自动重采成功时此处读到的就是新截图的覆盖高，y 与新截图内容严格对齐
        const vpH = shotDocH || vp?.height || el.docSize?.height || el.docRect.top + el.docRect.height
        const cl01 = (v: number): number => Math.max(0, Math.min(1, v))
        const text = el.label || el.text || '—'
        // 坐标一致性校验：仅查横向（宽度超基准 = 布局真偏移）。纵向不再比较——拾取时刻 live
        // 内容高与截图覆盖高不等是常态（懒加载/背景填充），y 已按截图覆盖高归一化不因此偏移
        const ds = el.docSize
        const driftWide = !!ds && (ds.width > vpW + 2 || el.docRect.left + el.docRect.width > vpW + 2)
        // 拾取中布局宽度漂移（入口已校准，此为会话中途再漂移的兜底提示）
        const driftLayout = !!ds && Math.abs(ds.width - vpW) > 3
        // 落库矩形：快照命中用快照坐标（与截图同源），否则活页 docRect（重采兜底时与新截图同源）
        const rect = snapRect
          ? { left: snapRect.x, top: snapRect.y, width: snapRect.width, height: snapRect.height }
          : el.docRect
        const issue: Issue = {
          id: genId(),
          pageId: page.id,
          groupId: group.id,
          targetImage: 'screenshot',
          x: cl01(rect.left / vpW),
          y: cl01(rect.top / vpH),
          width: cl01(rect.width / vpW),
          height: cl01(rect.height / vpH),
          shape: 'rect',
          description: t('pickDesc', { tag: el.tag, text }),
          severity: 'minor',
          category: CATEGORY_UNSET,
          status: 'pending',
          source: 'manual',
          elementSource: 'picker',
          element: el,
          imgSet: 'walk',
          createdAt: Date.now()
        }
        await db.issues.add(issue)
        void touchPage(page.id)
        saved++
        // 弹编辑框补充说明：弹窗打开期间 overlay 让位（pickHold），关闭后自动恢复拾取继续下一个；
        // 恢复时提示进度与退出方式（坐标偏差警告优先于常规提示）
        if (onEditIssueWait) {
          setPickHold(true)
          try {
            await onEditIssueWait(issue)
          } finally {
            setPickHold(false)
          }
          // 弹窗「取消」语义 = 丢弃刚落的临时标注（宿主侧已删除，且删除完成后才关闭弹窗）：
          // 复查存在性校正 saved，避免「已保存 N 个」把被取消的也计入
          const stillThere = await db.issues.get(issue.id)
          if (!stillThere) saved--
        } else {
          onEditIssue(issue)
        }
        setMsg(
          driftLayout
            ? { ok: false, text: t('pickDriftLayout') }
            : driftWide
              ? { ok: false, text: t('pickDriftWide') }
              : contentDiff
                ? { ok: false, text: t('pickContentDiff') }
                : recaptured
                  ? { ok: true, text: t('pickAutoRecaptured') }
                  : { ok: true, text: t('pickSavedCount', { count: saved }) }
        )
      }
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setPicking(false)
    }
  }

  // AI 识别后台任务：切页后返回时恢复进行中状态（完成/失败结果通知统一由工作台顶部通知条展示，卡片下不再重复提示）
  const aiTasks = useAiTasksStore((s) => s.tasks)
  const aiTaskRunning = aiTasks.some((t) => t.pageId === page.id && t.status === 'running')
  // 采集窗口跟踪（发起走查 → 结果回传，AI 任务注册前的盲区）：超过 5 分钟视为异常残留自动失效
  const captures = useAiTasksStore((s) => s.captures)
  const capturingHere = captures.some((c) => c.pageId === page.id && Date.now() - c.startedAt < 5 * 60_000)
  const busy = running || embedSending || aiTaskRunning || capturingHere

  // 点击「开始走查」/「重新采集」后：页面加载完成即按待采集模式发起（空态不做实时预览，也不自动走查）
  useEffect(() => {
    const mode = pendingCaptureRef.current
    if (!mode) return
    if (!loadedUrl || !pageLoaded || embedSending || running || aiTaskRunning) return
    // 完整走查需视口尺寸就绪：Figma 画板尺寸或组内设计图尺寸至少一项已加载（绝不沿用旧值采集）；
    // 仅重采开发截图不依赖
    if (mode === 'walk' && figmaWidth === null && !designSize) return
    pendingCaptureRef.current = null
    if (mode === 'walk') void runEmbeddedCapture()
    else void runShotCaptureNow()
  }, [loadedUrl, pageLoaded, embedSending, running, aiTaskRunning, figmaWidth, designSize])

  // 引擎句柄：宿主（CompareWorkbench）横幅 AI 按钮 / 截图面板悬停菜单经 ref 调用
  useImperativeHandle(ref, () => ({
    openCheckOptions: () => setCheckOpen(true),
    openAdvanced: () => setTolOpen(true),
    recaptureShot,
    startWalk: () => void startWalk(),
    startPickElement: () => void startPickElement(),
    cancelPickElement: () => devBrowserRef.current?.cancelPick(),
    exitPickMode: () => exitPickMode()
  }))

  return (
    <div className="auto-walk">
      {/* 采集画板：始终挂载，供「开始走查」后台采集与「重新采集开发截图」使用。
          默认隐匿（opacity 0 / 不响应事件，几何与旧版完全一致，采集链路零改动）；
          元素拾取模式时同一 webview 实例改为 fixed overlay 铺在宿主截图画布槽位上
          （webview DOM 节点不可 reparent，reparent 会触发重载，故只改容器定位/可见性）；
          采集进行中强制回隐匿几何，保证截图视口与旧版逐像素一致 */}
      <div
        className="auto-walk-pick-overlay"
        aria-hidden={!webViewActive}
        style={
          webViewActive && webSlotRect
            ? {
                position: 'fixed',
                left: webSlotRect.left,
                top: webSlotRect.top,
                width: webSlotRect.width,
                height: webSlotRect.height,
                opacity: 1,
                // 拾取标注的编辑弹窗打开期间（pickHold）：点击让位给 modal-mask（弹窗可正常交互），
                // 层级压到 mask（--z-overlay:100）之下避免遮住弹窗；弹窗关闭恢复拾取态
                pointerEvents: pickHold ? 'none' : 'auto',
                zIndex: pickHold ? 90 : 500,
                overflow: 'hidden',
                background: 'var(--card-bg)'
              }
            : {
                position: 'fixed',
                left: 0,
                top: 0,
                // 容器尺寸 = 缩放后的视觉尺寸（webview 布局占位仍为 stageVp，经 transform 收敛在窗口可视区内）
                width: stageVp.width * stageScale,
                height: stageVp.height * stageScale,
                opacity: 0,
                pointerEvents: 'none',
                zIndex: -1,
                overflow: 'hidden'
              }
        }
      >
        {/* 拾取底图：回显当前开发截图，补满 live webview 视口高（一屏）之外的整页区域——
            原先该区域为容器底色留白；底图与宿主画布同一张截图，拾取开关切换前后视觉一致 */}
        {webViewActive && walkShotUrl !== '' && (
          <img className="auto-walk-pick-backdrop" src={walkShotUrl} alt="" draggable={false} />
        )}
        <DevBrowser
          ref={devBrowserRef}
          url={loadedUrl}
          viewport={stageVp}
          displayScale={webViewActive ? webFitScale : stageScale}
          alignStart={webViewActive}
          interactive={webViewActive}
          hideBar
          hideScrollbar
          beforeLoad={() => injectWalkSessionRef.current()}
          onNavigated={handleNavigated}
          onFail={(m) => setMsg({ ok: false, text: m })}
          onLoadingChange={(loading) => {
            pageLoadedRef.current = !loading
            setPageLoaded(!loading)
          }}
        />
        {/* 拾取期间回显已拾取标注：优先锚定 live 页面——拾取落库时存了活页 docRect（文档
            坐标，与当前渲染的网页同布局），直接 × 显示比例并与 guest 实时滚动合成，与页面
            元素逐像素对齐。拾取视口高按槽位折算、与截图的采集视口高可能不同（100vh/吸底类
            布局差），用落库坐标（截图/快照坐标系）回显会整体偏移（实测：拾取中偏、退出拾取
            后画布标注却准——因为退出后画布显示截图 + 落库坐标，两者同源）。两个场景各自锚定
            各自坐标系：拾取中锚 live、退出后锚截图。旧数据无 element 快照时回落落库坐标公式
            （横轴「归一化 × stageVp.width」换算文档 px，与页面同一标尺）；pointerEvents none 不挡
            拾取点击，pickHold 时随覆盖层整体让位；序号与画布标注编号一致便于对照 */}
        {webViewActive &&
          webSlotRect &&
          pickMarks.map(({ issue: mi, num }) => {
            const dr = mi.element?.docRect
            const boxH = dr
              ? dr.height * pickDispScale
              : mi.height * (shotDocH || stageVp.height) * pickDispScale
            const topPx = dr
              ? (dr.top - pickScrollY) * pickDispScale
              : mi.y * shotDocH * pickDispScale - pickScrollY * pickDispScale
            const leftPx = dr ? dr.left * pickDispScale : mi.x * stageVp.width * pickDispScale
            const widthPx = dr ? dr.width * pickDispScale : mi.width * stageVp.width * pickDispScale
            return (
              <div
                key={mi.id}
                style={{
                  position: 'absolute',
                  left: leftPx,
                  top: topPx,
                  width: widthPx,
                  height: boxH,
                  border: '2px solid var(--warning)',
                  background: 'rgba(245, 158, 11, 0.10)',
                  borderRadius: 3,
                  pointerEvents: 'none',
                  zIndex: 2
                }}
              >
                <span
                  style={{
                    position: 'absolute',
                    top: -9,
                    left: -2,
                    minWidth: 16,
                    padding: '0 4px',
                    borderRadius: 3,
                    background: 'var(--warning)',
                    color: '#fff',
                    fontSize: 11,
                    lineHeight: '17px',
                    fontWeight: 600,
                    textAlign: 'center'
                  }}
                >
                  {num}
                </span>
              </div>
            )
          })}
      </div>
      {/* 消息通知与登录等待横幅（正在采集/采集完成/错误提示/登录倒计时）：经 Portal 渲染到 CompareWorkbench 工具行消息槽（「展开设置」按钮左侧），不再单独占一行 */}
      {(msg || loginWait) && msgSlot && createPortal(
        <>
          {msg && (
            <p className={`auto-walk-msg ${msg.ok ? 'ok' : 'err'}`} style={{ display: 'flex', alignItems: 'center' }}>
              <span className="auto-walk-msg-text">{msg.text}</span>
              {/* 分层还原度旁路：有摘要且消息条存活时可查看明细（只读抽屉，不落库不进报告） */}
              {layeredResult && (
                <button type="button" className="auto-walk-cancel" onClick={() => setLayeredOpen(true)}>
                  {t('layeredDetail')}
                </button>
              )}
              {/* 圆角父级裁剪豁免项：有结果且消息条存活时可查看明细（只读抽屉，不落库不进报告） */}
              {exemptDiffs && (
                <button type="button" className="auto-walk-cancel" onClick={() => setExemptOpen(true)}>
                  {t('exemptDetail')}
                </button>
              )}
              {/* 通知条支持手动关闭（AI 视觉走查完成 / 结构化分析完成等） */}
              <button
                type="button"
                className="auto-walk-msg-close"
                aria-label={t('close')}
                onClick={() => setMsg(null)}
              >
                ×
              </button>
            </p>
          )}
          {/* 登录等待横幅：检测到登录页弹出登录窗口后倒计时，超时自动取消本次走查 */}
          {loginWait && (
            <p className="auto-walk-msg" style={{ display: 'flex', alignItems: 'center' }}>
              <span className="auto-walk-msg-text">{t('loginBannerDesc', { time: fmtLeft(loginLeftSec) })}</span>
              <button type="button" className="auto-walk-cancel" onClick={cancelLogin}>
                {t('loginCancel')}
              </button>
            </p>
          )}
        </>,
        msgSlot
      )}

      {pendingPairs && (
        <MatchConfirmDrawer
          items={pendingPairs}
          onConfirm={handleConfirmPairs}
          onClose={() => setPendingPairs(null)}
        />
      )}

      {layeredOpen && layeredResult && (
        <LayeredResultDrawer summary={layeredResult} onClose={() => setLayeredOpen(false)} />
      )}

      {exemptOpen && exemptDiffs && (
        <ExemptResultDrawer items={exemptDiffs} onClose={() => setExemptOpen(false)} />
      )}

      {statsOpen && (
        <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && setStatsOpen(false)}>
          <div className="modal">
            <h3>{t('statsTitle')}</h3>
            <SkillStatsPanel runs={walkRuns} issues={walkIssues} open onToggle={() => setStatsOpen(false)} />
            <div className="modal-actions">
              <span className="modal-spacer" />
              <button className="btn-secondary" onClick={() => setStatsOpen(false)}>
                {t('close')}
              </button>
            </div>
          </div>
        </div>
      )}
      {checkOpen && (
        <WalkCheckOptionsModal
          initial={checkOptions}
          skills={skills}
          skillIds={skillIds}
          onSkillChange={(ids) => {
            setSkillIds(ids)
            localStorage.setItem(SKILL_LAST_KEY, JSON.stringify(ids))
          }}
          onSaveSkillDefault={(ids) => {
            localStorage.setItem(SKILL_DEFAULT_KEY, JSON.stringify(ids))
            setMsg({ ok: true, text: t('skillDefaultSaved') })
          }}
          onSave={saveAndStartWalk}
          onCancel={() => setCheckOpen(false)}
        />
      )}
      {tolOpen && (
        <WalkAdvancedModal
          initial={tolerance}
          debugEnabled={advancedDebug}
          layeredEnabled={layeredEnabled}
          structuredChecks={structuredChecks}
          canRun={!!(lastRunRef.current?.designRoot && lastRunRef.current?.domRoot) && !busy}
          busy={running}
          onSave={saveTolerance}
          onToggleDebug={toggleAdvancedDebug}
          onChangeLayeredEnabled={(v) => void toggleLayered(v)}
          onChangeStructuredChecks={changeStructuredChecks}
          onRun={() => {
            setTolOpen(false)
            void runStructured({ force: true })
          }}
          onCancel={() => setTolOpen(false)}
        />
      )}
    </div>
  )
})

export default GroupWalkEngine
