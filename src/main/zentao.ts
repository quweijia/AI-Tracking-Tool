import crypto from 'node:crypto'
import { ipcMain } from 'electron'
import { getConfigData } from './ipc'

/** 禅道服务配置（设置 → 应用授权，config key=zentao） */
interface ZentaoConfig {
  baseUrl: string
  account: string
  password: string
  /** 上次推送选择（导出页回显） */
  lastProductId?: string
  lastAssignee?: string
}

/** 下拉选项（产品用 id，用户/执行用 id） */
interface ZentaoOption {
  id: string
  name: string
}

/** 推送载荷（渲染进程组装；steps 为纯文本降级版，stepsHtml 为网页会话写入的富文本版，附件为 dataUrl） */
interface ZentaoBugPayload {
  productId: string
  title: string
  severity: number
  pri: number
  type: string
  openedBuild: string
  /** 所属模块（禅道模块 id，'0' 为根模块「/」） */
  module?: string
  /** 相关需求（禅道 story id，'0' 为不关联） */
  story?: string
  execution?: string
  assignee: string
  steps: string
  /** 富文本重现步骤（HTML，含多行与问题明细表格），经禅道网页编辑表单写入（API 会双重转义无法换行） */
  stepsHtml?: string
  /** 「报告链接」行文案（渲染端按当前语言翻译，主进程无 i18n），附件上传后以完整 URL 拼进问题明细清单下方 */
  reportLinkLabel?: string
  files: { name: string; dataUrl: string }[]
}

/** 规范化禅道根地址：兼容粘贴登录页地址（去尾斜杠与 user-login.html / index.php 后缀） */
function normalizeZentaoBase(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(user-login|index)\.(html|php)$/i, '')
    .replace(/\/+$/, '')
}

function readZentaoConfig(): { base: string; account: string; password: string } {
  const zt = (getConfigData().zentao ?? {}) as Partial<ZentaoConfig>
  const base = normalizeZentaoBase(zt.baseUrl ?? '')
  if (!base || !zt.account || !zt.password) {
    throw new Error('尚未配置禅道，请到「设置 → 应用授权」填写服务地址 / 账号 / 密码')
  }
  return { base, account: zt.account, password: zt.password }
}

/**
 * 统一解析禅道 API 响应：成功为 JSON（对象/列表），失败可能为 JSON {error} 或纯文本
 * （如缺 openedBuild 时的「影响版本不能为空」），均归一为带状态码的中文错误
 */
async function zentaoJson<T>(res: Response): Promise<T> {
  const text = await res.text()
  let data: unknown = null
  try {
    data = JSON.parse(text)
  } catch {
    /* 非 JSON（纯文本错误）按原文透出 */
  }
  const errText =
    typeof data === 'object' && data !== null
      ? ((data as Record<string, unknown>).error as string | undefined) ??
        ((data as Record<string, unknown>).message as string | undefined)
      : undefined
  if (!res.ok || errText) {
    throw new Error(`禅道接口错误（${res.status}）：${errText ?? text.slice(0, 200)}`)
  }
  if (data === null) throw new Error(`禅道接口返回异常：${text.slice(0, 200)}`)
  return data as T
}

