import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import DevBrowser, { isLoginUrl, type DevBrowserHandle } from './DevBrowser'
import { resolveDevUrl } from '../utils/groupCapture'
import { tr } from '../i18n'

/** 采集预览基准视口高：视口高优先取设计基准高（预览舞台与设计稿槽位等高同比例，
 *  整页拼接退化为单片、最终截图与预览比例一致），缺省（无设计基准）回退该基准值 */
const CAP_VP_HEIGHT = 900
/** 预览视口高上限：设计基准高超过该值时视口钳到上限（渲染表面过大、预览窗口化即可接受），
 *  整页拼接仍按设计基准高分段采集，输出尺寸不变 */
const CAP_VP_MAX_HEIGHT = 3000

/** 登录窗口唤起保护：5s 内未打开视为失败 */
const LOGIN_WINDOW_TIMEOUT = 5000

/** 登录页二次确认延时（规避重定向中间态误判） */
const LOGIN_PROBE_DELAY = 1800

/** 单次整页采集整体超时（长页逐片拼接耗时随页高线性增长，超过视为挂起交宿主重试） */
const CAPTURE_TIMEOUT = 120000
/** 宿主侧采集保险丝：采集全程无任何终态回调的最长等待（与 CAPTURE_TIMEOUT 同值，
    覆盖采集尚未开始就挂起的场景，如登录页拦截未触发回调） */
export const CAPTURE_GUARD_MS = 120000

/** 开发页截图采集阶段（宿主据此外显条目状态） */
export type DevCapPhase = 'loading' | 'ready' | 'capturing' | 'login' | 'done' | 'failed'

/** 采集成功回传（dataUrl 形式，落盘由宿主负责） */
export interface DevCaptureResult {
  dataUrl: string
  viewport: { width: number; height: number }
}

export interface DevShotCapturerHandle {
  /** 手动重试采集（失败态下由宿主「重试」按钮触发） */
  retry: () => void
}

interface DevShotCapturerProps {
  /** 目标开发页 URL（原始输入，内部规范化） */
  devUrl: string
  /** 采集视口宽（Figma 画板宽，未取到时宿主给默认值） */
  viewportWidth: number
  /** 设计基准高（整页截图高度基准，Figma 画板高；缺省按文档实际高度） */
  designHeight?: number
  /** 挂载即自动采集（页面就绪后触发，仅显式 false 时禁用，缺省/undefined 均为启用） */
  auto?: boolean
  /** 阶段变化回调（可选：宿主多以 onCaptured/onFail 结算，内部状态条已覆盖登录等过程提示） */
  onPhase?: (phase: DevCapPhase) => void
  /** 采集成功回调 */
  onCaptured: (result: DevCaptureResult) => void
  /** 采集失败回调（含原因；页面加载失败同样走这里） */
  onFail: (message: string) => void
}

/** 倒计时 mm:ss */
const fmtLeft = (sec: number): string =>
  `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`

/**
 * 开发页截图采集器：内嵌 DevBrowser 迷你预览 + 会话注入 + 登录页检测/登录窗口接力 + 整页截图。
 * - 页面就绪且非登录页时自动发起整页采集（runCapture fullPage，designHeight 作高基准）
 * - 登录流程：did-navigate 命中登录页 → 二次探测确认 → openLoginWindow + 倒计时，
 *   登录成功（会话保存）→ 重载续采；取消/超时/关闭 → 提示终止，宿主可跳过或重试
 * - 纯自包含组件：宿主只消费 onPhase / onCaptured / onFail，跳过时直接卸载即可
 */
