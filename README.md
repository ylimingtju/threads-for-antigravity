# Threads for Antigravity

**受 Claude Projects 启发，为 Google Antigravity 打造的项目讨论串与项目空间（Project Hub）插件。**  
Inspired by Claude Projects, Threads for Antigravity brings shared project memory, a dedicated Coordinator chat, and multi-thread collaboration to Google Antigravity.

当前发布面向 **macOS**。

中文 · [English](README.en.md)

---

## 它解决什么问题

在复杂项目中，单条对话很容易上下文膨胀、不同主题互相干扰；而分散开多个对话又会导致背景反复解释、进展难以汇总。

**Threads for Antigravity** 通过「协调者 + 专题对话 + 共享项目空间」的协作结构，把 Antigravity 的原生多轮对话组织成清晰的项目工作台：

- **协调者（Coordinator）**：项目主对话，统筹全局、维护项目说明与共享记忆、查阅对比各专题对话进展，并直接向专题对话派活或追问。
- **专题对话（Specialist Chats）**：围绕具体子任务（如架构设计、代码实现、论文审核、实验排查）独立推进，上下文干净不串线。
- **自动共享上下文**：项目说明、共享记忆、关键文件与角色分工自动同步到工作区 `.agents/rules/project-knowledge.md`（带 `trigger: always_on` 文件头），本项目下所有对话自动可见，无需重复交代背景；同时自动写入 `.git/info/exclude`，不污染 Git 提交记录。
- **侧栏「项目空间」面板（Sidecar UI）**：一键查看当前项目所有主对话（自动过滤 `/btw` 旁支聊天与子智能体）、编辑共享记忆、置顶/隐藏/标注分工、无缝切换原对话。
- **直接追问与轮次分隔**：协调者可通过 `project_send_message` 直接唤醒已有专题对话继续执行，免手动复制粘贴，并自动附加轮次分隔排版规范，避免回复与上一轮粘连。
- **零外部依赖**：纯 Node.js 标准库实现（使用内置 `node:sqlite` 与 Antigravity `sidecar_sdk`），全部数据本地存储。

---

## 界面截图

截图使用「文档站改版」演示项目。

### 项目总览

<img src="docs/images/project-overview.png" width="520" alt="项目总览显示协调者、置顶的专题对话及各对话分工">

### 共享记忆与项目说明

![左侧为共享记忆，右侧为项目说明。两边都显示自动共享状态与关键文件入口](docs/images/shared-context.png)

---

## 安装与启动

### 环境要求
- **macOS** 上的 **Google Antigravity** 桌面端
- **Node.js 22.5 或更高版本**（依赖内置 `node:sqlite` 模块）

### 一键安装

在仓库根目录运行：

```bash
node install.mjs
```

安装脚本会自动完成：
1. 校验当前 Node.js 版本是否支持 `node:sqlite`；
2. 将插件安装到 `~/.gemini/config/plugins/project-director`（内部保留 `project-director` 插件 ID 以兼容 `sidecar://project-director/panel/`）；
3. 将当前 Node.js 的绝对路径写入已安装副本的 `mcp_config.json` 与 `sidecar.json`，避免桌面端启动时因环境变量 `PATH` 不完整找不到 `node`。

可选参数：
- 指定 Node.js 路径：`node install.mjs --node /path/to/node`
- 指定安装目录：`node install.mjs --target /path/to/plugins/project-director`
- 卸载插件（保留本地项目记忆数据）：`node install.mjs --uninstall`

安装完成后，**重启 Antigravity**（或在插件管理中刷新启用）即可。

---

## 快速使用

在任意 Antigravity 项目的主对话中，直接发送自然语言即可启动，无需手动填写配置：

- **初始化并设为协调者**：
  > 「将此对话设为协调者，帮我自动整理一下项目空间」
- **打开右侧项目空间面板**：
  > 「打开项目空间」
- **查阅其他专题对话进展**：
  > 「看看本项目其他对话的进展，并更新共享记忆」
- **直接向已有专题对话追问 / 派活**：
  > 「结合刚才的结论，发给算法实现对话让它补充边界测试」
- **先草拟再自己确认发送**：
  > 「先帮我草拟一个问题发给模型审核对话，我看完再发」
- **新开专题对话**：
  > 「在项目里新开一个专题对话，专门负责性能优化」

---

## 仓库结构

```text
threads-for-antigravity/
├── install.mjs                              # 零依赖安装 / 卸载脚本
├── LICENSE                                  # MIT 许可证
├── README.md / README.en.md                 # 中英文说明文档
└── plugins/
    └── project-director/
        ├── plugin.json                      # Antigravity 插件元数据
        ├── mcp_config.json                  # MCP 服务配置
        ├── mcp_server.mjs                   # 零依赖 stdio MCP 服务（8 个项目协作工具）
        ├── lib/
        │   ├── project_store.mjs            # 项目记忆存储、规则同步与 SQLite 查询
        │   ├── sidechat.mjs                 # /btw 旁支对话与子智能体识别
        │   └── transcript.mjs               # 只读对话记录摘要提取
        ├── sidecars/panel/
        │   ├── sidecar.json                 # Aux Pane 侧栏面板配置
        │   ├── package.json
        │   ├── main.mjs                     # Sidecar 后端与原生会话调度
        │   └── index.html                   # 侧栏项目空间界面
        └── skills/project-director/
            └── SKILL.md                     # 协调者与项目空间技能说明
```

### MCP 工具一览

| 工具名 | 作用 |
| --- | --- |
| `project_get_context` | 读取当前项目的说明、共享记忆、关键文件与同步状态 |
| `project_update_knowledge` | 更新项目说明/共享记忆/关键文件，并同步到 `.agents/rules/project-knowledge.md` |
| `project_list_chats` | 列出当前项目下的主对话（按 `project_id` 严格隔离，排除 `/btw` 与子智能体） |
| `project_read_chat` | 读取本项目指定对话的最近多轮原文（拒绝跨项目访问） |
| `project_send_message` | 直接向已有专题对话发送新一轮追问或任务 |
| `project_prepare_handoff` | 草拟待发送提问并暂存到面板顶部，供用户审阅后发送 |
| `project_new_chat` | 在当前项目下创建新的专题对话 |
| `project_manage_chat` | 批量或单个管理对话角色、简称、分工备注、置顶、隐藏或移出协作 |

---

## 本机数据与隐私

- **纯本地运行**：插件不连接任何第三方外部服务器，仅读取 Antigravity 本机元数据（`~/.gemini/antigravity/`）与当前项目工作区。
- **数据存放位置**：
  - 项目说明、共享记忆与分工元数据：`~/.gemini/config/project-director-data/`
  - 自动同步给各对话的工作区规则：`<workspace>/.agents/rules/project-knowledge.md`（自动加入 `.git/info/exclude`）
- **严格项目隔离**：读写对话严格校验同一 `project_id`，跨项目对话 ID 会被拒绝。

---

## 许可证

[MIT License](LICENSE)
