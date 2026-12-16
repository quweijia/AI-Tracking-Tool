import { BrowserWindow, Notification, app, ipcMain, powerMonitor, shell } from 'electron'
import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { getConfigData, setConfigData } from './ipc'

/**
 * 禅道指派任务自动检查提醒（可选功能，默认关闭）。
 *
 * 架构与性能约束：
 * - 开关关闭：本模块不创建 worker、不挂定时器、不发请求（所有入口先判 enabled）。
 * - 网络请求全部在独立 worker 线程（worker_threads，eval 内联脚本）执行，
 *   主进程只做调度与通知，不阻塞 IPC / 渲染进程标注与 AI 识别主流程。
 * - 每轮只拉「我的地盘」指派页（my-work-task / my-work-bug，数据量 = 指派给我的条目），
 *   仅解析 id + 标题做 ID 集合比对，无新增直接跳过，不碰历史全量任务。
 * - 失败指数退避（×2 封顶 60 分钟），401/登录失效即停轮询并提示重绑；
 *   内网不通等网络错误静默退避，不弹窗打扰。仅提醒，不写禅道。
 */

// ───────────── 配置（config key = zentaoWatch，与 zentao 凭据键解耦） ─────────────

interface ZentaoWatchConfig {
  enabled: boolean
  /** 轮询间隔（分钟）：3 | 5 | 10 */
  intervalMin: number
  /** 监控类型：只任务 / 只 Bug / 两者 */
  types: 'task' | 'bug' | 'both'
  /** 已知任务/Bug ID 快照（跨重启基线，防止重启后把存量当新增轰炸通知） */
  knownTaskIds?: string[]
  knownBugIds?: string[]
  /** 上次检查时间戳与结果（设置页调试展示） */
  lastCheckAt?: number
  lastStatus?: 'ok' | 'error' | 'auth' | 'paused'
  lastError?: string
}

/** 站内消息（内存持有，封顶 50 条；不落盘，重启即清） */
interface WatchMessage {
  id: string
  kind: 'task' | 'bug'
  refId: string
  title: string
  url: string
  time: number
  read: boolean
}

const CONFIG_KEY = 'zentaoWatch'
const MESSAGES_CAP = 50
const KNOWN_IDS_CAP = 500
const REQUEST_TIMEOUT_MS = 15_000
/** 退避上限 60 分钟 */
const BACKOFF_CAP_MS = 60 * 60_000
/** 最小化时段上限 30 分钟 */
const MINIMIZED_CAP_MS = 30 * 60_000

function readWatchConfig(): ZentaoWatchConfig {
  const raw = (getConfigData()[CONFIG_KEY] ?? {}) as Partial<ZentaoWatchConfig>
  const intervalMin = raw.intervalMin === 3 || raw.intervalMin === 5 || raw.intervalMin === 10 ? raw.intervalMin : 5
  const types = raw.types === 'task' || raw.types === 'bug' ? raw.types : 'both'
  return {
    enabled: raw.enabled === true,
    intervalMin,
    types,
    knownTaskIds: Array.isArray(raw.knownTaskIds) ? raw.knownTaskIds.slice(-KNOWN_IDS_CAP) : [],
    knownBugIds: Array.isArray(raw.knownBugIds) ? raw.knownBugIds.slice(-KNOWN_IDS_CAP) : [],
    lastCheckAt: typeof raw.lastCheckAt === 'number' ? raw.lastCheckAt : undefined,
    lastStatus: raw.lastStatus,
    lastError: raw.lastError
  }
}

function readZentaoCredential(): { base: string; account: string; password: string } | null {
  const zt = (getConfigData().zentao ?? {}) as Record<string, string>
  const base = (zt.baseUrl ?? '').trim().replace(/\/+$/, '').replace(/\/(user-login|index)\.(html|php)$/i, '')
  if (!base || !zt.account || !zt.password) return null
  return { base, account: zt.account, password: zt.password }
}

// ───────────── worker 线程脚本（内联 eval，自包含：网页登录 + 我的指派页解析） ─────────────
// 注意：String.raw 保证正则反斜杠原样传入；脚本内禁用模板字符串（避免 ${ 歧义），统一字符串拼接。

