# Threads for Antigravity

**Inspired by Claude Projects, Threads for Antigravity brings shared project memory, a dedicated Coordinator chat, and multi-thread collaboration to Google Antigravity.**  
受 Claude Projects 启发，为 Google Antigravity 打造的项目讨论串与项目空间（Project Hub）插件。

This release is for **macOS**.

[中文](README.md) · English

---

## Why Threads for Antigravity

In complex projects, a single conversation quickly grows noisy, while splitting work across separate chats forces you to repeat context and lose track of progress.

**Threads for Antigravity** organizes Antigravity's native multi-turn conversations into a cohesive project hub:

- **Coordinator Chat**: Your main project chat that maintains shared context, reviews progress across specialist chats, compares conclusions, and dispatches follow-ups.
- **Specialist Chats**: Focused threads for individual tracks (architecture, implementation, review, experiments) with clean, isolated context.
- **Automatic Context Sharing**: Project instructions, shared memory, pinned files, and chat roles sync automatically to `<workspace>/.agents/rules/project-knowledge.md` (with `trigger: always_on` YAML frontmatter), so every chat in the project sees up-to-date context automatically. The file is added to `.git/info/exclude` to keep your repository clean.
- **Sidecar Project Hub Panel**: Browse same-project main chats (automatically filtering out `/btw` side chats and subagents), edit shared instructions/memory, pin or annotate threads, and jump directly into any conversation.
- **Direct Follow-Ups with Clean Turn Separation**: Dispatch follow-up prompts directly to an existing specialist chat via `project_send_message` without copy-pasting, automatically formatting turn dividers so new answers stay distinct from prior turns.
- **Zero External Dependencies**: Built purely on Node.js built-ins (including `node:sqlite`) and Antigravity's built-in `sidecar_sdk`. Everything stays local.

---

## Screenshots

The screenshots use a sample project for updating a documentation site.

### Project overview

<img src="docs/images/project-overview.png" width="520" alt="Project overview with a coordinator, pinned specialist chats, and their roles">

### Shared memory and project instructions

![Shared memory on the left and project instructions on the right, both with workspace sync and a pinned files tab](docs/images/shared-context.png)

---

## Installation

### Prerequisites
- **Google Antigravity** desktop app on **macOS**
- **Node.js 22.5 or later** (required for built-in `node:sqlite`)

### Install

From the repository root, run:

```bash
node install.mjs
```

The installer will:
1. Verify your Node.js runtime supports `node:sqlite`;
2. Copy the plugin into `~/.gemini/config/plugins/project-director` (keeping the internal `project-director` ID for `sidecar://project-director/panel/` compatibility);
3. Record your absolute Node.js binary path in the installed `mcp_config.json` and `sidecar.json` so GUI launches work reliably regardless of desktop `PATH` settings.

Options:
- Custom Node.js binary: `node install.mjs --node /path/to/node`
- Custom target directory: `node install.mjs --target /path/to/plugins/project-director`
- Uninstall (preserves local project data): `node install.mjs --uninstall`

Restart Antigravity (or reload plugins) after installation.

---

## Quick Start

In your chosen main chat for a project, simply talk naturally:

- **Set up Coordinator & auto-organize**:
  - *"Make this chat the coordinator and organize the project hub."* / 「将此对话设为协调者，帮我自动整理一下项目空间」
- **Open the side panel**:
  - *"Open the project hub."* / 「打开项目空间」
- **Review progress across threads**:
  - *"Check progress across other chats in this project and update shared memory."*
- **Dispatch a follow-up to an existing thread**:
  - *"Send a follow-up to the implementation chat to add edge-case tests based on our latest conclusion."*
- **Draft before sending**:
  - *"Draft a handoff question for the review chat so I can edit it before sending."*
- **Start a new specialist thread**:
  - *"Create a new specialist chat in this project focused on performance profiling."*

---

## Repository Layout

```text
threads-for-antigravity/
├── install.mjs                              # Zero-dependency installer / uninstaller
├── LICENSE                                  # MIT License
├── README.md / README.en.md                 # Chinese & English documentation
└── plugins/
    └── project-director/
        ├── plugin.json                      # Antigravity plugin manifest
        ├── mcp_config.json                  # MCP server configuration
        ├── mcp_server.mjs                   # Zero-dependency stdio MCP server (8 tools)
        ├── lib/
        │   ├── project_store.mjs            # Shared store, rule sync & SQLite queries
        │   ├── sidechat.mjs                 # /btw side-chat & subagent classifier
        │   └── transcript.mjs               # Read-only transcript summary reader
        ├── sidecars/panel/
        │   ├── sidecar.json                 # Aux Pane sidecar manifest
        │   ├── package.json
        │   ├── main.mjs                     # Sidecar backend & native chat orchestration
        │   └── index.html                   # Side panel UI
        └── skills/project-director/
            └── SKILL.md                     # Coordinator & Project Hub skill instructions
```

### MCP Tools

| Tool | Purpose |
| --- | --- |
| `project_get_context` | Read project instructions, shared memory, pinned files, and sync status |
| `project_update_knowledge` | Update instructions/memory/pinned files and sync `.agents/rules/project-knowledge.md` |
| `project_list_chats` | List main chats scoped strictly to the current `project_id` (excluding `/btw` and subagents) |
| `project_read_chat` | Read recent turns from a chat in the same project (cross-project IDs are rejected) |
| `project_send_message` | Send a follow-up prompt directly to an existing specialist chat |
| `project_prepare_handoff` | Stage a draft handoff message at the top of the panel for review before sending |
| `project_new_chat` | Create a new specialist chat inside the current project |
| `project_manage_chat` | Set coordinator role, alias, role note, pin/hide, or exclude chats from collaboration |

---

## Local Data & Privacy

- **100% Local**: No external servers or telemetry. The plugin only reads local Antigravity state (`~/.gemini/antigravity/`) and your project workspace.
- **Storage Locations**:
  - Project instructions, memory, and metadata: `~/.gemini/config/project-director-data/`
  - Auto-synced workspace rule: `<workspace>/.agents/rules/project-knowledge.md` (added to `.git/info/exclude`)
- **Strict Project Isolation**: Cross-project chat reads and actions are rejected by `project_id`.

---

## License

[MIT License](LICENSE)
