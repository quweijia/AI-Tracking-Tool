/**
 * 对比组 URL 采集共享工具（新建组弹窗 / 画布重新采集共用）：
 * Figma PAT 读取、设计稿截图拉取、画板尺寸读取、开发页 URL 规范化。
 */
import { tr } from '../i18n'

/** 从配置中取 Figma PAT（与 GroupWalkEngine 同源逻辑：优先已启用 MCP 服务，回退旧版 figmaMcp 字段） */
export function patFromConfig(cfg: Record<string, unknown>): string {
  const mcps = (cfg.mcps as { pat?: string; enabled?: boolean }[] | undefined) ?? []
  const withPat = mcps.find((m) => m.enabled !== false && m.pat && m.pat.trim())
  if (withPat) return withPat.pat!.trim()
  const legacy = cfg.figmaMcp as { pat?: string } | undefined
  return legacy?.pat?.trim() ?? ''
}

/** Figma 设计稿截图 dataUrl（figmaFetchDesign，@2x）；失败抛错（PAT 未配置 / 接口报错） */
export async function fetchDesignShot(figmaUrl: string): Promise<string> {
  const cfg = await window.electronAPI.getConfig().catch(() => ({}) as Record<string, unknown>)
  const pat = patFromConfig(cfg)
  if (!pat) throw new Error(tr('capNeedPat', 'compareWorkbench'))
  const fig = await window.electronAPI.figmaFetchDesign({ pat, figmaUrl })
  if (!fig.ok || !fig.data?.screenshotDataUrl) throw new Error(fig.message || tr('capDesignFail', 'compareWorkbench'))
  return fig.data.screenshotDataUrl
}

/** Figma 画板尺寸（采集视口宽 + 整页截图高基准）；无 PAT / 读取失败返回 null（宿主回退默认宽度） */
export async function fetchFrameSize(figmaUrl: string): Promise<{ width: number; height?: number } | null> {
  const cfg = await window.electronAPI.getConfig().catch(() => ({}) as Record<string, unknown>)
  const pat = patFromConfig(cfg)
  if (!pat) return null
  const res = await window.electronAPI.figmaNodeSize({ pat, figmaUrl }).catch(() => null)
  if (!res?.ok || !res.width) return null
  return { width: res.width, ...(res.height ? { height: res.height } : {}) }
}

/** 解析并校验开发页面 URL：拦截应用自身地址（加载会导致内置浏览器嵌套假死）；非法 URL 交由页面加载流程报错 */
export function resolveDevUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    if (new URL(url).origin === window.location.origin) return null
  } catch {
    // 非法 URL 交给页面加载流程报错
  }
  return url
}

/** 图片 dataUrl 实际像素尺寸（解码失败返回 null） */
export function readImageDimensions(dataUrl: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => resolve(null)
    img.src = dataUrl
  })
}

/**
 * 开发采集视口基准：优先按设计稿槽位图片的实际尺寸还原（宽=视口宽、高=整页基准高）。
 * Figma 采集稿为 @2x：以画板逻辑宽换算倍率（像素宽/逻辑宽 ≈ 1 或 2）还原 1x 尺寸；
 * 无画板基准时按 1x 直接采用（手动上传导出稿通常为 1x）。图片读取失败回退画板尺寸 → 缺省宽。
 */
export async function resolveDevViewport(opts: {
  designDataUrl?: string | null
  figmaUrl?: string | null
  cachedFrame?: { width: number; height?: number } | null
  fallbackWidth?: number
}): Promise<{ width: number; height?: number }> {
  const fallbackWidth = opts.fallbackWidth ?? 1440
  const figRaw = opts.figmaUrl?.trim()
  const figmaNorm = figRaw ? (/^https?:\/\//i.test(figRaw) ? figRaw : `https://${figRaw}`) : null
  const frame =
    opts.cachedFrame ?? (figmaNorm ? await fetchFrameSize(figmaNorm).catch(() => null) : null)
  const img = opts.designDataUrl ? await readImageDimensions(opts.designDataUrl) : null
  if (img?.width && img.height) {
    const scale = frame?.width
      ? Math.min(3, Math.max(1, Math.round(img.width / frame.width)))
      : 1
    return { width: Math.round(img.width / scale), height: Math.round(img.height / scale) }
  }
  return { width: frame?.width || fallbackWidth, height: frame?.height || undefined }
}