const DevShotCapturer = forwardRef<DevShotCapturerHandle, DevShotCapturerProps>((props, ref) => {
  const { devUrl, viewportWidth } = props
  const propsRef = useRef(props)
  propsRef.current = props

  const wrapRef = useRef<HTMLDivElement | null>(null)
  const devBrowserRef = useRef<DevBrowserHandle | null>(null)
  const [wrapWidth, setWrapWidth] = useState(0)
  const [loadedUrl, setLoadedUrl] = useState(() => resolveDevUrl(devUrl) ?? devUrl)
  const loadedUrlRef = useRef(loadedUrl)
  loadedUrlRef.current = loadedUrl

  const [pageLoaded, setPageLoaded] = useState(false)
  const pageLoadedRef = useRef(false)
  const [phase, setPhase] = useState<DevCapPhase>(() => (resolveDevUrl(devUrl) ? 'loading' : 'failed'))
  const [msg, setMsg] = useState('')
  /** 长图拼接进度（如「 3/22」）：整页拼接耗时随设计稿高度线性增长，无进度提示会被误判卡死 */
  const [capProgress, setCapProgress] = useState('')
  const [loginWait, setLoginWait] = useState(false)
  const [loginLeftSec, setLoginLeftSec] = useState(0)

  const capturingRef = useRef(false)
  const capturedRef = useRef(false)
  const loginWaitRef = useRef(false)
  const loginTimerRef = useRef<number | null>(null)
  const probeTimerRef = useRef<number | null>(null)
  const windowTimerRef = useRef<number | null>(null)

  /** 预览缩放：容器宽 / 视口宽。必须等 ResizeObserver 测量后再挂载 DevBrowser：
   *  早期用 fallback 值给 guest 应用 zoom、随后又按测量值改写，挂载窗口内连续两次不同
   *  zoom 写入会干扰 guest zoom 状态（见 DevBrowser MIN_GUEST_ZOOM 注释） */
  const displayScale = wrapWidth > 0 ? wrapWidth / viewportWidth : 0

  /** 采集/预览视口高：优先设计基准高（预览与设计稿槽位等高），超长钳上限，缺省回退基准高 */
  const capVpH = Math.min(
    props.designHeight && props.designHeight > 0 ? Math.round(props.designHeight) : CAP_VP_HEIGHT,
    CAP_VP_MAX_HEIGHT
  )
  /** 舞台高度按视口比例给出（容器不再固定高），预览框与设计稿槽位视觉等高；
   *  与 DevBrowser 内部 stage 高（viewport.height × displayScale）同值 */
  const stageHeight = wrapWidth > 0 ? (wrapWidth * capVpH) / viewportWidth : 0

  const setPhaseSafe = (p: DevCapPhase): void => {
    setPhase(p)
    propsRef.current.onPhase?.(p)
  }

  // ===== 整页采集 =====
  const doCapture = async (): Promise<void> => {
    const t0 = Date.now()
    console.log(`[DevShotCapturer][CAP] doCapture 入口 devUrl=${propsRef.current.devUrl} designHeight=${propsRef.current.designHeight}`)
    const browser = devBrowserRef.current
    const cur = propsRef.current
    if (!browser || capturingRef.current || loginWaitRef.current) {
      console.log(`[DevShotCapturer][CAP] doCapture 跳过 browser=${!!browser} busy=${capturingRef.current} loginWait=${loginWaitRef.current}`)
      return
    }
    capturingRef.current = true
    setCapProgress('')
    setPhaseSafe('capturing')
    try {
      const cap = await Promise.race([
        browser.runCapture(true, cur.designHeight, (done, total) =>
          setCapProgress(` ${done}/${total}`)
        ),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(tr('capTimeout', 'compareWorkbench'))), CAPTURE_TIMEOUT)
        )
      ])
      console.log(`[DevShotCapturer][CAP] runCapture 成功 耗时=${Date.now() - t0}ms len=${cap.screenshotDataUrl.length}`)
      capturedRef.current = true
      setMsg('')
      setPhaseSafe('done')
      cur.onCaptured({ dataUrl: cap.screenshotDataUrl, viewport: cap.viewport })
    } catch (e) {
      console.log(`[DevShotCapturer][CAP] runCapture 失败 耗时=${Date.now() - t0}ms err=${e instanceof Error ? e.message : String(e)}`)
      setPhaseSafe('failed')
      cur.onFail(e instanceof Error ? e.message : String(e))
    } finally {
      capturingRef.current = false
    }
  }

  /** 页面就绪后的自动采集入口：登录页交由登录流程处理，避免截到登录页 */
  const autoCapture = async (): Promise<void> => {
    // auto 仅在显式 false 时禁用（undefined 视为默认 true，与 props 注释语义一致）。
    // 此前误写成 !propsRef.current.auto：宿主均未传 auto → 恒为 undefined → 采集入口
    // 永久跳过，「开发页一直采集不上、120s 后宿主保险丝报超时」的最终卡点
    if (propsRef.current.auto === false || capturedRef.current || loginWaitRef.current) return
    const cur = devBrowserRef.current?.getUrl() ?? ''
    if (!cur || cur === 'about:blank' || isLoginUrl(cur)) return
    void doCapture()
  }

  // ===== 登录流程 =====
  const clearTimers = (): void => {
    if (loginTimerRef.current !== null) window.clearInterval(loginTimerRef.current)
    if (probeTimerRef.current !== null) window.clearTimeout(probeTimerRef.current)
    if (windowTimerRef.current !== null) window.clearTimeout(windowTimerRef.current)
    loginTimerRef.current = probeTimerRef.current = windowTimerRef.current = null
  }

  const finishLogin = (ok: boolean, message: string): void => {
    clearTimers()
    loginWaitRef.current = false
    setLoginWait(false)
    setMsg(message)
    void window.electronAPI.closeLoginWindow()
    if (ok) {
      resumeAfterLogin()
    } else {
      // 登录未完成：通知宿主失败（释放采集互斥位），页面停留原处，宿主仍可重试/跳过
      setPhaseSafe(pageLoadedRef.current ? 'ready' : 'loading')
      propsRef.current.onFail?.(message)
    }
  }
  const finishLoginRef = useRef(finishLogin)
  finishLoginRef.current = finishLogin

  const resumeAfterLogin = (): void => {
    capturedRef.current = false
    pageLoadedRef.current = false
    setPageLoaded(false)
    setPhaseSafe('loading')
    if (loadedUrlRef.current === propsRef.current.devUrl) {
      devBrowserRef.current?.reload()
    } else {
      setLoadedUrl(propsRef.current.devUrl)
    }
  }
  const resumeRef = useRef(resumeAfterLogin)
  resumeRef.current = resumeAfterLogin

  const startLoginFlow = (): void => {
    if (loginWaitRef.current || capturedRef.current) return
    loginWaitRef.current = true
    setPhaseSafe('login')
    void (async () => {
      const cfg = await window.electronAPI.getConfig().catch(() => ({}) as Record<string, unknown>)
      const min = typeof cfg.walkLoginTimeoutMin === 'number' && cfg.walkLoginTimeoutMin > 0 ? cfg.walkLoginTimeoutMin : 5
      const until = Date.now() + min * 60 * 1000
      setLoginLeftSec(Math.ceil((until - Date.now()) / 1000))
      setLoginWait(true)
      setMsg(tr('loginDetected', 'autoWalkPanel'))
      loginTimerRef.current = window.setInterval(() => {
        const left = Math.max(0, Math.ceil((until - Date.now()) / 1000))
        setLoginLeftSec(left)
        if (left <= 0) finishLoginRef.current(false, tr('loginTimeout', 'autoWalkPanel', { min }))
      }, 1000)
      windowTimerRef.current = window.setTimeout(() => {
        void Promise.race([
          window.electronAPI.openLoginWindow(loadedUrlRef.current),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), LOGIN_WINDOW_TIMEOUT))
        ])
          .then((res) => {
            const r = res as { ok: boolean; message: string } | undefined
            if (!r?.ok) finishLoginRef.current(false, tr('loginWindowFail', 'autoWalkPanel', { msg: r?.message ?? '' }))
          })
          .catch(() => finishLoginRef.current(false, tr('loginWindowFail', 'autoWalkPanel', { msg: 'timeout' })))
      }, 0)
    })()
  }

  /** did-navigate：命中登录页 → 延时二次探测（规避重定向中间态）→ 唤起登录窗口 */
  const handleNavigated = (url: string): void => {
    if (probeTimerRef.current !== null) window.clearTimeout(probeTimerRef.current)
    probeTimerRef.current = null
    if (!isLoginUrl(url)) return
    probeTimerRef.current = window.setTimeout(() => {
      void (async () => {
        if (loginWaitRef.current || capturedRef.current) return
        const cur = devBrowserRef.current?.getUrl() ?? ''
        if (cur && isLoginUrl(cur)) startLoginFlow()
      })()
    }, LOGIN_PROBE_DELAY)
  }

  // ===== 会话注入（每次真实 loadURL 前） =====
  const injectWalkSession = async (): Promise<void> => {
    try {
      const url = resolveDevUrl(loadedUrlRef.current)
      if (!url) return
      const res = await window.electronAPI.walkSessionLoad(url)
      if (!res.found || !res.profile) return
      const wcId = await devBrowserRef.current?.getWebContentsId()
      if (!wcId) return
      await window.electronAPI.walkSessionInjectCookies(res.profile)
      await window.electronAPI.walkSessionInitStorage(wcId, res.profile)
    } catch {
      // 会话恢复失败不阻断加载
    }
  }

  const handleLoading = (loading: boolean): void => {
    pageLoadedRef.current = !loading
    setPageLoaded(!loading)
    if (!loading) {
      if (phase === 'loading') setPhaseSafe('ready')
      void autoCapture()
    } else if (!loginWaitRef.current) {
      setPhaseSafe('loading')
    }
  }

  const handleFail = (message: string): void => {
    setPhaseSafe('failed')
    propsRef.current.onFail(message)
  }

  // 容器宽度测量（预览缩放）
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0
      if (w > 0) setWrapWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 登录结果订阅（组件级：模态采集期间独占，卸载即清理）
  useEffect(() => {
    const off = window.electronAPI.walkOnLoginResult((type) => {
      if (!loginWaitRef.current) return
      if (type === 'success') resumeRef.current()
      else finishLoginRef.current(false, tr('loginClosed', 'autoWalkPanel'))
    })
    return off
  }, [])

  // URL 非法：直接失败
  useEffect(() => {
    if (!resolveDevUrl(devUrl)) {
      setMsg(tr('devUrlInvalid', 'compareWorkbench'))
      propsRef.current.onFail(tr('devUrlInvalid', 'compareWorkbench'))
    }
  }, [devUrl])

  // 卸载清理：关登录窗口 + 清定时器
  useEffect(
    () => () => {
      clearTimers()
      if (loginWaitRef.current) void window.electronAPI.closeLoginWindow()
    },
    []
  )

  useImperativeHandle(ref, () => ({
    retry: () => {
      capturedRef.current = false
      setMsg('')
      void doCapture()
    }
  }))

  if (!resolveDevUrl(devUrl)) {
    return (
      <div className="dsc-root">
        <div className="dsc-status">{msg}</div>
      </div>
    )
  }

  return (
    <div className="dsc-root">
      <div
        className="dsc-stage"
        ref={wrapRef}
        style={stageHeight > 0 ? { height: stageHeight } : undefined}
      >
        {wrapWidth > 0 && (
          <DevBrowser
            ref={devBrowserRef}
            url={loadedUrl}
            viewport={{ width: viewportWidth, height: capVpH }}
            displayScale={displayScale}
            hideBar
            hideScrollbar
            beforeLoad={injectWalkSession}
            onNavigated={handleNavigated}
            onFail={handleFail}
            onLoadingChange={handleLoading}
            suspendPreview={phase === 'capturing'}
          />
        )}
      </div>
      {(msg || phase === 'capturing') && (
        <div className="dsc-status">
          <span className="dsc-msg">
            {msg || `${tr('gcCapturing', 'compareWorkbench')}${capProgress}`}
            {loginWait && <span className="dsc-countdown"> {fmtLeft(loginLeftSec)}</span>}
          </span>
          {loginWait && (
            <button type="button" className="btn-bare" onClick={() => finishLogin(false, tr('loginCanceled', 'autoWalkPanel'))}>
              {tr('loginCancel', 'autoWalkPanel')}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

DevShotCapturer.displayName = 'DevShotCapturer'
export default DevShotCapturer