const WORKER_CODE = String.raw`
const { parentPort } = require('node:worker_threads')
const crypto = require('node:crypto')
let session = null

function md5(s) { return crypto.createHash('md5').update(s).digest('hex') }
function fail(kind, message) { const e = new Error(message); e.kind = kind; return e }
function timeout() { try { return AbortSignal.timeout(15000) } catch (e) { return undefined } }

function mergeCookie(res, cookie) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  let out = cookie
  for (const c of list) {
    const kv = c.split(';')[0]
    const name = kv.split('=')[0]
    const parts = out ? out.split('; ').filter(function (x) { return !x.startsWith(name + '=') }) : []
    parts.push(kv)
    out = parts.join('; ')
  }
  return out
}

/** 禅道网页登录（与主进程推送链路同一流程：zentaosid + refreshRandom + 双重 md5），失败按鉴权错误处理 */
async function webLogin(base, account, password) {
  let cookie = ''
  let r = await fetch(base + '/user-login.html', { redirect: 'manual', signal: timeout() })
  cookie = mergeCookie(r, cookie)
  await r.text()
  r = await fetch(base + '/user-refreshRandom.json', { headers: { Cookie: cookie }, signal: timeout() })
  cookie = mergeCookie(r, cookie)
  const rand = (await r.text()).trim()
  if (!/^\d+$/.test(rand)) throw fail('auth', '禅道登录失败：未获取到随机数')
  r = await fetch(base + '/user-login.html', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      Referer: base + '/user-login.html',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      account: account,
      password: md5(md5(password) + rand),
      passwordStrength: '1',
      referer: '/zentao/',
      verifyRand: rand,
      keepLogin: '1',
      captcha: ''
    }).toString(),
    signal: timeout()
  })
  cookie = mergeCookie(r, cookie)
  await r.text()
  if (!cookie.includes('zentaosid')) throw fail('auth', '禅道登录失败：账号或密码有误')
  session = { base: base, account: account, cookie: cookie }
  return cookie
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
}

/** 拉一页「我的指派」列表并解析 id + 标题（链接文本），会话失效自动重登一次 */
async function fetchMyWork(base, kind, account, password) {
  let cookie = session && session.base === base && session.account === account ? session.cookie : ''
  if (!cookie) cookie = await webLogin(base, account, password)
  const path = kind === 'task' ? '/my-work-task.html' : '/my-work-bug.html'
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(base + path, { headers: { Cookie: cookie, Referer: base + path, 'X-Requested-With': 'XMLHttpRequest' }, signal: timeout() })
    if (res.status === 429) throw fail('rate', '禅道请求被限流（429）')
    if (res.status >= 500) throw fail('server', '禅道服务错误（' + res.status + '）')
    if (!res.ok) throw fail('auth', '禅道接口错误（' + res.status + '）')
    const html = await res.text()
    if (html.includes('user-login')) {
      session = null
      cookie = await webLogin(base, account, password)
      continue
    }
    const re = kind === 'task'
      ? /task-view-(\d+)\.html["'][^>]*>([^<]*)</g
      : /bug-view-(\d+)\.html["'][^>]*>([^<]*)</g
    const byId = new Map()
    let m
    while ((m = re.exec(html)) !== null) {
      const title = decodeEntities(m[2]).trim()
      if (title && !byId.has(m[1])) byId.set(m[1], title)
    }
    return Array.from(byId, function (e) { return { id: e[0], title: e[1] } })
  }
  throw fail('auth', '禅道会话已失效，请重新绑定账号')
}

parentPort.on('message', async function (msg) {
  if (!msg || msg.type !== 'check') return
  const types = msg.types === 'bug' ? ['bug'] : msg.types === 'task' ? ['task'] : ['task', 'bug']
  const result = { type: 'result', tasks: [], bugs: [] }
  try {
    for (const kind of types) {
      const rows = await fetchMyWork(msg.base, kind, msg.account, msg.password)
      if (kind === 'task') result.tasks = rows
      else result.bugs = rows
    }
    parentPort.postMessage(result)
  } catch (err) {
    parentPort.postMessage({
      type: 'result',
      errorKind: (err && err.kind) || 'network',
      message: (err && err.message) || String(err)
    })
  }
})
`

// ───────────── 调度状态（模块级，随功能启用初始化） ─────────────

