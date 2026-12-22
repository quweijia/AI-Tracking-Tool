/** 走查采集快照持久化（渲染层 IndexedDB，应用重启不失效）。
 *  保存采集时刻的页面 DOM 树与设计稿图层树（与开发截图同一次采集、同一文档坐标系）：
 *  - 拾取标注：matchSnapshotRect 用快照节点坐标锚定截图（动态页面活页坐标相对旧截图必然漂移）；
 *  - 双图直识：重启后无需重新采集即可复跑程序轨校验。
 *  仅存 JSON 树（不含位图），单条几 MB 量级；失败一律静默（缓存缺失只影响锚定精度，
 *  不阻断走查主流程） */

export interface WalkSnapshotRecord {
  domRoot?: unknown
  designRoot?: unknown
  viewport?: { width: number; height: number }
  frameSize?: { width: number; height: number }
  savedAt: number
}

const DB_NAME = 'walk-cache'
const STORE = 'snapshots'
const VERSION = 1

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, VERSION)
        req.onupgradeneeded = () => {
          const database = req.result
          if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE)
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }
  return dbPromise
}

/** 保存/覆盖组快照（不存在则创建） */
export async function saveWalkSnapshot(
  groupId: string,
  data: Omit<WalkSnapshotRecord, 'savedAt'>
): Promise<void> {
  const database = await openDb()
  if (!database) return
  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put({ ...data, savedAt: Date.now() }, groupId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

/** 读取组快照（不存在/失败返回 null） */
export async function loadWalkSnapshot(groupId: string): Promise<WalkSnapshotRecord | null> {
  const database = await openDb()
  if (!database) return null
  return new Promise((resolve) => {
    try {
      const tx = database.transaction(STORE, 'readonly')
      const req = tx.objectStore(STORE).get(groupId)
      req.onsuccess = () => resolve((req.result as WalkSnapshotRecord | undefined) ?? null)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

/** 删除组快照（不存在/失败静默）：用于丢弃与截图坐标系不一致的污染快照 */
export async function deleteWalkSnapshot(groupId: string): Promise<void> {
  const database = await openDb()
  if (!database) return
  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).delete(groupId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}
