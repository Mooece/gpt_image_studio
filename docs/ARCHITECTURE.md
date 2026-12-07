# 项目架构与维护指南

本文档面向后续功能迭代与问题排查，说明 GPT Image Studio 的模块划分、关键数据流以及常规发版流程。

## 1. 整体架构

项目采用标准的 Electron 三层隔离结构（`contextIsolation: true`，`nodeIntegration: false`），渲染层不直接接触文件系统或网络密钥，全部通过预加载白名单桥接至主进程执行。

```text
+-----------------------------------------------------------------------+
|  渲染进程 (src/index.html + src/styles.css + src/app.js)               |
|  - 对话生图工作台（侧栏工作区分组、消息流、紧凑画廊、右侧工作区抽屉）   |
|  - 专业参数生图台 & 本地持久化画廊                                     |
|  - 4 个弹窗：站点设置 / 大图检视 / 局部重绘蒙版 / 本轮提示词概览       |
+-----------------------------------+-----------------------------------+
                                    | window.studioAPI (53 个 IPC 通道)
                                    v
+-----------------------------------------------------------------------+
|  预加载桥接层 (electron/preload.js)                                    |
|  - 通过 contextBridge 暴露受控 API，透传 chat:stream-progress 流事件    |
+-----------------------------------+-----------------------------------+
                                    | ipcMain.handle
                                    v
+-----------------------------------------------------------------------+
|  主进程协调层 (electron/main.js)                                       |
|  - 窗口生命周期、任务取消表 activeTasks、local-media:// 协议处理       |
|  - 编排下方 5 个纯业务逻辑服务                                         |
+-------+----------------+----------------+--------------+--------------+
        |                |                |              |
        v                v                v              v
  storage.js       apiService.js    agentService.js  workspaceService.js
  配置/会话/图库   生图 API 与站点  对话 Agent 循环   本地目录白名单与
  原子持久化与     同步、并发补齐   工具执行、抽卡    文件/世界书解析
  预设拼接逻辑     与多图编辑协议   与发包预览组装        |
                                                          v
                                                    skillsService.js
                                                    SKILL.md 扫描与读取
```

## 2. 模块职责与文件说明

### 主进程与服务层 (`electron/`)

- **`electron/main.js`**：应用入口。注册自定义 `local-media://` 协议（仅放行常见图片后缀）用于高效加载本地图片；管理 `activeTasks`（按 `taskId` 存储 `AbortController`，支持中途停止且保留已发内容与局部产出）；集中注册全部 `ipcMain.handle` 路由。
- **`electron/preload.js`**：主进程与渲染层的唯一边界。新增 IPC 时必须与 `main.js` 和 `src/app.js` 保持一一对应（`npm run check` 会自动校验对称性）。
- **`electron/storage.js`**：数据层。管理 `data/config.json`（站点、全局指令、全局预设、预设库、工作区置顶/折叠状态）、`data/chats.json`（多会话、独立模型与预设开关、消息与出图记录）和 `data/history.json`（本地图库索引）。所有写入均采用先写 `.tmp` 再 `rename` 的原子落盘策略。同时提供 `parseChannelConnectionInput`、`normalizeBaseUrl`、`composePromptWithPreset` 等纯函数。
- **`electron/apiService.js`**：底层中转站与生图协议封装。
  - `syncStationInfo`：并行拉取 `/v1/models` 以及可选的 NewAPI `/api/status`、`/api/pricing`、`/api/usage/token/`，自动区分生图模型与对话模型。
  - `generateImages` / `generateImagesBatch`：兼容标准 `/v1/images/generations`、`/v1/images/edits`（`multipart/form-data` 自动回退 `image[]` / `image` 字段）及对话式生图；当单次请求张数 `n > 1` 而上游只返回 1 张时，自动按并发池补齐剩余张数。
  - `runConversationalTurn`：直连生图模式的多轮调用封装。
- **`electron/agentService.js`**：Agent 核心引擎。
  - `buildAgentSystemPrompt`：拼装核心工作准则、挂载工作区摘要、已启用 Skills 及全局/会话自定义对话指令（**不包含生图预设**）。
  - `runAgentTurn`：支持 `/v1/chat/completions` 与 `/v1/responses` 双协议流式调用（遇到仅开放 Responses 接口的 403 网关自动切换）；最多执行 12 轮工具调用循环（`list_files`、`read_file`、`search_files`、`read_skill`、`inspect_image`、`generate_image`），并支持单轮并发多个 `generate_image` 工具调用。
  - `rerollChatMessageImages`：独立抽卡入口，保留既有对话内容，仅用当前生图模型和预设重跑生图并增量回传。
  - `buildPromptPreview`：复用真实的提示词拼装逻辑，供发送前「提示词概览」核对。
- **`electron/workspaceService.js`**：本地工作区安全沙箱。使用 `fs.realpathSync` 校验所有路径必须在当前会话已挂载工作区、`uploads/` 或 `generated/` 白名单内，防止目录穿越；支持读取 `.docx`、`.pdf`、SillyTavern 世界书 `.json` 及 PNG 内嵌角色卡元数据。
- **`electron/skillsService.js`**：扫描工作区常见目录（`.agent/skills`、`.agents/skills`、`.claude/skills`、`.codex/skills`、`skills` 等）及手动导入目录中的 `SKILL.md`，解析 YAML Frontmatter，提供按会话启停与按需 `read_skill`。