let worker: Worker | null = null
let workerBusy = false
let timer: NodeJS.Timeout | null = null
// 延迟到 registerZentaoWatchHandlers（ensureDataDirs 之后）才读配置：
// 模块顶层读会早于 ipc.ts 模块体执行，此时 configPath 未初始化会崩
let cfg: ZentaoWatchConfig
let knownTasks = new Set<string>()
let knownBugs = new Set<string>()
let messages: WatchMessage[] = []
let failCount = 0
let authExpired = false
let pausedBySystem = false
let minimized = false
let started = false

function persistState(): void {
  setConfigData(CONFIG_KEY, {
    enabled: cfg.enabled,
    intervalMin: cfg.intervalMin,
    types: cfg.types,
    knownTaskIds: Array.from(knownTasks),
    knownBugIds: Array.from(knownBugs),
    lastCheckAt: cfg.lastCheckAt,
    lastStatus: cfg.lastStatus,
    lastError: cfg.lastError
  })
}

function mainWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null
}

/** 推送消息列表与状态快照给渲染层（铃铛 + 设置页调试区共用单通道） */
function broadcast(): void {
  const win = mainWindow()
  if (!win) return
  const payload = {
    enabled: cfg.enabled,
    intervalMin: cfg.intervalMin,
    types: cfg.types,
    messages,
    unread: messages.filter((m) => !m.read).length,
    lastCheckAt: cfg.lastCheckAt ?? null,
    lastStatus: cfg.lastStatus ?? null,
    lastError: cfg.lastError ?? '',
    authExpired
  }
  win.webContents.send('zentao-watch:state', payload)
}

/** 当前应使用的轮询间隔：退避 ×2 递增（成功复位），最小化时段 ×3，均封顶 */
function effectiveIntervalMs(): number {
  const base = cfg.intervalMin * 60_000
  let ms = Math.min(base * 2 ** Math.min(failCount, 5), BACKOFF_CAP_MS)
  if (minimized) ms = Math.max(ms, Math.min(base * 3, MINIMIZED_CAP_MS))
  return ms
}

function scheduleCheck(delayMs?: number): void {
  if (timer) clearTimeout(timer)
  timer = null
  if (!cfg.enabled || authExpired || pausedBySystem) return
  timer = setTimeout(() => void runCheck(), delayMs ?? effectiveIntervalMs())
  timer.unref?.()
}

function ensureWorker(): void {
  if (worker) return
  worker = new Worker(WORKER_CODE, { eval: true })
  worker.unref()
  worker.on('error', (err) => {
    console.warn('[zentao-watch] worker 异常:', err.message)
    worker = null
    workerBusy = false
  })
  worker.on('exit', () => {
    if (worker) {
      worker = null
      workerBusy = false
    }
  })
}

/** 系统通知：1 条直发详情；多条合并为摘要防轰炸；点击打开对应禅道页面并聚焦主窗口 */
function notifyNew(items: WatchMessage[]): void {
  if (!Notification.isSupported() || items.length === 0) return
  const kindLabel = (m: WatchMessage): string => (m.kind === 'task' ? '任务' : 'Bug')
  const title = items.length === 1 ? `禅道新${kindLabel(items[0])}指派` : `禅道新指派 ${items.length} 条`
  const body =
    items.length === 1
      ? items[0].title.slice(0, 120)
      : items.slice(0, 3).map((m) => `· ${kindLabel(m)}#${m.refId} ${m.title.slice(0, 40)}`).join('\n')
  const n = new Notification({ title, body, silent: false })
  n.on('click', () => {
    const target = items.length === 1 ? items[0] : items[items.length - 1]
    openTaskUrl(target.url)
  })
  n.show()
}

function openTaskUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  void shell.openExternal(url)
  const win = mainWindow()
  if (win) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

