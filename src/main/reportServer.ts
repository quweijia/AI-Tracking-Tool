import { ipcMain } from 'electron'
import { getConfigData } from './ipc'
import { makeZip } from './zentao'

/** 报告服务器配置（设置 → 服务器配置，config key=reportServer）。
 *  约定「地址即上传接口」：baseUrl 填研发服务器的完整上传地址，
 *  HTML 报告打包 zip 后以 multipart/form-data（file 字段）POST 上去，
 *  用户名/密码选填，配置后走 HTTP Basic Auth。 */
interface ReportServerConfig {
  baseUrl: string
  username?: string
  password?: string
}

/** 规范化服务器地址：去首尾空白与结尾斜杠 */
function normalizeServerBase(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/** 解析实际上传地址：只填服务器根地址（无路径）时默认 POST 到 /api/upload
 *  （研发部「ZIP 文件管理系统」约定接口），填了完整接口地址则原样使用 */
function resolveUploadUrl(base: string): string {
  let u: URL
  try {
    u = new URL(base)
  } catch {
    return base
  }
  if (!u.pathname || u.pathname === '/') u.pathname = '/api/upload'
  return u.toString()
}

function readServerConfig(): { url: string; username: string; password: string } {
  const cfg = (getConfigData().reportServer ?? {}) as Partial<ReportServerConfig>
  const base = normalizeServerBase(cfg.baseUrl ?? '')
  if (!base) {
    throw new Error('尚未配置报告服务器，请到「设置 → 服务器配置」填写服务器地址')
  }
  return { url: resolveUploadUrl(base), username: cfg.username?.trim() ?? '', password: cfg.password ?? '' }
}

/** Basic Auth 请求头（用户名或密码未配置时不带，接口按匿名访问） */
function authHeader(username: string, password: string): Record<string, string> {
  if (!username && !password) return {}
  return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` }
}

/**
 * 手动构造 multipart/form-data 字节（displayName 字段 + zip 文件，字段名对齐研发服务器 /api/upload）。
 * 不用 undici FormData：实测其作为 fetch body 传输时部分服务端收不到文件附件，
 * 而「相同字节 + Uint8Array body + 显式 boundary Content-Type」可正常上传。
 */
function buildUploadBody(
  fileName: string,
  zip: Buffer,
  displayName?: string
): { body: Uint8Array; contentType: string } {
  const boundary = `----ReportZip${Date.now()}`
  const enc = (s: string) => Buffer.from(s, 'utf8')
  const parts: Buffer[] = [
    enc(`--${boundary}\r\nContent-Disposition: form-data; name="filename"\r\n\r\n${fileName}\r\n`)
  ]
  if (displayName) {
    parts.push(enc(`--${boundary}\r\nContent-Disposition: form-data; name="displayName"\r\n\r\n${displayName}\r\n`))
  }
  parts.push(
    enc(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/zip\r\n\r\n`),
    zip,
    enc('\r\n'),
    enc(`--${boundary}--\r\n`)
  )
  return {
    body: new Uint8Array(Buffer.concat(parts)),
    contentType: `multipart/form-data; boundary=${boundary}`
  }
}

/** 尽力从上传响应中解析回访链接：研发服务器返回 JSON {success, message, data:{accessPath}}，
 *  兼容 url / link / accessPath 及嵌套 data 形态，解析不出则忽略 */
