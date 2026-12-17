import type { StyleNode } from '../../../shared/types'

/** Heron Handoff 画板 1x 尺寸持久化 key（zip 上传成功后写入，按图片路径匹配恢复，避免 2x 底图被 readImageSize 误读） */
export const HERON_FRAME_KEY = 'walkHeronFrameMeta'

/** 已持久化的 Heron 画板元数据 */
export interface HeronFrameMeta {
  path: string
  size: { width: number; height: number }
}

/** 读取 Heron 画板 1x 尺寸元数据（缺失/损坏返回 null） */
export function readHeronFrameMeta(): HeronFrameMeta | null {
  try {
    const raw = localStorage.getItem(HERON_FRAME_KEY)
    if (!raw) return null
    const obj = JSON.parse(raw) as unknown
    if (!obj || typeof obj !== 'object') return null
    const { path, size } = obj as { path?: unknown; size?: unknown }
    if (typeof path !== 'string' || !size || typeof size !== 'object') return null
    const { width, height } = size as { width?: unknown; height?: unknown }
    if (typeof width !== 'number' || typeof height !== 'number') return null
    return { path, size: { width, height } }
  } catch {
    return null
  }
}

/** 写入 Heron 画板 1x 尺寸元数据（异常静默忽略：仅影响刷新后的 1x 恢复，readImageSize 兜底仍可用） */
export function writeHeronFrameMeta(meta: HeronFrameMeta): void {
  try {
    localStorage.setItem(HERON_FRAME_KEY, JSON.stringify(meta))
  } catch {
    // 忽略
  }
}

/** 清除 Heron 画板 1x 尺寸元数据（改传普通图片时调用） */
export function clearHeronFrameMeta(): void {
  try {
    localStorage.removeItem(HERON_FRAME_KEY)
  } catch {
    // 忽略
  }
}

/** 跨组件共享的 Heron 画板缓存（图片路径 → 归一化图层树 + 1x 尺寸）：
 *  修改图片弹窗（zip 上传）写入，走查引擎的结构化比对 / 元素清单直接按路径复用，应用重启后失效 */
export const heronFrameCache = new Map<string, { designRoot: StyleNode; frameSize: { width: number; height: number } }>()