/** 一轮检查：worker 发请求，主进程比对 ID 集合；无变更直接跳过 */
async function runCheck(): Promise<void> {
  if (!cfg.enabled || authExpired || pausedBySystem || workerBusy) {
    scheduleCheck()
    return
  }
  const cred = readZentaoCredential()
  if (!cred) {
    cfg.lastStatus = 'paused'
    cfg.lastError = '尚未配置禅道账号'
    persistState()
    broadcast()
    return
  }
  ensureWorker()
  if (!worker) {
    scheduleCheck(30_000)
    return
  }
  workerBusy = true
  const workerRef = worker
  const baseline = !cfg.lastCheckAt
  const result = await new Promise<{ tasks?: { id: string; title: string }[]; bugs?: { id: string; title: string }[]; errorKind?: string; message?: string } | null>(
    (resolve) => {
      const onMessage = (data: unknown): void => {
        workerRef.removeListener('message', onMessage)
        resolve(data as { tasks?: { id: string; title: string }[]; bugs?: { id: string; title: string }[]; errorKind?: string; message?: string })
      }
      workerRef.on('message', onMessage)
      try {
        workerRef.postMessage({ type: 'check', ...cred, types: cfg.types })
      } catch {
        workerRef.removeListener('message', onMessage)
        resolve(null)
      }
      // 请求超时兜底：worker 卡死不拖垮调度（fetch 内部已有 15s 超时，此为极端兜底）
      setTimeout(() => {
        workerRef.removeListener('message', onMessage)
        resolve(null)
      }, REQUEST_TIMEOUT_MS * 2).unref?.()
    }
  )
  workerBusy = false

  if (!result || result.errorKind) {
    const kind = result?.errorKind ?? 'network'
    cfg.lastCheckAt = Date.now()
    if (kind === 'auth') {
      // 鉴权失效：停轮询，一次性提醒重新绑定
      authExpired = true
      cfg.lastStatus = 'auth'
      cfg.lastError = result?.message ?? '禅道授权失效'
      pushMessages([
        { kind: 'task', refId: '', title: '禅道授权失效，请在 设置 → 应用授权 重新绑定', url: '', time: Date.now(), system: true }
      ])
      notifyAuthExpired()
      console.warn('[zentao-watch] 鉴权失效，已停止轮询')
    } else {
      failCount += 1
      cfg.lastStatus = 'error'
      cfg.lastError = result?.message ?? '网络异常'
      console.warn(`[zentao-watch] 检查失败（${kind}），退避至 ${Math.round(effectiveIntervalMs() / 60000)} 分钟后重试`)
    }
    persistState()
    broadcast()
    scheduleCheck()
    return
  }

  // 成功：比对 ID 集合，产出新增指派
  failCount = 0
  const now = Date.now()
  const fetchedTasks = result.tasks ?? []
  const fetchedBugs = result.bugs ?? []
  const fresh: WatchMessage[] = []
  if (!baseline) {
    for (const t of fetchedTasks) {
      if (cfg.types !== 'bug' && !knownTasks.has(t.id)) {
        fresh.push({ id: randomUUID(), kind: 'task', refId: t.id, title: t.title, url: `${cred.base}/task-view-${t.id}.html`, time: now, read: false })
      }
    }
    for (const b of fetchedBugs) {
      if (cfg.types !== 'task' && !knownBugs.has(b.id)) {
        fresh.push({ id: randomUUID(), kind: 'bug', refId: b.id, title: b.title, url: `${cred.base}/bug-view-${b.id}.html`, time: now, read: false })
      }
    }
  }
  // 快照整体替换为当前指派列表（移出指派后再次指派可再次提醒）
  if (cfg.types !== 'bug') knownTasks = new Set(fetchedTasks.map((t) => t.id))
  if (cfg.types !== 'task') knownBugs = new Set(fetchedBugs.map((b) => b.id))
  cfg.lastCheckAt = now
  cfg.lastStatus = 'ok'
  cfg.lastError = ''
  if (fresh.length > 0) {
    pushMessages(fresh)
    notifyNew(fresh)
    console.log(`[zentao-watch] 新增指派：任务 ${fresh.filter((m) => m.kind === 'task').length} / Bug ${fresh.filter((m) => m.kind === 'bug').length}`)
  }
  persistState()
  broadcast()
  scheduleCheck()
}

/** 消息入列（封顶 50，挤掉最旧已读） */
function pushMessages(items: (Omit<WatchMessage, 'id' | 'read'> & { system?: boolean })[]): void {
  for (const item of items) {
    messages.unshift({ id: randomUUID(), kind: item.kind, refId: item.refId, title: item.title, url: item.url, time: item.time, read: false })
  }
  if (messages.length > MESSAGES_CAP) messages = messages.slice(0, MESSAGES_CAP)
}

