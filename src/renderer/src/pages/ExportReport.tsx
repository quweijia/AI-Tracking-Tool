import { useLiveQuery } from 'dexie-react-hooks'
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isReportableIssue } from '../../../shared/types'
import {
  db,
  genId,
  softDeleteReports,
  permanentlyDeleteReports,
  ensurePageGroups,
  Category,
  CompareGroup,
  Issue,
  ReportRecord,
  CATEGORY_LABELS,
  ISSUE_STATUS_LABELS,
  SEVERITY_LABELS,
  PLATFORM_LABELS,
  SHAPE_LABELS
} from '../db'
import { confirmDialog } from '../components/ConfirmDialog'
import { showToast } from '../components/Toast'
import { inkFor } from '../components/AnnotationCanvas'
import USelect from '../components/USelect'

interface ReportIssue {
  id: string
  no: number
  shape: string
  targetImage: string
  x: number
  y: number
  width: number
  height: number
  description: string
  severity: string
  severityLabel: string
  categoryLabel: string
  status: string
  statusLabel: string
  targetLabel: string
  shapeLabel: string
  fixStatus?: string
  /** 自定义标注颜色（hex），缺省按严重度着色 */
  color?: string
  /** AI 结构化修复建议 */
  aiSuggestion?: { current: string; fix: string; properties?: string }
  /** 分类 key（用于分析图表配色） */
  category: string
  /** 问题来源：结构化比对 / 视觉比对 / 手动标注 */
  sourceLabel: string
  /** 所属图片集：manual 手动上传 / walk 自动走查（缺省视为 manual） */
  imgSet?: string
  /** 测量标注数值（距离测量结果，如 24px） */
  measureValue?: string
  /** 吸色标注取样色值 A */
  sampleA?: string
  /** 吸色标注取样色值 B */
  sampleB?: string
  /** 截图附件（导出时读取磁盘原图压缩为 base64 内嵌） */
  attachments?: { fileName: string; dataUrl: string }[]
}

/** HTML 报告所在文件夹路径（悬停文件夹 icon 提示用）：取文件路径的目录部分 */
const folderOf = (p: string): string => p.replace(/[/\\][^/\\]*$/, '') || p

const CAT_COLORS: Record<string, string> = {
  prototype: '#ec4899',
  spacing: '#2563eb',
  typography: '#7c3aed',
  color: '#f59e0b',
  style: '#dc2626',
  interaction: '#06b6d4',
  compatibility: '#16a34a'
}

const SEV_COLORS: Record<string, string> = {
  major: 'var(--anno-major)',
  minor: 'var(--anno-minor)',
  suggestion: 'var(--anno-suggestion)'
}

/** 生成报告内嵌的 AI 分析区：分类环形图 + 严重度柱状图 + 结构化修复建议 */
type TranslateFn = (key: string, options?: Record<string, unknown>) => string
function buildAnalysisHtml(issues: ReportIssue[], t: TranslateFn): string {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  if (issues.length === 0) return ''

  // 分类环形图（SVG stroke-dasharray 分段，-90° 起始）
  const catCount: Record<string, number> = {}
  issues.forEach((i) => {
    catCount[i.category] = (catCount[i.category] ?? 0) + 1
  })
  const catEntries = Object.entries(catCount).sort((a, b) => b[1] - a[1])
  const C = 2 * Math.PI * 45
  let cum = 0
  const segs = catEntries
    .map(([cat, n]) => {
      const len = (n / issues.length) * C
      const seg = `<circle cx="60" cy="60" r="45" fill="none" stroke="${CAT_COLORS[cat] ?? '#98a2b3'}" stroke-width="16" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-cum).toFixed(2)}"/>`
      cum += len
      return seg
    })
    .join('')
  const donut =
    `<svg width="118" height="118" viewBox="0 0 120 120" style="flex-shrink:0">` +
    `<g transform="rotate(-90 60 60)">${segs}<circle cx="60" cy="60" r="34" fill="#f9fafb"/></g>` +
    `<text x="60" y="58" text-anchor="middle" font-size="19" font-weight="700" fill="#1f2937">${issues.length}</text>` +
    `<text x="60" y="74" text-anchor="middle" font-size="9" fill="#667085">${t('analysis.issuesUnit')}</text></svg>`
  const legend = catEntries
    .map(
      ([cat, n]) =>
        `<div class="legend-row"><span class="legend-dot" style="background:${CAT_COLORS[cat] ?? '#98a2b3'}"></span>` +
        `<span class="legend-name">${esc(CATEGORY_LABELS[cat as Category] ?? cat)}</span>` +
        `<span class="legend-val">${n} · ${Math.round((n / issues.length) * 100)}%</span></div>`
    )
    .join('')

  // 严重度横向柱状图
  const sevOrder = ['major', 'minor', 'suggestion']
  const sevCount: Record<string, number> = { major: 0, minor: 0, suggestion: 0 }
  issues.forEach((i) => {
    if (sevCount[i.severity] !== undefined) sevCount[i.severity]++
  })
  const maxSev = Math.max(...Object.values(sevCount), 1)
  const bars = sevOrder
    .map(
      (s) =>
        `<div class="bar-row"><span class="bar-label">${esc(SEVERITY_LABELS[s as keyof typeof SEVERITY_LABELS])}</span>` +
        `<div class="bar-track"><div class="bar-fill" style="width:${Math.max((sevCount[s] / maxSev) * 100, sevCount[s] > 0 ? 4 : 0).toFixed(1)}%;background:${SEV_COLORS[s]}"></div></div>` +
        `<span class="bar-count">${sevCount[s]}</span></div>`
    )
    .join('')

  // 结构化修复建议（仅统计已采纳的 AI 建议）
  const sugIssues = issues.filter((i) => i.aiSuggestion)
  const sugHtml = sugIssues.length
    ? `<div class="sug-list">${sugIssues
        .map((i) => {
          const s = i.aiSuggestion!
          return (
            `<div class="sug-item"><span class="sug-no" style="background:${i.color || SEV_COLORS[i.severity] || '#2563eb'};color:${inkFor(i.color || SEV_COLORS[i.severity] || '#2563eb')}">${i.no}</span>` +
            `<div class="sug-body"><div class="sug-title">${esc(i.description)}</div>` +
            `<div class="sug-row"><span class="sug-key">${t('analysis.sugCurrent')}</span><span class="sug-val">${esc(s.current)}</span></div>` +
            `<div class="sug-row"><span class="sug-key fix">${t('analysis.sugFix')}</span><span class="sug-val">${esc(s.fix)}</span></div>` +
            (s.properties
              ? `<div class="sug-row"><span class="sug-key prop">${t('analysis.sugProps')}</span><span class="sug-val mono">${esc(s.properties)}</span></div>`
              : '') +
            `</div></div>`
          )
        })
        .join('')}</div>`
    : `<div class="sug-empty">${t('analysis.sugEmpty')}</div>`

  return (
    `<section class="canvas-card foldable" id="sec-ai"><div class="canvas-title" onclick="toggleFold('sec-ai')">${t('analysis.title')}</div><div class="fold-body" id="sec-ai-body" hidden><div class="ai-analysis-body">` +
    `<div class="chart-row">` +
    `<div class="chart-block"><div class="chart-block-title">${t('analysis.categoryDist')}</div><div class="donut-wrap">${donut}<div class="donut-legend">${legend}</div></div></div>` +
    `<div class="chart-block"><div class="chart-block-title">${t('analysis.severityDist')}</div>${bars}</div>` +
    `</div>` +
    `<div class="chart-block sug-block"><div class="chart-block-title">${t('analysis.suggestions')}</div>${sugHtml}</div>` +
    `</div></div></section>`
  )
}

/** 文档导出目标（飞书 / 腾讯文档 / 金山文档，创建后自动打开；文案在组件内按语言包构建） */
type DocTargetKey = 'feishu' | 'tencent' | 'kingsoft'
const DOC_TARGET_KEYS: DocTargetKey[] = ['feishu', 'tencent', 'kingsoft']

/** 报告可收录口径（shared.isReportableIssue）：排除未审核 AI 候选；备选（P3）默认不导出，开启开关后仅收录已勾选的备选项 */
const filterReportable = (list: Issue[], includeOptional: boolean): Issue[] =>
  list.filter((i) => isReportableIssue(i, includeOptional))

/** 禅道严重度按报告内最严重档自动计算：major→1 / minor→2 / suggestion→3 / 其他→4；Bug 优先级与严重度一致 */
const calcZentaoSeverity = (list: Issue[]): number =>
  list.some((i) => i.severity === 'major')
    ? 1
    : list.some((i) => i.severity === 'minor')
      ? 2
      : list.some((i) => i.severity === 'suggestion')
        ? 3
        : 4

/** ===== 全部对比组合并报告外壳 =====
 * 每组自带组名标题并独立分页（打印 / 另存 PDF 时每组从新页开始）；组内为完整交互式报告，
 * 经 iframe srcdoc 装载，组与组之间样式脚本完全隔离；封面含组目录锚点，可快速跳转。 */
