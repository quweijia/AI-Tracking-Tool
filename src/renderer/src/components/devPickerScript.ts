/** 网页元素拾取注入脚本（阶段2：拾取脚本注入 + 等待点击通道；阶段5：iframe 拾取与定位容错）
 *
 *  机制（宿主 DevBrowser.startPick/cancelPick 配合）：
 *  - 注入后 hover 高亮目标元素并显示「标签 宽×高」提示；点击（capture + preventDefault，
 *    仅拾取期间拦截，teardown 后页面行为完全恢复，不改写目标页面业务逻辑）生成元素载荷
 *  - 载荷统一写入顶层 window.__tjWalkPicker.result，宿主以 120ms 短调用轮询读取——每次
 *    探测都是独立的短 executeJavaScript，不受 DevBrowserHandle.evaluate 内置 30s 超时约束，
 *    宿主可随时 cancelPick 取消
 *  - ESC 取消；宿主取消/页面跳转由宿主调用 PICKER_CANCEL_SCRIPT 触发页内递归清理
 *  - 坐标以顶层文档 px（docRect）为真源，视口坐标/滚动位置同时随载荷给出（阶段3标注落库
 *    与阶段4坐标换算使用）
 *
 *  阶段5 iframe 容错：
 *  - 同源 iframe（含嵌套）：注入脚本从顶层文档出发，对每个可达的同源子文档直接安装同一套
 *    hover/点击/ESC 监听与高亮 overlay（父页面脚本操作同源子文档，无需向子文档单独注入）；
 *    frame 内元素点击时沿「frame 元素在父文档中的位置链」把坐标换算为顶层文档坐标（docRect），
 *    并记录 iframe 链选择器 framePath（快照存档）；pageUrl/scroll/docSize 保持顶层文档口径，
 *    与采集截图/坐标校验一致
 *  - 跨源 iframe / 装载中的同源 iframe：在父文档盖一层透明 guard overlay，hover 高亮/点击
 *    拾取 iframe 外框本身；同源子文档装载完成（document 捕获阶段的 load 监听，覆盖拾取期间
 *    动态加载的 frame）后自动移除 guard 并接管内部拾取——任何时刻 iframe 区域都可拾取，不留死区
 *  - 任意一处点击/ESC 触发 teardownAll 递归清理全部 frame 的监听与 overlay；无 iframe 页面
 *    行为与旧版一致（仅多一次空的 iframe 遍历）
 *
 *  阶段6 shadow DOM 容错：
 *  - 拾取事件监听仍在各文档 capture 层，composed 事件（click/mousemove）经 composedPath()
 *    取真实目标（open shadow 内元素可穿透；closed shadow 浏览器规范即返回 host，拾到 host
 *    本身）；body/html 命中时的 elementFromPoint 深探逐层进入 shadowRoot 补齐兜底路径
 *  - shadow 内元素与所在文档同一坐标系，docRect/viewportRect/scroll 口径不变（在 frame 内
 *    时照常叠加 frame 偏移）；selector 改为在元素最近根（document 或 shadow root）内构建，
 *    新增可选 shadowPath（自外向内逐层 shadow host 选择器，host 在其所属根内构建） */

