# 视序 - AI 走查工作台（ShiXu · AI Walkthrough Workbench）

UI 设计走查（Visual QA）桌面应用，面向设计/前端协作场景：将 UI 设计稿与开发实现截图并排对比、标注差异、跟踪修复状态，并一键导出可交互走查报告或同步到飞书。

> 作者：[Vic Qu](https://quweijia.is-a.dev/)

## 功能特性

### 对比与标注
- **四种对比视图**：并排、洋葱皮叠加、滑块（含分界线调节）、差异闪烁，均支持缩放与抓手平移
- **多组对比（v3.0）**：单页面支持多组「UI 稿 + 开发截图」对比组，页内切换，标注 / AI 结果 / 视图状态按组隔离，旧数据自动迁移默认组
- **网页元素拾取（v3.0）**：开发浏览器网页视图 hover 高亮 + 点击拾取网页元素（标签 / 选择器 / 坐标 / 计算样式），直接在开发侧落标注，支持嵌套 iframe 与 Shadow DOM
- **七类标注工具**：抓手、点位标注、箭头、框选、文字标注、测量距离（读取真实图片像素尺寸）、吸色取样（一次点击同时取双图同坐标色值）
- 标注支持拖拽移动、自定义颜色（含黑白色与描边适配）、全局连续序号
- 标注严重度四级分类：严重 / 一般 / 建议 / 设计确认，问题固定六大分类（间距规范、文字排版、颜色规范、样式规范、交互体验、兼容性）

### AI 能力
- **AI 视觉识别**：接入 OpenAI 兼容多模态接口，自动对比设计稿与开发截图，输出结构化问题候选与修复建议
- **AI 定点分析（v3.0）**：框选「AI 定点区」（可附区域备注），仅校验框内内容；逐区串行带进度，失败区域可单独重试
- **SkillHub 技能指引**：自定义走查检查要点，识别时注入 AI 提示词
- 多模型管理、连通性测试、MCP 服务配置

### 协作与产出
- 项目 → 菜单（版本）→ 页面三级管理，侧边栏树状菜单支持拖拽排序、重命名、展开收起
- 问题状态流转（待修复 / 进行中 / 已修复 / 忽略 / 设计确认）、复验记录（通过 / 打回 + 截图佐证）
- **导出交互式 HTML 走查报告**：设计稿与开发截图并排、标注可点击查看详情、支持全屏查看、问题明细清单、AI 报告分析区块；支持「当前组 / 全部组」合并导出（v3.0）
- **研发修改报告**导出：含处理结果与未回应提示
- **禅道集成（v3.0）**：一键把走查报告推送为禅道 Bug（自动附截图与报告附件、严重度自动分级 P1–P4，可选模块 / 需求 / 执行 / 指派人 / 版本）；验收通过自动标记已解决；可选禅道指派提醒（轮询我的任务 / Bug，系统通知 + 顶栏铃铛）
- **报告服务器（v3.0）**：HTML 报告打包 zip 上传研发团队服务器，生成在线报告链接；禅道 Bug 的报告链接优先指向在线报告
- **飞书集成**：一键生成飞书文档（自动上传截图、压缩超限附件）+ 问题明细多维表（人员分配、状态单选），失败自动降级并透出 warning
- **回收站（v2.0）**：删除的项目/问题进入回收站可恢复，过期数据自动清理

### 产品标注模式（v2.0 新增）
- **产品级管理**：产品 → 项目两级分组，与设计稿走查体系并行，适合按产品维度沉淀走查结论
- 产品画布标注：独立于对比工作台的标注画布
- 产品走查报告：独立导出产品维度的 HTML 报告

### 体验
- 深色 / 浅色 / 跟随系统三态主题
- 最近访问记录（按页面活动时间排序）、继续上次工作入口
- 项目 Logo 上传或文字占位（8 色板），平台四类型标签（H5 / PC / 大屏 / Electron）
- 自绘窗口控制按钮（macOS 红绿灯 / Windows 三按钮统一自绘，失焦置灰状态经 IPC 同步）、中文应用菜单
- macOS 截屏权限内置引导页（v2.0），减少首次配置卡点
- 关于页改版（v3.0）：浅 / 深双版 hero 横幅 + 9 张功能亮点卡
- 全新安装默认关闭「设计规范功能」与「AI 小助手」（v3.0），老用户既有设置不受影响

## 技术栈

| 层 | 技术 |
|---|---|
| 框架 | Electron 33 + electron-vite 2 |
| 渲染层 | React 18 + TypeScript + react-router（HashRouter）+ zustand |
| 数据 | Dexie 4（IndexedDB），标注坐标 0~1 归一化存储 |
| 标注层 | SVG 覆盖方案（双图独立标注） |
| 打包 | electron-builder 26（mac dmg 双架构 + win nsis，安装包带中文产品名） |

## 下载安装（发行包）

安装包在 macOS（Intel / Apple Silicon）与 Windows（x64）三端分别构建，产物输出至 `release/{version}/`：

| 平台 | 产物 | 说明 |
|---|---|---|
| macOS Intel | `视序 - AI 走查工作台-{version}-x64.dmg` | Intel 芯片 |
| macOS Apple Silicon | `视序 - AI 走查工作台-{version}-arm64.dmg` | M1/M2/M3/M4 系列 |
| Windows x64 | `视序 - AI 走查工作台-{version}-x64-setup.exe` | NSIS 向导式安装，可选安装目录 |

直接从 GitHub Releases 下载：https://github.com/quweijia/AI-Tracking-Tool/releases （如 v3.0.0 提供 `视序 - AI 走查工作台-3.0.0-arm64.dmg` / `视序 - AI 走查工作台-3.0.0-x64.dmg` / `视序 - AI 走查工作台-3.0.0-x64-setup.exe`）

未申请代码签名证书：

- **macOS** 首次打开若提示「无法验证开发者」，右键 App → 「打开」，或前往 系统设置 → 隐私与安全性 → 仍要打开
- **Windows** 安装/运行时若弹出 SmartScreen 蓝色提示，点击「更多信息 → 仍要运行」

打包版用户数据独立存放（macOS `~/Library/Application Support/视序 - AI 走查工作台`、Windows `%APPDATA%/视序 - AI 走查工作台`），不污染开发目录。

## 快速开始

```bash
# 环境要求：Node.js 20+

npm install            # 安装依赖
npm run dev            # 启动开发模式（主进程改动需手动重启）
npm run typecheck      # 类型检查（node + web 两套 tsconfig）
npm run build:mac      # typecheck + 构建 + 打包 macOS 双架构（x64 + arm64）
npm run build:mac:intel  # 仅打包 macOS Intel（x64）
npm run build:mac:arm    # 仅打包 macOS Apple Silicon（arm64）
npm run build:win      # typecheck + 构建 + 打包 Windows x64（NSIS 安装器）
npm run build:all      # 一次性打包 macOS 双架构 + Windows x64
```

> 交叉打包说明：macOS 上可直接交叉构建 Windows NSIS 安装器与另一架构的 macOS 包（本项目无 native 模块）。「客观走查门」为可选增强能力，依赖运行环境自备 `python3` 与 Playwright Chromium（`npx playwright install chromium`），缺省时对应 gate 会明确报「无法测量」而非误报通过。

## 数据与隐私

- 所有项目数据、标注、图片**仅存储在本地**（IndexedDB + 应用数据目录），不上传任何服务器
- AI 模型、MCP、飞书等凭据仅保存在本地配置文件中
- 飞书集成需自行创建飞书应用并开通对应权限（文档读写、图片/文件上传）

## 目录结构

```
src/
├── main/        # Electron 主进程（窗口、IPC、AI 识别、飞书 / 禅道集成、报告服务器、文件存取、走查会话）
├── preload/     # contextBridge 预加载
└── renderer/    # React 渲染层
    ├── pages/       # 项目列表 / 项目详情 / 对比工作台 / 问题清单 / 报告导出 / 产品标注模式 / 回收站 / 设置
    ├── components/  # 画布标注、问题抽屉、各弹窗、Toast/Tooltip 等公共基件
    ├── stores/      # zustand 状态
    ├── db/          # Dexie 数据模型、级联删除与回收站清理
    └── styles/      # 全局样式（深浅色主题变量）
swiftui/          # SwiftUI 原生版（开发中，核心模块对等移植）
```

## License

[MIT](./LICENSE)
