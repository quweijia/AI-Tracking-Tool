/**
 * 链接输入弹窗：Figma 自动采集 / 开发 URL 采集共用的轻量输入框。
 * 独立小弹窗（叠于表单之上），Enter 确认、Esc 取消；确认时补齐协议后回调。
 */
import { useEffect, useRef, useState } from 'react'

interface LinkInputModalProps {
  title: string
  desc?: string
  placeholder: string
  /** 缺省协议：Figma 链接补 https，开发链接补 http */
  scheme: 'https' | 'http'
  initialValue?: string
  confirmText: string
  cancelText: string
  onConfirm: (url: string) => void
  onCancel: () => void
}

export default function LinkInputModal({
  title,
  desc,
  placeholder,
  scheme,
  initialValue = '',
  confirmText,
  cancelText,
  onConfirm,
  onCancel
}: LinkInputModalProps) {
  const [url, setUrl] = useState(initialValue)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const el = inputRef.current
    if (el) {
      el.focus()
      el.select()
    }
  }, [])

  /** 确认：trim + 补协议（已带协议或纯域名均可） */
  const confirm = (): void => {
    const raw = url.trim()
    if (!raw) return
    const normalized = /^[a-z][a-z\d+\-.]*:\/\//i.test(raw) ? raw : `${scheme}://${raw}`
    onConfirm(normalized)
  }

  return (
    <div
      className="modal-mask link-input-mask"
      onClick={(e) => {
        e.stopPropagation()
        onCancel()
      }}
    >
      <div className="modal link-input-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{title}</h3>
        {desc && <p className="settings-desc">{desc}</p>}
        <div className="field-row">
          <input
            ref={inputRef}
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === 'Enter') confirm()
              else if (e.key === 'Escape') onCancel()
            }}
          />
        </div>
        <div className="modal-actions">
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {cancelText}
          </button>
          <button className="btn-primary" disabled={!url.trim()} onClick={confirm}>
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}
