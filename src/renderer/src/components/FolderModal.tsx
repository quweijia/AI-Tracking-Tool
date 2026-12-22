import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { useTranslation } from 'react-i18next'
import { db, softDeleteFolders, permanentlyDeleteWalkFolders, setFolderPlatformCascade, Folder, Platform, PLATFORM_LABELS } from '../db'
import { FOLDER_COLORS, FOLDER_ICONS, FolderIconGlyph } from './FolderIcon'
import { confirmDialog } from './ConfirmDialog'
import { showToast } from './Toast'

interface Props {
  projectId: string
  /** 新建时的父文件夹（缺省挂项目根级） */
  parentId?: string
  /** 新建时的所属端（项目端分类：跟随所在端视图/入口传入，缺省取端选项第一项） */
  platform?: Platform
  /** 可选端列表（项目声明端；缺省全量端，编辑时并上文件夹当前端兜底） */
  platforms?: Platform[]
  /** 传 folder 为编辑模式，否则为新建 */
  folder?: Folder
  onDone: () => void
  onCancel: () => void
}

/**
 * 新建 / 编辑文件夹弹窗：名称 + 自定义 icon + 主题色；
 * 编辑模式额外提供删除文件夹（级联删除子内容），入口收进弹窗。
 */
export default function FolderModal({ projectId, parentId, folder, platform, platforms, onDone, onCancel }: Props) {
  const navigate = useNavigate()
  const { t } = useTranslation('folderModal')
  const [name, setName] = useState(folder?.name ?? '')
  const [icon, setIcon] = useState(folder?.icon ?? 'folder')
  const [color, setColor] = useState(folder?.color ?? FOLDER_COLORS[0])

  // ===== 所属端（项目端分类）：新建跟随所在端视图/入口传入；编辑可切换端（级联迁移子文件夹） =====
  const platOptions = useMemo(() => {
    const list = platforms && platforms.length ? [...platforms] : (Object.keys(PLATFORM_LABELS) as Platform[])
    const push = (p?: Platform) => {
      if (p && !list.includes(p)) list.push(p)
    }
    push(folder?.platform)
    push(platform)
    return list
  }, [platforms, folder?.platform, platform])
  const [plat, setPlat] = useState<Platform>(folder?.platform ?? platform ?? platOptions[0])

  /** 同层级命名查重：同一项目、同一父级下的其他文件夹同名时提示并支持跳转 */
  const duplicate = useLiveQuery(() => {
    const t = name.trim()
    if (!t) return undefined
    const key = parentId ?? ''
    return db.folders
      .filter(
        (f) =>
          !f.deletedAt && // 回收站软删文件夹不占用名称（删除时回收站行自动加序号后缀）
          f.projectId === projectId &&
          (f.parentId ?? '') === key &&
          f.name === t &&
          f.id !== folder?.id
      )
      .first()
  }, [name, projectId, parentId, folder?.id])

  // Esc 关闭（编辑态时避免与重命名输入冲突，保持一致简单处理）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const canSave = name.trim().length > 0 && !duplicate

  const handleDelete = async () => {
    if (!folder) return
    const choice = await confirmDialog({
      message: t('deleteConfirm', { name: folder.name }),
      tone: 'danger',
      permanent: true
    })
    if (choice === 'cancel') return
    if (choice === 'permanent') await permanentlyDeleteWalkFolders([folder.id], true)
    else await softDeleteFolders([folder.id])
    onDone()
    showToast(choice === 'permanent' ? t('common:deletedForever') : t('common:movedToTrash'), { tone: 'info' })
  }

  const handleSave = async () => {
    if (!canSave) return
    if (folder) {
      await db.folders.update(folder.id, { name: name.trim(), icon, color })
      // 端变更：连同子文件夹树级联迁移到新端
      if (plat !== folder.platform && platOptions.includes(plat)) {
        await setFolderPlatformCascade(folder.id, plat)
      }
    } else {
      await db.folders.add({
        id: crypto.randomUUID(),
        projectId,
        parentId: parentId || undefined,
        name: name.trim(),
        icon,
        color,
        platform: plat,
        createdAt: Date.now()
      })
    }
    onDone()
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal">
        <h3>{folder ? t('editTitle') : t('createTitle')}</h3>

        <label className="field-label">{t('nameLabel')}</label>
        <input
          className="input"
          autoFocus
          placeholder={t('namePlaceholder')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleSave()}
        />
        {duplicate && (
          <div className="dup-hint">
            <span>{t('duplicateMsg')}</span>
            <button
              type="button"
              className="btn-text"
              onClick={() => {
                onDone()
                navigate(`/project/${projectId}?f=${duplicate.id}`)
              }}
            >
              {t('openFolder')}
            </button>
          </div>
        )}

        {/* 端选择：新建时端已由所在视图指定（端筛选/文件夹内继承当前端）则不再展示；
            仅「全部」视图新建与编辑模式（可跨端迁移）开放选择 */}
        {(folder || !platform) && (
          <>
            <label className="field-label">{t('platformLabel')}</label>
            <div className="segmented">
              {platOptions.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`segment-item${plat === k ? ' active' : ''}`}
                  onClick={() => setPlat(k)}
                >
                  {t(`platformBadge:platform_${k}`)}
                </button>
              ))}
            </div>
            {folder && <div className="plat-move-hint">{t('platformMoveHint')}</div>}
          </>
        )}

        <label className="field-label">{t('iconLabel')}</label>
        <div className="folder-icon-grid">
          {FOLDER_ICONS.map((it) => (
            <button
              key={it.key}
              type="button"
              className={`folder-icon-item${icon === it.key ? ' active' : ''}`}
              style={icon === it.key ? { color } : undefined}
              title={t(it.label, { ns: 'folderIcon' })}
              onClick={() => setIcon(it.key)}
            >
              {/* 弹窗内实时预览当前所选主题色（默认矢量文件夹 icon 随之着色） */}
              <FolderIconGlyph icon={it.key} size={18} color={icon === it.key ? color : undefined} />
            </button>
          ))}
        </div>

        <label className="field-label">{t('colorLabel')}</label>
        <div className="logo-color-row">
          {FOLDER_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={`logo-color-dot${color === c ? ' active' : ''}`}
              style={{ background: c }}
              onClick={() => setColor(c)}
              title={c}
            />
          ))}
        </div>

        <div className="modal-actions">
          {folder && (
            <button className="btn-danger" onClick={handleDelete}>
              {t('deleteFolder')}
            </button>
          )}
          <span className="modal-spacer" />
          <button className="btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button className="btn-primary" disabled={!canSave} onClick={handleSave}>
            {folder ? t('save') : t('create')}
          </button>
        </div>
      </div>
    </div>
  )
}