export interface PickedElement {
  tag: string
  id: string
  classes: string[]
  /** 可读名称：aria-label > alt > placeholder > title（截断 60 字符） */
  label: string
  /** 可见文本（截断 80 字符） */
  text: string
  /** 顶层文档坐标（px）：标注坐标真源（frame 内元素已换算到顶层文档坐标系） */
  docRect: { left: number; top: number; width: number; height: number }
  /** 拾取瞬间顶层视口坐标（px） */
  viewportRect: { left: number; top: number; width: number; height: number }
  /** 拾取瞬间顶层文档滚动位置（px） */
  scroll: { x: number; y: number }
  /** 拾取时刻顶层文档总尺寸（scrollWidth/scrollHeight，px）：与拾取视口/截图比对做坐标一致性校验（旧载荷无此字段） */
  docSize?: { width: number; height: number }
  /** 拾取时顶层页面 URL */
  pageUrl: string
  /** 简化 CSS 选择器（含最多 3 层祖先，元素所在文档内，尽力而为） */
  selector: string
  /** iframe 链选择器（阶段5，可选）：从顶层文档到元素所在文档逐层 iframe 的选择器路径；
   *  顶层文档元素无此字段（快照存档） */
  framePath?: string[]
  /** shadow DOM 宿主链选择器（阶段6，可选）：自外向内逐层 shadow host 的选择器（每层 host
   *  在其所属根内构建）；此时 selector 相应在元素最近根（shadow root）内构建；closed shadow
   *  拾到 host 本身无此字段（快照存档） */
  shadowPath?: string[]
  /** 关键计算样式（阶段3比对/Issue 展示用） */
  styles: {
    color: string
    backgroundColor: string
    fontSize: string
    fontWeight: string
    lineHeight: string
    borderRadius: string
    textAlign: string
  }
}

export type PickOutcome =
  | { status: 'picked'; element: PickedElement }
  | { status: 'cancelled' }
  | { status: 'navigated' }
  /** 点击时刻 guest 布局宽与采集基准宽失配（宿主传入 expectedWidth 时启用）：
   *  docRect 与截图坐标系错位，载荷不可信，宿主应拒存并提示重试 */
  | { status: 'mismatch'; innerWidth: number; expected: number }

/** 拾取状态全局键（guest 页面顶层文档内） */
export const PICKER_GLOBAL = '__tjWalkPicker'

/** 注入拾取脚本：返回 'ok'（已注入）/ 'busy'（页内已有活跃拾取，幂等守卫）。
 *  expectedWidth：采集基准宽（可选）。传入后每次点击同步校验 guest innerWidth——
 *  zoom 与元素尺寸的更新链路存在亚秒级错配窗口（React 提交元素尺寸先于 setZoomFactor
 *  生效），入口校准通过后仍可能在此窗口内拾取到错误坐标系；在产生 docRect 的同一布局、
 *  同一 tick 内校验是唯一无竞差的时机，失配直接返回 mismatch 不产出载荷。
 *  脚本只在顶层文档执行一次，内部递归管理全部可达的同源子文档 */