/** 获取 API 令牌（禅道令牌有效期内可复用，但每次推送前重换，避免过期态） */
async function zentaoToken(): Promise<{ base: string; token: string }> {
  const { base, account, password } = readZentaoConfig()
  const res = await fetch(`${base}/api.php/v1/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password })
  })
  const data = await zentaoJson<{ token?: string }>(res)
  if (!data.token) throw new Error('禅道未返回令牌，请检查账号密码')
  return { base, token: data.token }
}

/** 从列表响应提取行数组（禅道 v1 列表结构 { products: [...] } / { users: [...] } / { executions: [...] }） */
function rowsOf<T>(data: unknown, key: string): T[] {
  const arr = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[key] : null
  return Array.isArray(arr) ? (arr as T[]) : []
}

/**
 * 手动构造 multipart/form-data 字节。
 * 不用 undici FormData：实测其作为 fetch body 传输时禅道（PHP）收不到文件附件，
 * 而「相同字节 + Uint8Array body + 显式 boundary Content-Type」可正常上传。
 */
function buildMultipart(
  fields: Record<string, string | string[]>,
  files: { name: string; mime: string; buf: Buffer }[]
): { body: Uint8Array; contentType: string } {
  const boundary = `----ZenTaoForm${Date.now()}`
  const parts: Buffer[] = []
  const enc = (s: string) => Buffer.from(s, 'utf8')
  for (const [name, value] of Object.entries(fields)) {
    // 数组值展开为多个同名 part（labels[] 等需与 files[] 一一对应）
    for (const v of Array.isArray(value) ? value : [value]) {
      parts.push(
        enc(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${v}\r\n`
        )
      )
    }
  }
  for (const f of files) {
    const safeName = f.name.replace(/["\\\r\n]/g, '_')
    parts.push(
      enc(
        `--${boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="${safeName}"\r\nContent-Type: ${f.mime}\r\n\r\n`
      )
    )
    parts.push(f.buf)
    parts.push(enc('\r\n'))
  }
  parts.push(enc(`--${boundary}--\r\n`))
  return {
    body: new Uint8Array(Buffer.concat(parts)),
    contentType: `multipart/form-data; boundary=${boundary}`
  }
}

// ---------- 禅道网页会话（重现步骤富文本 + 附件走网页编辑表单：API 写入会把 HTML 双重转义且 files 参数无效） ----------

/** 网页会话 cookie 缓存（每次 pushBug 前复用，失效时重新登录） */
let webSession: { base: string; cookie: string } | null = null

function md5Hex(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex')
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 模拟禅道网页登录：取 zentaosid → refreshRandom 拿随机数 → md5(md5(密码)+rand) 提交（必须带 XHR 头） */
async function zenWebLogin(base: string): Promise<string> {
  const { account, password } = readZentaoConfig()
  let cookie = ''
  const merge = (res: Response): void => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const kv = c.split(';')[0]
      const name = kv.split('=')[0]
      cookie = cookie.split('; ').filter((x) => !x.startsWith(`${name}=`)).concat([kv]).join('; ')
    }
  }
  const r1 = await fetch(`${base}/user-login.html`, { redirect: 'manual' })
  merge(r1)
  await r1.text()
  const r2 = await fetch(`${base}/user-refreshRandom.json`, { headers: { Cookie: cookie } })
  merge(r2)
  const rand = (await r2.text()).trim()
  if (!/^\d+$/.test(rand)) throw new Error('禅道网页登录失败：未获取到登录随机数')
  const r3 = await fetch(`${base}/user-login.html`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      Referer: `${base}/user-login.html`,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      account,
      password: md5Hex(md5Hex(password) + rand),
      passwordStrength: '1',
      referer: '/zentao/',
      verifyRand: rand,
      keepLogin: '1',
      captcha: ''
    }).toString()
  })
  merge(r3)
  await r3.text()
  if (!cookie.includes('zentaosid')) throw new Error('禅道网页登录失败：未取得会话')
  webSession = { base, cookie }
  return cookie
}

/** 网页会话请求头（Referer/XHR 必带，缺失时禅道行为异常） */
function webHeaders(base: string, cookie: string, referer: string): Record<string, string> {
  return { Cookie: cookie, Referer: referer, 'X-Requested-With': 'XMLHttpRequest' }
}

/**
 * 从编辑页抓乐观锁字段 lastEditedDate。18.5 实测该 hidden input 渲染为空值（value=''），
 * 提交空值即可通过（无乐观锁拦截）；仅当返回登录页（会话失效）时重登重试。
 */
