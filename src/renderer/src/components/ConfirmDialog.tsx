import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'

/** 对话框语义档：danger 用于删除/清空等破坏性操作，确认键改用危险色 */
export type ConfirmTone = 'default' | 'danger'

export interface ConfirmDialogOptions {
  /** 标题；缺省时使用通用「确认操作」文案 */
  title?: string
  /** 正文提示（沿用原 confirm 文案，不做改写） */
  message: string
  /** 确认键文案；缺省「确定」 */
  confirmText?: string
  /** 取消键文案；缺省「取消」 */
  cancelText?: string
  tone?: ConfirmTone
  /** 显示「彻底删除」勾选（左下角，跳过回收站直接删除）；勾选后确认键 resolve 为 'permanent' */
  permanent?: boolean
  /** 「彻底删除」勾选文案；缺省取通用文案 common.permanentCheckbox */
  permanentText?: string
}

/** 确认结果：ok=确认键；cancel=取消/遮罩/Esc；permanent=勾选「彻底删除」后的确认键 */
export type ConfirmChoice = 'ok' | 'cancel' | 'permanent'

interface ConfirmRequest extends ConfirmDialogOptions {
  id: number
  resolve: (choice: ConfirmChoice) => void
}

/** 模块级队列：同一时刻只展示队首，保证原生 confirm 的串行语义 */
let seq = 0
let queue: ConfirmRequest[] = []
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ConfirmRequest[] {
  return queue
}

function settle(id: number, choice: ConfirmChoice): void {
  const target = queue.find((item) => item.id === id)
  if (!target) return
  queue = queue.filter((item) => item.id !== id)
  target.resolve(choice)
  emit()
}

/** 命令式确认对话框：返回 Promise<ConfirmChoice>（'ok' | 'cancel' | 'permanent'）。
 *  注意：'cancel' 是真值字符串！消费时必须用 `=== 'cancel'` 或 `!== 'ok'` 判断，
 *  禁止 `if (!ok)`（会把取消当成确认放行） */
export function confirmDialog(options: ConfirmDialogOptions): Promise<ConfirmChoice> {
  return new Promise((resolve) => {
    queue = [...queue, { ...options, id: ++seq, resolve }]
    emit()
  })
}

/** 确认对话框容器：与 Toast 同级挂载，层级低于 Toast、高于普通弹窗与下拉层 */
export function ConfirmDialogHost(): ReactElement | null {
  const { t } = useTranslation()
  const list = useSyncExternalStore(subscribe, getSnapshot)
  const active = list[0]
  const dialogRef = useRef<HTMLDivElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  // 「彻底删除」勾选态：每次弹出新弹窗时重置
  const [permChecked, setPermChecked] = useState(false)

  useEffect(() => {
    setPermChecked(false)
  }, [active?.id])

  useEffect(() => {
    if (!active) return
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.focus()
    return () => {
      prevFocusRef.current?.focus?.()
    }
  }, [active?.id])

  if (!active) return null

  const tone = active.tone ?? 'default'
  const confirmText = active.confirmText ?? t('confirm')
  const cancelText = active.cancelText ?? t('cancel')
  const permanentText = active.permanentText ?? t('permanentCheckbox')
  const title = active.title ?? t('confirmAction')
  const titleId = `confirm-dialog-title-${active.id}`
  const descId = `confirm-dialog-desc-${active.id}`

  return (
    <div
      className="modal-mask confirm-dialog-mask"
      onMouseDown={(e) => {
        // 仅点击遮罩本身取消；对话框内点击不触发
        if (e.target === e.currentTarget) settle(active.id, 'cancel')
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          settle(active.id, 'cancel')
        }
      }}
    >
      <div
        ref={dialogRef}
        className="modal confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
      >
        <h3 id={titleId}>{title}</h3>
        <p id={descId} className="confirm-dialog-message">
          {active.message}
        </p>
        <div className="modal-actions confirm-dialog-actions">
          {/* 「彻底删除」勾选：仅在调用方声明 permanent 时出现，置于弹窗左下角；
              勾选后确认键执行物理删除（不进回收站），确认键同步变红警示不可恢复 */}
          {active.permanent && (
            <label className="confirm-perm-check">
              <input
                type="checkbox"
                checked={permChecked}
                onChange={(e) => setPermChecked(e.target.checked)}
              />
              <span>{permanentText}</span>
            </label>
          )}
          <button type="button" className="btn-secondary" onClick={() => settle(active.id, 'cancel')}>
            {cancelText}
          </button>
          <button
            type="button"
            className={
              active.permanent && permChecked
                ? 'btn-danger'
                : tone === 'danger'
                  ? 'btn-danger'
                  : 'btn-primary'
            }
            onClick={() => settle(active.id, active.permanent && permChecked ? 'permanent' : 'ok')}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}
