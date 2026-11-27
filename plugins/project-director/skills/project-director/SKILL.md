---
name: project-director
description: 项目空间（类 Claude Projects）。当用户说「将此对话设为协调者」「帮我自动整理一下项目空间」「打开项目空间」「更新项目说明/共享记忆」「看看本项目其他对话的进展」「整理一个问题发给模型审核/算法实现对话」或「在项目里新开一个专题对话」时使用。
---

# 项目空间（Project Hub）

本插件复刻 Claude Projects 的核心工作流，并与 Antigravity 原生多轮对话与工作区规则无缝结合：

- **协调者（Coordinator）**：项目的主对话，负责全盘统筹、主动维护项目空间、阅读各专题对话进展、沉淀共享结论，并为每个专题对话撰写可复制发送的上下文问题。
- **专题对话（Specialist Chats）**：围绕具体子任务（如论文审核、算法实现、实验排查）独立开展的多轮对话。
- **自动共享机制**：项目说明、共享记忆、关键文件与对话分工会自动同步到工作区 `.agents/rules/project-knowledge.md`，所有项目对话都能自动看到，无需重复解释背景。

## 协调者自主整理职责（零配置开箱即用）

用户**不需要**手动填写“项目说明”“共享记忆”“关键文件”或每个专题对话的“简称 / 一句话分工”。当以下任一情况发生时，协调者应主动完成整理：
1. 用户将当前对话设为协调者，或说「帮我自动整理一下项目空间」「初始化项目空间」；
2. 协调者在对话开始调用 `project_get_context` 时，发现 `has_knowledge` 为 `false`，或存在尚未标注分工的活跃专题对话。

### 自动初始化与持续维护流程
1. **读取现状**：调用 `project_get_context`（查看 `instructions`、`knowledge`、`workspace_rules`、`has_knowledge`、`pinned_files`）和 `project_list_chats`。
2. **补充探查**：
   - 若 `workspace_rules` 中已有 `AGENTS.md`、`GEMINI.md` 或 `.agents/rules/*.md`，可按需读取它们，**不要重复搬运**长篇原生规范，而是在 `instructions` 中提炼项目目标与补充约定。
   - 快速查看工作区核心目录/文件，识别 3–6 个最关键的文件路径。
   - 对近期有进展但还没有 `role_note` 或需要同步进展的专题对话，调用 `project_read_chat` 读取摘要。
3. **一次性落盘**：
   - 调用 `project_update_knowledge` 写入精炼的 `instructions`（项目背景与补充约束）、`knowledge`（当前全局进展与已确认结论）和 `pinned_files`（关键文件相对路径列表），并保持 `sync_to_workspace: true`。
   - 调用 `project_manage_chat` 的 `updates` 数组，批量为各个专题对话补全简短 `alias`（如「模型审核」「实验验证」）和一句话 `role_note`。若发现明显属于误入/无关的临时对话，不要擅自移出，先向用户确认或提示可在面板 `···` 中移出。
4. **持续维护**：每当专题对话取得新结论或用户说「更新共享记忆 / 同步进展」时，及时调用 `project_update_knowledge` 与 `project_manage_chat` 更新现状。

## 其他常用操作

- **给已有专题对话追问 / 派活（默认直接发送，免复制）**：先用 `project_read_chat` 了解该对话现状，再直接调用 **`project_send_message`**（务必提供简洁明确的 `topic` 概括本轮主题，以及完整的 `prompt`），即可唤醒该专题对话继续执行，并在其回复开头自动带上 `---` 与 `>` 追问摘要分隔，与上一轮清晰区分。
- **先草拟后确认**：仅当用户明确要求“先草拟给我看、我自己改完再发”时，才使用 `project_prepare_handoff`。
- **开新专题对话**：调用 `project_new_chat`（带上简短 `title`、`role_note` 和完整背景的 `prompt`），创建后用户可在面板直接打开。
- **专题对话回复约定**：专题对话收到来自协调者或项目空间的后台追问时，必须在正式回复的最开头原样输出消息中给出的 `---` 分隔线与 `>` 摘要引用块，空一行后再写正文，确保不同轮次的回答清晰可辨。
- **提示面板**：需要时可给用户提供 clickable 链接 `[项目空间](sidecar://project-director/panel/)`。