async function grabLastEditedDate(base: string, bugId: string): Promise<{ value: string; cookie: string }> {
  let cookie = webSession?.base === base ? webSession.cookie : await zenWebLogin(base)
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${base}/bug-edit-${bugId}.html`, {
      headers: webHeaders(base, cookie, `${base}/bug-view-${bugId}.html`)
    })
    const page = await res.text()
    const value = page.match(/name=["']lastEditedDate["'][^>]*value=["']([^"']+)["']/i)?.[1] ?? ''
    if (value) return { value, cookie }
    // 页面正常渲染但字段为空值（18.5 常态）：提交空即可
    if (!page.includes('user-login')) return { value: '', cookie }
    cookie = await zenWebLogin(base)
  }
  return { value: '', cookie }
}

/** 通过网页编辑表单更新 Bug：写入富文本重现步骤并上传附件（png/zip 可传；html 会被服务器扩展名白名单拒收） */
async function zenWebEditBug(
  base: string,
  bugId: string,
  p: {
    productId: string
    title: string
    steps: string
    severity: number
    pri: number
    type: string
    module?: string
    story?: string
    execution?: string
    assignee: string
    openedBuild: string
    files: { name: string; mime: string; buf: Buffer; label: string }[]
  }
): Promise<void> {
  const { value: lastEditedDate, cookie } = await grabLastEditedDate(base, bugId)
  const { body, contentType } = buildMultipart(
    {
      uid: `zuid${Date.now()}`,
      title: p.title,
      steps: p.steps,
      comment: '',
      lastEditedDate,
      product: p.productId,
      branch: '0',
      module: p.module || '0',
      plan: '',
      type: p.type,
      severity: String(p.severity),
      pri: String(p.pri),
      status: 'active',
      assignedTo: p.assignee,
      deadline: '',
      feedbackBy: '',
      notifyEmail: '',
      'os[]': '',
      'browser[]': '',
      keywords: '',
      'mailto[]': '',
      project: '0',
      execution: p.execution || '0',
      story: p.story || '0',
      task: '',
      'openedBuild[]': p.openedBuild || 'trunk',
      'labels[]': p.files.map((f) => f.label)
    },
    p.files.map((f) => ({ name: f.name, mime: f.mime, buf: f.buf }))
  )
  const res = await fetch(`${base}/bug-edit-${bugId}.html`, {
    method: 'POST',
    redirect: 'manual',
    headers: { ...webHeaders(base, cookie, `${base}/bug-view-${bugId}.html`), 'Content-Type': contentType },
    body
  })
  const text = await res.text()
  if (!text.includes(`bug-view-${bugId}`)) {
    throw new Error('禅道网页编辑表单被拒（字段校验未通过）')
  }
}

// ---------- 最小 zip 打包（stored 无压缩）：HTML 报告附件被禅道扩展名白名单拒收，打包为 zip 绕过 ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** 单文件 zip（stored + UTF-8 文件名标志），供 HTML 报告转 zip 附件 / 报告服务器上传复用 */
function makeZip(entry: { name: string; data: Buffer }): Buffer {
  const nameBuf = Buffer.from(entry.name, 'utf8')
  const crc = crc32(entry.data)
  const size = entry.data.length
  const dosTime = 12 << 11 // 12:00
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 10
  const lfh = Buffer.alloc(30)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0x0800, 6) // UTF-8 文件名
  lfh.writeUInt16LE(0, 8) // stored
  lfh.writeUInt16LE(dosTime, 10)
  lfh.writeUInt16LE(dosDate, 12)
  lfh.writeUInt32LE(crc, 14)
  lfh.writeUInt32LE(size, 18)
  lfh.writeUInt32LE(size, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  lfh.writeUInt16LE(0, 28)
  const cdh = Buffer.alloc(46)
  cdh.writeUInt32LE(0x02014b50, 0)
  cdh.writeUInt16LE(20, 4) // version made by
  cdh.writeUInt16LE(20, 6) // version needed
  cdh.writeUInt16LE(0x0800, 8) // UTF-8 文件名
  cdh.writeUInt16LE(0, 10) // stored
  cdh.writeUInt16LE(dosTime, 12)
  cdh.writeUInt16LE(dosDate, 14)
  cdh.writeUInt32LE(crc, 16)
  cdh.writeUInt32LE(size, 20)
  cdh.writeUInt32LE(size, 24)
  cdh.writeUInt16LE(nameBuf.length, 28)
  // 30 extra 长度 / 32 注释长度 / 34 起始盘号 / 36 内部属性 / 38 外部属性（alloc 已置 0）
  cdh.writeUInt32LE(0, 42) // 本地头偏移（单文件恒 0）
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(46 + nameBuf.length, 12)
  eocd.writeUInt32LE(30 + size + nameBuf.length, 16)
  return Buffer.concat([lfh, nameBuf, entry.data, cdh, nameBuf, eocd])
}

/** dataUrl 解码为字节与 mime */
function decodeDataUrl(dataUrl: string): { mime: string; buf: Buffer } {
  const m = /^data:([^;,]+)[;,]/.exec(dataUrl)
  return {
    mime: m?.[1] ?? 'application/octet-stream',
    buf: Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
  }
}

function registerZentaoHandlers(): void {
  // 测试禅道连接（账号密码换令牌）
  ipcMain.handle('zentao:test', async (): Promise<{ ok: boolean; message: string }> => {
    try {
      await zentaoToken()
      return { ok: true, message: '禅道连接成功' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 拉取推送选项：产品（必选）/ 用户（指派人，必选）/ 执行（可选，版本不支持时静默省略）
  ipcMain.handle(
    'zentao:options',
    async (): Promise<{
      ok: boolean
      message: string
      products?: ZentaoOption[]
      users?: ZentaoOption[]
      executions?: ZentaoOption[]
    }> => {
      try {
        const { base, token } = await zentaoToken()
        const headers = { Token: token }
        const [productsRes, usersRes] = await Promise.all([
          fetch(`${base}/api.php/v1/products?limit=1000`, { headers }),
          fetch(`${base}/api.php/v1/users?limit=1000`, { headers })
        ])
        const products = rowsOf<{ id: number | string; name?: string; deleted?: string }>(
          await zentaoJson(productsRes),
          'products'
        )
          .filter((p) => p.deleted !== '1')
          .map((p) => ({ id: String(p.id), name: p.name ?? `#${p.id}` }))
        const users = rowsOf<{ account?: string; realname?: string; deleted?: string }>(
          await zentaoJson(usersRes),
          'users'
        )
          .filter((u) => u.account && u.deleted !== '1')
          .map((u) => ({ id: u.account!, name: u.realname ? `${u.realname}（${u.account}）` : u.account! }))
        let executions: ZentaoOption[] = []
        try {
          const execData = await zentaoJson(
            await fetch(`${base}/api.php/v1/executions?limit=1000`, { headers })
          )
          executions = rowsOf<{ id: number | string; name?: string; deleted?: string }>(execData, 'executions')
            .filter((e) => e.deleted !== '1')
            .map((e) => ({ id: String(e.id), name: `#${e.id} ${e.name ?? ''}`.trim() }))
        } catch {
          // 禅道版本不支持执行列表时不阻塞，导出页不出现「关联执行」下拉
        }
        return { ok: true, message: 'ok', products, users, executions }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // 拉取产品下的模块树（推送面板「所属模块」下拉；拍平并带层级，根模块由前端自加）
  ipcMain.handle(
    'zentao:getModules',
    async (_e, productId: string): Promise<{ ok: boolean; message: string; modules?: ZentaoOption[] }> => {
      try {
        const { base, token } = await zentaoToken()
        const res = await fetch(`${base}/api.php/v1/modules?id=${encodeURIComponent(productId)}&type=bug`, {
          headers: { Token: token }
        })
        const data = await zentaoJson<{ modules?: unknown }>(res)
        // 树节点：{ id, name, parent, path, grade, children? }；grade 即层级深度
        interface ZtModuleNode {
          id: number | string
          name?: string
          grade?: number
          children?: ZtModuleNode[]
        }
        const modules: ZentaoOption[] = []
        const walk = (nodes: ZtModuleNode[], depth: number): void => {
          for (const n of nodes ?? []) {
            modules.push({ id: String(n.id), name: `${'　'.repeat(Math.max(0, depth))}${n.name ?? `#${n.id}`}` })
            if (Array.isArray(n.children)) walk(n.children, depth + 1)
          }
        }
        const trees = rowsOf<ZtModuleNode>(data, 'modules')
        // v1 接口顶层即真实模块节点（children 才是子级），直接整树遍历
        walk(trees, 0)
        return { ok: true, message: 'ok', modules }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // 拉取产品相关需求列表（推送面板「相关需求」下拉；失败时前端静默隐藏该下拉）
  ipcMain.handle(
    'zentao:getStories',
    async (_e, productId: string): Promise<{ ok: boolean; message: string; stories?: ZentaoOption[] }> => {
      try {
        const { base, token } = await zentaoToken()
        const res = await fetch(`${base}/api.php/v1/products/${encodeURIComponent(productId)}/stories?limit=1000`, {
          headers: { Token: token }
        })
        const data = await zentaoJson(res)
        const stories = rowsOf<{ id: number | string; title?: string; deleted?: string }>(data, 'stories')
          .filter((s) => s.deleted !== '1')
          .map((s) => ({ id: String(s.id), name: `#${s.id} ${s.title ?? ''}`.trim() }))
        return { ok: true, message: 'ok', stories }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // 推送 Bug：1 报告 = 1 Bug 挂产品下。
  // 分两步：① API 创建（steps 用纯文本降级版，API files 参数无效）；② 网页会话编辑表单写入富文本重现步骤
  // （多行 + 问题明细表格）并上传附件（png/zip 可传；HTML 报告被服务器扩展名白名单拒收，自动转 zip）。
  ipcMain.handle(
    'zentao:pushBug',
    async (_e, payload: ZentaoBugPayload): Promise<{ ok: boolean; message: string; url?: string; id?: string; serverUrl?: string }> => {
      try {
        const { base, token } = await zentaoToken()
        const { body, contentType } = buildMultipart(
          {
            title: payload.title,
            module: payload.module || '0',
            severity: String(payload.severity),
            pri: String(payload.pri),
            type: payload.type,
            'openedBuild[]': payload.openedBuild || 'trunk',
            steps: payload.steps,
            story: payload.story || '0',
            ...(payload.assignee ? { assignedTo: payload.assignee } : {}),
            ...(payload.execution ? { execution: payload.execution } : {})
          },
          []
        )
        const res = await fetch(`${base}/api.php/v1/products/${payload.productId}/bugs`, {
          method: 'POST',
          headers: { Token: token, 'Content-Type': contentType },
          body
        })
        const data = await zentaoJson<{ id?: number | string }>(res)
        const id = data.id !== undefined ? String(data.id) : ''
        if (!id) throw new Error('禅道未返回 Bug ID')

        // ② 网页会话：第一次编辑写入富文本重现步骤 + 附件（任一失败不阻塞，Bug 已创建）；
        // 随后查出报告 zip 附件的站内链接（fileID 上传后才可知），第二次编辑把「报告链接」追加到重现步骤末尾
        const notes: string[] = []
        /** 推送时上传到报告服务器的在线报告链接（accessPath），随结果返回给渲染层写入历史记录 */
        let serverReportUrl: string | undefined
        const editBase = {
          productId: payload.productId,
          title: payload.title,
          severity: payload.severity,
          pri: payload.pri,
          type: payload.type,
          module: payload.module,
          story: payload.story,
          execution: payload.execution,
          assignee: payload.assignee,
          openedBuild: payload.openedBuild
        }
        let firstEditOk = false
        let reportZip: { name: string; mime: string; buf: Buffer; label: string; html: Buffer } | null = null
        try {
          const webFiles: { name: string; mime: string; buf: Buffer; label: string }[] = []
          for (const f of payload.files) {
            const { mime, buf } = decodeDataUrl(f.dataUrl)
            const label = f.name.replace(/\.[^.]+$/, '')
            // html 直传会被服务器扩展名白名单拒收且连累同请求其他附件，统一转 zip
            if (/\.html?$/i.test(f.name)) {
              reportZip = {
                name: `${f.name.replace(/\.html?$/i, '')}.zip`,
                mime: 'application/zip',
                buf: makeZip({ name: f.name, data: buf }),
                label,
                // 保留 html 原文：上传报告服务器时需按 index.html 重打包（服务器以 index.html 为访问入口页）
                html: buf
              }
              webFiles.push(reportZip)
            } else {
              webFiles.push({ name: f.name, mime, buf, label })
            }
          }
          await zenWebEditBug(base, id, {
            ...editBase,
            steps: payload.stepsHtml ?? payload.steps,
            files: webFiles
          })
          firstEditOk = true
        } catch (err) {
          notes.push(err instanceof Error ? err.message : String(err))
        }

        // ③ 报告链接写入重现步骤：优先用报告服务器的在线报告链接（accessPath 指向解压后的
        // index.html，新窗口直接浏览完整报告，点击不再下载 zip）；未配置 / 上传失败时
        // 回退禅道站内附件下载链接（file-download-{id}，登录用户可下载查看）
        if (firstEditOk && reportZip && payload.reportLinkLabel) {
          try {
            let reportUrl = ''
            try {
              // 动态引入避免静态循环依赖（reportServer 也引用本文件的 makeZip）
              const { uploadZipToReportServer } = await import('./reportServer')
              // 禅道附件 zip 保持报告名 html（下载后好识别）；服务器包单独重打为 index.html（在线浏览入口页）
              const serverZip = makeZip({ name: 'index.html', data: reportZip.html })
              const up = await uploadZipToReportServer(serverZip, reportZip.name, reportZip.label)
              if (up.ok && up.url) {
                reportUrl = up.url
                serverReportUrl = up.url
                notes.push('报告链接指向报告服务器在线报告')
              } else if (!/尚未配置/.test(up.message)) {
                notes.push(`报告服务器上传失败，回退禅道附件链接：${up.message}`)
              }
            } catch {
              // 报告服务器不可用时回退禅道附件链接
            }
            if (!reportUrl) {
              const fres = await fetch(`${base}/api.php/v1/bugs/${id}`, { headers: { Token: token } })
              // v1 API 的 files 为字典（键 = 文件 id）
              const fdata = await zentaoJson<{ files?: Record<string, { id?: number | string; extension?: string }> }>(fres)
              const reportFile = Object.values(fdata.files ?? {}).find((f) => f.extension === 'zip')
              if (reportFile?.id) reportUrl = `${base}/file-download-${reportFile.id}.html`
            }
            if (reportUrl) {
              // 链接行紧跟问题明细清单表格（stepsHtml 末尾即表格），显示文本为完整 URL 便于复制；新窗口打开
              const stepsWithLink = `${payload.stepsHtml ?? ''}<p><strong>${escapeHtml(payload.reportLinkLabel)}</strong><a href="${reportUrl}" target="_blank" rel="noopener">${escapeHtml(reportUrl)}</a></p>`
              await zenWebEditBug(base, id, { ...editBase, steps: stepsWithLink, files: [] })
            }
          } catch (err) {
            notes.push(err instanceof Error ? err.message : String(err))
          }
        }
        return { ok: true, message: notes.length ? `ok|${notes.join('；')}` : 'ok', id, url: `${base}/bug-view-${id}.html`, serverUrl: serverReportUrl }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // 删除 Bug：导出历史删除禅道记录时同步调用（API DELETE；禅道侧软删 deleted=1，列表不再显示）。
  // 不用 zentaoJson：成功响应 {"message":"success"} 的 message 字段会被其误判为错误
  ipcMain.handle('zentao:deleteBug', async (_e, bugId: string): Promise<{ ok: boolean; message: string }> => {
    try {
      const { base, token } = await zentaoToken()
      const res = await fetch(`${base}/api.php/v1/bugs/${encodeURIComponent(bugId)}`, {
        method: 'DELETE',
        headers: { Token: token }
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 120)}`)
      return { ok: true, message: 'ok' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 解决 Bug：导出报告页「验收通过」时同步调用（API resolve，resolution=fixed 已解决）。
  // 已解决/已关闭的 Bug 直接视为成功（重复验收幂等）；响应为 bug 对象，仅看 HTTP 状态判定成败
  ipcMain.handle('zentao:resolveBug', async (_e, bugId: string): Promise<{ ok: boolean; message: string }> => {
    try {
      const { base, token } = await zentaoToken()
      const g = await fetch(`${base}/api.php/v1/bugs/${encodeURIComponent(bugId)}`, { headers: { Token: token } })
      const gd = await zentaoJson<{ status?: string }>(g)
      if (gd.status === 'resolved' || gd.status === 'closed') return { ok: true, message: 'ok' }
      const res = await fetch(`${base}/api.php/v1/bugs/${encodeURIComponent(bugId)}/resolve`, {
        method: 'POST',
        headers: { Token: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'fixed' })
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`HTTP ${res.status}：${text.slice(0, 120)}`)
      }
      return { ok: true, message: 'ok' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}

export { registerZentaoHandlers, makeZip }