function buildMergedReportHtml(opts: {
  lang: string
  labels: {
    title: string
    projectLabel: string
    generatedAtLabel: string
    groupCountText: string
    /** 右下角回到顶部悬浮按钮的提示文案（方便滚回封面导出研发修改报告） */
    backTopTip: string
    /** 使用说明：合并报告只在封面展示一次（各组报告内不再重复） */
    usageNote: string
    /** 页面底部品牌页脚：整页仅显示一次（各组报告内不再重复） */
    footerBrand: string
    /** 顶部统一的「导出研发修改报告」入口：文案 / 提示 / 合并文档标题与页脚 / 采集失败提示 */
    exportDevReportLabel: string
    exportDevReportTip: string
    devReportHeading: string
    devReportFooter: string
    devReportEmpty: string
  }
  projectName: string
  groups: { name: string; html: string }[]
}): string {
  const escTag = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const toc = opts.groups
    .map(
      (g, i) =>
        `<a class="mg-toc-item" href="#mg-${i}"><span class="mg-toc-no">${i + 1}</span>${escTag(g.name)}</a>`
    )
    .join('')
  // 悬浮组导航：与封面目录同源数据，sticky 跟随滚动、点击平滑跳组、滚动时高亮当前组
  const nav = opts.groups
    .map(
      (g, i) =>
        `<button type="button" class="mg-nav-item" data-i="${i}"><span class="mg-toc-no">${i + 1}</span><span class="mg-nav-name">${escTag(g.name)}</span></button>`
    )
    .join('')
  const sections = opts.groups
    .map(
      (g, i) =>
        `<section class="mg-group" id="mg-${i}"><div class="mg-group-head"><span class="mg-group-no">${i + 1}</span><h2>${escTag(g.name)}</h2></div><iframe class="mg-frame" title="${escTag(g.name)}"></iframe></section>`
    )
    .join('\n')
  // 各组文档内嵌 <script>，JSON 中的 </script> 会截断外壳脚本导致 iframe 全空：统一转义 </ 为 <\/
  const docsJson = JSON.stringify(opts.groups.map((g) => g.html))
    .replace(/<\//g, '<\\/')
    .replace(/\u2028|\u2029/g, '')
  const namesJson = JSON.stringify(opts.groups.map((g) => escTag(g.name))).replace(/<\//g, '<\\/')
  const cfgJson = JSON.stringify({
    heading: opts.labels.devReportHeading,
    footer: opts.labels.devReportFooter,
    empty: opts.labels.devReportEmpty,
    projectLabel: opts.labels.projectLabel,
    projectName: opts.projectName,
    generatedAtLabel: opts.labels.generatedAtLabel
  }).replace(/<\//g, '<\\/')
  return `<!doctype html>
<html lang="${escTag(opts.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escTag(opts.labels.title)}</title>
<style>
  :root { color-scheme: light }
  * { box-sizing: border-box }
  body { margin: 0; background: #f3f4f6; font-family: -apple-system, 'PingFang SC', 'Microsoft YaHei', 'Segoe UI', sans-serif; color: #1f2937 }
  .mg-wrap { max-width: 1200px; margin: 0 auto; padding: 28px 20px 60px }
  .mg-cover { background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 26px 30px; margin-bottom: 18px }
  .mg-cover-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 10px }
  .mg-cover-head h1 { margin: 0; font-size: 24px }
  .mg-cover .mg-meta { color: #667085; font-size: 13px; line-height: 1.9 }
  .mg-hint { margin-top: 14px; padding: 12px 16px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 10px; color: #475467; font-size: 13px; line-height: 1.9 }
  .mg-actions { flex-shrink: 0 }
  .mg-dev-btn { display: inline-flex; align-items: center; gap: 8px; background: #2563eb; color: #fff; border: 0; border-radius: 10px; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer }
  .mg-dev-btn:hover { background: #1d4ed8 }
  .mg-toc { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px }
  .mg-toc-item { display: inline-flex; align-items: center; gap: 7px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 999px; padding: 5px 12px; font-size: 13px; color: #2563eb; text-decoration: none }
  .mg-toc-item:hover { background: #eff6ff }
  .mg-toc-no { background: #2563eb; color: #fff; border-radius: 999px; min-width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600 }
  /* 悬浮组导航：封面滚出视口前隐藏（封面自带目录，避免重复），滚出后从顶部滑入并 sticky 跟随；
     fixed 定位不占文档流，隐藏时封面顶到页面顶部；横向可滚动（组多/组名长时） */
  .mg-nav { position: fixed; top: 0; left: 0; right: 0; z-index: 50; display: flex; align-items: center; gap: 6px; overflow-x: auto; padding: 8px 16px; background: rgba(255, 255, 255, 0.94); border-bottom: 1px solid #e5e7eb; -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); scrollbar-width: thin; transform: translateY(-110%); transition: transform 0.25s ease }
  /* tab 居中：首尾项 margin auto 在不溢出时居中；溢出时 auto 折叠为 0，避免 center 裁掉起始端 */
  .mg-nav-item:first-child { margin-left: auto }
  .mg-nav-item:last-child { margin-right: auto }
  .mg-nav.show { transform: translateY(0) }
  .mg-nav-item { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; border: 1px solid #e5e7eb; background: #fff; border-radius: 999px; padding: 4px 10px; font-size: 12px; color: #475467; cursor: pointer; font-family: inherit; max-width: 220px }
  .mg-nav-item:hover { border-color: #2563eb; color: #2563eb }
  .mg-nav-item.active { background: #2563eb; border-color: #2563eb; color: #fff }
  .mg-nav-item.active .mg-toc-no { background: #fff; color: #2563eb }
  .mg-nav-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
  .mg-group { background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 20px 20px 14px; margin-bottom: 20px; scroll-margin-top: 60px }
  .mg-group-head { display: flex; align-items: center; gap: 10px; margin: 2px 2px 14px }
  .mg-group-no { background: #2563eb; color: #fff; width: 22px; height: 22px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; flex-shrink: 0 }
  .mg-group-head h2 { margin: 0; font-size: 17px }
  /* iframe 高度由脚本自适应内容（上限 80vh，CSS 值为兜底）：内容短时贴合内容高度，
     避免底部大留白；超长时保持 80vh 内部滚动，组内 position:fixed 详情抽屉随 iframe
     视口定位，始终在窗口范围内 */
  .mg-frame { width: 100%; border: 0; display: block; height: 80vh; background: #fff }
  /* 品牌页脚：整个合并页面底部仅一次（各组 iframe 内已去掉重复页脚） */
  .mg-footer { margin-top: 28px; color: #98a2b3; font-size: 12px; text-align: center }
  /* 右下角回到顶部悬浮按钮：滚动超过一屏左右后浮现，点击平滑回封面（导出研发报告入口在封面右上角） */
  .mg-top { position: fixed; right: 20px; bottom: 20px; z-index: 60; width: 40px; height: 40px; border-radius: 50%; border: none; background: #fff; color: #4b5563; cursor: pointer; box-shadow: 0 4px 14px rgba(16, 24, 40, 0.16); display: flex; align-items: center; justify-content: center; font-family: inherit; opacity: 0; pointer-events: none; transform: translateY(8px); transition: opacity 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease }
  .mg-top svg { display: block }
  .mg-top.show { opacity: 1; pointer-events: auto; transform: translateY(0) }
  .mg-top:hover { background: #f9fafb; box-shadow: 0 6px 18px rgba(16, 24, 40, 0.22) }
  @media print {
    body { background: #fff }
    .mg-nav { display: none }
    .mg-top { display: none }
    .mg-wrap { max-width: none; padding: 0 }
    .mg-cover { border: 0; border-radius: 0; padding: 0 0 16px }
    .mg-group { border: 0; border-radius: 0; padding: 0; break-before: page; page-break-before: always; scroll-margin-top: 0 }
    .mg-frame { height: auto !important }
  }
</style>
</head>
<body>
<nav class="mg-nav" id="mg-nav">${nav}</nav>
<button type="button" class="mg-top" id="mg-top" title="${escTag(opts.labels.backTopTip)}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 14.5 12 8.5 18 14.5"/></svg></button>
<div class="mg-wrap">
  <div class="mg-cover">
    <div class="mg-cover-head">
      <h1>${escTag(opts.labels.title)}</h1>
      <div class="mg-actions"><button id="mg-export-dev" class="mg-dev-btn" title="${escTag(opts.labels.exportDevReportTip)}">${escTag(opts.labels.exportDevReportLabel)}</button></div>
    </div>
    <div class="mg-meta"><strong>${escTag(opts.labels.projectLabel)}</strong> ${escTag(opts.projectName)}　<strong>${escTag(opts.labels.generatedAtLabel)}</strong> ${escTag(new Date().toLocaleString('zh-CN'))}　${escTag(opts.labels.groupCountText)}</div>
    <!-- 使用说明为本地语言包内的可信 HTML（含 <b> 加粗），原文插入不做转义 -->
    <div class="mg-hint">${opts.labels.usageNote}</div>
    <div class="mg-toc">${toc}</div>
  </div>
  ${sections}
  <footer class="mg-footer">${escTag(opts.labels.footerBrand)}</footer>
</div>
<script>
(function () {
  var DOCS = ${docsJson};
  var NAMES = ${namesJson};
  var CFG = ${cfgJson};
  var frames = document.querySelectorAll('.mg-frame');
  // iframe 高度自适应内容、上限 80vh：内容短时贴合内容高度（消除底部大留白），
  // 超长时保持 80vh 内部滚动，组内 position:fixed 详情抽屉仍随 iframe 视口定位（窗口范围内）
  function fitFrame(f) {
    try {
      var d = f.contentDocument;
      if (!d || !d.body) return;
      // 只测 body 内容高：documentElement.scrollHeight 恒 ≥ iframe 视口高（根元素填满客户区），
      // 一旦 frame 到过 80vh，max 会把它永久卡在 80vh（表格收起后回不去）；body 高度 auto 时
      // scrollHeight 即真实内容高，收缩后与视口互不影响
      var h = d.body.scrollHeight;
      if (h > 0) f.style.height = Math.min(h + 16, Math.round(window.innerHeight * 0.8)) + 'px';
    } catch (e) { /* 受限时沿用 CSS 80vh 兜底 */ }
  }
  for (var i = 0; i < frames.length; i++) {
    frames[i].srcdoc = DOCS[i];
    frames[i].addEventListener('load', function () {
      var f = this;
      fitFrame(f);
      // 内部图片晚加载 / 明细折叠展开都会改变内容高度：ResizeObserver 观察内部 body 持续重测
      // （observe 后立即回调一次，兜住 load 时机测量失真），图片逐张加载完成时同样重测
      try {
        var d = f.contentDocument;
        if (d && d.body && typeof ResizeObserver !== 'undefined') {
          new ResizeObserver(function () { fitFrame(f) }).observe(d.body);
        }
        var imgs = d ? d.querySelectorAll('img') : [];
        for (var k = 0; k < imgs.length; k++) imgs[k].addEventListener('load', function () { fitFrame(f) });
      } catch (e) { /* 受限时沿用 CSS 80vh 兜底 */ }
    });
  }
  // 悬浮组导航：封面滚出视口顶部后滑入显示（封面可见时不显示，其自带目录）；点击平滑跳转到对应组；
  // 页面滚动时高亮当前可视组，并让 active 项在导航内保持可见
  var nav = document.getElementById('mg-nav');
  var cover = document.querySelector('.mg-cover');
  var secs = document.querySelectorAll('.mg-group');
  if (nav && secs.length) {
    var items = nav.querySelectorAll('.mg-nav-item');
    for (var ni = 0; ni < items.length; ni++) {
      (function (idx) {
        items[idx].addEventListener('click', function () {
          secs[idx].scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      })(ni);
    }
    var navTicking = false;
    function markActive() {
      navTicking = false;
      if (cover) {
        if (cover.getBoundingClientRect().bottom <= 0) nav.classList.add('show');
        else nav.classList.remove('show');
      }
      var cur = 0;
      for (var i = 0; i < secs.length; i++) {
        if (secs[i].getBoundingClientRect().top <= 90) cur = i;
      }
      for (var j = 0; j < items.length; j++) items[j].className = 'mg-nav-item' + (j === cur ? ' active' : '');
      // 导航横向溢出时手动调整 scrollLeft，让 active 项始终可见（避免 scrollIntoView 带动页面滚动）
      var act = items[cur];
      if (act) {
        var l = act.offsetLeft, w = act.offsetWidth, sl = nav.scrollLeft, cw = nav.clientWidth;
        if (l < sl) nav.scrollLeft = l;
        else if (l + w > sl + cw) nav.scrollLeft = l + w - cw;
      }
    }
    window.addEventListener('scroll', function () {
      if (!navTicking) { navTicking = true; requestAnimationFrame(markActive); }
    }, { passive: true });
    markActive();
  }
  // 右下角回到顶部：滚动超过约一屏后浮现，点击平滑回到封面（研发报告导出入口在封面右上角）
  var topBtn = document.getElementById('mg-top');
  if (topBtn) {
    topBtn.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    var topTicking = false;
    window.addEventListener('scroll', function () {
      if (!topTicking) {
        topTicking = true;
        requestAnimationFrame(function () { topTicking = false; topBtn.classList.toggle('show', window.scrollY > 400); });
      }
    }, { passive: true });
    topBtn.classList.toggle('show', window.scrollY > 400);
  }
  // 顶部统一「导出研发修改报告」：经各组 iframe 的 __devReport 收集研发回应文档，合并为一份按组分节的研发修改报告
  document.getElementById('mg-export-dev').addEventListener('click', function () {
    var styles = '';
    var parts = [];
    for (var i = 0; i < frames.length; i++) {
      try {
        var fn = frames[i].contentWindow && frames[i].contentWindow.__devReport;
        var html = typeof fn === 'function' ? fn() : null;
        if (!html) continue;
        if (!styles) {
          var m = html.match(/<style>([\\s\\S]*?)<\\/style>/);
          styles = m ? m[1] : '';
        }
        var b = html.match(/<body[^>]*>([\\s\\S]*?)<\\/body>/i);
        var inner = b ? b[1] : '';
        // 各组文档自带的 h1 标题 / 元信息 / 页脚与合并文档重复，剥离后仅保留统计与回应明细
        inner = inner.replace(/<h1>[\\s\\S]*?<\\/h1>/, '').replace(/<div class="meta">[\\s\\S]*?<\\/div>/, '').replace(/<footer>[\\s\\S]*?<\\/footer>/, '');
        parts.push('<section class="mg-dev-sec"><h2>' + NAMES[i] + '</h2>' + inner + '</section>');
      } catch (e) { /* 组文档未就绪时跳过该组 */ }
    }
    if (!parts.length) { alert(CFG.empty); return; }
    var out = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>' + CFG.heading + '</title><style>' + styles +
      '.mg-dev-sec{margin:0 0 44px}.mg-dev-sec>h2{font-size:18px;margin:0 0 14px;padding:10px 14px;background:var(--fill,#f2f4f8);border-radius:10px;}' +
      '</style></head><body><div class="wrap"><h1>' + CFG.heading + '</h1>' +
      '<div class="meta"><strong>' + CFG.projectLabel + '</strong>' + CFG.projectName + '<br><strong>' + CFG.generatedAtLabel + '</strong>' + new Date().toLocaleString('zh-CN') + '</div>' +
      parts.join('') + '<footer>' + CFG.footer + '</footer></div></body></html>';
    var blob = new Blob([out], { type: 'text/html;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    var d = new Date();
    var ds = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    a.download = CFG.heading + '_' + ds + '.html';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  });
})();
</script>
</body>
</html>`
}

export default function ExportReport() {
  const { t, i18n } = useTranslation('exportReport')
  // 中文语境下信息行标签等宽两端对齐（首字靠左、末字与冒号靠右，中间拉开字距）；英文标签保持原样
  const zhLabels = i18n.language.startsWith('zh')
  /** 信息行标签：等宽两端对齐段内不含冒号（span 拉开首末字），冒号贴末字右缘且与 strong 同基线 */
  const renderInfoLabel = (key: string) => {
    const full = t(key)
    const i = full.search(/[：:]\s*$/)
    const zh = zhLabels && i >= 0
    return (
      <strong>
        <span className={zh ? 'lbl-just' : undefined}>{i >= 0 ? full.slice(0, i) : full}</span>
        {i >= 0 ? full.slice(i) : null}
      </strong>
    )
  }
  /** 来源标签：定点分析（按手动区域框校验）与全图视觉比对着重区分 */
  const sourceLabelOf = (i: Issue): string =>
    i.source === 'structured'
      ? t('sourceStructured')
      : i.source === 'visual'
        ? t('sourceVisual')
        : i.source === 'targeted'
          ? t('sourceTargeted')
          : i.source === 'spec'
            ? t('sourceSpec')
            : i.source === 'element'
              ? t('sourceElement')
              : i.source === 'a11y'
                ? t('sourceA11y')
                : t('sourceManual')
  const { projectId, pageId } = useParams<{ projectId: string; pageId: string }>()
  const navigate = useNavigate()
  const project = useLiveQuery(() => db.projects.get(projectId!), [projectId])
  const page = useLiveQuery(() => db.pages.get(pageId!), [pageId])
  const issues = useLiveQuery(
    () => db.issues.where('pageId').equals(pageId!).toArray(),
    [pageId]
  )

  const [exporting, setExporting] = useState(false)
  const [resultMsg, setResultMsg] = useState<{ type: 'ok' | 'warn' | 'error'; text: string } | null>(
    null
  )
  /** 存在未审核 AI 候选时的继续导出确认弹窗 */
  const [showUnreviewed, setShowUnreviewed] = useState(false)
  /** 确认弹窗后要继续执行的动作 */
  const [pendingAction, setPendingAction] = useState<'export' | 'feishu' | 'tencent' | 'zentao'>('export')
  /** 飞书配置是否就绪 */
  const [feishuReady, setFeishuReady] = useState(false)
  const [feishuLoading, setFeishuLoading] = useState(false)
  /** 文档导出目标（飞书 / 腾讯 / 金山） */
  const [docTarget, setDocTarget] = useState<DocTargetKey>('feishu')
  /** 各文档平台配置是否就绪（设置 → 应用授权 未配置的平台不出现在导出目标中） */
  const [docReady, setDocReady] = useState<Record<DocTargetKey, boolean>>({
    feishu: false,
    tencent: false,
    kingsoft: false
  })
  /** 禅道推送（设置 → 应用授权 配置 baseUrl/account/password 后显示） */
  const [zentaoReady, setZentaoReady] = useState(false)
  const [showZentaoPanel, setShowZentaoPanel] = useState(false)
  const [zentaoLoading, setZentaoLoading] = useState(false)
  const [ztOptionsLoading, setZtOptionsLoading] = useState(false)
  const [ztProducts, setZtProducts] = useState<{ id: string; name: string }[]>([])
  const [ztUsers, setZtUsers] = useState<{ id: string; name: string }[]>([])
  const [ztExecutions, setZtExecutions] = useState<{ id: string; name: string }[]>([])
  const [ztProductId, setZtProductId] = useState('')
  const [ztAssignee, setZtAssignee] = useState('')
  const [ztExecution, setZtExecution] = useState('')
  /** 所属模块：跟随所属产品联动拉取，'0' 为根模块「/」 */
  const [ztModules, setZtModules] = useState<{ id: string; name: string }[]>([])
  const [ztModule, setZtModule] = useState('0')
  /** 相关需求：跟随所属产品联动拉取，'0' 为不关联 */
  const [ztStories, setZtStories] = useState<{ id: string; name: string }[]>([])
  const [ztStory, setZtStory] = useState('0')
  /** 是否导出备选参考问题（P3）：默认不导出；开启后仅收录清单中已勾选的备选项（跟随 IssueDrawer 勾选状态） */
  const [includeOptional, setIncludeOptional] = useState(false)
  /** ===== 对比组（一组 = 1 设计稿 + 1 开发截图；组为页面内实体）：导出 / 禅道推送范围选择 ===== */
  const allGroups = useLiveQuery(
    () => db.compareGroups.where('pageId').equals(pageId!).toArray(),
    [pageId]
  )
  /** 本页未删除的对比组（创建时间升序，首个为默认组） */
  const groupList = useMemo(
    () => (allGroups ?? []).filter((g) => !g.deletedAt).sort((a, b) => a.createdAt - b.createdAt),
    [allGroups]
  )
  // 默认组幂等迁移：旧页面直达导出页时补默认组（存量标注挂默认组）
  useEffect(() => {
    if (page?.id) void ensurePageGroups(page.id)
  }, [page?.id])
  /** 当前组：URL ?group= 指定（工作台跳转携带激活组），失效回退首个默认组 */
  const [searchParams, setSearchParams] = useSearchParams()
  const urlGroupId = searchParams.get('group') ?? ''
  const activeGroupId = groupList.some((g) => g.id === urlGroupId)
    ? urlGroupId
    : (groupList[0]?.id ?? '')
  const activeGroup = groupList.find((g) => g.id === activeGroupId)
  const setActiveGroup = (id: string) => setSearchParams({ group: id }, { replace: true })
  /** 当前组问题（旧数据兜底：无 groupId 的存量标注归首个默认组；已删组的问题不参与导出） */
  const groupIssues = useMemo(
    () =>
      activeGroup
        ? (issues ?? []).filter((i) => (i.groupId ?? groupList[0]?.id) === activeGroup.id)
        : [],
    [activeGroup, issues, groupList]
  )
  /** 导出范围：对比组复选胶囊集合（默认全选）。全选 = 全部对比组合并报告；
      部分勾选 = 自定义所选组合并报告；单组页面自动走原有单组导出 */
  const [pickedGroupIds, setPickedGroupIds] = useState<string[]>([])
  // 组列表首次加载后初始化为全选（之后勾选完全由用户控制，允许清空 → 导出时报错提示）
  const pickedInitRef = useRef(false)
  useEffect(() => {
    if (pickedInitRef.current || groupList.length === 0) return
    pickedInitRef.current = true
    setPickedGroupIds(groupList.map((g) => g.id))
  }, [groupList])
  const togglePickedGroup = (id: string) =>
    setPickedGroupIds((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]))
  /** 禅道推送范围：current 当前组（原有逻辑）/ all 全部组问题合并推送 */
  const [ztScope, setZtScope] = useState<'current' | 'all'>('current')
  /** 禅道面板严重度徽标：范围 = 全部组时按页面全量问题（每组问题均归属某组）计算，当前组沿用单组口径 */
  const ztSevPreview = useMemo(
    () =>
      calcZentaoSeverity(
        filterReportable(
          ztScope === 'all' && groupList.length > 1 ? (issues ?? []) : groupIssues,
          includeOptional
        )
      ),
    [ztScope, groupList.length, issues, groupIssues, includeOptional]
  )
  /** HTML 报告打开方式：跟随设置页「AI 任务默认浏览器」（builtin 内置浏览器弹窗 / system 系统浏览器） */
  const [browserMode, setBrowserMode] = useState<'builtin' | 'system'>('builtin')
  /** 报告服务器是否已配置（设置 → 服务器配置），配置后可选「上传到服务器」 */
  const [serverReady, setServerReady] = useState(false)
  /** HTML 报告导出目标：local 本地保存 / server 上传报告服务器（记忆上次选择，存 config.reportExportDest） */
  const [exportDest, setExportDest] = useState<'local' | 'server'>('local')
  /** 一体式下拉（导出按钮右侧箭头）是否展开 */
  const [destMenuOpen, setDestMenuOpen] = useState(false)
  /** 一体式下拉（生成文档按钮右侧箭头）是否展开：选择飞书 / 腾讯 / 金山平台并立即生成 */
  const [docMenuOpen, setDocMenuOpen] = useState(false)
  /** 目标按钮文案（按当前语言构建） */
  const docTargets = DOC_TARGET_KEYS.map((key) => ({
    key,
    label: t(`docTarget.${key}.label`),
    btn: t(`docTarget.${key}.btn`),
    name: t(`docTarget.${key}.name`)
  }))
  /** 配置就绪的目标 tab；当前生效目标（选中目标未配置时回落到第一个已配置目标） */
  const readyTargets = docTargets.filter((d) => docReady[d.key])
  const activeTarget = readyTargets.find((d) => d.key === docTarget) ?? readyTargets[0]

  // 检查各文档平台配置（决定导出目标 tab 显示哪些）+ 读取设置页「AI 任务默认浏览器」（HTML 报告打开方式跟随该设置）
  useEffect(() => {
    window.electronAPI.getConfig().then((cfg) => {
      const f = (cfg.feishu ?? {}) as { appId?: string; appSecret?: string }
      const tc = (cfg.tencentDocs ?? {}) as Record<string, string | undefined>
      const ks = (cfg.kingsoftDocs ?? {}) as Record<string, string | undefined>
      const zt = (cfg.zentao ?? {}) as Record<string, string | undefined>
      setFeishuReady(!!f.appId && !!f.appSecret)
      setDocReady({
        feishu: !!f.appId && !!f.appSecret,
        tencent: !!(tc.clientId && tc.accessToken && tc.openId),
        kingsoft: !!(ks.appId && ks.appSecret)
      })
      setZentaoReady(!!zt.baseUrl && !!zt.account && !!zt.password)
      // 回显上次推送选择（产品 / 指派人存 config.zentao）
      setZtProductId(zt.lastProductId ?? '')
      setZtAssignee(zt.lastAssignee ?? '')
      setBrowserMode((cfg['aiDefaultBrowser'] as string | undefined) === 'system' ? 'system' : 'builtin')
      // 报告服务器（设置 → 服务器配置）+ 上次导出目标选择（服务器已配置才允许回显 server）
      const rs = (cfg.reportServer ?? {}) as Record<string, string | undefined>
      const rsReady = !!(rs.baseUrl ?? '').trim()
      setServerReady(rsReady)
      setExportDest((cfg['reportExportDest'] as string | undefined) === 'server' && rsReady ? 'server' : 'local')
    })
  }, [])

  // 所属模块跟随产品联动：切产品时拉取该产品模块树（失败静默降级为仅根模块），选中重置为根模块
  useEffect(() => {
    if (!ztProductId) {
      setZtModules([])
      setZtModule('0')
      return
    }
    let cancelled = false
    setZtModule('0')
    window.electronAPI
      .zentaoGetModules(ztProductId)
      .then((res) => {
        if (!cancelled && res.ok) setZtModules(res.modules ?? [])
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [ztProductId])

  // 相关需求跟随产品联动：切产品时拉取该产品需求列表（失败静默降级为隐藏下拉），选中重置为不关联
  useEffect(() => {
    if (!ztProductId) {
      setZtStories([])
      setZtStory('0')
      return
    }
    let cancelled = false
    setZtStory('0')
    window.electronAPI
      .zentaoGetStories(ztProductId)
      .then((res) => {
        if (!cancelled && res.ok) setZtStories(res.stories ?? [])
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [ztProductId])

  /** 生成交互式报告 HTML：图上标注可点击，研发可在报告里回应「已修复 / 无法修复」，全部回应后可导出研发修改报告。
   *  ctx 允许为「任意对比组」生成报告（全部组合并导出 / 禅道全部组推送复用同一模板）；缺省为当前组。 */
  const generateReportHTML = async (
    imgOverride?: {
      design?: string | null
      shot?: string | null
    }, ctx?: { group: CompareGroup; issues: Issue[] },
    /** 嵌入合并报告模式：组报告自带标题/时间头、使用说明与研发报告导出按钮由合并外壳统一提供，组内不再重复 */
    embedded?: boolean): Promise<string> => {
    // ctx 指定目标对比组（合并导出 / 全部组推送用），缺省为当前组
    const g = ctx?.group ?? activeGroup
    const gi = ctx?.issues ?? groupIssues
    // 画布统一用组内上传图；手动标注与走查结果（imgSet='walk'）合流渲染在同一对画布上（与编辑器一致）
    const [rawDesign, rawShot] = await Promise.all([
      g?.designImagePath ? window.electronAPI.readImage(g.designImagePath) : null,
      g?.screenshotPath ? window.electronAPI.readImage(g.screenshotPath) : null
    ])
    // 飞书附件场景传入压缩后的图片，控制 HTML 附件体积（本地导出仍用原图）
    const designImg = imgOverride?.design !== undefined ? imgOverride.design : rawDesign
    const shotImg = imgOverride?.shot !== undefined ? imgOverride.shot : rawShot

    const sorted = [...(gi ?? [])].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    )
    // 编号口径：全量标注（含未审核 AI 候选）按创建顺序统一编号，与编辑器合流画布序号一一对应
    const noMap = new Map<string, number>()
    sorted.forEach((it, idx) => {
      noMap.set(it.id, idx + 1)
    })
    // 未审核的 AI 候选不计入报告（采纳/编辑后才会进入）；备选（P3）默认不导出，开启开关后仅收录已勾选项
    const reportable = filterReportable(sorted, includeOptional)

    // 截图附件：批量读取磁盘原图 → 压缩内嵌（最长边 1600px JPEG q0.8）；单张读取失败静默跳过，不阻塞导出
    const attachMap = new Map<string, { fileName: string; dataUrl: string }[]>()
    await Promise.all(
      reportable
        .filter((it) => it.attachments && it.attachments.length > 0)
        .map(async (it) => {
          const loaded = await Promise.all(
            (it.attachments ?? []).map(async (a) => {
              try {
                const raw = await window.electronAPI.readImage(a.relPath)
                return raw ? { fileName: a.fileName, dataUrl: await toReportAttachImage(raw) } : null
              } catch {
                return null
              }
            })
          )
          const ok = loaded.filter((x): x is { fileName: string; dataUrl: string } => !!x)
          if (ok.length) attachMap.set(it.id, ok)
        })
    )

    const reportIssues: ReportIssue[] = reportable.map((issue, idx) => {
      // 严重度归一化：旧数据/异常数据可能缺失或非法值，sev-* 类匹配不到会让序号徽章掉回主题蓝。
      // 与产品标注报告口径对齐：缺省 minor；吸色标注属建议级记录，缺省 suggestion（与快速吸色直建一致）
      const severity =
        issue.severity === 'major' || issue.severity === 'minor' || issue.severity === 'suggestion'
          ? issue.severity
          : issue.shape === 'picker'
            ? 'suggestion'
            : 'minor'
      // 吸色标注规范化（与产品标注报告同逻辑：取样色存取样字段、序号徽章按严重度着色）：
      // 旧版快速吸色把取样色写进了自定义色字段 color，报告徽章会被自定义色（如白色）覆盖。
      // 渲染时把孤立的 color 还原为对应画布侧取样字段，color 语义回归「用户显式自定义」
      let color = issue.color
      let sampleA = issue.sampleA
      let sampleB = issue.sampleB
      if ((issue.shape ?? 'rect') === 'picker' && color && !sampleA && !sampleB) {
        if (issue.targetImage === 'design') sampleA = color
        else sampleB = color
        color = undefined
      }
      return {
      id: issue.id,
      no: noMap.get(issue.id) ?? idx + 1,
      shape: issue.shape ?? 'rect',
      targetImage: issue.targetImage,
      x: issue.x,
      y: issue.y,
      width: issue.width,
      height: issue.height,
      description: issue.description,
      severity,
      severityLabel: SEVERITY_LABELS[severity],
      category: issue.category,
      categoryLabel: CATEGORY_LABELS[issue.category],
      status: issue.status,
      statusLabel: ISSUE_STATUS_LABELS[issue.status],
      targetLabel: issue.targetImage === 'design' ? t('design') : t('devScreenshot'),
      shapeLabel: SHAPE_LABELS[issue.shape ?? 'rect'],
      fixStatus: issue.fixStatus,
      color,
      aiSuggestion: issue.aiSuggestion,
      measureValue: issue.measureValue,
      sampleA,
      sampleB,
      attachments: attachMap.get(issue.id),
      sourceLabel: sourceLabelOf(issue),
      imgSet: issue.imgSet ?? 'manual'
      }
    })

    /** 双图齐备时才提供全屏内「切换设计稿/开发截图」按钮（单图无从切换） */
    const hasBothImgs = !!designImg && !!shotImg

    /** 单个画布卡片（key 决定 img/markers/arrows 的 DOM id，供报告脚本定位） */
    const canvasCard = (key: string, title: string, img: string | null, emptyText: string) => `
      <section class="canvas-card" id="card-${key}">
        <div class="canvas-title">${title}${hasBothImgs ? `<button class="fs-switch-btn" data-card="card-${key}" onclick="fsSwitch(this)" hidden></button>` : ''}<button class="fs-btn" data-card="card-${key}" onclick="toggleFs('card-${key}')">${t('exportedHtml.fullscreen')}</button></div>
        <div class="rep-canvas" id="canvas-${key}">
          <div class="rep-stage" id="stage-${key}">
            ${img ? `<img id="img-${key}" src="${img}" alt="${title}">` : `<div style="padding:40px;text-align:center;color:var(--text-3)">${emptyText}</div>`}
            <svg class="arrow-layer" id="arrows-${key}"></svg>
            <div class="markers" id="markers-${key}"></div>
          </div>
        </div>
      </section>`

    // 画布：手动标注与走查结果（imgSet='walk'）合流渲染在同一对画布上（与编辑器一致），不再区分独立的自动走查区块
    const canvasesHtml = `<div class="canvas-grid">
          ${canvasCard('md', t('design'), designImg, t('exportedHtml.emptyDesign'))}
          ${canvasCard('ms', t('devScreenshot'), shotImg, t('exportedHtml.emptyShot'))}
        </div>`

    // 注入 <script> 前转义，防止内容截断脚本标签
    const dataJson = JSON.stringify({
      projectName: project?.name ?? '',
      pageName: page?.pageName ?? '',
      platformLabel: page ? PLATFORM_LABELS[page.platform] : '',
      figmaUrl: page?.figmaUrl ?? '',
      generatedAt: new Date().toLocaleString('zh-CN'),
      issues: reportIssues
    }).replace(/</g, '\\u003c')

    // AI 分析区：分类环形图 + 严重度柱状图 + 修复建议
    const analysisHtml = buildAnalysisHtml(reportIssues, t)

    // 注入报告脚本的运行期文案对象（脚本在浏览器打开报告后才执行，需在生成期固化文案）
    const tJson = JSON.stringify({
      fullscreen: t('exportedHtml.fullscreen'),
      exitFullscreen: t('exportedHtml.exitFullscreen'),
      switchToDesign: t('exportedHtml.switchToDesign'),
      switchToDev: t('exportedHtml.switchToDev'),
      pickDesign: t('exportedHtml.pickDesign'),
      pickDev: t('exportedHtml.pickDev'),
      labelProject: t('labelProject'),
      labelPage: t('labelPage'),
      labelPlatform: t('labelPlatform'),
      labelDesign: t('labelDesign'),
      labelExportedAt: t('labelExportedAt'),
      openInFigma: t('exportedHtml.openInFigma'),
      exportDevReport: t('exportedHtml.exportDevReport'),
      btnExportUnresponded: t('exportedHtml.btnExportUnresponded'),
      confirmUnresponded: t('exportedHtml.confirmUnresponded'),
      statTotal: t('exportedHtml.statTotal'),
      statPending: t('exportedHtml.statPending'),
      statFixed: t('exportedHtml.statFixed'),
      statBlocked: t('exportedHtml.statBlocked'),
      statDone: t('exportedHtml.statDone'),
      statPendingProcess: t('exportedHtml.statPendingProcess'),
      colDescription: t('exportedHtml.colDescription'),
      colSeverity: t('exportedHtml.colSeverity'),
      colCategory: t('exportedHtml.colCategory'),
      colSource: t('exportedHtml.colSource'),
      colTarget: t('exportedHtml.colTarget'),
      colResponse: t('exportedHtml.colResponse'),
      colResult: t('exportedHtml.colResult'),
      tagUnresponded: t('exportedHtml.tagUnresponded'),
      tagFixed: t('exportedHtml.tagFixed'),
      tagBlocked: t('exportedHtml.tagBlocked'),
      tagUnfixed: t('exportedHtml.tagUnfixed'),
      tagDone: t('exportedHtml.tagDone'),
      detailSeverity: t('exportedHtml.detailSeverity'),
      detailCategory: t('exportedHtml.detailCategory'),
      detailSource: t('exportedHtml.detailSource'),
      detailContent: t('exportedHtml.detailContent'),
      detailInfoTitle: t('exportedHtml.detailInfoTitle'),
      detailRespondTitle: t('exportedHtml.detailRespondTitle'),
      detailQuestion: t('exportedHtml.detailQuestion'),
      detailMeasure: t('exportedHtml.detailMeasure'),
      detailColor: t('exportedHtml.detailColor'),
      detailSize: t('exportedHtml.detailSize'),
      detailSkill: t('exportedHtml.detailSkill'),
      detailAttachments: t('exportedHtml.detailAttachments'),
      blockPlaceholder: t('exportedHtml.blockPlaceholder'),
      submit: t('exportedHtml.submit'),
      presetRecheckPassed: t('exportedHtml.presetRecheckPassed'),
      changeResponse: t('exportedHtml.changeResponse'),
      noReason: t('exportedHtml.noReason'),
      alertReasonRequired: t('exportedHtml.alertReasonRequired'),
      devReportHeading: t('exportedHtml.devReportHeading'),
      devReportFooter: t('exportedHtml.devReportFooter')
    }).replace(/</g, '\\u003c')

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(t('exportedHtml.title', { name: page?.pageName ?? '' }))}</title>
<style>
  :root { --primary:#2563eb; --primary-dark:#1d4ed8; --primary-soft:#eff4ff; --danger:#dc2626; --success:#16a34a; --text:#1f2937; --text-2:#667085; --text-3:#98a2b3; --text-btn:#344054; --surface-sunken:#f6f7f9; --border:#e7eaf0; --bg:#f5f6f8; --card-bg:#fff; --radius:12px; --radius-sm:8px; --shadow-card:0 1px 2px rgba(16,24,40,.04); --shadow-pop:0 12px 32px rgba(16,24,40,.14); --anno-suggestion:#667085; --anno-minor:#f59e0b; --anno-minor-text:#b45309; --anno-major:#dc2626; --fill:#f2f4f8; --fill-soft:#fafbfd; --surface-inset:#f9fafb; --success-soft:#e8f7ee; --success-text:#15803d; --danger-soft:#fde8e8; --warning-soft:#fef3c7; --border-strong:#dfe3ea; }
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Segoe UI',sans-serif; background:var(--bg); color:var(--text); padding:28px 32px 60px; }
  .wrap { max-width:1100px; margin:0 auto; }
  .rep-header { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; margin-bottom:20px; }
  .rep-header h1 { font-size:22px; font-weight:700; letter-spacing:-0.01em; }
  .meta { color:var(--text-2); font-size:13px; margin-top:8px; line-height:1.7; }
  .meta a { color:var(--primary); text-decoration:none; word-break:break-all; }
  .meta a:hover { text-decoration:underline; }
  /* 统计条：紧凑胶囊（label+数字同行），点击筛选 */
  .stats { display:flex; flex-wrap:wrap; gap:8px; margin:12px 0 18px; }
  .stat { display:inline-flex; align-items:center; gap:7px; background:var(--card-bg); border:1px solid var(--border); border-radius:999px; padding:5px 14px; cursor:pointer; }
  .stat .lbl { font-size:12px; color:var(--text-2); }
  .stat .num { font-size:15px; font-weight:700; }
  .stat .num.pend { color:var(--primary); }
  .stat .num.done { color:var(--success); }
  .stat .num.blocked { color:var(--danger); }
  .stat.active { border-color:var(--primary); box-shadow:0 0 0 1px var(--primary) inset; }
  .stat.pickable { cursor:pointer; transition:border-color .15s, box-shadow .15s; }
  .stat.pickable:hover { border-color:var(--primary); }
  .filter-empty { text-align:center; color:var(--text-2); padding:24px 0; }
  .canvas-card { background:var(--card-bg); border:1px solid var(--border); border-radius:var(--radius); overflow:hidden; margin-bottom:20px; box-shadow:var(--shadow-card); }
  .canvas-grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; align-items:start; margin-bottom:24px; }
  .canvas-grid .canvas-card { margin-bottom:0; }
  .canvas-title { padding:12px 16px; border-bottom:1px solid var(--border); font-size:12px; font-weight:600; color:var(--text-2); display:flex; align-items:center; gap:8px; }
  .canvas-title::before { content:''; width:6px; height:6px; border-radius:50%; background:var(--primary); }
  .rep-canvas { position:relative; background:var(--surface-sunken); }
  .rep-canvas img { width:100%; display:block; user-select:none; }
  /* 标注舞台：锚定图片实际盒（宽 100% 高随图），全屏时容器被 flex 拉伸/滚动也不影响标注坐标 */
  .rep-stage { position:relative; width:100%; }
  .fs-btn { margin-left:auto; padding:4px 12px; font-size:12px; color:var(--text-2); background:var(--card-bg); border:1px solid var(--border); border-radius:6px; cursor:pointer; }
  .fs-btn:hover { color:var(--primary); border-color:var(--primary); background:var(--primary-soft); }
  /* 全屏内「切换设计稿/开发截图」按钮：样式同 .fs-btn，两个 margin-left:auto 时首个吸收剩余空间，两按钮并排靠右（切换在退出左侧）；仅全屏时显示 */
  .fs-switch-btn { margin-left:auto; padding:4px 12px; font-size:12px; color:var(--text-2); background:var(--card-bg); border:1px solid var(--border); border-radius:6px; cursor:pointer; }
  .fs-switch-btn:hover { color:var(--primary); border-color:var(--primary); background:var(--primary-soft); }
  .fs-switch-btn[hidden] { display:none; }
  /* 全屏容器是整个画布组 .canvas-grid（data-solo 指定当前展示哪张卡片）：组内切换卡片
     只改属性即可无缝瞬切，退出全屏一次到位，不存在全屏栈退一层退回旧卡片的问题 */
  .canvas-grid:fullscreen, .canvas-grid:-webkit-full-screen { grid-template-columns:1fr; grid-template-rows:minmax(0, 1fr); align-items:stretch; height:100%; background:#eef1f6; border-radius:0; }
  .canvas-grid:fullscreen .canvas-card, .canvas-grid:-webkit-full-screen .canvas-card { display:none; }
  .canvas-grid:fullscreen[data-solo='card-md'] #card-md, .canvas-grid:-webkit-full-screen[data-solo='card-md'] #card-md,
  .canvas-grid:fullscreen[data-solo='card-ms'] #card-ms, .canvas-grid:-webkit-full-screen[data-solo='card-ms'] #card-ms { display:flex; flex-direction:column; background:#eef1f6; padding:16px; overflow:auto; border-radius:0; }
  .canvas-grid:fullscreen .canvas-title, .canvas-grid:-webkit-full-screen .canvas-title { border-radius:var(--radius-sm); border:1px solid var(--border); }
  .canvas-grid:fullscreen .rep-canvas, .canvas-grid:-webkit-full-screen .rep-canvas { flex:1; min-height:0; overflow:auto; background:var(--card-bg); border-radius:var(--radius-sm); }
  .rep-canvas svg.arrow-layer { position:absolute; inset:0; width:100%; height:100%; z-index:1; overflow:visible; }
  .markers { position:absolute; inset:0; z-index:2; pointer-events:none; }
  .markers .mk { pointer-events:auto; }
  /* 框选宿主必须保持穿透（优先级需高于上一行），仅边框命中带 .mk-hit 可点 */
  .markers .mk-box { pointer-events:none; }
  .hint-bar { font-size:13px; color:var(--text-2); background:var(--card-bg); border:1px solid var(--border); border-radius:var(--radius); padding:12px 16px; margin-bottom:20px; line-height:1.7; }
  /* 标注标记（--mk-c 同时定义在 .mk 与报告箭头元素上，避免箭头线取不到颜色） */
  .mk { position:absolute; cursor:pointer; }
  :is(.mk, .rep-arrow, .rep-arrow-head, .rep-measure, .rep-measure-label) { --mk-c:var(--primary); }
  :is(.mk, .rep-arrow, .rep-arrow-head, .rep-measure, .rep-measure-label).sev-major { --mk-c:var(--anno-major); }
  :is(.mk, .rep-arrow, .rep-arrow-head, .rep-measure, .rep-measure-label).sev-minor { --mk-c:var(--anno-minor); }
  :is(.mk, .rep-arrow, .rep-arrow-head, .rep-measure, .rep-measure-label).sev-suggestion { --mk-c:var(--anno-suggestion); }
  /* 测量线：未回应保持严重度/自定义色，已修复后变绿；尺寸数字不随回应状态变色 */
  /* 已修复后测量线同样变绿（去掉内联色后由该规则接管）；尺寸文字不变色 */
  :is(.mk, .rep-arrow, .rep-arrow-head, .rep-measure).done { --mk-c:var(--success); }
  :is(.mk, .rep-arrow, .rep-arrow-head).blocked { --mk-c:var(--danger); }
  /* 框选标注对齐编辑器标准：仅边框 16px 命中带可点（±8px 外扩），矩形内部点击穿透不触发弹窗，序号徽章可点 */
  .mk-box { border:2px solid var(--mk-c); border-radius:4px; background:color-mix(in srgb, var(--mk-c) 6%, transparent); pointer-events:none; }
  .mk-hit { position:absolute; pointer-events:auto; cursor:pointer; }
  .mk-hit-t { left:-8px; right:-8px; top:-8px; height:16px; }
  .mk-hit-b { left:-8px; right:-8px; bottom:-8px; height:16px; }
  .mk-hit-l { top:-8px; bottom:-8px; left:-8px; width:16px; }
  .mk-hit-r { top:-8px; bottom:-8px; right:-8px; width:16px; }
  .mk-box .mk-num { pointer-events:auto; }
  /* 详情面板扩展信息（测量值/取样色值/标注尺寸/命中技能） */
  .dp-extra { border-top:1px solid var(--border); margin-top:8px; padding-top:8px; }
  .dp-row { display:flex; align-items:flex-start; gap:8px; padding:4px 0; font-size:12px; line-height:20px; }
  .dp-key { color:var(--text-2); flex-shrink:0; min-width:64px; }
  .dp-val { color:var(--text); word-break:break-all; }
  /* 标注内容强调展示：加粗加黑，与普通字段值区分 */
  .dp-strong { font-weight:700; color:#111827; }
  /* 行内标签与纯文本同高（18px 行高 + 1px 上下内边距 = 20px），行距不再被标签撑大，
     且与左侧字段名天然垂直居中 */
  .dp-row .tag { line-height:18px; padding:1px 8px; }
  .dp-swatch { display:inline-flex; align-items:center; gap:8px; margin-right:12px; }
  .dp-dot { width:14px; height:14px; border-radius:4px; border:1px solid var(--border); flex-shrink:0; }
  .dp-chip { display:inline-block; padding:1px 8px; border-radius:var(--radius); background:color-mix(in srgb, var(--primary) 10%, transparent); color:var(--primary); font-size:11px; line-height:18px; margin:1px 4px 1px 0; }
  /* 截图附件：详情弹窗缩略图网格 + 点击查看大图浮层（z-index 盖过详情面板 20） */
  .dp-att-grid { display:flex; flex-wrap:wrap; gap:8px; }
  .dp-att { width:56px; height:56px; border-radius:6px; border:1px solid var(--border); object-fit:cover; cursor:zoom-in; display:block; background:var(--surface-inset); }
  .dp-att:hover { border-color:var(--primary); }
  #att-view { position:fixed; inset:0; z-index:40; background:rgba(16,24,40,.78); display:none; align-items:center; justify-content:center; cursor:zoom-out; }
  #att-view.show { display:flex; }
  #att-view img { max-width:88vw; max-height:88vh; border-radius:8px; box-shadow:var(--shadow-pop); background:#fff; transition:transform .12s ease; }
  /* 附件大图左右翻页：多张附件时显示两侧箭头与右上角序号（键盘 ←/→ 同效） */
  .att-nav { position:fixed; top:50%; transform:translateY(-50%); width:44px; height:44px; border-radius:50%; border:none; background:rgba(255,255,255,.14); color:#fff; font-size:26px; line-height:1; display:none; align-items:center; justify-content:center; cursor:pointer; user-select:none; }
  #att-view.has-multi .att-nav { display:flex; }
  .att-nav:hover { background:rgba(255,255,255,.26); }
  .att-nav.prev { left:28px; }
  .att-nav.next { right:28px; }
  #att-count { position:fixed; top:20px; right:28px; color:rgba(255,255,255,.9); font-size:13px; font-weight:600; display:none; }
  #att-view.has-multi #att-count { display:block; }
  .mk-num { position:absolute; top:-11px; left:-11px; min-width:20px; height:20px; padding:0 4px; border-radius:999px; background:var(--mk-c); color:var(--mk-t,#fff); font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; box-shadow:0 0 0 2px var(--mk-t,#fff); }
  /* 测量序号徽章：锚定线中点，数字对面一侧（mk-mh 水平线数字在上→序号在下；mk-mv 垂直线数字在右→序号在左） */
  .mk-mh .mk-num { top:6px; left:0; transform:translate(-50%,0); }
  .mk-mv .mk-num { top:0; left:-6px; transform:translate(-100%,-50%); }
  .mk-pin { width:22px; height:22px; border-radius:50%; background:var(--mk-c); transform:translate(-50%,-50%); display:flex; align-items:center; justify-content:center; box-shadow:0 0 0 2px var(--mk-t,#fff), 0 2px 6px rgba(0,0,0,.25); }
  .mk-pin .mk-num { position:static; box-shadow:none; background:transparent; }
  /* 点位标注回应后：数字+对号并排，圆点改全角胶囊、宽度自适应 */
  .mk-pin.done, .mk-pin.blocked { width:auto; min-width:22px; border-radius:999px; padding:0; }
  /* 标注为自定义浅色（如白色）时文字/描边自动切深色（--mk-t 由渲染处按亮度写入），避免浅底浅字融合 */
  .mk-label { transform:translateY(-50%); background:rgba(255,255,255,.96); border:1.5px solid var(--mk-t,var(--mk-c)); color:var(--mk-t,var(--mk-c)); border-radius:999px; padding:2px 12px 2px 2px; font-size:12px; font-weight:600; max-width:280px; width:max-content; display:flex; align-items:center; gap:8px; }
  .mk-label .mk-num { position:relative; z-index:2; flex-shrink:0; top:auto; left:auto; }
  .mk-label .mk-text { white-space:pre-line; line-height:1.45; overflow-wrap:anywhere; }
  .mk:hover { filter:brightness(1.08); }
  /* 回应后数字+对号并排：保持全圆角胶囊形，仅增加内边距让内容不再挤 */
  .mk.done .mk-num, .mk.blocked .mk-num { padding:0 8px; }
  .mk.done .mk-num::after { content:'✓'; margin-left:2px; }
  .mk.blocked .mk-num::after { content:'✕'; margin-left:2px; }
  .rep-arrow { stroke:var(--mk-c); stroke-width:2.5; fill:none; pointer-events:none; }
  .rep-arrow-head { fill:var(--mk-c); pointer-events:none; }
  .rep-arrow-hit { stroke:transparent; stroke-width:14; fill:none; pointer-events:stroke; cursor:pointer; }
  /* 测量距离标注（主线/端点点击穿透：命中交给 14px 的 rep-measure-hit，避免交叉线挡住尺寸文字/序号点击） */
  .rep-measure { stroke:var(--mk-c); stroke-width:2; fill:none; pointer-events:none; }
  .rep-measure-dot { fill:var(--mk-c); stroke:var(--mk-t,#fff); stroke-width:1.5; pointer-events:none; }
  .rep-measure-label { fill:var(--mk-t,var(--mk-c)); font-size:12.5px; font-weight:700; dominant-baseline:central; paint-order:stroke; stroke:#fff; stroke-width:4px; pointer-events:auto; cursor:pointer; }
  .rep-measure-hit { stroke:transparent; stroke-width:14; fill:none; pointer-events:stroke; cursor:pointer; }
  /* 吸色取样标注 */
  .mk-pick { display:flex; align-items:center; gap:8px; transform:translate(5px,-50%); background:rgba(255,255,255,.96); border:1.5px solid var(--mk-t,var(--mk-c)); border-radius:999px; padding:2px 12px 2px 4px; font-size:12px; font-weight:600; color:#1f2733; max-width:190px; width:max-content; z-index:0; }
  .mk-pick .mk-num { position:relative; z-index:2; flex-shrink:0; top:auto; left:auto; }
  .mk-pick-chip { width:16px; height:16px; border-radius:50%; flex-shrink:0; box-shadow:0 0 0 1.5px #fff, 0 0 0 2.5px rgba(31,39,51,.16), 0 1px 3px rgba(0,0,0,.2); }
  .mk-pick-text { line-height:1.35; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  /* 吸色气泡尖角：旋转 45° 的白底方块嵌在胶囊上层（经典聊天气泡尾巴）——方块左侧两条彩边即尾巴轮廓，白底盖断连接段胶囊边框，两条彩边恰好终止在胶囊圆弧上、浑然一体；贴右缘翻转时移到右端转 225° 朝右 */
  .mk-pick-tip { position:absolute; left:-4px; top:50%; width:11.5px; height:11.5px; transform:translateY(-50%) rotate(45deg); background:#fff; border-left:1.5px solid var(--mk-t,var(--mk-c)); border-bottom:1.5px solid var(--mk-t,var(--mk-c)); z-index:1; }
  .mk-pick.flip .mk-pick-tip { left:auto; right:-4px; transform:translateY(-50%) rotate(225deg); }
  /* 文字标注气泡尾巴：与吸色胶囊同款 45° 白底方块（左侧两条彩边即尾巴轮廓，白底盖断胶囊边框融合），尖端落在标注点上 */
  .mk-label-tip { position:absolute; left:-4px; top:50%; width:11.5px; height:11.5px; transform:translateY(-50%) rotate(45deg); background:#fff; border-left:1.5px solid var(--mk-t,var(--mk-c)); border-bottom:1.5px solid var(--mk-t,var(--mk-c)); z-index:1; }
  .mk-label.flip .mk-label-tip { left:auto; right:-4px; transform:translateY(-50%) rotate(225deg); }
  /* 详情面板：右侧抽屉滑出，遮罩淡入淡出；内容按卡片分区 */
  .detail-mask { position:fixed; inset:0; background:rgba(16,24,40,.35); z-index:19; opacity:0; pointer-events:none; transition:opacity .22s ease; }
  .detail-mask.show { opacity:1; pointer-events:auto; }
  .detail-panel { position:fixed; top:0; right:0; bottom:0; width:400px; max-width:92vw; background:var(--surface-sunken); z-index:20; box-shadow:-8px 0 30px rgba(16,24,40,.14); padding:16px; overflow:auto; transform:translateX(103%); transition:transform .28s cubic-bezier(.22,.61,.36,1); }
  .detail-panel.show { transform:translateX(0); }
  /* 全屏查看时详情改为居中弹窗（不再用右侧抽屉）；关闭后 opacity:0 仍残留原尺寸，必须禁用命中，否则隐形面板会挡住画面中央标注的点击 */
  .detail-panel.as-modal { top:50%; left:50%; right:auto; bottom:auto; width:min(640px,92vw); max-height:86vh; border-radius:16px; box-shadow:0 24px 64px rgba(16,24,40,.32); opacity:0; transform:translate(-50%,-46%); pointer-events:none; transition:transform .22s ease, opacity .22s ease; }
  .detail-panel.as-modal.show { opacity:1; transform:translate(-50%,-50%); pointer-events:auto; }
  .hidden { display:none !important; }
  .dp-head { display:flex; align-items:flex-start; gap:12px; margin-bottom:16px; }
  /* 详情序号徽章：浅色标注（如白色）时文字色由渲染处按亮度写入，描边保证与白卡背景区分 */
  .dp-no { width:28px; height:28px; border-radius:8px; color:#fff; font-size:13px; font-weight:700; display:flex; align-items:center; justify-content:center; flex-shrink:0; background:var(--primary); box-shadow:0 0 0 1px rgba(16,24,40,.10), 0 1px 3px rgba(16,24,40,.18); }
  .dp-no.sev-major { background:var(--anno-major); } .dp-no.sev-minor { background:var(--anno-minor); } .dp-no.sev-suggestion { background:var(--anno-suggestion); }
  .dp-no.done { background:var(--success); } .dp-no.blocked { background:var(--danger); }
  .dp-head-main { flex:1; min-width:0; }
  .dp-head h3 { font-size:15px; line-height:1.5; word-break:break-all; }
  .dp-sub { font-size:12px; color:var(--text-2); margin-top:4px; }
  .dp-close { border:none; background:none; font-size:22px; color:var(--text-3); cursor:pointer; line-height:1; flex-shrink:0; }
  .dp-close:hover { color:var(--text); }
  .dp-card { background:var(--card-bg); border:1px solid var(--border); border-radius:var(--radius); padding:16px; margin-bottom:12px; box-shadow:var(--shadow-card); }
  .dp-card-label { font-size:11px; font-weight:600; color:var(--text-2); letter-spacing:.02em; margin-bottom:8px; }
  .dp-card:last-child { margin-bottom:0; }
  .tag { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap; }
  .tag.sev-major { background:var(--danger-soft); color:var(--anno-major); } .tag.sev-minor { background:var(--warning-soft); color:var(--anno-minor-text); } .tag.sev-suggestion { background:var(--fill); color:var(--anno-suggestion); }
  .tag.st-pending { background:var(--primary-soft); color:var(--primary); }
  /* 已修复：绿色标签（✓ 由文案自带，CSS 不再加前缀避免重复） */
  .tag.st-fixed { background:var(--success-soft); color:var(--success-text); }
  .dp-q { font-size:11px; font-weight:600; color:var(--text-2); letter-spacing:.02em; margin:0 0 12px; }
  .dp-actions { display:flex; gap:8px; }
  .dp-actions .btn { flex:1; }
  .btn { padding:8px 16px; border-radius:var(--radius-sm); font-size:13px; font-weight:500; cursor:pointer; border:1px solid transparent; }
  .btn-primary { background:var(--primary); color:#fff; }
  .btn-primary:hover { background:var(--primary-dark); }
  /* 回应操作「已修复」：蓝色描边幽灵样式，不使用蓝色填充 */
  .btn-ghost-primary { background:var(--card-bg); color:var(--primary); border-color:var(--primary); }
  .btn-ghost-primary:hover { background:var(--primary-soft); }
  .btn-ghost-danger { background:var(--card-bg); color:var(--danger); border-color:#f2c1c1; }
  .btn-ghost-danger:hover { background:#fef2f2; }
  .btn-text { background:none; border:none; color:var(--primary); font-size:13px; cursor:pointer; padding:0; }
  .dp-actions .btn-ghost { background:var(--card-bg); border:1px solid var(--border); color:var(--text-2); }
  .block-form { margin-top:12px; display:flex; flex-direction:column; gap:8px; }
  .block-form textarea { width:100%; min-height:76px; padding:12px; border:1px solid var(--border-strong); border-radius:var(--radius-sm); font-size:13px; font-family:inherit; resize:vertical; outline:none; }
  .block-form textarea:focus { border-color:var(--primary); }
  .block-form .btn { align-self:flex-start; }
  .dp-state { border-radius:var(--radius-sm); padding:10px 12px; font-size:13px; font-weight:600; margin:0 0 12px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .dp-state.done { background:var(--success-soft); color:var(--success-text); }
  /* 已修复状态：绿色（✓ 由文案自带） */
  .dp-state.blocked { background:var(--danger-soft); color:var(--danger); }
  .dp-state.pending { background:var(--primary-soft); color:var(--primary); }
  .dp-state.pending::before { content:''; width:8px; height:8px; border-radius:50%; background:currentColor; opacity:.5; }
  .dp-time { margin-left:auto; font-size:12px; font-weight:400; opacity:.8; }
  .dp-reason { font-size:13px; color:var(--text); background:var(--fill-soft); border:1px solid var(--border); border-radius:var(--radius-sm); padding:12px 12px; margin:0 0 12px; line-height:1.7; }
  .btn-export { padding:8px 16px; border-radius:var(--radius-sm); font-size:13px; font-weight:500; cursor:pointer; border:1px solid transparent; background:var(--primary); color:#fff; }
  .btn-export:disabled { background:#b8ccf7; cursor:not-allowed; }
  /* 导出确认弹窗 */
  .modal-mask-rc { position:fixed; inset:0; background:rgba(16,24,40,.45); z-index:30; display:flex; align-items:center; justify-content:center; }
  .modal-rc { background:var(--card-bg); border-radius:16px; padding:24px; width:380px; max-width:90vw; box-shadow:0 12px 40px rgba(16,24,40,.2); }
  .modal-rc h3 { font-size:16px; margin-bottom:12px; }
  .modal-rc p { font-size:13px; color:var(--text-2); line-height:1.7; margin-bottom:16px; }
  .modal-rc-actions { display:flex; gap:12px; justify-content:flex-end; }
  .btn-plain { background:var(--fill); color:var(--text); }
  /* 问题明细清单 */
  .issue-table-wrap { background:var(--card-bg); border:1px solid var(--border); border-radius:var(--radius); overflow:hidden; box-shadow:var(--shadow-card); }
  .issue-table-wrap table { width:100%; border-collapse:collapse; }
  .issue-table-wrap th, .issue-table-wrap td { padding:12px 16px; border-bottom:1px solid var(--border); font-size:13px; text-align:left; vertical-align:top; }
  .issue-table-wrap tr:last-child td { border-bottom:none; }
  .issue-table-wrap th { background:var(--surface-inset); color:var(--text-2); font-size:12px; font-weight:600; white-space:nowrap; }
  /* 序号/严重度表头可点击排序：箭头指示当前方向 */
  .issue-table-wrap th.th-sort { cursor:pointer; user-select:none; }
  .issue-table-wrap th.th-sort:hover { color:var(--text); }
  .issue-table-wrap th.th-sort.active { color:var(--primary); }
  .issue-table-wrap .sort-arrow { font-size:9px; margin-left:3px; }
  .issue-table-wrap .tag { white-space:nowrap; }
  .issue-table-wrap tbody tr { cursor:pointer; }
  .issue-table-wrap tbody tr:hover { background:#f8faff; }
  .tag.st-wait { background:var(--fill); color:var(--text-3); }
  /* AI 报告分析 */
  .ai-analysis-body { padding:16px 16px; }
  .chart-row { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  .chart-block { background:var(--surface-inset); border:1px solid var(--border); border-radius:var(--radius); padding:16px; min-width:0; }
  .chart-block-title { font-size:12px; font-weight:600; color:var(--text-2); margin-bottom:12px; }
  .sug-block { margin-top:16px; }
  .donut-wrap { display:flex; align-items:center; gap:16px; }
  .donut-legend { display:flex; flex-direction:column; gap:8px; flex:1; min-width:0; }
  .legend-row { display:flex; align-items:center; gap:8px; font-size:12px; }
  .legend-dot { width:10px; height:10px; border-radius:4px; flex-shrink:0; }
  .legend-name { flex:1; color:var(--text); }
  .legend-val { color:var(--text-2); font-weight:600; white-space:nowrap; }
  .bar-row { display:flex; align-items:center; gap:12px; }
  .bar-row + .bar-row { margin-top:16px; }
  .bar-label { width:48px; font-size:12px; color:var(--text-2); flex-shrink:0; }
  .bar-track { flex:1; height:14px; background:#eef0f4; border-radius:999px; overflow:hidden; }
  .bar-fill { height:100%; border-radius:999px; }
  .bar-count { width:22px; text-align:right; font-size:12px; font-weight:600; flex-shrink:0; }
  .sug-list { display:flex; flex-direction:column; gap:12px; }
  .sug-item { display:flex; gap:12px; background:var(--card-bg); border:1px solid var(--border); border-radius:var(--radius); padding:12px 16px; }
  .sug-no { width:22px; height:22px; border-radius:8px; color:#fff; font-size:12px; font-weight:700; display:flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:1px; }
  .sug-body { flex:1; min-width:0; }
  .sug-title { font-size:13px; font-weight:600; margin-bottom:8px; line-height:1.6; }
  .sug-row { display:flex; gap:8px; font-size:12px; line-height:1.7; margin-top:4px; }
  .sug-key { flex-shrink:0; background:var(--fill); color:var(--text-2); border-radius:6px; padding:1px 8px; font-weight:600; white-space:nowrap; height:fit-content; }
  .sug-key.fix { background:var(--primary-soft); color:var(--primary); }
  .sug-key.prop { background:var(--warning-soft); color:var(--anno-minor-text); }
  .sug-val { flex:1; min-width:0; word-break:break-word; }
  .sug-val.mono { font-family:ui-monospace,Menlo,Consolas,monospace; color:var(--text-btn); }
  .sug-empty { font-size:13px; color:var(--text-2); line-height:1.7; }
  /* 折叠区块（明细清单 / AI 报告分析）：默认收起，点标题展开 */
  .foldable > .canvas-title { cursor:pointer; user-select:none; }
  .foldable > .canvas-title::after { content:'展开 ▸'; margin-left:auto; font-size:12px; color:var(--text-3); }
  .foldable.open > .canvas-title::after { content:'收起 ▾'; }
  .foldable > .canvas-title:hover { color:var(--primary); }
  @media print {
    .foldable .fold-body { display:block !important; }
    .foldable > .canvas-title::after { content:none; }
  }
  footer { margin-top:32px; color:var(--text-3); font-size:12px; text-align:center; }
</style>
</head>
<body>
<div class="wrap">
  ${embedded
    ? ''
    : `<div class="rep-header">
    <div>
      <h1>${escapeHtml(t('exportedHtml.title', { name: page?.pageName ?? '' }))}</h1>
      <div class="meta">
        <strong>${t('labelProject')}</strong>${escapeHtml(project?.name ?? '')}　<strong>${t('labelPage')}</strong>${escapeHtml(page?.pageName ?? '')}　<strong>${t('labelPlatform')}</strong>${page ? PLATFORM_LABELS[page.platform] : ''}${page?.figmaUrl ? `　<strong>${t('labelDesign')}</strong><a href="${escapeHtml(page.figmaUrl)}" target="_blank" rel="noreferrer">${t('exportedHtml.openInFigma')}</a>` : ''}
        <br><strong>${t('labelGeneratedAt')}</strong>${new Date().toLocaleString('zh-CN')}
      </div>
    </div>
    <button id="btn-export-summary" class="btn-export" onclick="exportSummary()" title="${t('exportedHtml.exportDevReportTip')}">${t('exportedHtml.exportDevReport')}</button>
  </div>`}
  <div class="stats" id="stats"></div>

  ${embedded ? '' : `<div class="hint-bar">${t('exportedHtml.hintBar')}</div>`}

  ${canvasesHtml}

  <section class="canvas-card foldable" id="sec-table">
    <div class="canvas-title" onclick="toggleFold('sec-table')">${t('exportedHtml.tableTitle')}</div>
    <div class="fold-body" id="sec-table-body" hidden><div class="issue-table-wrap"><table id="issue-table"></table></div></div>
  </section>

  ${analysisHtml}

  ${embedded ? '' : `<footer>${t('exportedHtml.footerGenerated')}</footer>`}
</div>

<div id="detail-mask" class="detail-mask" onclick="closeDetail()"></div>
<aside id="detail-panel" class="detail-panel"></aside>

<div id="att-view" onclick="closeAttach()"><img id="att-view-img" alt=""><button class="att-nav prev" onclick="event.stopPropagation();stepAttach(-1)">‹</button><button class="att-nav next" onclick="event.stopPropagation();stepAttach(1)">›</button><span id="att-count"></span></div>

<div id="export-confirm" class="modal-mask-rc hidden">
  <div class="modal-rc">
    <h3>${t('exportedHtml.confirmModalTitle')}</h3>
    <p id="export-confirm-text"></p>
    <div class="modal-rc-actions">
      <button class="btn btn-plain" onclick="closeExportConfirm()">${t('exportedHtml.confirmModalBack')}</button>
      <button class="btn btn-primary" onclick="doExportSummary()">${t('exportedHtml.confirmModalContinue')}</button>
    </div>
  </div>
</div>

<script>
var DATA = ${dataJson};
var T = ${tJson};
var responses = {};
try { responses = JSON.parse(localStorage.getItem('ui-wt-responses') || '{}') || {}; } catch (e) { responses = {}; }
var currentId = null;
var editing = false;

function esc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtTime(ts) { if (!ts) return ''; var d = new Date(ts); return d.toLocaleString('zh-CN'); }
function save() { try { localStorage.setItem('ui-wt-responses', JSON.stringify(responses)); } catch (e) {} }
function stateOf(i) { var r = responses[i.id]; return r ? r.state : 'none'; }
function stateClass(i) { var s = stateOf(i); return s === 'fixed' ? ' done' : s === 'blocked' ? ' blocked' : ''; }
/** 自定义颜色：仅在未回应/待修复状态生效（已修复、无法修复保持状态色） */
function mkColor(i) { return i.color && !stateClass(i) ? i.color : null; }

/* 自定义色为白/浅色时白色序号会融入底色：按亮度自动切换序号文字为深色/白色 */
function numInk(hex) {
  var h = String(hex || '').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  var r = parseInt(h.slice(0, 2), 16) || 0;
  var g = parseInt(h.slice(2, 4), 16) || 0;
  var b = parseInt(h.slice(4, 6), 16) || 0;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 186 ? '#1f2937' : '#fff';
}
function allResponded() { return DATA.issues.length > 0 && DATA.issues.every(function (i) { return !!responses[i.id]; }); }
function findIssue(id) { for (var k = 0; k < DATA.issues.length; k++) { if (DATA.issues[k].id === id) return DATA.issues[k]; } return null; }

/** 设计稿/开发截图标注区全屏查看（兼容 webkit 前缀，按钮文案随状态切换）。
 *  全屏对象是整个画布组 .canvas-grid（data-solo 记录当前展示哪张卡片）：
 *  组内切换卡片只是改一个属性的无缝瞬切，退出全屏也只需退出一次 */
function toggleFs(cardId) {
  var grid = document.querySelector('.canvas-grid');
  var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (!fsEl) {
    if (!grid) return;
    grid.setAttribute('data-solo', cardId);
    var req = grid.requestFullscreen || grid.webkitRequestFullscreen;
    if (req) Promise.resolve(req.call(grid)).catch(function () {});
  } else {
    var exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) exit.call(document);
  }
}
/** 全屏内切换到另一张画布：只改 data-solo 属性（纯 DOM 变更，无缝瞬切，不经 Fullscreen API）。
 *  注意不能对兄弟卡片直接 requestFullscreen——旧卡片仍留在全屏栈里形成两层，
 *  之后「退出全屏」只退一层、退回旧卡片而非真正退出 */
function fsSwitch(btn) {
  var grid = document.querySelector('.canvas-grid');
  var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (!grid || fsEl !== grid) return;
  grid.setAttribute('data-solo', grid.getAttribute('data-solo') === 'card-md' ? 'card-ms' : 'card-md');
  syncFsBtn();
}
function syncFsBtn() {
  var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  var grid = document.querySelector('.canvas-grid');
  var inFs = !!(fsEl && grid && fsEl === grid);
  Array.prototype.forEach.call(document.querySelectorAll('.fs-btn'), function (btn) {
    btn.textContent = inFs ? T.exitFullscreen : T.fullscreen;
  });
  // 切换按钮：仅全屏时显示，文案指向非当前画布（设计稿全屏 → 查看开发截图，反之亦然）
  Array.prototype.forEach.call(document.querySelectorAll('.fs-switch-btn'), function (btn) {
    if (!inFs) { btn.hidden = true; return; }
    btn.hidden = false;
    btn.textContent = grid.getAttribute('data-solo') === 'card-md' ? T.switchToDev : T.switchToDesign;
  });
}
/** 全屏时把详情遮罩/抽屉挂进当前全屏元素，退出时移回 body：全屏内点标注直接弹出详情，无需退出 */
var detailMaskEl = document.getElementById('detail-mask');
var detailPanelEl = document.getElementById('detail-panel');
var attViewEl = document.getElementById('att-view');
function syncDetailHost() {
  syncFsBtn();
  var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  var host = fsEl || document.body;
  if (!host) return;
  // 全屏时详情面板切为居中弹窗形态
  if (detailPanelEl) detailPanelEl.classList.toggle('as-modal', !!fsEl);
  if (detailMaskEl && detailMaskEl.parentElement !== host) host.appendChild(detailMaskEl);
  if (detailPanelEl && detailPanelEl.parentElement !== host) host.appendChild(detailPanelEl);
  // 截图附件大图浮层：全屏时同样迁移到全屏元素内，否则被 Fullscreen API 裁剪掉
  if (attViewEl && attViewEl.parentElement !== host) host.appendChild(attViewEl);
}
document.addEventListener('fullscreenchange', syncDetailHost);
document.addEventListener('webkitfullscreenchange', syncDetailHost);

/** 标注 → 所属画布 key：手动标注与走查结果合流，按所属图落在上传图画布(md/ms)上 */
function canvasKey(i) {
  return 'm' + (i.targetImage === 'design' ? 'd' : 's');
}
var CANVASES = ['md', 'ms'];

/** 折叠区块（问题明细清单 / AI 报告分析）展开收起：默认收起，点标题切换 */
function toggleFold(id) {
  var body = document.getElementById(id + '-body');
  if (!body) return;
  var open = !body.hidden;
  body.hidden = open;
  var sec = document.getElementById(id);
  if (sec) sec.classList.toggle('open', !open);
}

// 边界避让（与画布编辑器规则一致）：标签超出画板右/左边界时水平翻转，顶/底越界时钳回画板可视区域内
function avoidOverflow(el, layer, shape) {
  var rect = layer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  var box = el.getBoundingClientRect();
  if (!box.width) return;
  var flipX = box.left - rect.left + box.width > rect.width - 4;
  if (el.classList) {
    if (flipX) el.classList.add('flip'); else el.classList.remove('flip');
  }
  // 文字标注与吸色胶囊同款聊天气泡尾巴：胶囊外移 5px 让尾巴尖端正好落在标注点上；贴右缘翻转到点位左侧时尾巴朝右
  var tailed = shape === 'picker' || shape === 'text';
  if (tailed) {
    el.style.transform = flipX ? 'translate(calc(-100% - 5px), -50%)' : 'translate(5px, -50%)';
  } else {
    el.style.transform = flipX ? 'translate(-100%, -50%)' : 'translate(0, -50%)';
  }
  box = el.getBoundingClientRect();
  if (box.top - rect.top < 0) {
    el.style.transform = tailed ? (flipX ? 'translate(calc(-100% - 5px), 0)' : 'translate(5px, 0)') : (flipX ? 'translate(-100%, 0)' : 'translate(0, 0)');
  } else if (box.bottom - rect.top > rect.height) {
    el.style.transform = tailed ? (flipX ? 'translate(calc(-100% - 5px), -100%)' : 'translate(5px, -100%)') : (flipX ? 'translate(-100%, -100%)' : 'translate(0, -100%)');
  }
}

function buildMarkers() {
  CANVASES.forEach(function (key) {
    var layer = document.getElementById('markers-' + key);
    if (!layer) return;
    layer.innerHTML = '';
    DATA.issues.forEach(function (i) {
      if (canvasKey(i) !== key) return;
      // 顶部统计卡片筛选联动：非当前状态的问题不在画布上图示（再点当前卡片还原全部）
      if (curFilter !== 'all' && stateOfIssue(i) !== curFilter) return;
      var shape = i.shape || 'rect';
      // 与工具内画布口径一致：无坐标的清单问题不上图（在明细清单中查看）
      if (!(shape === 'point' || shape === 'text' || shape === 'picker' || shape === 'measure' || i.width !== 0 || i.height !== 0)) return;
      var el = null;
      if (shape === 'rect') {
        el = document.createElement('div');
        el.className = 'mk mk-box sev-' + i.severity + stateClass(i);
        el.style.left = (i.x * 100) + '%';
        el.style.top = (i.y * 100) + '%';
        el.style.width = (i.width * 100) + '%';
        el.style.height = (i.height * 100) + '%';
        el.innerHTML = '<span class="mk-hit mk-hit-t"></span><span class="mk-hit mk-hit-b"></span><span class="mk-hit mk-hit-l"></span><span class="mk-hit mk-hit-r"></span><span class="mk-num">' + i.no + '</span>';
      } else if (shape === 'point') {
        el = document.createElement('div');
        el.className = 'mk mk-pin sev-' + i.severity + stateClass(i);
        el.style.left = (i.x * 100) + '%';
        el.style.top = (i.y * 100) + '%';
        el.innerHTML = '<span class="mk-num">' + i.no + '</span>';
      } else if (shape === 'text') {
        el = document.createElement('div');
        el.className = 'mk mk-label sev-' + i.severity + stateClass(i);
        el.style.left = (i.x * 100) + '%';
        el.style.top = (i.y * 100) + '%';
        el.innerHTML = '<i class="mk-label-tip"></i><span class="mk-num">' + i.no + '</span><span class="mk-text">' + esc(i.description) + '</span>';
      } else if (shape === 'picker') {
        el = document.createElement('div');
        el.className = 'mk mk-pick sev-' + i.severity + stateClass(i);
        el.style.left = (i.x * 100) + '%';
        el.style.top = (i.y * 100) + '%';
        // 色片取值统一逻辑（与产品标注报告一致：色片始终显示真实取样色）：取样色优先（AI 双取样/快速吸色），
        // 其次自定义色，再从描述提取色值兜底（旧版快速吸色只把色值写进了描述），最后才是兜底蓝
        var descHex = (function () { var m = /#[0-9a-fA-F]{3,8}\b/.exec(i.description || ''); return m ? m[0] : ''; })();
        var chipHex = i.sampleA || i.sampleB || i.color || descHex || '#3b82f6';
        // 与产品标注报告吸色胶囊文案统一：只展示纯色值（双取样时上下两行），不带「设计/开发」前缀
        var pickLine = i.sampleA && i.sampleB ? i.sampleA + '<br>' + i.sampleB : (i.sampleA || i.sampleB || i.color || esc(i.description));
        el.innerHTML = '<i class="mk-pick-tip"></i><span class="mk-num">' + i.no + '</span><span class="mk-pick-chip" style="background:' + chipHex + '"></span><span class="mk-pick-text">' + pickLine + '</span>';
      } else if (shape === 'measure') {
        // 测量序号徽章：放到尺寸数字的另一侧（垂直线数字在右→序号在左；水平线数字在上→序号在下），不挡起点的线
        var mv = Math.abs(i.width) < Math.abs(i.height);
        el = document.createElement('div');
        el.className = 'mk mk-measure ' + (mv ? 'mk-mv' : 'mk-mh') + ' sev-' + i.severity + stateClass(i);
        el.style.left = ((i.x + i.width / 2) * 100) + '%';
        el.style.top = ((i.y + i.height / 2) * 100) + '%';
        el.innerHTML = '<span class="mk-num">' + i.no + '</span>';
      } else if (shape === 'arrow') {
        // 箭头序号徽章：放 markers HTML 层（回应后数字+对号的自适应全角胶囊），SVG 只画线与箭头
        el = document.createElement('div');
        el.className = 'mk mk-pin sev-' + i.severity + stateClass(i);
        el.style.left = ((i.x + i.width / 2) * 100) + '%';
        el.style.top = ((i.y + i.height / 2) * 100) + '%';
        el.innerHTML = '<span class="mk-num">' + i.no + '</span>';
      }
      var cc = mkColor(i);
      if (el) {
        // 序号底色统一跟自定义色（含测量徽章）；浅色底时文字自动切深色保证可读；回应后由状态类变绿/红
        if (cc) {
          el.style.setProperty('--mk-c', cc);
          el.style.setProperty('--mk-t', numInk(cc));
        }
        // 事件委托：点击统一在 markers 层代理（data-id 向上冒泡命中最近 .mk），元素重建也不丢事件
        el.setAttribute('data-id', i.id);
        layer.appendChild(el);
        if (shape === 'text' || shape === 'picker') avoidOverflow(el, layer, shape);
      }
    });
    // 矩形内部仍穿透（.mk-box 为 pointer-events:none，仅边框命中带/徽章可命中），其余元素整体可点
    layer.onclick = function (ev) {
      var n = ev.target;
      while (n && n !== this && !(n.getAttribute && n.getAttribute('data-id'))) n = n.parentNode;
      if (n && n !== this) openDetail(n.getAttribute('data-id'));
    };
    drawArrows(key);
  });
}

function drawArrows(target) {
  var svg = document.getElementById('arrows-' + target);
  var canvas = document.getElementById('canvas-' + target);
  if (!svg || !canvas) return;
  svg.innerHTML = '';
  // 以图片实际盒（stage）为坐标基准：全屏时容器盒被 flex 拉伸/可滚动，用容器盒会导致标注整体错位
  var stage = document.getElementById('stage-' + target) || canvas;
  var rect = stage.getBoundingClientRect();
  if (!rect.width) return;
  svg.setAttribute('viewBox', '0 0 ' + rect.width + ' ' + rect.height);
  var ns = 'http://www.w3.org/2000/svg';
  DATA.issues.forEach(function (i) {
    if (canvasKey(i) !== target) return;
    // 顶部统计卡片筛选联动：非当前状态的问题不画 SVG 线体/测量线（与 HTML 标注层同步）
    if (curFilter !== 'all' && stateOfIssue(i) !== curFilter) return;
    var shape = i.shape || 'rect';
    var x1, y1, x2, y2, cls, cc, num, hit;
    if (shape === 'measure') {
      // 测量距离：主线 + 两端⊥短线 + 尺寸文案（数值可在详情中修改）
      x1 = i.x * rect.width; y1 = i.y * rect.height;
      x2 = (i.x + i.width) * rect.width; y2 = (i.y + i.height) * rect.height;
      cls = 'sev-' + i.severity + stateClass(i);
      var mline = document.createElementNS(ns, 'line');
      mline.setAttribute('x1', x1); mline.setAttribute('y1', y1);
      mline.setAttribute('x2', x2); mline.setAttribute('y2', y2);
      mline.setAttribute('class', 'rep-measure ' + cls);
      svg.appendChild(mline);
      // 两端⊥垂直短线（对齐工具内工程测量样式）：沿测量方向的单位法向量各偏移 6px
      var mdx = x2 - x1, mdy = y2 - y1;
      var mlen = Math.hypot(mdx, mdy) || 1;
      var mnx = -mdy / mlen, mny = mdx / mlen;
      var mticks = [];
      [[x1, y1], [x2, y2]].forEach(function (p) {
        var tick = document.createElementNS(ns, 'line');
        tick.setAttribute('x1', p[0] - mnx * 6); tick.setAttribute('y1', p[1] - mny * 6);
        tick.setAttribute('x2', p[0] + mnx * 6); tick.setAttribute('y2', p[1] + mny * 6);
        tick.setAttribute('class', 'rep-measure ' + cls);
        svg.appendChild(tick);
        mticks.push(tick);
      });
      var vertical = Math.abs(i.width) < Math.abs(i.height);
      var label = document.createElementNS(ns, 'text');
      label.setAttribute('x', (x1 + x2) / 2); label.setAttribute('y', (y1 + y2) / 2);
      label.setAttribute('dx', vertical ? 8 : 0);
      label.setAttribute('dy', vertical ? 0 : -9);
      label.setAttribute('text-anchor', vertical ? 'start' : 'middle');
      label.setAttribute('class', 'rep-measure-label ' + cls);
      label.textContent = i.measureValue || (Math.round(Math.hypot(i.width * rect.width, i.height * rect.height)) + 'px');
      label.setAttribute('data-id', i.id);
      svg.appendChild(label);
      hit = document.createElementNS(ns, 'line');
      hit.setAttribute('x1', x1); hit.setAttribute('y1', y1);
      hit.setAttribute('x2', x2); hit.setAttribute('y2', y2);
      hit.setAttribute('class', 'rep-measure-hit');
      hit.setAttribute('data-id', i.id);
      svg.appendChild(hit);
      // 自定义颜色时线/两端短线用自定义色（无法修复后仍保持自定义色）；已修复后去掉内联色，由状态类接管变绿；
      // 尺寸文字跟随标注色，浅色标注（如白色）时文字自动切深色（numInk），白描边晕圈保证可读
      cc = i.color || null;
      if (stateClass(i) === ' done') cc = null;
      if (cc) {
        mline.style.setProperty('--mk-c', cc);
        mticks.forEach(function (n) { n.style.setProperty('--mk-c', cc); n.style.setProperty('--mk-t', numInk(cc)); });
        // 测量文字落在白色晕圈上：浅色标注（如白色）文字切深色；深/中色保持标注色（避免白字融进白晕圈）
        if (numInk(cc) === '#334155') label.style.setProperty('--mk-t', '#334155');
      }
      return;
    }
    if (shape !== 'arrow') return;
    x1 = i.x * rect.width; y1 = i.y * rect.height;
    x2 = (i.x + i.width) * rect.width; y2 = (i.y + i.height) * rect.height;
    cls = 'sev-' + i.severity + stateClass(i);
    var line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', x1); line.setAttribute('y1', y1);
    line.setAttribute('x2', x2); line.setAttribute('y2', y2);
    line.setAttribute('class', 'rep-arrow ' + cls);
    svg.appendChild(line);
    var ang = Math.atan2(y2 - y1, x2 - x1);
    var headLen = 13;
    var poly = document.createElementNS(ns, 'polygon');
    poly.setAttribute('points',
      x2 + ',' + y2 + ' ' +
      (x2 - headLen * Math.cos(ang - 0.42)) + ',' + (y2 - headLen * Math.sin(ang - 0.42)) + ' ' +
      (x2 - headLen * Math.cos(ang + 0.42)) + ',' + (y2 - headLen * Math.sin(ang + 0.42)));
    poly.setAttribute('class', 'rep-arrow-head ' + cls);
    svg.appendChild(poly);
    var cc = mkColor(i);
    if (cc) {
      line.style.setProperty('--mk-c', cc);
      poly.style.setProperty('--mk-c', cc);
      // 序号徽章已移到 markers HTML 层（mk-pin），支持回应后数字+对号的自适应胶囊
    }
    var hit = document.createElementNS(ns, 'line');
    hit.setAttribute('x1', x1); hit.setAttribute('y1', y1);
    hit.setAttribute('x2', x2); hit.setAttribute('y2', y2);
    hit.setAttribute('class', 'rep-arrow-hit');
    hit.setAttribute('data-id', i.id);
    svg.appendChild(hit);
  });
  // 事件委托：SVG 内可命中的命中带/尺寸文字统一代理（线体已 pointer-events:none，不会误挡）
  svg.onclick = function (ev) {
    var n = ev.target;
    while (n && n !== this && !(n.getAttribute && n.getAttribute('data-id'))) n = n.parentNode;
    if (n && n !== this) openDetail(n.getAttribute('data-id'));
  };
}

/** 问题状态口径（与统计卡片数字一致）：回应已修复或工具内已标记 fixed → fixed；回应无法修复 → blocked；其余 → 待修复 */
function stateOfIssue(i) {
  // 统一以报告内回应（responses）为准：工具内已修复状态由预填循环写入 responses（可被研发改回应覆盖），
  // 此处不得再用 i.status === 'fixed' 兜底，否则研发改为「无法修复」后仍会被统计成已修复
  var s = stateOf(i);
  if (s === 'fixed') return 'fixed';
  if (s === 'blocked') return 'blocked';
  return 'pending';
}
// 顶部统计卡片筛选状态：all=全部；再点当前卡片还原全部
var curFilter = 'all';
function setFilter(f) {
  curFilter = curFilter === f ? 'all' : f;
  renderStats();
  buildMarkers(); // 图上标注（含 SVG 箭头/测量线）随筛选同步显示或隐藏
  renderTable();
}
/** 单张统计胶囊（紧凑行内式）：label 在左、数字在右，可点击筛选，当前筛选高亮 */
function statCard(f, n, cls, label) {
  return '<div class="stat pickable' + (curFilter === f ? ' active' : '') + '" data-filter="' + f + '" onclick="setFilter(\\'' + f + '\\')"><span class="lbl">' + label + '</span><span class="num ' + cls + '">' + n + '</span></div>';
}
function renderStats() {
  var total = DATA.issues.length, done = 0, blocked = 0, pend = 0;
  DATA.issues.forEach(function (i) {
    var st = stateOfIssue(i);
    if (st === 'fixed') done++;
    else if (st === 'blocked') blocked++;
    else pend++;
  });
  document.getElementById('stats').innerHTML =
    statCard('all', total, '', T.statTotal) +
    statCard('pending', pend, 'pend', T.statPending) +
    statCard('fixed', done, 'done', T.statFixed) +
    statCard('blocked', blocked, 'blocked', T.statBlocked);
  var btn = document.getElementById('btn-export-summary');
  if (btn) {
    btn.disabled = false;
    btn.title = allResponded() ? T.exportDevReport : T.btnExportUnresponded.replace('{n}', pend);
  }
}

/** 问题明细清单：列出全部问题（含无坐标未上图），行可点击打开详情 */
/** 明细表排序状态：default=导出默认顺序；no/sev=按序号/严重度（升: 严重→轻微），同列再点切换升降 */
var tblSort = { key: 'default', dir: 1 };

/** 表头排序切换：同列反转方向，换列重置为升序 */
function toggleSort(key) {
  if (tblSort.key === key) tblSort.dir = -tblSort.dir;
  else { tblSort.key = key; tblSort.dir = 1; }
  renderTable();
}

/** 可排序表头单元格：含 ▲/▼ 方向指示 */
function thSort(key, label, width) {
  var on = tblSort.key === key;
  var arrow = on ? '<span class="sort-arrow">' + (tblSort.dir === 1 ? '▲' : '▼') + '</span>' : '';
  return '<th class="th-sort' + (on ? ' active' : '') + '"' + (width ? ' style="' + width + '"' : '') + ' onclick="toggleSort(\\'' + key + '\\')">' + label + arrow + '</th>';
}

function renderTable() {
  var tb = document.getElementById('issue-table');
  if (!tb) return;
  var head = '<thead><tr>' + thSort('no', '#', 'width:44px') + '<th>' + T.colDescription + '</th>' + thSort('sev', T.colSeverity, 'width:86px') + '<th style="width:92px">' + T.colCategory + '</th><th style="width:86px">' + T.colSource + '</th><th style="width:96px">' + T.colTarget + '</th>' + thSort('resp', T.colResponse, 'width:122px') + '</tr></thead>';
  var shown = DATA.issues.filter(function (i) { return curFilter === 'all' || stateOfIssue(i) === curFilter; });
  // 排序：序号按数值；严重度按 major→minor→suggestion（升序=严重优先）；回应结果按 已修复→无法修复→未回应（升序=已处理优先），同级稳定按序号
  if (tblSort.key === 'no') {
    shown = shown.slice().sort(function (a, b) { return (a.no - b.no) * tblSort.dir; });
  } else if (tblSort.key === 'sev') {
    var sevOrder = { major: 0, minor: 1, suggestion: 2 };
    shown = shown.slice().sort(function (a, b) {
      var d = ((sevOrder[a.severity] !== undefined ? sevOrder[a.severity] : 3) - (sevOrder[b.severity] !== undefined ? sevOrder[b.severity] : 3)) * tblSort.dir;
      return d !== 0 ? d : a.no - b.no;
    });
  } else if (tblSort.key === 'resp') {
    var respOrder = function (i) {
      var r = responses[i.id];
      if (!r) return 2;
      return r.state === 'fixed' ? 0 : 1;
    };
    shown = shown.slice().sort(function (a, b) {
      var d = (respOrder(a) - respOrder(b)) * tblSort.dir;
      return d !== 0 ? d : a.no - b.no;
    });
  }
  var rows = shown.map(function (i) {
    var r = responses[i.id];
    var st = !r
      ? '<span class="tag st-wait">' + T.tagUnresponded + '</span>'
      : r.state === 'fixed'
        ? '<span class="tag st-fixed">' + T.tagFixed + '</span>'
        : '<span class="tag sev-major">' + T.tagBlocked + '</span>';
    return '<tr data-id="' + esc(i.id) + '"><td>' + i.no + '</td><td>' + esc(stripSkillTagsOf(i.description || '')) + '</td><td><span class="tag sev-' + i.severity + '">' + esc(i.severityLabel) + '</span></td><td style="white-space:nowrap">' + esc(i.categoryLabel) + '</td><td style="white-space:nowrap">' + esc(i.sourceLabel) + '</td><td style="white-space:nowrap">' + esc(i.targetLabel) + '</td><td>' + st + '</td></tr>';
  }).join('');
  // 当前筛选下无问题时给占位提示（避免空表体显得像渲染故障）
  if (!shown.length) rows = '<tr><td colspan="7" class="filter-empty">' + T.filterEmpty + '</td></tr>';
  tb.innerHTML = head + '<tbody>' + rows + '</tbody>';
  var trs = tb.querySelectorAll('tr[data-id]');
  for (var k = 0; k < trs.length; k++) {
    (function (tr) {
      tr.onclick = function () { openDetail(tr.getAttribute('data-id')); };
    })(trs[k]);
  }
}

// 命中技能解析（与工具内 skillTags.ts 口径一致）：提取【命中技能：xxx】标注
function skillTagsOf(desc) {
  var re = /【命中技能：([^】]+)】/g;
  var out = [], seen = {}, m;
  while ((m = re.exec(desc)) !== null) {
    var name = m[1].trim();
    if (name && !seen[name]) { seen[name] = 1; out.push(name); }
  }
  return out;
}
function stripSkillTagsOf(desc) {
  return (desc || '').replace(/【命中技能：[^】]+】/g, '').trim();
}
// 详情扩展信息：测量值 / 取样色值 / 标注尺寸 / 命中技能（与画布标注内容一致）
function extraInfo(i) {
  var rows = '';
  if (i.shape === 'measure' && i.measureValue) {
    rows += '<div class="dp-row"><span class="dp-key">' + T.detailMeasure + '</span><span class="dp-val">' + esc(i.measureValue) + '</span></div>';
  }
  if (i.shape === 'picker' && (i.sampleA || i.sampleB)) {
    var sw = '';
    if (i.sampleA) sw += '<span class="dp-swatch"><span class="dp-dot" style="background:' + esc(i.sampleA) + '"></span>' + esc(i.sampleA.toUpperCase()) + '</span>';
    if (i.sampleB) sw += '<span class="dp-swatch"><span class="dp-dot" style="background:' + esc(i.sampleB) + '"></span>' + esc(i.sampleB.toUpperCase()) + '</span>';
    rows += '<div class="dp-row"><span class="dp-key">' + T.detailColor + '</span><span class="dp-val">' + sw + '</span></div>';
  }
  var tags = skillTagsOf(i.description || '');
  if (tags.length) {
    var chips = '';
    for (var k = 0; k < tags.length; k++) chips += '<span class="dp-chip">' + esc(tags[k]) + '</span>';
    rows += '<div class="dp-row"><span class="dp-key">' + T.detailSkill + '</span><span class="dp-val">' + chips + '</span></div>';
  }
  // 截图附件：缩略图网格，点击查看大图（dataUrl 为压缩内嵌图，直接复用 src 避免双份 base64）；
  // 同时把原图列表同步到全局 attList，供大图浮层左右翻页
  var atts = i.attachments || [];
  if (atts.length) {
    attList = atts.map(function (a) { return a.dataUrl; });
    var grid = '';
    for (var ai = 0; ai < atts.length; ai++) {
      grid += '<img class="dp-att" src="' + atts[ai].dataUrl + '" alt="' + esc(atts[ai].fileName) + '" title="' + esc(atts[ai].fileName) + '" onclick="openAttach(this,' + ai + ')">';
    }
    rows += '<div class="dp-row"><span class="dp-key">' + T.detailAttachments + '</span><span class="dp-val"><span class="dp-att-grid">' + grid + '</span></span></div>';
  }
  return rows ? '<div class="dp-extra">' + rows + '</div>' : '';
}
function renderDetail() {
  var panel = document.getElementById('detail-panel');
  var i = findIssue(currentId);
  if (!i) { panel.innerHTML = ''; return; }
  var r = responses[i.id];
  var cc = mkColor(i);
  // 详情标题用完整标注类型名（吸色叫「颜色标注」、框选叫「框线标注」），与列表简称区分
  var SHAPE_DETAIL_LABELS = { point: '点位标注', arrow: '箭头标注', rect: '框线标注', region: '分析区域', text: '文字标注', measure: '测量标注', picker: '颜色标注' };
  // 序号徽章跟随标注色时，文字色按背景亮度自动切深/浅，浅色标注（如白色）不再白底白字融合
  var noStyle = cc ? ' style="background:' + esc(cc) + ';color:' + numInk(cc) + '"' : '';
  var html = '<div class="dp-head">' +
    '<span class="dp-no sev-' + i.severity + stateClass(i) + '"' + noStyle + '>' + i.no + '</span>' +
    '<div class="dp-head-main"><h3>' + esc(SHAPE_DETAIL_LABELS[i.shape] || i.shapeLabel || '') + '</h3>' +
    '<div class="dp-sub">' + esc(i.targetLabel) + '</div></div>' +
    '<button class="dp-close" onclick="closeDetail()">×</button></div>' +
    '<div class="dp-card"><div class="dp-card-label">' + T.detailInfoTitle + '</div>' +
    (i.description
      ? '<div class="dp-row"><span class="dp-key">' + T.detailContent + '</span><span class="dp-val dp-strong">' + esc(stripSkillTagsOf(i.description)) + '</span></div>'
      : '') +
    '<div class="dp-row"><span class="dp-key">' + T.detailSeverity + '</span><span class="dp-val"><span class="tag sev-' + i.severity + '">' + esc(i.severityLabel) + '</span></span></div>' +
    '<div class="dp-row"><span class="dp-key">' + T.detailCategory + '</span><span class="dp-val">' + esc(i.categoryLabel) + '</span></div>' +
    '<div class="dp-row"><span class="dp-key">' + T.detailSource + '</span><span class="dp-val">' + esc(i.sourceLabel) + '</span></div>' +
    extraInfo(i) + '</div>' +
    '<div class="dp-card"><div class="dp-card-label">' + T.detailRespondTitle + '</div>';
  if (!r) {
    // 处理状态统一收进回应操作卡片：未回应时顶部展示待修复状态行
    html += '<div class="dp-state pending">' + esc(i.statusLabel) + '</div>' +
      '<p class="dp-q">' + T.detailQuestion + '</p>' +
      '<div class="dp-actions">' +
      '<button class="btn btn-ghost-primary" onclick="respond(\\'fixed\\')">' + T.tagFixed + '</button>' +
      '<button class="btn btn-ghost-danger" onclick="toggleBlock(true)">' + T.tagBlocked + '</button></div>' +
      '<div id="block-form" class="block-form hidden">' +
      '<textarea id="block-reason" placeholder="' + T.blockPlaceholder + '"></textarea>' +
      '<button class="btn btn-primary" onclick="submitBlock()">' + T.submit + '</button></div>';
  } else if (editing) {
    // 修改回应：顶部保留当前回应状态，下方并列三个选项（未修复 / 已修复 / 无法修复）
    html += '<div class="dp-state ' + (r.state === 'fixed' ? 'done' : 'blocked') + '">' + (r.state === 'fixed' ? T.tagFixed : T.tagBlocked) +
      '<span class="dp-time">' + fmtTime(r.at) + '</span></div>' +
      '<div class="dp-actions">' +
      '<button class="btn btn-ghost" onclick="clearResponse()">' + T.tagUnfixed + '</button>' +
      '<button class="btn btn-ghost-primary" onclick="respond(\\'fixed\\')">' + T.tagFixed + '</button>' +
      '<button class="btn btn-ghost-danger" onclick="toggleBlock(true)">' + T.tagBlocked + '</button></div>' +
      '<div id="block-form" class="block-form hidden">' +
      '<textarea id="block-reason" placeholder="' + T.blockPlaceholder + '"></textarea>' +
      '<button class="btn btn-primary" onclick="submitBlock()">' + T.submit + '</button></div>';
  } else if (r.state === 'fixed') {
    html += '<div class="dp-state done">' + T.tagFixed +
      (r.preset === 'recheck' && !r.at ? '<span class="dp-time">' + T.presetRecheckPassed + '</span>' : r.preset === 'marked' && !r.at ? '<span class="dp-time">' + T.presetMarkedFixed + '</span>' : '<span class="dp-time">' + fmtTime(r.at) + '</span>') +
      '</div><button class="btn-text" onclick="editResponse()">' + T.changeResponse + '</button>';
  } else {
    html += '<div class="dp-state blocked">' + T.tagBlocked + '<span class="dp-time">' + fmtTime(r.at) + '</span></div>' +
      '<p class="dp-reason">' + esc(r.reason || T.noReason) + '</p>' +
      '<button class="btn-text" onclick="editResponse()">' + T.changeResponse + '</button>';
  }
  html += '</div>';
  panel.innerHTML = html;
}

function openDetail(id) {
  currentId = id;
  editing = false;
  renderDetail();
  document.getElementById('detail-mask').classList.add('show');
  document.getElementById('detail-panel').classList.add('show');
}
function closeDetail() {
  currentId = null;
  document.getElementById('detail-mask').classList.remove('show');
  document.getElementById('detail-panel').classList.remove('show');
}
// 截图附件大图浮层：缩略图点击放大 / 点击任意处关闭 / 滚轮缩放（0.2~8 倍）/ 多图 ←→ 翻页
var attScale = 1;
var attList = [];
var attIdx = 0;
function applyAttScale() {
  var img = document.getElementById('att-view-img');
  if (img) img.style.transform = 'scale(' + attScale + ')';
}
function showAtt() {
  var el = document.getElementById('att-view-img');
  el.src = attList[attIdx] || '';
  el.style.transform = 'none';
  var view = document.getElementById('att-view');
  view.classList.add('show');
  view.classList.toggle('has-multi', attList.length > 1);
  var c = document.getElementById('att-count');
  if (c) c.textContent = attList.length > 1 ? (attIdx + 1) + '/' + attList.length : '';
}
function openAttach(img, idx) {
  attScale = 1;
  attIdx = typeof idx === 'number' ? idx : 0;
  showAtt();
}
function stepAttach(dir) {
  if (attList.length < 2) return;
  attIdx = (attIdx + dir + attList.length) % attList.length;
  attScale = 1;
  showAtt();
}
function closeAttach() {
  attScale = 1;
  var img = document.getElementById('att-view-img');
  img.style.transform = 'none';
  img.src = '';
  document.getElementById('att-view').classList.remove('show');
}
// attViewEl 复用上方全屏迁移处已取的元素引用
if (attViewEl) {
  attViewEl.addEventListener('wheel', function (ev) {
    if (!this.classList.contains('show')) return;
    ev.preventDefault();
    attScale = Math.min(8, Math.max(0.2, attScale + (ev.deltaY < 0 ? 0.2 : -0.2)));
    applyAttScale();
  }, { passive: false });
}
// 大图浮层内 ←/→ 键翻页（仅浮层打开时生效）
document.addEventListener('keydown', function (ev) {
  if (!attViewEl || !attViewEl.classList.contains('show')) return;
  if (ev.key === 'ArrowLeft') stepAttach(-1);
  else if (ev.key === 'ArrowRight') stepAttach(1);
});
function respond(state) {
  if (!currentId) return;
  responses[currentId] = { state: state, reason: '', at: Date.now() };
  // 回应成功后直接关闭弹窗（列表/徽章已同步刷新）
  save(); renderAll(); closeDetail();
}
function toggleBlock(show) {
  var f = document.getElementById('block-form');
  if (f) f.classList.toggle('hidden', !show);
  if (show) { var t = document.getElementById('block-reason'); if (t) t.focus(); }
}
function submitBlock() {
  if (!currentId) return;
  var v = (document.getElementById('block-reason').value || '').trim();
  if (!v) { alert(T.alertReasonRequired); return; }
  responses[currentId] = { state: 'blocked', reason: v, at: Date.now() };
  save(); renderAll(); closeDetail();
}
function clearResponse() {
  if (!currentId) return;
  delete responses[currentId];
  editing = false;
  // 与已修复/无法修复一致：点击未回应后直接关闭弹窗（列表/徽章已同步刷新）
  save(); renderAll(); closeDetail();
}
function editResponse() {
  // 进入「修改回应」态：弹窗内并列展示 未修复 / 已修复 / 无法修复 三个选项
  editing = true;
  renderDetail();
}

function exportSummary() {
  // 未全部回应时弹出自定义提示弹窗，允许按当前进度继续导出
  var unresp = 0;
  DATA.issues.forEach(function (i) { if (!responses[i.id]) unresp++; });
  if (unresp > 0) {
    document.getElementById('export-confirm-text').textContent = T.confirmUnresponded.replace('{n}', unresp);
    document.getElementById('export-confirm').classList.remove('hidden');
    return;
  }
  doExportSummary();
}
function closeExportConfirm() {
  document.getElementById('export-confirm').classList.add('hidden');
}
/** 生成本组研发修改报告 HTML 文档（统计 + 回应明细表）；合并报告外壳经 iframe 调用 __devReport 收集各组的这份文档 */
function buildDevDocHtml() {
  var done = 0, blocked = 0, un = 0;
  DATA.issues.forEach(function (i) {
    var s = responses[i.id] && responses[i.id].state;
    if (s === 'fixed') done++; else if (s === 'blocked') blocked++; else un++;
  });
  var rows = DATA.issues.map(function (i) {
    var r = responses[i.id];
    var result = !r
      ? '<span class="tag st-wait">' + T.tagUnresponded + '</span>'
      : r.state === 'fixed'
        ? '<span class="tag st-fixed">' + T.tagDone + '</span>'
        : '<span class="tag sev-major">' + T.tagBlocked + '</span>' + (r.reason ? '<div class="dp-reason" style="margin-top:8px">' + esc(r.reason) + '</div>' : '');
    return '<tr><td>' + i.no + '</td><td>' + esc(stripSkillTagsOf(i.description || '')) + '</td><td><span class="tag sev-' + i.severity + '">' + esc(i.severityLabel) + '</span></td><td style="white-space:nowrap">' + esc(i.categoryLabel) + '</td><td style="white-space:nowrap">' + esc(i.sourceLabel) + '</td><td style="white-space:nowrap">' + esc(i.targetLabel) + '</td><td>' + result + '</td></tr>';
  }).join('');
  var html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>' + T.devReportHeading + ' - ' + esc(DATA.pageName) + '</title><style>' +
    ':root{--primary:#2563eb;--text:#1f2937;--text-2:#667085;--text-3:#98a2b3;--bg:#f5f6f8;--card-bg:#fff;--border:#e7eaf0;--radius:12px;--success:#16a34a;--danger:#dc2626;--fill:#f2f4f8;--fill-soft:#fafbfd;--surface-inset:#f9fafb;--success-soft:#e8f7ee;--success-text:#15803d;--danger-soft:#fde8e8;--warning-soft:#fef3c7;--warning-text:#b45309;--anno-suggestion:#667085;--anno-major:#dc2626;}' +
    'body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:var(--bg);color:var(--text);padding:32px;}' +
    '.wrap{max-width:1000px;margin:0 auto;}h1{font-size:22px;margin-bottom:8px;}' +
    '.meta{color:var(--text-2);font-size:13px;margin-bottom:20px;line-height:1.7;}' +
    '.meta a{color:var(--primary);text-decoration:none;word-break:break-all;}.meta a:hover{text-decoration:underline;}' +
    '.stats{display:flex;gap:16px;margin-bottom:24px;}' +
    '.stat{flex:1;background:var(--card-bg);border:1px solid var(--border);border-radius:var(--radius);padding:16px;text-align:center;}' +
    '.stat .num{font-size:26px;font-weight:700;}.stat .num.g{color:var(--success);}.stat .num.r{color:var(--danger);}' +
    '.stat .lbl{font-size:12px;color:var(--text-2);margin-top:4px;}' +
    'table{width:100%;border-collapse:collapse;background:var(--card-bg);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;}' +
    'th,td{padding:12px 16px;border-bottom:1px solid var(--border);font-size:13px;text-align:left;vertical-align:top;}' +
    'th{background:var(--surface-inset);color:var(--text-2);font-size:12px;}' +
    '.tag{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:500;}' +
    '.st-fixed{background:var(--success-soft);color:var(--success-text);}.st-wait{background:var(--fill);color:var(--text-2);}' +
    '.sev-major{background:var(--danger-soft);color:var(--anno-major);}.sev-minor{background:var(--warning-soft);color:var(--warning-text);}.sev-suggestion{background:var(--fill);color:var(--anno-suggestion);}' +
    '.dp-reason{font-size:12px;color:var(--text-2);background:var(--fill-soft);border:1px solid var(--border);border-radius:6px;padding:8px 12px;}' +
    'footer{margin-top:28px;color:var(--text-3);font-size:12px;text-align:center;}' +
    '</style></head><body><div class="wrap">' +
    '<h1>' + T.devReportHeading + '</h1>' +
    '<div class="meta"><strong>' + T.labelProject + '</strong>' + esc(DATA.projectName) + '　<strong>' + T.labelPage + '</strong>' + esc(DATA.pageName) + '　<strong>' + T.labelPlatform + '</strong>' + esc(DATA.platformLabel) + (DATA.figmaUrl ? '　<strong>' + T.labelDesign + '</strong><a href="' + esc(DATA.figmaUrl) + '" target="_blank">' + T.openInFigma + '</a>' : '') + '<br><strong>' + T.labelExportedAt + '</strong>' + new Date().toLocaleString('zh-CN') + '</div>' +
    '<div class="stats">' +
    '<div class="stat"><div class="num">' + DATA.issues.length + '</div><div class="lbl">' + T.statTotal + '</div></div>' +
    '<div class="stat"><div class="num g">' + done + '</div><div class="lbl">' + T.statDone + '</div></div>' +
    '<div class="stat"><div class="num r">' + blocked + '</div><div class="lbl">' + T.statBlocked + '</div></div>' +
    '<div class="stat"><div class="num">' + un + '</div><div class="lbl">' + T.tagUnresponded + '</div></div></div>' +
    '<table><thead><tr><th style="width:40px">#</th><th>' + T.colDescription + '</th><th style="width:86px">' + T.colSeverity + '</th><th style="width:92px">' + T.colCategory + '</th><th style="width:86px">' + T.colSource + '</th><th style="width:96px">' + T.colTarget + '</th><th style="width:132px">' + T.colResult + '</th></tr></thead><tbody>' +
    rows +
    '</tbody></table><footer>' + T.devReportFooter + '</footer></div></body></html>';
  return html;
}
/** 合并报告外壳统一导出入口：外壳经各 iframe 调用 __devReport 汇总为一份按组分节的研发修改报告 */
window.__devReport = function () {
  try { return buildDevDocHtml(); } catch (e) { return null; }
};
function doExportSummary() {
  closeExportConfirm();
  var blob = new Blob([buildDevDocHtml()], { type: 'text/html;charset=utf-8' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  var d = new Date();
  var ds = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  a.download = '研发修改报告_' + DATA.pageName + '_' + ds + '.html';
  document.body.appendChild(a);
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

function renderAll() { renderStats(); buildMarkers(); renderTable(); }

// 预填：工具内复验通过或已标记「已修复」的问题直接记为已修复（标注/表格/详情/研发版文档统一按该状态渲染）
DATA.issues.forEach(function (i) {
  if (!responses[i.id] && (i.fixStatus === 'passed' || i.status === 'fixed')) {
    responses[i.id] = { state: 'fixed', reason: '', at: null, preset: i.fixStatus === 'passed' ? 'recheck' : 'marked' };
  }
});

window.addEventListener('resize', function () { buildMarkers(); });
// 兜底：隐藏 Tab 内画布初次测得宽度为 0 时（如切回 Tab 后尺寸变化），重新绘制测量/箭头标注
if (typeof ResizeObserver !== 'undefined') {
  var __ro = new ResizeObserver(function (entries) {
    for (var k = 0; k < entries.length; k++) {
      if (entries[k].contentRect.width > 0) { buildMarkers(); return; }
    }
  });
  Array.prototype.forEach.call(document.querySelectorAll('[id^="canvas-"]'), function (cv) { __ro.observe(cv); });
}
window.addEventListener('load', function () {
  // 任意画布图片晚于脚本加载完成时，重算一次标注坐标
  Array.prototype.forEach.call(document.querySelectorAll('img[id^="img-"]'), function (img) {
    if (img && !img.complete) { img.addEventListener('load', function () { buildMarkers(); }); }
  });
  renderAll();
});
renderAll();
</script>
</body>
</html>`
  }

  const escapeHtml = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  /** 实际执行导出（dest 不传时用当前默认目标 exportDest） */
  const doExport = async (dest?: 'local' | 'server') => {
    setExporting(true)
    setResultMsg(null)
    try {
      const now = new Date()
      const stamp = `${now.toISOString().slice(0, 10)}_${now.toTimeString().slice(0, 8)}`
      let html: string
      let name: string
      let exportTotal: number
      // 导出范围 = 范围行勾选的对比组集合（默认全选）：逐组生成完整交互报告后合并为分组分页外壳；
      // 全选 = 全部对比组报告，部分勾选 = 自定义所选组报告；单组页面自动走原有单组逻辑
      const isMerged = groupList.length > 1
      if (isMerged) {
        const picked = groupList.filter((g) => pickedGroupIds.includes(g.id))
        if (picked.length === 0) {
          setExporting(false)
          setResultMsg({ type: 'error', text: t('page.exportCustomEmpty') })
          return
        }
        const groups: { name: string; html: string }[] = []
        exportTotal = 0
        for (const g of picked) {
          const gIssues = (issues ?? []).filter((i) => (i.groupId ?? groupList[0]?.id) === g.id)
          exportTotal += filterReportable(
            [...gIssues].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
            includeOptional
          ).length
          groups.push({ name: g.name, html: await generateReportHTML(undefined, { group: g, issues: gIssues }, true) })
        }
        html = buildMergedReportHtml({
          lang: i18n.language,
          labels: {
            title: t('merged.title', { name: page?.pageName ?? '' }),
            projectLabel: t('labelProject'),
            generatedAtLabel: t('labelGeneratedAt'),
            groupCountText: t('merged.groupCount', { n: groups.length }),
            backTopTip: t('merged.backTopTip'),
            // 使用说明 / 研发报告导出入口 / 品牌页脚只在合并外壳提供一次；各组报告内省略（embedded 模式）
            usageNote: t('exportedHtml.hintBar'),
            footerBrand: t('exportedHtml.footerGenerated'),
            exportDevReportLabel: t('exportedHtml.exportDevReport'),
            exportDevReportTip: t('exportedHtml.exportDevReportTip'),
            devReportHeading: t('exportedHtml.devReportHeading'),
            devReportFooter: t('exportedHtml.devReportFooter'),
            devReportEmpty: t('merged.devReportEmpty')
          },
          projectName: project?.name ?? '',
          groups
        })
        name = `走查报告_${project?.name ?? '项目'}_${picked.length < groupList.length ? t('merged.fileCustomGroups') : t('merged.fileAllGroups')}_${stamp}.html`
      } else {
        html = await generateReportHTML()
        name = `走查报告_${page?.pageName ?? '页面'}_${stamp}.html`
        exportTotal = filterReportable(groupIssues, includeOptional).length
      }
      // 上传到报告服务器：HTML 打包 zip（主进程处理），不落本地文件，历史记录保存回访链接
      if ((dest ?? exportDest) === 'server') {
        const res = await window.electronAPI.reportServerUpload({ html, fileName: name })
        if (res && res.ok) {
          await db.reportRecords
            .add({
              id: genId(),
              pageId: pageId!,
              projectId: projectId!,
              type: 'server',
              name,
              url: res.url,
              total: exportTotal,
              createdAt: Date.now()
            })
            .catch(() => undefined)
          setResultMsg({
            type: 'ok',
            text: res.url
              ? t('msg.uploadedToServerLink', { url: res.url })
              : t('msg.uploadedToServer', { name: name.replace(/\.html$/i, '.zip') })
          })
        } else {
          setResultMsg({ type: 'error', text: t('msg.uploadFailed', { msg: res?.message || t('msg.unknownError') }) })
        }
        return
      }
      const res = await window.electronAPI.exportReport(html, name)
      if (res && res.ok && res.path) {
        // 写入导出历史（失败不阻塞导出本身）
        await db.reportRecords
          .add({
            id: genId(),
            pageId: pageId!,
            projectId: projectId!,
            type: 'html',
            name,
            filePath: res.path ?? undefined,
            total: exportTotal,
            createdAt: Date.now()
          })
          .catch(() => undefined)
        // 导出成功后按「AI 任务默认浏览器」设置自动打开（内置浏览器弹窗 / 系统浏览器），打开失败时附加原因
        const openRes =
          browserMode === 'system'
            ? await window.electronAPI.openReportSystem(res.path)
            : await window.electronAPI.openReportBuiltin(res.path)
        setResultMsg({
          type: res.fallback || !openRes.ok ? 'warn' : 'ok',
          text: res.fallback
            ? t('msg.exportedWithMsg', { msg: res.message })
            : !openRes.ok
              ? `${t('msg.exportedToPath', { path: res.path })}（${openRes.message}）`
              : t('msg.exportedToPath', { path: res.path })
        })
      } else if (res && res.canceled) {
        return // 用户取消了保存对话框
      } else {
        setResultMsg({ type: 'error', text: t('msg.exportFailed', { msg: res?.message || t('msg.unknownError') }) })
      }
    } catch (err) {
      setResultMsg({ type: 'error', text: t('msg.exportFailed', { msg: err instanceof Error ? err.message : String(err) }) })
    } finally {
      setExporting(false)
    }
  }

  /** 压缩为 JPEG（最长边 2200px），避免原图过大导致飞书素材上传失败 */
  const toUploadImage = (dataUrl: string): Promise<string> =>
    new Promise((resolve) => {
      try {
        const img = new Image()
        img.onload = () => {
          try {
            const MAX = 2200
            const scale = Math.min(1, MAX / Math.max(img.width, img.height))
            const w = Math.max(1, Math.round(img.width * scale))
            const h = Math.max(1, Math.round(img.height * scale))
            const canvas = document.createElement('canvas')
            canvas.width = w
            canvas.height = h
            const ctx = canvas.getContext('2d')
            if (!ctx) return resolve(dataUrl)
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, w, h)
            ctx.drawImage(img, 0, 0, w, h)
            resolve(canvas.toDataURL('image/jpeg', 0.88))
          } catch {
            resolve(dataUrl)
          }
        }
        img.onerror = () => resolve(dataUrl)
        img.src = dataUrl
      } catch {
        resolve(dataUrl)
      }
    })

  /** 截图附件压缩为 JPEG（最长边 1600px、q0.8），控制报告 HTML 体积；失败回退原图 */
  const toReportAttachImage = (dataUrl: string): Promise<string> =>
    new Promise((resolve) => {
      try {
        const img = new Image()
        img.onload = () => {
          try {
            const MAX = 1600
            const scale = Math.min(1, MAX / Math.max(img.width, img.height))
            const w = Math.max(1, Math.round(img.width * scale))
            const h = Math.max(1, Math.round(img.height * scale))
            const canvas = document.createElement('canvas')
            canvas.width = w
            canvas.height = h
            const ctx = canvas.getContext('2d')
            if (!ctx) return resolve(dataUrl)
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, w, h)
            ctx.drawImage(img, 0, 0, w, h)
            resolve(canvas.toDataURL('image/jpeg', 0.8))
          } catch {
            resolve(dataUrl)
          }
        }
        img.onerror = () => resolve(dataUrl)
        img.src = dataUrl
      } catch {
        resolve(dataUrl)
      }
    })

  /** HTML 报告文本转 base64 dataUrl（TextEncoder 保证中文不乱码） */
  const htmlToDataUrl = (html: string): string => {
    const bytes = new TextEncoder().encode(html)
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return 'data:text/html;base64,' + btoa(bin)
  }

  /** 组附件版 HTML：读取该组图片压缩后重新生成报告，控制禅道附件 / 合并报告体积（支持传入任意对比组） */
  const buildAttachHtmlForGroup = async (g: CompareGroup): Promise<string> => {
    const [designImg, shotImg] = await Promise.all([
      g.designImagePath ? window.electronAPI.readImage(g.designImagePath) : null,
      g.screenshotPath ? window.electronAPI.readImage(g.screenshotPath) : null
    ])
    const rawImages: { name: string; dataUrl: string }[] = []
    if (designImg) rawImages.push({ name: t('design'), dataUrl: designImg })
    if (shotImg) rawImages.push({ name: t('devScreenshot'), dataUrl: shotImg })
    const images = await Promise.all(
      rawImages.map(async (img) => ({ name: img.name, dataUrl: await toUploadImage(img.dataUrl) }))
    )
    const compressed = (name: string, raw: string | null) =>
      images.find((i) => i.name === name)?.dataUrl ?? (raw ? '' : null)
    const gIssues = (issues ?? []).filter((i) => (i.groupId ?? groupList[0]?.id) === g.id)
    return generateReportHTML(
      {
        design: compressed(t('design'), designImg),
        shot: compressed(t('devScreenshot'), shotImg)
      },
      { group: g, issues: gIssues },
      // 嵌入合并外壳：标题/使用说明/研发报告入口由外壳统一提供
      true
    )
  }

  /** 组装文档导出 payload（飞书 / 腾讯共用，内容口径与 HTML 报告一致：排除未审核候选） */
  const buildDocPayload = async () => {
    if (!page) throw new Error(t('msg.pageDataNotLoaded'))
    // 与 HTML 报告口径一致（当前组）：组内上传图压缩
    const [designImg, shotImg] = await Promise.all([
      activeGroup?.designImagePath ? window.electronAPI.readImage(activeGroup.designImagePath) : null,
      activeGroup?.screenshotPath ? window.electronAPI.readImage(activeGroup.screenshotPath) : null
    ])
    const sorted = [...groupIssues].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    )
    const reportable = filterReportable(sorted, includeOptional)
    const doneCount = reportable.filter((i) => i.status === 'fixed').length
    // 与画布编号口径一致：全量标注按创建顺序统一编号
    const noMap = new Map<string, number>()
    sorted.forEach((it, idx) => {
      noMap.set(it.id, idx + 1)
    })
    const rawImages: { name: string; dataUrl: string }[] = []
    if (designImg) rawImages.push({ name: t('design'), dataUrl: designImg })
    if (shotImg) rawImages.push({ name: t('devScreenshot'), dataUrl: shotImg })
    const images = await Promise.all(
      rawImages.map(async (img) => ({ name: img.name, dataUrl: await toUploadImage(img.dataUrl) }))
    )
    // 附件版 HTML 用压缩图重新生成，避免内嵌原图导致附件超过上传上限
    const attachHtml = await buildAttachHtmlForGroup(activeGroup!)
    const payload = {
      title: t('exportedHtml.title', { name: page.pageName }),
      metaLines: [
        `${t('labelProject')}${project?.name ?? ''}　${t('labelPage')}${page.pageName}　${t('labelPlatform')}${PLATFORM_LABELS[page.platform]}`,
        ...(page.figmaUrl ? [`${t('labelDesign')}${page.figmaUrl}`] : []),
        `${t('labelGeneratedAt')}${new Date().toLocaleString('zh-CN')}`
      ],
      stats: [
        { label: t('exportedHtml.statTotal'), value: String(reportable.length) },
        { label: t('exportedHtml.statFixed'), value: String(doneCount) },
        { label: t('exportedHtml.statPendingProcess'), value: String(reportable.length - doneCount) }
      ],
      issues: reportable.map((i, idx) => ({
        no: noMap.get(i.id) ?? idx + 1,
        title: i.description,
        severityLabel: SEVERITY_LABELS[i.severity],
        categoryLabel: CATEGORY_LABELS[i.category],
        sourceLabel: sourceLabelOf(i),
        targetLabel: i.targetImage === 'design' ? t('design') : t('devScreenshot'),
        statusLabel: ISSUE_STATUS_LABELS[i.status],
        suggestion: i.aiSuggestion
      })),
      images,
      htmlReport: {
        name: `UI 走查报告 - ${page.pageName}.html`,
        dataUrl: htmlToDataUrl(attachHtml)
      }
    }
    return { payload, reportable }
  }

  /** 一键创建飞书文档（内容口径与 HTML 报告一致：排除未审核候选） */
  const doFeishu = async () => {
    if (!page) return
    setFeishuLoading(true)
    setResultMsg(null)
    try {
      const { payload, reportable } = await buildDocPayload()
      const res = await window.electronAPI.feishuCreateReport(payload)
      // 主进程捕获错误后返回 {ok:false, message}，必须按 ok 分流而非无条件提示成功；
      // ok 时 message 可能携带降级/失败 warning（如附件上传失败、多维表降级），需完整透出
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.createFailed', { name: t('docTarget.feishu.name'), msg: res.message }) })
        return
      }
      // 写入导出历史（失败不阻塞主流程）
      await db.reportRecords
        .add({
          id: genId(),
          pageId: page.id,
          projectId: projectId!,
          type: 'feishu',
          name: t('exportedHtml.title', { name: page.pageName }),
          url: res.url,
          total: reportable.length,
          createdAt: Date.now()
        })
        .catch(() => undefined)
      const msg = res.message ?? ''
      setResultMsg({
        type: msg && msg !== '文档创建成功' ? 'warn' : 'ok',
        text: msg || t('msg.feishuCreatedAutoOpen')
      })
    } catch (err) {
      setResultMsg({
        type: 'error',
        text: t('msg.createFailed', { name: t('docTarget.feishu.name'), msg: err instanceof Error ? err.message : String(err) })
      })
    } finally {
      setFeishuLoading(false)
    }
  }

  /** 一键创建腾讯文档（报告内容生成 docx 后导入为在线文档，内容口径与飞书文档一致） */
  const doTencent = async () => {
    if (!page) return
    setFeishuLoading(true)
    setResultMsg(null)
    try {
      const { payload, reportable } = await buildDocPayload()
      const res = await window.electronAPI.tencentCreateReport(payload)
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.createFailed', { name: t('docTarget.tencent.name'), msg: res.message }) })
        return
      }
      // 写入导出历史（失败不阻塞主流程）
      await db.reportRecords
        .add({
          id: genId(),
          pageId: page.id,
          projectId: projectId!,
          type: 'tencent',
          name: payload.title,
          url: res.url,
          total: reportable.length,
          createdAt: Date.now()
        })
        .catch(() => undefined)
      const msg = res.message ?? ''
      setResultMsg({
        type: msg.includes('超时') || msg.includes('失败') ? 'warn' : 'ok',
        text: msg || t('msg.tencentCreatedAutoOpen')
      })
    } catch (err) {
      setResultMsg({
        type: 'error',
        text: t('msg.createFailed', {
          name: t('docTarget.tencent.name'),
          msg: err instanceof Error ? err.message : String(err)
        })
      })
    } finally {
      setFeishuLoading(false)
    }
  }

  /** 展开禅道面板时拉取产品 / 指派人 / 执行选项（失败用结果条提示，不阻塞面板） */
  const loadZentaoOptions = async () => {
    setZtOptionsLoading(true)
    try {
      const res = await window.electronAPI.zentaoGetOptions()
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.zentaoOptionsFailed', { msg: res.message }) })
        return
      }
      setZtProducts(res.products ?? [])
      setZtUsers(res.users ?? [])
      setZtExecutions(res.executions ?? [])
    } finally {
      setZtOptionsLoading(false)
    }
  }

  /** 推送禅道按钮：面板已展开则收起；存在未审核 AI 候选时先走确认弹窗 */
  const handlePushZentao = () => {
    if (showZentaoPanel) {
      setShowZentaoPanel(false)
      return
    }
    if (unreviewed > 0) {
      setPendingAction('zentao')
      setShowUnreviewed(true)
      return
    }
    setShowZentaoPanel(true)
    if (!ztProducts.length) void loadZentaoOptions()
  }

  /** 推送禅道：1 报告 = 1 Bug 挂产品下（重复推送每次新建）；附件 = 自包含 HTML 报告 + 问题截图（严重度优先，上限 10 张） */
  const doZentao = async () => {
    if (!page) return
    if (!ztProductId) {
      setResultMsg({ type: 'warn', text: t('msg.zentaoProductRequired') })
      return
    }
    if (!ztAssignee) {
      setResultMsg({ type: 'warn', text: t('msg.zentaoAssigneeRequired') })
      return
    }
    setZentaoLoading(true)
    setResultMsg(null)
    try {
      // 推送范围 = 全部组：逐组收集可收录问题合并为一份 Bug（跨组取最严重档、明细表加所属组列、附件为合并报告）；当前组走原有逻辑
      const scopeAll = ztScope === 'all' && groupList.length > 1
      const groupCtx = scopeAll
        ? groupList.map((g) => ({
            group: g,
            issues: filterReportable(
              (issues ?? [])
                .filter((i) => (i.groupId ?? groupList[0]?.id) === g.id)
                .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
              includeOptional
            )
          }))
        : []
      const { payload, reportable } = await buildDocPayload()
      const allIssues = scopeAll ? groupCtx.flatMap((g) => g.issues) : reportable
      const severity = calcZentaoSeverity(allIssues)
      const major = allIssues.filter((i) => i.severity === 'major').length
      const minor = allIssues.filter((i) => i.severity === 'minor').length
      const suggestion = allIssues.filter((i) => i.severity === 'suggestion').length
      const optional = allIssues.filter((i) => i.level === 'optional').length
      // steps 纯文本降级版（API 创建用）；stepsHtml 富文本版（网页编辑会话写入：逐行 <p> 保证换行 + 问题明细清单表格）
      const steps = scopeAll
        ? [
            t('zentao.stepsBodyAll', {
              project: project?.name ?? '',
              date: new Date().toLocaleDateString(),
              groups: groupCtx.length,
              total: allIssues.length,
              major,
              minor,
              suggestion,
              optional
            }),
            ...groupCtx.map((g, gi) => {
              const gm = g.issues.filter((i) => i.severity === 'major').length
              const gn = g.issues.filter((i) => i.severity === 'minor').length
              const gs = g.issues.filter((i) => i.severity === 'suggestion').length
              const go = g.issues.filter((i) => i.level === 'optional').length
              return t('zentao.stepsBodyGroup', {
                no: gi + 1,
                name: g.group.name,
                total: g.issues.length,
                major: gm,
                minor: gn,
                suggestion: gs,
                optional: go
              })
            })
          ].join('\n')
        : t('zentao.stepsBody', {
            page: page.pageName,
            date: new Date().toLocaleDateString(),
            total: reportable.length,
            major,
            minor,
            suggestion,
            optional
          })
      const esc = (s: string): string =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      const cell = 'border:1px solid #d8dce6;padding:5px 10px;font-size:13px;'
      // 编号/严重度/分类/来源列（表头与单元格）不换行，仅问题描述列可换行
      const cellNowrap = `${cell}white-space:nowrap;`
      const stepsHtml = [
        ...steps.split('\n').map((line) => `<p>${esc(line)}</p>`),
        `<p><strong>${esc(t('zentao.issueTableTitle'))}</strong></p>`,
        `<table style="border-collapse:collapse;width:100%"><thead><tr>` +
          `<th style="${cellNowrap}background:#f5f7fa;text-align:left">${esc(t('zentao.colNo'))}</th>` +
          `<th style="${cellNowrap}background:#f5f7fa;text-align:left">${esc(t('exportedHtml.colSeverity'))}</th>` +
          `<th style="${cell}background:#f5f7fa;text-align:left">${esc(t('exportedHtml.colDescription'))}</th>` +
          `<th style="${cellNowrap}background:#f5f7fa;text-align:left">${esc(t('exportedHtml.colCategory'))}</th>` +
          `<th style="${cellNowrap}background:#f5f7fa;text-align:left">${esc(t('exportedHtml.colSource'))}</th>` +
          (scopeAll
            ? `<th style="${cellNowrap}background:#f5f7fa;text-align:left">${esc(t('zentao.colGroup'))}</th>`
            : '') +
          `</tr></thead><tbody>` +
          (scopeAll
            ? groupCtx
                .flatMap((g) => g.issues.map((i) => ({ i, group: g.group.name })))
                .map(
                  (r, idx) =>
                    `<tr><td style="${cellNowrap}">${idx + 1}</td><td style="${cellNowrap}">${esc(SEVERITY_LABELS[r.i.severity])}</td><td style="${cell}">${esc(r.i.description)}</td><td style="${cellNowrap}">${esc(CATEGORY_LABELS[r.i.category])}</td><td style="${cellNowrap}">${esc(sourceLabelOf(r.i))}</td><td style="${cellNowrap}">${esc(r.group)}</td></tr>`
                )
                .join('')
            : [...payload.issues]
                .sort((a, b) => a.no - b.no)
                .map(
                  (i) =>
                    `<tr><td style="${cellNowrap}">${i.no}</td><td style="${cellNowrap}">${esc(i.severityLabel)}</td><td style="${cell}">${esc(i.title)}</td><td style="${cellNowrap}">${esc(i.categoryLabel)}</td><td style="${cellNowrap}">${esc(i.sourceLabel)}</td></tr>`
                )
                .join('')) +
          `</tbody></table>`
      ].join('')
      // 问题截图：严重度优先（major > minor > suggestion，同级按录入顺序），上限 10 张，压缩口径与报告附件一致
      const SEV_RANK: Record<Issue['severity'], number> = { major: 3, minor: 2, suggestion: 1 }
      const bySev = [...allIssues].sort((a, b) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0))
      const shots: { name: string; dataUrl: string }[] = []
      for (const it of bySev) {
        for (const a of it.attachments ?? []) {
          if (shots.length >= 10) break
          const raw = await window.electronAPI.readImage(a.relPath)
          if (!raw) continue
          const compressed = await toReportAttachImage(raw)
          shots.push({ name: `issue-${shots.length + 1}-${a.fileName}`, dataUrl: compressed })
        }
        if (shots.length >= 10) break
      }
      // 附件报告：全部组时逐组生成压缩版报告并合并（分组分页外壳），当前组沿用单组附件
      let bugTitle = payload.title
      let attachName = payload.htmlReport.name
      let attachDataUrl = payload.htmlReport.dataUrl
      if (scopeAll) {
        bugTitle = t('exportedHtml.titleAll', { name: project?.name ?? '' })
        attachName = `${bugTitle}.html`
        const groupsHtml: { name: string; html: string }[] = []
        for (const g of groupCtx) {
          groupsHtml.push({ name: g.group.name, html: await buildAttachHtmlForGroup(g.group) })
        }
        attachDataUrl = htmlToDataUrl(
          buildMergedReportHtml({
            lang: i18n.language,
            labels: {
              title: t('merged.title', { name: page?.pageName ?? '' }),
              projectLabel: t('labelProject'),
              generatedAtLabel: t('labelGeneratedAt'),
              groupCountText: t('merged.groupCount', { n: groupsHtml.length }),
              backTopTip: t('merged.backTopTip'),
              // 使用说明 / 研发报告导出入口 / 品牌页脚只在合并外壳提供一次；各组报告内省略（embedded 模式）
              usageNote: t('exportedHtml.hintBar'),
              footerBrand: t('exportedHtml.footerGenerated'),
              exportDevReportLabel: t('exportedHtml.exportDevReport'),
              exportDevReportTip: t('exportedHtml.exportDevReportTip'),
              devReportHeading: t('exportedHtml.devReportHeading'),
              devReportFooter: t('exportedHtml.devReportFooter'),
              devReportEmpty: t('merged.devReportEmpty')
            },
            projectName: project?.name ?? '',
            groups: groupsHtml
          })
        )
      }
      const res = await window.electronAPI.zentaoPushBug({
        productId: ztProductId,
        title: bugTitle,
        severity,
        pri: severity,
        type: 'standard',
        module: ztModule || '0',
        openedBuild: 'trunk',
        execution: ztExecution || undefined,
        story: ztStory || '0',
        assignee: ztAssignee,
        steps,
        stepsHtml,
        reportLinkLabel: t('zentao.reportLink'),
        files: [{ name: attachName, dataUrl: attachDataUrl }, ...shots]
      })
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.createFailed', { name: t('type.zentao'), msg: res.message }) })
        return
      }
      // 记住上次推送选择（产品 / 指派人），下次自动回显；保留凭据字段
      const cfg = await window.electronAPI.getConfig()
      const zt = (cfg.zentao ?? {}) as Record<string, string | undefined>
      await window.electronAPI.setConfig('zentao', { ...zt, lastProductId: ztProductId, lastAssignee: ztAssignee })
      // 写入导出历史（失败不阻塞主流程），点击可打开 Bug 详情页
      await db.reportRecords
        .add({
          id: genId(),
          pageId: page.id,
          projectId: projectId!,
          type: 'zentao',
          name: bugTitle,
          url: res.url,
          serverUrl: res.serverUrl,
          total: allIssues.length,
          createdAt: Date.now()
        })
        .catch(() => undefined)
      // message 形如 "ok" 或 "ok|附注"（附注 = 富文本重现步骤 / 部分附件写入失败的降级说明）
      const note = res.message.startsWith('ok|') ? res.message.slice(3) : ''
      setResultMsg({
        type: 'ok',
        text: note
          ? t('msg.zentaoPushedWithNote', { id: res.id ?? '', note })
          : t('msg.zentaoPushed', { id: res.id ?? '' })
      })
      setShowZentaoPanel(false)
    } catch (err) {
      setResultMsg({
        type: 'error',
        text: t('msg.createFailed', { name: t('type.zentao'), msg: err instanceof Error ? err.message : String(err) })
      })
    } finally {
      setZentaoLoading(false)
    }
  }

  /** 未审核 AI 候选数量 */
  const unreviewed = issues?.filter((i) => i.isAISuggested && !i.aiConfirmed).length ?? 0

  const handleExport = async (dest?: 'local' | 'server') => {
    if (unreviewed > 0) {
      setPendingAction('export')
      setShowUnreviewed(true)
      return
    }
    await doExport(dest)
  }

  /** 一体式下拉选择导出目标：记忆选择并立即按所选目标导出 */
  const chooseDest = async (d: 'local' | 'server') => {
    setDestMenuOpen(false)
    setExportDest(d)
    void window.electronAPI.setConfig('reportExportDest', d)
    await handleExport(d)
  }

  /** 生成文档：按所选目标分流（飞书 / 腾讯写入完整内容；金山创建在线文档后自动打开）。
      可传平台 key：来自按钮右侧箭头菜单，记忆选择并立即按所选平台生成（与导出 HTML 同交互） */
  const handleCreateDoc = async (keyArg?: DocTargetKey) => {
    const target = keyArg ? docTargets.find((d) => d.key === keyArg) : activeTarget
    if (!target) return
    if (keyArg) setDocTarget(keyArg)
    if (target.key === 'feishu') {
      if (!feishuReady) {
        setResultMsg({ type: 'warn', text: t('msg.feishuConfigNeeded') })
        return
      }
      if (unreviewed > 0) {
        setPendingAction('feishu')
        setShowUnreviewed(true)
        return
      }
      await doFeishu()
      return
    }
    // 腾讯：报告内容生成 docx 后导入，内容与飞书文档一致，同样拦截未审核候选
    if (target.key === 'tencent') {
      if (unreviewed > 0) {
        setPendingAction('tencent')
        setShowUnreviewed(true)
        return
      }
      await doTencent()
      return
    }
    // 金山：创建在线文档（标题为报告名），按 ok 分流
    if (!page) return
    setFeishuLoading(true)
    setResultMsg(null)
    try {
      const title = t('exportedHtml.title', { name: page.pageName })
      const reportable = filterReportable(issues ?? [], includeOptional).length
      const res = await window.electronAPI.kingsoftCreateReport({ title })
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.createFailed', { name: target.name, msg: res.message }) })
        return
      }
      // 写入导出历史（失败不阻塞主流程）
      await db.reportRecords
        .add({
          id: genId(),
          pageId: page.id,
          projectId: projectId!,
          type: target.key,
          name: title,
          url: res.url,
          total: reportable,
          createdAt: Date.now()
        })
        .catch(() => undefined)
      setResultMsg({ type: 'ok', text: res.message || t('msg.docCreatedAutoOpen', { name: target.name }) })
    } catch (err) {
      setResultMsg({
        type: 'error',
        text: t('msg.createFailed', {
          name: target.name,
          msg: err instanceof Error ? err.message : String(err)
        })
      })
    } finally {
      setFeishuLoading(false)
    }
  }

  const total = issues?.length ?? 0
  const pending = issues?.filter((i) => i.status === 'pending').length ?? 0
  /** 备选参考问题（P3）：总数与已勾选数（导出开关行展示用；无备选项时不显示开关） */
  const optionalCount = issues?.filter((i) => i.level === 'optional').length ?? 0
  const optionalCheckedCount = issues?.filter((i) => i.level === 'optional' && i.optionalChecked).length ?? 0

  /** 当前页面已导出的报告历史记录（按导出时间倒序：最新在最上面；排除已软删进回收站的记录） */
  const reportHistory = useLiveQuery(
    () =>
      db.reportRecords
        .where('pageId')
        .equals(pageId!)
        .filter((r) => !r.deletedAt)
        // Dexie 的 sortBy 不解析 ':desc' 后缀（会按字面量属性查找导致排序静默失效），
        // 用 reverse() 翻转游标方向后再按 createdAt 升序排，得到真正的倒序（最新在最上面）
        .reverse()
        .sortBy('createdAt'),
    [pageId]
  )
  /** 当前项目 / 页面名称（用于显示） */
  const projectName = project?.name
  const pageName = page?.pageName

  const typeLabel: Record<string, string> = {
    html: t('type.html'),
    server: t('type.server'),
    feishu: t('type.feishu'),
    tencent: t('type.tencent'),
    kingsoft: t('type.kingsoft'),
    // 禅道记录单独显示「禅道 Bug」；研发修改报告归入「在线报告」大类展示（删除、文案等内部逻辑仍按原 type 区分）
    zentao: t('type.zentao'),
    dev: t('type.server')
  }

  /** 类型标签配色：本地=灰、在线=绿、禅道=红、飞书=蓝、腾讯=青、金山=橙（见 global.css .badge-*） */
  const typeBadgeClass: Record<string, string> = {
    html: 'badge-local',
    server: 'badge-online',
    zentao: 'badge-zentao',
    dev: 'badge-online',
    feishu: 'badge-feishu',
    tencent: 'badge-tencent',
    kingsoft: 'badge-kingsoft'
  }

  /** 删除报告历史记录：禅道记录 = 同步删除禅道服务器上的 Bug 并物理删除本地记录（不进回收站）；
   *  其余类型软删进回收站（保留期内可还原；HTML 文件保留在磁盘，彻底删除/过期清理时才移入废纸篓） */
  const handleDeleteReport = async (record: ReportRecord) => {
    if (record.type === 'zentao') {
      // 从 url 提取 Bug ID（pushBug 返回 bug-view-{id}.html；老记录解析不出时仅删本地记录）
      const bugId = record.url?.match(/bug-view-(\d+)\.html/)?.[1]
      if (!bugId) {
        if (!(await confirmDialog({ message: t('page.confirmDeleteRecord'), tone: 'danger' }))) return
        await db.reportRecords.delete(record.id)
        return
      }
      if (
        !(await confirmDialog({
          message: record.serverUrl ? t('page.confirmDeleteZentaoServerRecord', { id: bugId }) : t('page.confirmDeleteZentaoRecord', { id: bugId }),
          tone: 'danger'
        }))
      ) {
        return
      }
      // 推送时上传过报告服务器：先删服务器上的在线报告（失败仅提示，不阻塞禅道侧删除，保证可重试）
      if (record.serverUrl) {
        const srv = await window.electronAPI.reportServerDelete(record.serverUrl)
        if (!srv.ok) {
          setResultMsg({ type: 'error', text: t('msg.serverDeleteFailed', { msg: srv.message }) })
        }
      }
      // 先删禅道侧（失败则中止，本地记录保留，保证可重试）；成功后物理删除本地记录（不进回收站）
      const res = await window.electronAPI.zentaoDeleteBug(bugId)
      if (!res.ok) {
        setResultMsg({ type: 'error', text: t('msg.zentaoDeleteFailed', { msg: res.message }) })
        return
      }
      await db.reportRecords.delete(record.id)
      return
    }
    if (record.type === 'server') {
      // 服务器报告：同步删除服务器上的文件；删除失败仅提示（本地记录仍删除，避免记录残留无法清理）
      const serverChoice = await confirmDialog({ message: t('page.confirmDeleteServerRecord'), tone: 'danger', permanent: true })
      if (serverChoice === 'cancel') return
      if (record.url) {
        const res = await window.electronAPI.reportServerDelete(record.url)
        if (!res.ok) {
          setResultMsg({ type: 'error', text: t('msg.serverDeleteFailed', { msg: res.message }) })
        }
      }
      if (serverChoice === 'permanent') await permanentlyDeleteReports([record.id], true)
      else await softDeleteReports([record.id], 'walk')
      return
    }
    if (record.type === 'feishu') {
      // 飞书文档记录：同步把对应飞书文档移入飞书回收站；失败仅提示（本地记录仍删除，避免记录残留无法清理）
      const fsChoice = await confirmDialog({
        message: record.url ? t('page.confirmDeleteFeishuRecord') : t('page.confirmDeleteRecord'),
        tone: 'danger',
        permanent: true
      })
      if (fsChoice === 'cancel') return
      if (record.url) {
        const res = await window.electronAPI.feishuDeleteDoc(record.url)
        if (!res.ok) {
          setResultMsg({ type: 'error', text: t('msg.feishuDeleteFailed', { msg: res.message }) })
        }
      }
      if (fsChoice === 'permanent') await permanentlyDeleteReports([record.id], true)
      else await softDeleteReports([record.id], 'walk')
      return
    }
    const localChoice = await confirmDialog({ message: t('page.confirmDeleteRecord'), tone: 'danger', permanent: true })
    if (localChoice === 'cancel') return
    if (localChoice === 'permanent') await permanentlyDeleteReports([record.id], true)
    else await softDeleteReports([record.id], 'walk')
  }

  /** 打开 HTML 报告文件：跟随设置页「AI 任务默认浏览器」（内置浏览器弹窗 / 系统浏览器）；
   *  文件缺失（已删除/已移动）时不再走页面顶部红条，改为底部临时通知，并附「删除本条记录」入口清理失效记录 */
  const handleOpenHtmlReport = async (record: ReportRecord) => {
    if (!record.filePath) return
    const res =
      browserMode === 'system'
        ? await window.electronAPI.openReportSystem(record.filePath)
        : await window.electronAPI.openReportBuiltin(record.filePath)
    if (!res.ok) {
      showToast(res.message, {
        tone: 'danger',
        action: {
          label: t('page.deleteRecordAction'),
          onClick: () => {
            void softDeleteReports([record.id], 'walk')
          }
        }
      })
    }
  }

  /** 打开在线文档链接 */
  const handleOpenUrl = (url: string) => {
    window.open(url, '_blank')
  }

  /** 验收通过：写入页面验收状态，分析报告列表状态列联动显示「已完成」；
   *  同时把当前页面的标注状态全部置为「已修复」，并把该页面推送的禅道 Bug 标记为已解决 */
  const handleAccept = async () => {
    if (!page) return
    const ok = await confirmDialog({ message: t('page.confirmAccept', { name: page.pageName }) })
    if (ok !== 'ok') return
    await db.pages.update(page.id, { accepted: true, acceptedAt: Date.now() })
    await db.issues.where('pageId').equals(page.id).modify({ status: 'fixed' })
    // 同步解决禅道 Bug：该页面推送过的禅道记录（排除软删）逐条 resolve；失败仅提示，不影响验收结果
    const records = await db.reportRecords.where('pageId').equals(page.id).toArray()
    const bugIds = records
      .filter((r) => r.type === 'zentao' && !r.deletedAt)
      .map((r) => r.url?.match(/bug-view-(\d+)\.html/)?.[1])
      .filter((x): x is string => !!x)
    const failed: string[] = []
    for (const bugId of bugIds) {
      const res = await window.electronAPI.zentaoResolveBug(bugId)
      if (!res.ok) failed.push(`#${bugId}`)
    }
    if (failed.length) setResultMsg({ type: 'warn', text: t('msg.zentaoResolveFailed', { ids: failed.join('、') }) })
  }

  /** 取消验收：状态恢复为「进行中」 */
  const handleRevokeAccept = async () => {
    if (!page) return
    const ok = await confirmDialog({ message: t('page.confirmRevokeAccept', { name: page.pageName }) })
    if (ok !== 'ok') return
    await db.pages.update(page.id, { accepted: false })
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <Link to={`/project/${projectId}/page/${pageId}`} className="back-link" draggable={false}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 18l-6-6 6-6" />
            </svg>
            {t('page.backToCompare')}
          </Link>
          <h1>{t('page.title')}</h1>
        </div>
      </div>

      <div className="card export-card">
        {/* 报告为交互式说明置于「项目」信息上方，先讲报告形态再看数据 */}
        <p className="export-note">{t('page.interactiveNote')}</p>
        <p>
          {renderInfoLabel('labelProject')}
          {project?.name}
        </p>
        <p>
          {renderInfoLabel('labelPage')}
          {page?.pageName}
        </p>
        <p>
          {renderInfoLabel('labelIssue')}
          {t('page.issueSummary', { total, pending })}
        </p>
        {/* 导出范围（多组时显示）：与项目/页面/问题信息行同款标签，右侧为带复选框的对比组胶囊（默认全选）。
            勾选集合即导出范围：全选 = 全部对比组报告，部分勾选 = 自定义所选组合并报告，清空导出时报错提示 */}
        {groupList.length > 1 && (
          <div className="export-scope-line">
            {renderInfoLabel('page.exportScopeLabel')}
            <span className="export-scope-chips">
              {groupList.map((g) => {
                const gi = (issues ?? []).filter((i) => (i.groupId ?? groupList[0]?.id) === g.id)
                const gFixed = gi.filter((i) => i.status === 'fixed').length
                const picked = pickedGroupIds.includes(g.id)
                return (
                  <label
                    key={g.id}
                    className={`export-scope-chip${picked ? ' picked' : ''}`}
                    title={`${g.name}：${t('page.groupStatIssues')} ${gi.length} · ${t('page.groupStatFixed')} ${gFixed}`}
                  >
                    <input type="checkbox" checked={picked} onChange={() => togglePickedGroup(g.id)} />
                    <span className="egs-name">{g.name}</span>
                    <span className="egs-num">
                      <b>{gi.length}</b>
                      <i>/</i>
                      <b className={gFixed > 0 ? 'done' : undefined}>{gFixed}</b>
                    </span>
                  </label>
                )
              })}
            </span>
          </div>
        )}
        {/* 备选参考问题（P3）导出开关：默认不导出；开启后仅收录清单中已勾选的备选项（HTML 与在线文档口径一致） */}
        {optionalCount > 0 && (
          <label className="export-optional-row" title={t('page.includeOptionalTip')}>
            <input
              type="checkbox"
              checked={includeOptional}
              onChange={(e) => setIncludeOptional(e.target.checked)}
            />
            <span>{t('page.includeOptional', { checked: optionalCheckedCount, total: optionalCount })}</span>
          </label>
        )}
        {/* 导出目标改为一体式下拉（导出按钮右侧箭头），此处不再单独占一行 */}
        <div className="wizard-actions export-actions">
          <div className="export-actions-left">
            {/* 一体式下拉导出按钮：主按钮按当前默认目标导出，右侧箭头展开菜单选择「导出到本地 / 上传到服务器」并立即执行 */}
            <div className="export-split">
              <button
                className={`btn-primary${serverReady ? ' export-split-main' : ''}`}
                onClick={() => handleExport()}
                disabled={exporting || feishuLoading || !page}
              >
                {exporting
                  ? t('page.exporting')
                  : exportDest === 'server'
                    ? t('page.exportHtmlBtnServer')
                    : t('page.exportHtmlBtnLocal')}
              </button>
              {serverReady && (
                <>
                  <button
                    type="button"
                    className="btn-primary export-split-caret"
                    onClick={() => setDestMenuOpen((v) => !v)}
                    disabled={exporting || feishuLoading || !page}
                    title={t('page.exportDestTip')}
                    aria-label={t('page.exportDestLabel')}
                  >
                    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                  {destMenuOpen && (
                    <>
                      <div className="export-split-backdrop" onClick={() => setDestMenuOpen(false)} />
                      <div className="export-split-menu" role="menu">
                        {(['local', 'server'] as const).map((d) => (
                          <button
                            key={d}
                            type="button"
                            role="menuitem"
                            className={`export-split-item${exportDest === d ? ' active' : ''}`}
                            onClick={() => void chooseDest(d)}
                          >
                            <svg className="export-split-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>{d === 'local' ? t('page.exportDestLocal') : t('page.exportDestServer')}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
            {activeTarget && (
              <div className="export-split">
                <button
                  className="btn-secondary export-split-main"
                  onClick={() => void handleCreateDoc()}
                  disabled={feishuLoading || exporting || !page}
                  title={
                    activeTarget.key === 'feishu'
                      ? feishuReady
                        ? t('page.feishuReadyTip')
                        : t('page.feishuNotReadyTip')
                      : t('page.docReadyTip', { name: activeTarget.name })
                  }
                >
                  {feishuLoading ? t('page.creating') : activeTarget.btn}
                </button>
                {/* 右侧箭头菜单：选择已配置的文档平台（飞书 / 腾讯 / 金山），选中即按该平台生成 */}
                {readyTargets.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary export-split-caret"
                      onClick={() => setDocMenuOpen((v) => !v)}
                      disabled={feishuLoading || exporting || !page}
                      title={t('page.segTitle')}
                      aria-label={t('page.segTitle')}
                    >
                      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                    {docMenuOpen && (
                      <>
                        <div className="export-split-backdrop" onClick={() => setDocMenuOpen(false)} />
                        <div className="export-split-menu" role="menu">
                          {readyTargets.map((d) => (
                            <button
                              key={d.key}
                              type="button"
                              role="menuitem"
                              className={`export-split-item${activeTarget.key === d.key ? ' active' : ''}`}
                              onClick={() => {
                                setDocMenuOpen(false)
                                void handleCreateDoc(d.key)
                              }}
                            >
                              <svg className="export-split-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                                <path d="M20 6 9 17l-5-5" />
                              </svg>
                              <span>{d.label}</span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
            {zentaoReady && (
              <button
                className="btn-secondary"
                onClick={handlePushZentao}
                disabled={zentaoLoading || exporting || feishuLoading || !page}
                title={t('page.zentaoReadyTip')}
              >
                {showZentaoPanel ? t('page.zentaoCollapse') : t('page.zentaoPushBtn')}
              </button>
            )}
          </div>
          <div className="export-actions-right">
            {page?.accepted ? (
              <>
                <span className="badge badge-success badge-lg">{t('page.acceptedBadge')}</span>
                <button className="btn-secondary" onClick={handleRevokeAccept} title={t('page.revokeAcceptTip')}>
                  {t('page.revokeAccept')}
                </button>
              </>
            ) : (
              <button
                className="btn-secondary"
                onClick={handleAccept}
                disabled={!page}
                title={t('page.acceptTip')}
              >
                {t('page.accept')}
              </button>
            )}
          </div>
        </div>
        {/* 禅道推送面板：产品 / 指派人必选（记上次选择），模块跟随产品联动，执行可选；严重度按最严重问题自动计算 */}
        {zentaoReady && showZentaoPanel && (
          <div className="zentao-panel">
            <div className="zentao-panel-head">
              <span className="zentao-panel-title">{t('page.zentaoPanelTitle')}</span>
              <span className="zentao-sev-badge">
                {t('zentao.severityAuto', { n: ztSevPreview, label: t(`zentao.sev.${ztSevPreview}`) })}
              </span>
            </div>
            <div className="zentao-form">
              {/* 推送范围（多组时显示）：当前组 = 原有单组推送；全部组 = 各组问题合并为一份 Bug 推送 */}
              {groupList.length > 1 && (
                <div className="zentao-field">
                  <span>{t('page.ztScopeLabel')}</span>
                  <div className="segmented">
                    <button
                      type="button"
                      className={`segment-item${ztScope === 'current' ? ' active' : ''}`}
                      onClick={() => setZtScope('current')}
                    >
                      {t('page.ztScopeCurrent')}
                    </button>
                    <button
                      type="button"
                      className={`segment-item${ztScope === 'all' ? ' active' : ''}`}
                      onClick={() => setZtScope('all')}
                    >
                      {t('page.ztScopeAll', { n: groupList.length })}
                    </button>
                  </div>
                </div>
              )}
              <div className="zentao-field">
                <span>{t('zentao.product')}</span>
                <USelect
                  value={ztProductId}
                  onChange={setZtProductId}
                  searchable={ztProducts.length > 7}
                  options={ztProducts.map((p) => ({ value: p.id, label: p.name }))}
                  placeholder={t('zentao.productPlaceholder')}
                />
              </div>
              <div className="zentao-field">
                <span>{t('zentao.module')}</span>
                <USelect
                  value={ztModule}
                  onChange={setZtModule}
                  searchable={ztModules.length > 7}
                  options={[
                    { value: '0', label: t('zentao.moduleRoot') },
                    ...ztModules.map((m) => ({ value: m.id, label: m.name }))
                  ]}
                />
              </div>
              {ztStories.length > 0 && (
                <div className="zentao-field">
                  <span>{t('zentao.story')}</span>
                  <USelect
                    value={ztStory}
                    onChange={setZtStory}
                    searchable={ztStories.length > 7}
                    options={[
                      { value: '0', label: t('zentao.storyNone') },
                      ...ztStories.map((s) => ({ value: s.id, label: s.name }))
                    ]}
                  />
                </div>
              )}
              <div className="zentao-field">
                <span>{t('zentao.assignee')}</span>
                <USelect
                  value={ztAssignee}
                  onChange={setZtAssignee}
                  searchable={ztUsers.length > 7}
                  options={ztUsers.map((u) => ({ value: u.id, label: u.name }))}
                  placeholder={t('zentao.assigneePlaceholder')}
                />
              </div>
              {ztExecutions.length > 0 && (
                <div className="zentao-field">
                  <span>{t('zentao.execution')}</span>
                  <USelect
                    value={ztExecution}
                    onChange={setZtExecution}
                    searchable={ztExecutions.length > 7}
                    options={ztExecutions.map((e) => ({ value: e.id, label: e.name }))}
                    placeholder={t('zentao.executionPlaceholder')}
                  />
                </div>
              )}
              <button
                className="btn-primary"
                onClick={doZentao}
                disabled={zentaoLoading || !ztProductId || !ztAssignee}
                title={t('page.zentaoReadyTip')}
              >
                {zentaoLoading ? t('page.zentaoPushing') : t('zentao.submit')}
              </button>
            </div>
            {ztOptionsLoading && <p className="export-note">{t('page.zentaoLoadingOptions')}</p>}
            <p className="export-note">{t('zentao.attachNote')}</p>
          </div>
        )}
        {resultMsg && <p className={`export-result ${resultMsg.type}`}>{resultMsg.text}</p>}
      </div>

      {/* 历史导出记录列表 */}
      {reportHistory && reportHistory.length > 0 && (
        <div className="card report-history-card">
          <h3 className="report-history-title">{t('page.historyTitle')}</h3>
          <div className="report-history-list">
            {reportHistory.map((record) => (
              <div
                key={record.id}
                className="report-history-item"
                onClick={() => {
                  if (record.type === 'html') handleOpenHtmlReport(record)
                  else if (record.url) handleOpenUrl(record.url)
                }}
                title={t('page.viewReportTip')}
              >
                <div className="report-history-main">
                  <span className={`badge ${typeBadgeClass[record.type] || 'badge-local'} report-history-type-badge`} title={typeLabel[record.type] || record.type}>
                    {typeLabel[record.type] || record.type}
                  </span>
                  <span className="report-history-name">{record.name}</span>
                  <span className="report-history-count">{t('page.totalIssues', { n: record.total })}</span>
                  <span className="report-history-time">{new Date(record.createdAt).toLocaleString('zh-CN')}</span>
                </div>
                <div className="report-history-actions">
                  {record.type === 'html' && record.filePath && (
                    <button
                      type="button"
                      className="report-history-folder"
                      onClick={(e) => {
                        e.stopPropagation()
                        window.electronAPI
                          .showInFolder(record.filePath!)
                          .then((ok) => {
                            if (!ok) setResultMsg({ type: 'error', text: t('msg.openFolderFailed') })
                          })
                          .catch(() => setResultMsg({ type: 'error', text: t('msg.openFolderFailed') }))
                      }}
                      title={folderOf(record.filePath!)}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z" />
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className="report-history-delete"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleDeleteReport(record)
                    }}
                    title={t('page.deleteRecordTip')}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                    </svg>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {showUnreviewed && (
        <div
          className="modal-mask"
          onMouseDown={(e) => e.target === e.currentTarget && setShowUnreviewed(false)}
        >
          <div className="modal">
            <h3>{t('page.unreviewedTitle')}</h3>
            <p className="modal-confirm-text">
              {t('page.unreviewedBody', {
                n: unreviewed,
                target:
                  pendingAction === 'feishu'
                    ? t('type.feishu')
                    : pendingAction === 'zentao'
                      ? t('type.zentao')
                      : t('page.thisExportReport')
              })}
            </p>
            <div className="modal-actions">
              <span className="modal-spacer" />
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowUnreviewed(false)
                  // 跳回对比工作台复核（走查引擎常驻画布，AI 按钮可直接发起走查）
                  navigate(`/project/${projectId}/page/${pageId}`)
                }}
              >
                {t('page.backToReview')}
              </button>
              <button
                className="btn-primary"
                onClick={() => {
                  setShowUnreviewed(false)
                  if (pendingAction === 'export') {
                    doExport()
                  } else if (pendingAction === 'tencent') {
                    doTencent()
                  } else if (pendingAction === 'zentao') {
                    setShowZentaoPanel(true)
                    if (!ztProducts.length) void loadZentaoOptions()
                  } else {
                    doFeishu()
                  }
                }}
              >
                {pendingAction === 'feishu'
                  ? t('page.continueCreateFeishu')
                  : pendingAction === 'tencent'
                    ? t('page.continueCreateTencent')
                    : pendingAction === 'zentao'
                      ? t('page.continueCreateZentao')
                      : t('page.continueExport')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