export function getPickerInjectScript(expectedWidth = 0): string {
  return `(() => {
    const EXPECTED = ${Number(expectedWidth) || 0}
    const existing = window.__tjWalkPicker
    if (existing && existing.active) return 'busy'
    if (existing && existing.teardownAll) { try { existing.teardownAll() } catch (e) { /* 旧残留清理失败不阻断 */ } }
    const root = { active: true, result: null, all: [], teardown: null, teardownAll: null }
    window.__tjWalkPicker = root
    const MAX_DEPTH = 6
    const MAX_STATES = 40
    const buildSelector = (el, doc) => {
      let sel = el.tagName.toLowerCase()
      if (el.id) sel += '#' + el.id
      else if (el.classList && el.classList.length) sel += '.' + String(el.classList[0]).replace(/[^\\w-]/g, '')
      let p = el.parentElement
      let depth = 0
      while (p && p.nodeType === 1 && p !== doc.body && p !== doc.documentElement && depth < 3) {
        sel = p.tagName.toLowerCase() + (p.id ? '#' + p.id : '') + ' > ' + sel
        p = p.parentElement
        depth++
      }
      return sel
    }
    const teardownAll = () => {
      const all = root.all.slice()
      for (let i = 0; i < all.length; i++) { try { all[i].teardownSelf() } catch (e) { /* 单 frame 清理失败不阻断其余 */ } }
      root.active = false
    }
    root.teardownAll = teardownAll
    root.teardown = teardownAll
    const installState = (win, doc, parentState, frameEl, depth) => {
      if (root.all.length >= MAX_STATES || depth > MAX_DEPTH) return null
      let box
      let tip
      try {
        box = doc.createElement('div')
        tip = doc.createElement('div')
        box.style.cssText = 'position:fixed;display:none;border:2px solid #2563eb;background:rgba(37,99,235,.12);pointer-events:none;z-index:2147483647;box-sizing:border-box'
        tip.style.cssText = 'position:fixed;display:none;background:#2563eb;color:#fff;font:12px/1.4 -apple-system,"PingFang SC",sans-serif;padding:2px 6px;border-radius:3px;pointer-events:none;z-index:2147483647;white-space:nowrap'
        doc.documentElement.appendChild(box)
        doc.documentElement.appendChild(tip)
      } catch (e) { return null }
      const state = { win: win, doc: doc, parentState: parentState, frameEl: frameEl, target: null, children: [], guards: [], teardownSelf: null }
      const usable = (el) => !!el && el.nodeType === 1 && el !== doc.body && el !== doc.documentElement
      const show = (t) => {
        const r = t.getBoundingClientRect()
        box.style.display = 'block'
        box.style.left = r.left + 'px'
        box.style.top = r.top + 'px'
        box.style.width = r.width + 'px'
        box.style.height = r.height + 'px'
        tip.textContent = t.tagName.toLowerCase() + (r.width > 0 && r.height > 0 ? ' ' + Math.round(r.width) + '\\u00d7' + Math.round(r.height) : '')
        tip.style.display = 'block'
        tip.style.left = r.left + 'px'
        tip.style.top = Math.max(r.top - 22, 2) + 'px'
      }
      const positionGuards = () => {
        for (let i = 0; i < state.guards.length; i++) {
          const g = state.guards[i]
          if (!g.div) continue
          const r = g.f.getBoundingClientRect()
          g.div.style.left = (r.left + win.scrollX) + 'px'
          g.div.style.top = (r.top + win.scrollY) + 'px'
          g.div.style.width = r.width + 'px'
          g.div.style.height = r.height + 'px'
        }
      }
      let target = null
      // elementFromPoint 对 shadow 内命中会 retarget 为 host：逐层进入 open shadowRoot 深探
      // 真实命中元素（closed shadow 无 shadowRoot 引用，停在 host，与拾取事件行为一致）
      const deepHit = (x, y) => {
        let el = null
        try { el = doc.elementFromPoint(x, y) } catch (e) { return null }
        let guard = 0
        while (el && el.shadowRoot && guard < 6) {
          let inner = null
          try { inner = el.shadowRoot.elementFromPoint(x, y) } catch (e) { break }
          if (!inner || inner === el) break
          el = inner
          guard++
        }
        return el
      }
      const move = (e) => {
        // composed 事件（click/mousemove）在 shadow 边界会 retarget：composedPath()[0] 取
        // 真实目标（open shadow 可穿透到内部元素；closed shadow 返回 host）；非元素时回退 target
        let t = null
        if (e.composedPath) { const p = e.composedPath(); t = p && p.length ? p[0] : null }
        if (!t || t.nodeType !== 1) t = e.target
        if (t && t.__tjFrame) t = t.__tjFrame
        if (t && (t === doc.body || t === doc.documentElement)) {
          const deep = deepHit(e.clientX, e.clientY)
          if (deep) {
            if (deep.__tjFrame) deep = deep.__tjFrame
            if (usable(deep)) t = deep
          }
        }
        if (!usable(t)) return
        target = t
        show(t)
      }
      const reposition = () => {
        if (target) show(target)
        positionGuards()
      }
      const build = (t) => {
        const r = t.getBoundingClientRect()
        const cs = getComputedStyle(t)
        const label = t.getAttribute('aria-label') || t.getAttribute('alt') || t.getAttribute('placeholder') || t.getAttribute('title') || ''
        const text = (t.innerText || '').trim().slice(0, 80)
        // 阶段6：selector 在元素最近根（document 或 shadow root）内构建（ShadowRoot 无
        // body/documentElement 属性，祖先链在 shadow 边界自然停止）；shadowPath 自外向内
        // 记录各层 shadow host 选择器，closed shadow 拾到 host 本身时链为空
        const sel = buildSelector(t, t.getRootNode() || doc)
        const shadowPath = []
        let pr = t.getRootNode()
        while (pr && pr.nodeType === 11 && pr.host) {
          shadowPath.unshift(buildSelector(pr.host, pr.host.getRootNode()))
          pr = pr.host.getRootNode()
        }
        let offX = 0
        let offY = 0
        const framePath = []
        let s = state
        while (s.parentState) {
          const fr = s.frameEl.getBoundingClientRect()
          offX += fr.left + s.parentState.win.scrollX
          offY += fr.top + s.parentState.win.scrollY
          framePath.unshift(buildSelector(s.frameEl, s.parentState.doc))
          s = s.parentState
        }
        const sx = win.scrollX
        const sy = win.scrollY
        const element = {
          tag: t.tagName.toLowerCase(),
          id: t.id || '',
          classes: t.classList ? Array.prototype.slice.call(t.classList, 0, 5) : [],
          label: label.trim().slice(0, 60),
          text: text,
          docRect: { left: r.left + sx + offX, top: r.top + sy + offY, width: r.width, height: r.height },
          viewportRect: { left: r.left + sx + offX - s.win.scrollX, top: r.top + sy + offY - s.win.scrollY, width: r.width, height: r.height },
          scroll: { x: s.win.scrollX, y: s.win.scrollY },
          docSize: {
            width: s.doc.documentElement.scrollWidth,
            height: s.doc.documentElement.scrollHeight
          },
          pageUrl: s.win.location.href,
          selector: sel,
          styles: {
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            fontSize: cs.fontSize,
            fontWeight: cs.fontWeight,
            lineHeight: cs.lineHeight,
            borderRadius: cs.borderRadius,
            textAlign: cs.textAlign
          }
        }
        if (framePath.length) element.framePath = framePath
        if (shadowPath.length) element.shadowPath = shadowPath
        return { status: 'picked', element: element }
      }
      const ensureFrame = (f) => {
        if (!root.active) return
        let cd = null
        try { cd = f.contentDocument } catch (e) { cd = null }
        const cw = f.contentWindow
        const sameOrigin = !!(cd && cd.documentElement && cw)
        const stale = []
        for (let i = 0; i < state.children.length; i++) {
          const c = state.children[i]
          if (c.frameEl === f && (!sameOrigin || c.doc !== cd)) stale.push(c)
        }
        for (let i = 0; i < stale.length; i++) stale[i].teardownSelf()
        if (sameOrigin) {
          let has = false
          for (let i = 0; i < state.children.length; i++) if (state.children[i].frameEl === f) has = true
          if (!has) {
            const child = installState(cw, cd, state, f, depth + 1)
            if (child) state.children.push(child)
          }
        }
        let needGuard = true
        for (let i = 0; i < state.children.length; i++) if (state.children[i].frameEl === f) needGuard = false
        let g = null
        for (let i = 0; i < state.guards.length; i++) if (state.guards[i].f === f) g = state.guards[i]
        if (needGuard && !g) {
          const div = doc.createElement('div')
          div.__tjFrame = f
          div.style.cssText = 'position:absolute;pointer-events:all;background:transparent;z-index:2147483646'
          doc.documentElement.appendChild(div)
          g = { f: f, div: div }
          state.guards.push(g)
        } else if (!needGuard && g && g.div) {
          g.div.remove()
          g.div = null
        }
        positionGuards()
      }
      const onDocLoad = (e) => {
        const t = e.target
        if (t && t.nodeType === 1 && t.tagName === 'IFRAME') ensureFrame(t)
      }
      const onClick = (e) => {
        e.preventDefault()
        e.stopPropagation()
        // 点击时刻命中的节点先定格：等待期间 mousemove 会改写 target，不能让它漂移
        const clicked = target
        // 以「已收敛布局」产出载荷：拾取与采集共用同一基准视口，布局收敛后重测同节点
        // 即得采集坐标系下的文档坐标；等待期间节点被页面重渲染移除时按点击坐标重新解析
        const curTarget = () => {
          if (clicked && clicked.isConnected) return clicked
          const deep = deepHit(e.clientX, e.clientY)
          if (!deep || !usable(deep)) return null
          return deep.__tjFrame || deep
        }
        const finish = (t) => {
          root.result = t ? build(t) : { status: 'cancelled' }
          teardownAll()
        }
        // 布局宽校验只对顶层文档做（基准宽是采集视口宽，子 iframe 的 innerWidth 是自身
        // 宽度，天然 ≠ 基准；frame 坐标偏移由 build 沿 framePath 累加，顶层布局稳定即可信）
        if (EXPECTED > 0 && !parentState) {
          const iw = win.innerWidth
          if (iw > 0 && Math.abs(iw - EXPECTED) <= 2) {
            finish(curTarget())
            return
          }
          // 瞬时失配窗口：画布缩放/进入拾取时 React 先提交 webview 元素尺寸、
          // setZoomFactor 随后才生效，guest 重排收敛需几十毫秒（窗口期内 innerWidth
          // 实测可达基准 2 倍或半倍，如 1921≠3848）。直接拒存会让用户在缩放后第一
          // 下点击必然失败；改为等待布局收敛（≤600ms）后重测同一节点，等价于在稳定
          // 布局下直接拾取；限内不收敛才返回 mismatch 交由宿主提示重试
          let tries = 0
          const waitStable = () => {
            if (!root.active) return
            tries += 1
            const w = win.innerWidth
            if (w > 0 && Math.abs(w - EXPECTED) <= 2) {
              finish(curTarget())
            } else if (tries >= 6) {
              root.result = { status: 'mismatch', innerWidth: w, expected: EXPECTED }
              teardownAll()
            } else {
              setTimeout(waitStable, 100)
            }
          }
          waitStable()
          return
        }
        finish(curTarget())
      }
      const onKey = (e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        root.result = { status: 'cancelled' }
        teardownAll()
      }
      const teardownSelf = () => {
        const i = root.all.indexOf(state)
        if (i >= 0) root.all.splice(i, 1)
        if (parentState) {
          const j = parentState.children.indexOf(state)
          if (j >= 0) parentState.children.splice(j, 1)
        }
        box.remove()
        tip.remove()
        doc.removeEventListener('mousemove', move, true)
        doc.removeEventListener('click', onClick, true)
        doc.removeEventListener('keydown', onKey, true)
        doc.removeEventListener('load', onDocLoad, true)
        win.removeEventListener('scroll', reposition, true)
        win.removeEventListener('resize', reposition)
        for (let i = 0; i < state.guards.length; i++) {
          const g = state.guards[i]
          if (g.div) g.div.remove()
        }
        state.guards.length = 0
        const kids = state.children.slice()
        for (let i = 0; i < kids.length; i++) { try { kids[i].teardownSelf() } catch (e) { /* 递归清理失败不阻断 */ } }
      }
      state.teardownSelf = teardownSelf
      root.all.push(state)
      doc.addEventListener('mousemove', move, true)
      doc.addEventListener('click', onClick, true)
      doc.addEventListener('keydown', onKey, true)
      doc.addEventListener('load', onDocLoad, true)
      win.addEventListener('scroll', reposition, true)
      win.addEventListener('resize', reposition)
      const frames = doc.querySelectorAll('iframe')
      for (let i = 0; i < frames.length; i++) ensureFrame(frames[i])
      return state
    }
    installState(window, document, null, null, 0)
    return 'ok'
  })()`
}

/** 取消/清理脚本：宿主 cancelPick 或检测到页面即将跳转时调用；幂等（结果已产生时不覆盖）。
 *  teardownAll 递归清理顶层与全部同源 frame 的监听、高亮与 guard overlay */
export const PICKER_CANCEL_SCRIPT = `(() => {
  const s = window.__tjWalkPicker
  if (!s || !s.active) return true
  const fn = s.teardownAll || s.teardown
  if (fn) { try { fn() } catch (e) { /* 清理失败不阻断 */ } }
  s.result = { status: 'cancelled' }
  return true
})()`