function pickUrlFromResponse(text: string): string | undefined {
  try {
    const data = JSON.parse(text) as Record<string, unknown>
    const nested = typeof data.data === 'object' && data.data !== null ? (data.data as Record<string, unknown>) : null
    const url = nested?.accessPath ?? data.accessPath ?? nested?.url ?? data.url ?? nested?.link ?? data.link
    return typeof url === 'string' && url.trim() ? url.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 上传 zip 到报告服务器核心逻辑（IPC 与主进程内部共用，如禅道推送时取在线报告链接）：
 * multipart POST 上传地址 → 解析 {success, data:{accessPath}}，失败带回具体原因
 */
async function uploadZipToReportServer(
  zip: Buffer,
  zipName: string,
  displayName?: string
): Promise<{ ok: boolean; message: string; url?: string }> {
  try {
    const { url, username, password } = readServerConfig()
    const { body, contentType } = buildUploadBody(zipName, zip, displayName)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType, ...authHeader(username, password) },
      body,
      signal: AbortSignal.timeout(120_000)
    })
    const text = await res.text()
    if (!res.ok) {
      // 404 多为上传路径不对，带上实际请求地址便于排查
      const hint = res.status === 404 ? `，上传地址 ${url} 不存在，请确认服务器的上传接口路径` : ''
      return { ok: false, message: `上传接口返回 ${res.status}${hint}：${text.slice(0, 200) || '(无响应体)'}` }
    }
    // 研发服务器约定 JSON {success, message, data:{accessPath}}：success=false 视为失败
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      if (json && json.success === false) {
        return { ok: false, message: String(json.message ?? '服务器拒绝上传') }
      }
    } catch {
      // 非 JSON 响应（如纯文本）视为成功
    }
    return { ok: true, message: '上传成功', url: pickUrlFromResponse(text) }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function registerReportServerHandlers(): void {
  // 测试连接：GET 探测上传地址。收到任意 HTTP 响应即视为可达（Express 类服务器对仅接受 POST 的
  // 接口 GET 会返回 404，不能据此判定接口不存在）；401/403 视为凭据问题；网络层错误才算失败
  ipcMain.handle('reportServer:test', async (): Promise<{ ok: boolean; message: string }> => {
    try {
      const { url, username, password } = readServerConfig()
      const res = await fetch(url, {
        headers: authHeader(username, password),
        signal: AbortSignal.timeout(10_000)
      })
      await res.text() // 排空响应体，连接才可复用
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: `服务器返回 ${res.status}，请检查用户名 / 密码` }
      }
      if (res.status === 404) {
        return {
          ok: true,
          message: `服务器可达，但 GET ${url} 返回 404（接口可能仅接受 POST，请直接尝试上传验证）`
        }
      }
      return { ok: true, message: `服务器可达（HTTP ${res.status}），可上传报告` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 上传报告：HTML 打包 zip（文件名同报告名，扩展名 .zip）→ multipart POST 到上传地址
  ipcMain.handle(
    'reportServer:upload',
    async (_e, payload: { html: string; fileName: string }): Promise<{ ok: boolean; message: string; url?: string }> => {
      try {
        const zipName = payload.fileName.replace(/\.html$/i, '.zip')
        // 服务器把 zip 内的 index.html 作为访问入口页：包内文件固定 index.html，zip 包名仍用报告名
        const zip = makeZip({ name: 'index.html', data: Buffer.from(payload.html, 'utf-8') })
        // displayName 作为服务器文件列表的「中文名称」（研发 /api/upload 可选字段），用报告名便于识别
        return await uploadZipToReportServer(zip, zipName, zipName.replace(/\.zip$/i, ''))
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // 删除服务器文件：从历史记录的回访链接（…/files/{accessId}/…）提取 accessId，
  // 调研发服务器约定的 DELETE /api/files/{accessId}；凭据同上传（Basic Auth）
  ipcMain.handle('reportServer:delete', async (_e, url: string): Promise<{ ok: boolean; message: string }> => {
    try {
      const accessId = String(url ?? '').match(/\/files\/([^/?#]+)/)?.[1]
      if (!accessId) {
        return { ok: false, message: '回访链接中未包含文件 ID，无法删除服务器文件' }
      }
      const cfg = (getConfigData().reportServer ?? {}) as Partial<ReportServerConfig>
      const base = normalizeServerBase(cfg.baseUrl ?? '')
      if (!base) {
        return { ok: false, message: '尚未配置报告服务器，无法删除服务器文件' }
      }
      const res = await fetch(`${base}/api/files/${accessId}`, {
        method: 'DELETE',
        headers: authHeader(cfg.username?.trim() ?? '', cfg.password ?? ''),
        signal: AbortSignal.timeout(15_000)
      })
      const text = await res.text()
      if (!res.ok) {
        return { ok: false, message: `删除接口返回 ${res.status}：${text.slice(0, 200) || '(无响应体)'}` }
      }
      try {
        const json = JSON.parse(text) as Record<string, unknown>
        if (json && json.success === false) {
          return { ok: false, message: String(json.message ?? '服务器拒绝删除') }
        }
      } catch {
        // 非 JSON 响应（如纯文本）视为成功
      }
      return { ok: true, message: '服务器文件已删除' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}

export { registerReportServerHandlers, uploadZipToReportServer }
