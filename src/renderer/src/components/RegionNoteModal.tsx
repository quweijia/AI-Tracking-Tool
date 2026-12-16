import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface Props {
  /** 区域序号（与画布区域框、Skill 弹窗清单一致） */
  regionNo: number
  /** 现有备注（空串 = 未填写） */
  note: string
  /** 该区域正在分析中：禁止删除，避免请求返回时写入已删区域 */
  running?: boolean
  onSave: (note: string) => void
  onDelete: () => void
  onCancel: () => void
}

/**
 * 区域框备注弹窗（定点 AI 分析）：备注选填，随区域框坐标一同发给 AI 作为补充校验要求；
 * 可在此删除区域框（已绑定的定点分析结果一并删除）。
 */
export default function RegionNoteModal({ regionNo, note, running, onSave, onDelete, onCancel }: Props) {
  const { t } = useTranslation('regionNoteModal')
  const [value, setValue] = useState(note)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const submit = () => {
    onSave(value.trim())
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{t('title', { n: regionNo })}</h3>
        <p className="modal-confirm-text">{t('desc')}</p>
        <textarea
          className="input region-note-input"
          rows={4}
          maxLength={500}
          placeholder={t('placeholder')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <div className="modal-actions">
          <button type="button" className="btn-danger" onClick={onDelete} disabled={running} title={t('deleteTitle')}>
            {t('delete')}
          </button>
          <span className="modal-spacer" />
          <button type="button" className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button type="button" className="btn-primary" onClick={submit}>
            {t('save')}
          </button>
        </div>
      </div>
    </div>
  )
}
