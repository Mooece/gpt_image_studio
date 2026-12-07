# GPT Image Studio

本地运行的 Electron 桌面生图工作台。可直接调用 OpenAI / NewAPI 兼容的图像生成与编辑接口，也可以单独接入一个对话模型（LLM API），让 Agent 读取本地工作区、文档、参考图和 Skills 后再调用生图模型出图。

## 主要功能

### 1. 双引擎与按会话独立配置
- **多站点管理**：支持配置多个中转站或官方接口，可分别指定生图站与对话站，支持直接粘贴 NewAPI 连接串（`{"_type":"newapi_channel_conn",...}`）快速导入，并自动同步模型列表和余额信息。
- **协议兼容**：生图支持 `/v1/images/generations`、`/v1/images/edits` 及对话式生图接口；对话模型兼容 `/v1/chat/completions` 和 `/v1/responses`（遇到仅开放 Responses 接口的网关会自动切换）。
- **每会话独立模型**：每个聊天会话单独记录所使用的对话站点/模型与生图站点/模型，切会话时自动恢复，不需要反复全局切换。

### 2. Agent 工作流、本地工作区与 Skills
- **工作区挂载**：可挂载本地文件夹或上传世界书/设定文档（`.json` / `.txt` / `.md` / `.docx` / `.pdf`）与参考图，Agent 通过文件检索、读取和视觉查看工具获取设定后再生成画面。
- **Agent Skills**：自动扫描挂载工作区下的 `.agent`、`.agents`、`.claude`、`.codex`、`skills` 等目录中的 `SKILL.md`，也支持手动导入全局或会话级 Skills 目录并按需开关。
- **会话组织**：侧边栏支持会话置顶、按挂载的工作区目录分组（类似 Codex 侧栏折叠/展开）、搜索过滤以及标题行内重命名。

### 3. 生图预设与提示词概览
- **预设库管理**：支持新建预设、一键保存修改、同名自动覆盖、重命名和删除，支持选择拼接到生图提示词开头或末尾，也支持叠加全局默认预设。
- **按需开关与严格隔离**：每个会话可单独开关是否启用生图预设（关闭时保留内容不发送）。生图预设仅在调用生图模型时拼接，不会发送给对话模型。
- **提示词概览**：发送前可在输入框或预设栏打开预览，核对本轮预计发往生图模型的最终提示词、对话模型的 System Prompt、生效的 Skills 与历史上下文；点击已生成图片上的「提示词」可对照查看原词与含预设的最终词。

### 4. 多图生成、独立抽卡与局部重绘
- **多图与并发补齐**：支持单次生成多张，或由 Agent 在一轮中并发绘制多个不同分镜；遇到仅支持 `n=1` 的中转站会自动并发补齐张数。
- **独立抽卡（不耗对话额度）**：每轮出图后可选择「仅重画图片（1~8 张）」，保留本轮对话结果直接重跑生图模型；也可以选择「重新生成本轮」连同对话一起重跑。
- **紧凑画廊与局部重绘**：同一轮生成或抽卡的多张图收纳在固定高度的画廊视图中（支持单图切换与平铺网格）；内置蒙版画板支持涂抹局部重绘，支持 `Ctrl+V` 贴图与拖拽上传。
- **图库重定向**：所有出图默认按日期保存在本地 `outputs/` 目录，也可以为挂载了工作区的会话单独把出图目录重定向到指定工作区文件夹。

## 环境要求

- Node.js 18+（建议 20+）
- Windows（已配置 Windows 桌面图标嵌入与免安装目录打包；macOS / Linux 可直接用 `npm start` 运行）

## 快速开始

### 方式一：直接下载 Windows 便携版（推荐）

前往仓库 [Releases](https://github.com/Mooece/gpt_image_studio/releases) 页面下载最新的 `GPT-Image-Studio-x.x.x-win-x64-portable.exe`，放到任意目录后双击运行即可，无需安装。配置和图库会自动保存在 `.exe` 同级的 `data/` 与 `outputs/` 目录中。

### 方式二：从源码运行

```bash
git clone https://github.com/Mooece/gpt_image_studio.git
cd gpt_image_studio
npm install
npm start
```

### 首次配置

1. 启动后点击顶部「站点与 API 设置」，新建站点并填入接口地址（不需要手写 `/v1`）与 API Key，点击同步即可拉取模型列表。
2. 如需使用 Agent 模式，可将支持对话/工具调用的站点设为聊天站，将生图站点设为生图站（也可以共用同一站点）。
3. 在对话模式左上角可在「Agent 协同」与「直连生图」之间切换；顶部也可切到「专业生图台」手动调节尺寸、画质、透明背景等详细参数。

### 本地打包与质量校验

```bash
# 运行静态校验（语法、IPC 对称性、DOM ID、密钥扫描）与单元测试
npm run verify

# 打包免安装目录到 release/win-unpacked/
npm run pack:dir

# 打包单文件便携版
npm run dist
```

打包脚本会在 `afterPack` 阶段调用 `scripts/embed-icon.js` 将 `assets/icon.ico` 写入可执行文件。详细的模块划分、数据流与维护发版规范见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

## 目录结构

```text
electron/
  main.js              Electron 主进程、窗口管理与 IPC 注册
  preload.js           受控暴露给渲染层的 window.studioAPI
  storage.js           本地配置、会话、预设、图库索引的原子持久化
  apiService.js        生图 API 封装（批量补齐、多图编辑、站点同步）
  agentService.js      对话 Agent 循环、工具调用、独立抽卡与发包预览
  workspaceService.js  本地目录白名单访问、文件读取/搜索与世界书解析
  skillsService.js     工作区与自定义目录的 Skill 发现与读取
src/
  index.html           主界面与各弹窗结构
  styles.css           深色主题界面样式
  app.js               渲染层状态管理与交互逻辑
scripts/
  embed-icon.js        打包后写入 Windows 多分辨率 exe 图标
assets/
  icon.ico / icon.png  应用图标资源
```

## 本地数据与隐私

- 程序运行时会在项目根目录（或打包程序同级目录）生成 `data/` 和 `outputs/`，分别保存你的站点配置、聊天记录、上传附件以及生成的图片。
- 所有配置和密钥仅保存在本机磁盘，不会上传到除你自行配置的 API 接口以外的任何服务器。
- `data/`、`outputs/` 与 `release/` 均已加入 `.gitignore`，提交代码时不会包含个人密钥或生成图。