### 渲染进程 (`src/`)

- **`src/index.html`**：单页多视图结构，包含对话工作台（`#chatWorkspace`）、专业生图台（`#studioWorkspace`）以及 4 个模态框（站点设置、大图检视器、蒙版画板、提示词概览）。
- **`src/styles.css`**：深色主题变量与各视图/弹窗样式。
- **`src/app.js`**：集中管理 `state` 状态对象、视图渲染与事件绑定。对话事件已拆分为 `bindAgentModelSelectorEvents`、`bindWorkspaceDrawerEvents`、`bindImagePresetEvents`、`bindChatComposerActionEvents`、`bindChatStreamListener` 等独立模块。

### 工具与测试 (`scripts/`, `tests/`)

- **`scripts/embed-icon.js`**：`electron-builder` 的 `afterPack` 钩子，使用 `resedit` 将 `assets/icon.ico` 多分辨率图标写入 Windows 可执行文件，并保持 Electron `INTEGRITY` PE 资源完整。
- **`scripts/check.js`**：静态校验脚本（JS 语法检查、IPC 三端对称性检查、DOM ID 完整性检查、源码硬编码密钥扫描）。
- **`tests/core.test.js`**：基于 Node 内置 `node:test` 的核心单元测试。

## 3. 常见修改定位表

| 需求 / 问题类型 | 优先查看的文件与函数 |
| --- | --- |
| 站点连接串解析、余额/模型同步异常 | `electron/storage.js` (`parseChannelConnectionInput`), `electron/apiService.js` (`syncStationInfo`) |
| 对话模型 403 / 流式输出 / 工具调用失败 | `electron/agentService.js` (`callChatCompletionStreaming`, `callResponsesApiStreaming`, `runAgentTurn`) |
| 生图报错、多张出图只出 1 张、改图 400 | `electron/apiService.js` (`generateImages`, `generateImagesBatch`) |
| 预设词新建/修改/覆盖/开关/拼接位置 | `electron/storage.js` (`saveImagePreset`, `composePromptWithPreset`), `src/app.js` (`bindImagePresetEvents`) |
| 提示词概览内容不准确 | `electron/agentService.js` (`buildPromptPreview`), `electron/main.js` (`chat:previewPrompt`), `src/app.js` (`renderPromptOverviewModal`) |
| 工作区文件找不到 / Skills 未识别 | `electron/workspaceService.js` (`resolveAuthorizedPath`), `electron/skillsService.js` (`discoverSkillsForSession`) |
| 图库路径重定向 / 本地图片无法显示 | `electron/storage.js` (`setChatOutputDir`, `saveGeneratedImageBuffer`), `electron/main.js` (`local-media://`) |
| 侧栏分组/置顶/重命名、画廊展示、抽卡交互 | `src/app.js` (`renderChatSidebar`, `renderAssistantImagesHtml`, `rerollBubbleImages`) |

## 4. 数据存储结构（本地不入库）

运行数据默认放在项目根目录（打包后放在 `release/win-unpacked/` 上两级同目录）下的 `data/` 与 `outputs/`：

- `data/config.json`：站点列表与密钥、默认模型、全局指令、全局生图预设、预设库、工作区置顶/折叠记录。
- `data/chats.json`：全部聊天会话元数据与消息历史（保留最近 100 个会话）。
- `data/history.json`：图库作品元数据索引。
- `data/chat-uploads/<sessionId>/`：用户上传到会话的世界书、文档与参考图副本。
- `outputs/YYYY-MM-DD/`：默认图片保存目录；配置会话图库重定向后，图片直接写入目标工作区目录。

## 5. 日常维护与发版流程

1. **修改代码与补测试**：修复 Bug 或新增功能时，同步在 `tests/core.test.js` 补充回归测试用例；新增 IPC 通道时同步更新 `main.js`、`preload.js` 与 `src/app.js`。
2. **提交前校验**：
   ```bash
   npm run verify
   ```
   确认语法、IPC 对称性、DOM ID 完整性、密钥扫描和单元测试全部通过。
3. **更新版本与记录**：
   - 在 `CHANGELOG.md` 补充本次变更（按 `Added` / `Changed` / `Fixed` 分类）。
   - 发版时更新 `package.json` 的 `version`（遵循语义化版本 `MAJOR.MINOR.PATCH`）。
4. **本地打包验证**：
   ```bash
   npm run pack:dir
   ```
   确认 `release/win-unpacked/GPT Image Studio.exe` 生成且图标写入正常。
5. **推送并触发自动发版**：
   ```bash
   git add .
   git commit -m "fix: 简述本次改动"
   git push origin main
   # 推送 v* 标签后，GitHub Actions (.github/workflows/release.yml) 会自动构建 Windows 便携版 .exe 并发布到 Releases
   git tag -a v1.0.1 -m "v1.0.1"
   git push origin v1.0.1
   ```