function notifyAuthExpired(): void {
  if (!Notification.isSupported()) return
  const n = new Notification({
    title: '禅道授权失效',
    body: '账号登录已过期，请到 设置 → 应用授权 重新绑定后再开启提醒',
    silent: false
  })
  n.on('click', () => {
    const win = mainWindow()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
  n.show()
}

// ───────────── 启停与系统状态联动 ─────────────

/** 按当前配置启停（开关/间隔/类型变更、凭据保存后调用） */
function apply(): void {
  cfg = readWatchConfig()
  knownTasks = new Set(cfg.knownTaskIds ?? [])
  knownBugs = new Set(cfg.knownBugIds ?? [])
  if (!cfg.enabled) {
    // 关闭态：完全释放后台资源（worker / 定时器 / 消息与错误态）
    stopAll()
    broadcast()
    return
  }
  authExpired = false // 重新保存凭据后允许恢复轮询
  started = true
  // 启动后短暂延迟首查（避开启动瞬间的渲染压力），之后按配置间隔
  scheduleCheck(cfg.lastCheckAt ? 8_000 : 5_000)
  broadcast()
}

function stopAll(): void {
  if (timer) clearTimeout(timer)
  timer = null
  if (worker) {
    void worker.terminate()
    worker = null
  }
  workerBusy = false
  failCount = 0
  authExpired = false
  messages = []
  started = false
}

/** 窗口最小化拉长间隔 / 激活恢复配置间隔（挂在窗口创建事件上，主窗口晚于本模块注册） */
function bindWindowWatch(): void {
  app.on('browser-window-created', (_e, win) => {
    win.on('minimize', () => {
      minimized = true
      if (started && cfg.enabled) scheduleCheck()
    })
    const restore = (): void => {
      if (!minimized) return
      minimized = false
      if (started && cfg.enabled) scheduleCheck()
    }
    win.on('restore', restore)
    win.on('focus', restore)
  })
}

/** 系统休眠 / 锁屏暂停轮询，唤醒后立即补查一次 */
function bindPowerWatch(): void {
  const pause = (): void => {
    pausedBySystem = true
    if (timer) clearTimeout(timer)
    timer = null
  }
  const resume = (): void => {
    pausedBySystem = false
    if (started && cfg.enabled) scheduleCheck(5_000)
  }
  powerMonitor.on('suspend', pause)
  powerMonitor.on('resume', resume)
  powerMonitor.on('lock-screen', pause)
  powerMonitor.on('unlock-screen', resume)
}

// ───────────── IPC ─────────────

export function registerZentaoWatchHandlers(): void {
  bindWindowWatch()
  bindPowerWatch()

  ipcMain.handle('zentaoWatch:getState', () => ({
    enabled: cfg.enabled,
    intervalMin: cfg.intervalMin,
    types: cfg.types,
    lastCheckAt: cfg.lastCheckAt ?? null,
    lastStatus: cfg.lastStatus ?? null,
    lastError: cfg.lastError ?? '',
    authExpired,
    pausedBySystem,
    messages,
    unread: messages.filter((m) => !m.read).length
  }))

  ipcMain.handle('zentaoWatch:setConfig', (_e, patch: Partial<Pick<ZentaoWatchConfig, 'enabled' | 'intervalMin' | 'types'>>) => {
    const cur = readWatchConfig()
    setConfigData(CONFIG_KEY, {
      ...cur,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.intervalMin !== undefined ? { intervalMin: patch.intervalMin } : {}),
      ...(patch.types !== undefined ? { types: patch.types } : {})
    })
    apply()
    return true
  })

  ipcMain.handle('zentaoWatch:markRead', (_e, ids: string[] | 'all') => {
    const all = ids === 'all'
    for (const m of messages) {
      if (all || ids.includes(m.id)) m.read = true
    }
    broadcast()
    return true
  })

  ipcMain.handle('zentaoWatch:clearMessages', () => {
    messages = []
    broadcast()
    return true
  })

  ipcMain.handle('zentaoWatch:openTask', (_e, url: string) => {
    openTaskUrl(url)
    return true
  })

  // 启动时按配置决定是否激活（关闭态下 apply 内部直接 stopAll，零后台资源）
  apply()
}

app.on('will-quit', () => {
  if (worker) void worker.terminate()
})
