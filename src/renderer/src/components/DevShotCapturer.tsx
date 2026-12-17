import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import DevBrowser, { isLoginUrl, type DevBrowserHandle } from './DevBrowser'
import { resolveDevUrl } from '../utils/groupCapture'
import { tr } from '../i18n'

/** 采集预览基准视口高（与自动走查同值：整页采集自动适配，预览用固定基准高） */
const CAP_VP_HEIGHT = 900

/** 登录窗口唤起保护：5s 内未打开视为失败 */
const LOGIN_WINDOW_TIMEOUT = 5000

/** 登录页二次确认延时（规避重定向中间态误判） */
const LOGIN_PROBE_DELAY = 1800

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
  /** 挂载即自动采集（页面就绪后触发，默认 true） */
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
  const { devUrl, viewportWidth, auto = true } = props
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
  const [loginWait, setLoginWait] = useState(false)
  const [loginLeftSec, setLoginLeftSec] = useState(0)

  const capturingRef = useRef(false)
  const capturedRef = useRef(false)
  const loginWaitRef = useRef(false)
  const loginTimerRef = useRef<number | null>(null)
  const probeTimerRef = useRef<number | null>(null)
  const windowTimerRef = useRef<number | null>(null)

  /** 预览缩放：容器宽 / 视口宽（未测量到时先给保守值避免 0 宽闪烁） */
  const displayScale = wrapWidth > 0 ? wrapWidth / viewportWidth : 0.25

  const setPhaseSafe = (p: DevCapPhase): void => {
    setPhase(p)
    propsRef.current.onPhase?.(p)
  }

  // ===== 整页采集 =====
  const doCapture = async (): Promise<void> => {
    const browser = devBrowserRef.current
    const cur = propsRef.current
    if (!browser || capturingRef.current || loginWaitRef.current) return
    capturingRef.current = true
    setPhaseSafe('capturing')
    try {
      const cap = await browser.runCapture(true, cur.designHeight)
      capturedRef.current = true
      setMsg('')
      setPhaseSafe('done')
      cur.onCaptured({ dataUrl: cap.screenshotDataUrl, viewport: cap.viewport })
    } catch (e) {
      setPhaseSafe('failed')
      cur.onFail(e instanceof Error ? e.message : String(e))
    } finally {
      capturingRef.current = false
    }
  }

  /** 页面就绪后的自动采集入口：登录页交由登录流程处理，避免截到登录页 */
  const autoCapture = async (): Promise<void> => {
    if (!propsRef.current.auto || capturedRef.current || loginWaitRef.current) return
    const cur = devBrowserRef.current?.getUrl() ?? ''
    if (cur && isLoginUrl(cur)) return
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
      // 登录未完成：页面停留原处，宿主仍可重试/跳过
      setPhaseSafe(pageLoadedRef.current ? 'ready' : 'loading')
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
      <div className="dsc-stage" ref={wrapRef}>
        <DevBrowser
          ref={devBrowserRef}
          url={loadedUrl}
          viewport={{ width: viewportWidth, height: CAP_VP_HEIGHT }}
          displayScale={displayScale}
          hideBar
          hideScrollbar
          beforeLoad={injectWalkSession}
          onNavigated={handleNavigated}
          onFail={handleFail}
          onLoadingChange={handleLoading}
        />
      </div>
      {msg && (
        <div className="dsc-status">
          <span className="dsc-msg">
            {msg}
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
