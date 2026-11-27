// Shared Project Hub store: per-project instructions & knowledge, workspace rule sync,
// read-only SQLite chat listing, and lightweight queue (for new-chat / metadata fallback).
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbPath } from './sidechat.mjs';
import { ID_RE } from './transcript.mjs';

const RULE_FRONTMATTER = [
  '---',
  'trigger: always_on',
  'description: 项目空间（Project Hub）自动同步的项目说明、共享记忆、关键文件与协作分工',
  '---',
].join('\n');
const RULE_HEADER = '<!-- Auto-synced by Project Hub (项目空间). Edit via the side panel or project_update_knowledge. -->';
const RULE_REL = '.agents/rules/project-knowledge.md';
const MAX_RULE_BYTES = 18_000;

export const nowIso = () => new Date().toISOString();

export function getDataDir() {
  return process.env.PROJECT_DIRECTOR_DATA_DIR || join(homedir(), '.gemini', 'config', 'project-director-data');
}

export function getProjectsConfigDir() {
  return process.env.PROJECT_DIRECTOR_PROJECTS_DIR || join(homedir(), '.gemini', 'config', 'projects');
}

const sub = (name) => {
  const d = join(getDataDir(), name);
  mkdirSync(d, { recursive: true });
  return d;
};
export const queueDir = () => sub('queue');
export const processingDir = () => sub('processing');
export const receiptsDir = () => sub('receipts');
export const failedDir = () => sub('failed');

export function writeFileAtomic(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  writeFileSync(tmp, text, 'utf-8');
  renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath, obj) {
  writeFileAtomic(filePath, JSON.stringify(obj, null, 2));
}

export function enqueueRequest(req) {
  const request_id = randomUUID();
  writeJsonAtomic(join(queueDir(), `${request_id}.json`), { ...req, request_id, created_at: nowIso() });
  return request_id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForReceipt(request_id, timeoutMs = 12_000) {
  const rp = join(receiptsDir(), `${request_id}.json`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(rp)) {
      try { return JSON.parse(readFileSync(rp, 'utf-8')); } catch { /* retry */ }
    }
    await sleep(150);
  }
  try { renameSync(join(queueDir(), `${request_id}.json`), join(failedDir(), `${request_id}.json`)); } catch { /* claimed */ }
  if (existsSync(rp)) {
    try { return JSON.parse(readFileSync(rp, 'utf-8')); } catch { /* ignore */ }
  }
  return { ok: false, reason: 'sidecar_timeout', request_id };
}

export function listQueueFiles() {
  return readdirSync(queueDir()).filter((f) => f.endsWith('.json')).sort();
}

// ---------- Antigravity project config lookup ----------
export function readProjectConfig(projectId) {
  const empty = { project_id: String(projectId || ''), name: '', workspace_path: '' };
  if (!ID_RE.test(empty.project_id)) return empty;
  const p = join(getProjectsConfigDir(), `${empty.project_id}.json`);
  if (!existsSync(p)) return empty;
  try {
    const cfg = JSON.parse(readFileSync(p, 'utf-8'));
    let workspace_path = '';
    const uri = cfg?.projectResources?.resources?.[0]?.folderUri;
    if (typeof uri === 'string' && uri.startsWith('file://')) {
      workspace_path = fileURLToPath(uri);
    }
    return { project_id: empty.project_id, name: String(cfg.name || ''), workspace_path };
  } catch {
    return empty;
  }
}

export function findProjectIdByWorkspace(workspacePath) {
  if (!workspacePath) return '';
  let target;
  try { target = resolve(String(workspacePath)); } catch { return ''; }
  const dir = getProjectsConfigDir();
  if (!existsSync(dir)) return '';
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const pid = f.slice(0, -5);
    if (!ID_RE.test(pid)) continue;
    const cfg = readProjectConfig(pid);
    if (!cfg.workspace_path) continue;
    try {
      const wp = resolve(cfg.workspace_path);
      if (target === wp || target.startsWith(wp + '/')) return pid;
    } catch { /* ignore */ }
  }
  return '';
}

// ---------- Read-only SQLite helpers ----------
async function withSummaryDb(fn) {
  const p = dbPath();
  if (!existsSync(p)) return { ok: false, reason: 'db_missing' };
  const { DatabaseSync } = await import('node:sqlite');
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    try { return { ok: true, value: fn(db) }; } finally { db.close(); }
  } catch { /* fallback to temp copy */ }
  let tmp = '';
  try {
    tmp = mkdtempSync(join(tmpdir(), 'pd-proj-'));
    for (const ext of ['', '-wal', '-shm']) if (existsSync(p + ext)) copyFileSync(p + ext, join(tmp, 'c.db' + ext));
    const db = new DatabaseSync(join(tmp, 'c.db'), { readOnly: true });
    try { return { ok: true, value: fn(db) }; } finally { db.close(); }
  } catch (e) {
    return { ok: false, reason: 'db_unreadable', error: String(e?.message || e) };
  } finally {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

export async function resolveProjectIdFromDb(conversationId) {
  if (!ID_RE.test(String(conversationId || ''))) return '';
  const r = await withSummaryDb((db) =>
    db.prepare('SELECT project_id FROM conversation_summaries WHERE conversation_id = ?').get(conversationId)
  );
  const pid = r.ok ? String(r.value?.project_id || '') : '';
  return pid && !pid.startsWith('outside-') ? pid : '';
}

export async function listProjectChatsFromDb(projectId) {
  if (!ID_RE.test(String(projectId || '')) || String(projectId).startsWith('outside-')) {
    return { ok: false, chats: [] };
  }
  const r = await withSummaryDb((db) =>
    db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, status
      FROM conversation_summaries
      WHERE project_id = ?
        AND parent_conversation_id = ''
        AND agent_name = ''
        AND nesting_depth = 0
        AND battle_id = ''
        AND killed = 0
        AND conversation_id NOT IN (SELECT conversation_id FROM conversation_parents)
      ORDER BY last_modified_time DESC
    `).all(projectId)
  );
  if (!r.ok) return { ok: false, chats: [] };
  return {
    ok: true,
    chats: r.value.map((row) => ({
      conversation_id: String(row.conversation_id),
      title: String(row.title || ''),
      preview: String(row.preview || ''),
      step_count: Number(row.step_count || 0),
      last_modified_time: String(row.last_modified_time || ''),
      running: row.status === 'CASCADE_RUN_STATUS_RUNNING',
    })),
  };
}

// ---------- Per-project data store ----------
function projectDir(projectId) {
  const d = join(getDataDir(), 'projects', projectId);
  mkdirSync(d, { recursive: true });
  return d;
}

const DEFAULT_META = () => ({
  coordinator_id: '',
  sync_to_workspace: true,
  pinned_files: [],
  pinned_chats: [],
  aliases: {},
  role_notes: {},
  chat_titles: {},
  hidden_chats: [],
  excluded_chats: [],
  draft_handoff: null,
  updated_at: nowIso(),
});

export function loadProjectData(projectId) {
  const cfg = readProjectConfig(projectId);
  const dir = projectDir(projectId);
  const readText = (name) => {
    const p = join(dir, name);
    return existsSync(p) ? readFileSync(p, 'utf-8') : '';
  };
  let meta = DEFAULT_META();
  const mp = join(dir, 'meta.json');
  if (existsSync(mp)) {
    try {
      const raw = JSON.parse(readFileSync(mp, 'utf-8'));
      meta = {
        ...DEFAULT_META(),
        ...raw,
        pinned_files: Array.isArray(raw.pinned_files) ? raw.pinned_files : [],
        pinned_chats: Array.isArray(raw.pinned_chats) ? raw.pinned_chats : [],
        hidden_chats: Array.isArray(raw.hidden_chats) ? raw.hidden_chats : [],
        excluded_chats: Array.isArray(raw.excluded_chats) ? raw.excluded_chats : [],
        aliases: raw.aliases && typeof raw.aliases === 'object' ? raw.aliases : {},
        role_notes: raw.role_notes && typeof raw.role_notes === 'object' ? raw.role_notes : {},
        chat_titles: raw.chat_titles && typeof raw.chat_titles === 'object' ? raw.chat_titles : {},
        coordinator_id: String(raw.coordinator_id || ''),
      };
    } catch { /* use default */ }
  }
  return {
    project_id: projectId,
    project_name: cfg.name,
    workspace_path: cfg.workspace_path,
    instructions: readText('instructions.md'),
    knowledge: readText('knowledge.md'),
    workspace_rules: detectWorkspaceRules(cfg.workspace_path),
    meta,
  };
}

export function detectWorkspaceRules(workspacePath) {
  if (!workspacePath || !existsSync(workspacePath)) return [];
  const rules = [];
  const addIfFile = (label, filePath) => {
    if (!existsSync(filePath)) return;
    try {
      const st = statSync(filePath);
      if (st.isFile() && st.size > 0) rules.push({ name: label, path: filePath });
    } catch { /* ignore */ }
  };
  addIfFile('AGENTS.md', join(workspacePath, 'AGENTS.md'));
  addIfFile('GEMINI.md', join(workspacePath, 'GEMINI.md'));
  const rulesDir = join(workspacePath, '.agents', 'rules');
  if (existsSync(rulesDir)) {
    try {
      for (const f of readdirSync(rulesDir).sort()) {
        if (!f.endsWith('.md') || f === 'project-knowledge.md') continue;
        addIfFile(`.agents/rules/${f}`, join(rulesDir, f));
      }
    } catch { /* ignore */ }
  }
  return rules;
}

function truncateUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf-8') <= maxBytes) return str;
  const lines = str.split('\n');
  let acc = '';
  const suffix = '\n\n…（内容超出 18 KB 上限已截断，完整内容见项目空间）';
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf-8');
  for (const line of lines) {
    const next = acc ? `${acc}\n${line}` : line;
    if (Buffer.byteLength(next, 'utf-8') > budget) break;
    acc = next;
  }
  return (acc || str.slice(0, 4000)) + suffix;
}

function ensureGitExclude(workspacePath) {
  const infoDir = join(workspacePath, '.git', 'info');
  if (!existsSync(infoDir)) return;
  const excludePath = join(infoDir, 'exclude');
  let cur = '';
  try { if (existsSync(excludePath)) cur = readFileSync(excludePath, 'utf-8'); } catch { return; }
  const lines = cur.split('\n').map((l) => l.trim());
  if (lines.includes(RULE_REL)) return;
  const prefix = cur && !cur.endsWith('\n') ? '\n' : '';
  try { writeFileSync(excludePath, `${cur}${prefix}${RULE_REL}\n`, 'utf-8'); } catch { /* ignore */ }
}

export function formatDispatchedMessage({ sender = '协调者', topic = '', prompt = '', timeStr = '' } = {}) {
  const cleanPrompt = String(prompt || '').trim();
  const rawTopic = String(topic || '').trim() || cleanPrompt.split(/\r?\n/).find((l) => l.trim()) || '新追问';
  const cleanTopic = rawTopic.replace(/\s+/g, ' ').replace(/^[#>*\-\s]+/, '').trim().slice(0, 32) || '新追问';
  const summaryBase = cleanPrompt.replace(/\s+/g, ' ').trim();
  const cleanSummary = summaryBase.length > 140 ? summaryBase.slice(0, 140) + '…' : summaryBase;
  const t = timeStr || new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const isPanel = sender === '项目空间';
  const icon = isPanel ? '📋' : '📩';
  const headerLabel = isPanel ? '项目空间指令' : '来自协调者';
  const title = `${headerLabel}：${cleanTopic}`.slice(0, 60);
  const separatorBlock = `---\n\n> **${icon} ${headerLabel} · ${cleanTopic}**（${t}）\n> ${cleanSummary}`;
  const body = [
    `[${headerLabel}的新一轮消息 | ${t}]`,
    `主题：${cleanTopic}`,
    '',
    '【回复排版强制要求】由于本消息通过后台协作通道送达，界面不会显示发送方气泡。为了与你上一轮回答清晰区分，你**必须**在正式回复的最开头原样输出下面这几行 Markdown（不要加代码块包裹、不要省略 `---` 分隔线、也不要移到回复末尾），然后空一行再开始正文回答：',
    '',
    separatorBlock,
    '',
    '【本轮具体内容】',
    cleanPrompt,
  ].join('\n');
  return { title, body, topic: cleanTopic, separatorBlock };
}

export function syncWorkspaceRule(projectId) {
  const data = loadProjectData(projectId);
  const wp = data.workspace_path;
  if (!wp || !existsSync(wp)) return { synced: false, reason: 'no_workspace', rule_path: '', bytes: 0 };

  const rulePath = join(wp, '.agents', 'rules', 'project-knowledge.md');
  const removeIfOurs = () => {
    if (!existsSync(rulePath)) return false;
    try {
      const cur = readFileSync(rulePath, 'utf-8');
      if (cur.includes(RULE_HEADER)) { unlinkSync(rulePath); return true; }
    } catch { /* ignore */ }
    return false;
  };

  if (data.meta.sync_to_workspace === false) {
    const removed = removeIfOurs();
    return { synced: false, disabled: true, removed, rule_path: rulePath, bytes: 0 };
  }

  const instr = data.instructions.trim();
  const know = data.knowledge.trim();
  const files = data.meta.pinned_files.filter((f) => String(f || '').trim());
  const coordId = String(data.meta.coordinator_id || '');
  const excludedSet = new Set(data.meta.excluded_chats || []);
  const activeCoordId = coordId && !excludedSet.has(coordId) ? coordId : '';
  const roleEntries = Object.entries(data.meta.role_notes || {})
    .filter(([cid, note]) => cid !== activeCoordId && !excludedSet.has(cid) && String(note || '').trim());

  if (!instr && !know && !files.length && !activeCoordId && !roleEntries.length) {
    const removed = removeIfOurs();
    return { synced: false, empty: true, removed, rule_path: rulePath, bytes: 0 };
  }

  const labelOf = (cid) => data.meta.aliases?.[cid] || data.meta.chat_titles?.[cid] || cid.slice(0, 8);
  const parts = [RULE_FRONTMATTER, '', RULE_HEADER, `# 项目共享上下文（${data.project_name || projectId}）`];
  if (activeCoordId || roleEntries.length) {
    parts.push('', '## 协作角色');
    if (activeCoordId) {
      parts.push(`- **协调者**：${labelOf(activeCoordId)}（conversation_id: \`${activeCoordId}\`）——负责统筹全局、维护项目说明与共享记忆、跨对话查阅对比并分流任务，不在协调者对话内代替专题对话做深度审核、写代码或跑实验。`);
    }
    for (const [cid, note] of roleEntries) {
      parts.push(`- **${labelOf(cid)}**（conversation_id: \`${cid}\`）：${String(note).trim()}`);
    }
  }
  parts.push(
    '',
    '## 协作追问排版规范',
    '- 收到来自「协调者」或「项目空间」的后台追问消息时，聊天界面不会显示发送方气泡。为确保不同轮次的回答清晰可辨，**必须**在正式回复的最开头原样输出消息中给出的 `---` 分隔线与 `>` 摘要引用块，空一行后再写正文，切勿省略或后置。',
  );
  if (instr) parts.push('', '## 项目说明', instr);
  if (know) parts.push('', '## 共享记忆与当前进展', know);
  if (files.length) parts.push('', '## 关键文件', ...files.map((f) => `- \`${String(f).trim()}\``));

  const content = truncateUtf8Bytes(parts.join('\n') + '\n', MAX_RULE_BYTES);
  mkdirSync(join(wp, '.agents', 'rules'), { recursive: true });
  writeFileAtomic(rulePath, content);
  ensureGitExclude(wp);
  return { synced: true, rule_path: rulePath, bytes: Buffer.byteLength(content, 'utf-8') };
}

export function saveProjectData(projectId, { instructions, knowledge, append_knowledge, metaPatch } = {}) {
  const cur = loadProjectData(projectId);
  const dir = projectDir(projectId);
  if (instructions !== undefined) {
    writeFileAtomic(join(dir, 'instructions.md'), String(instructions));
  }
  if (knowledge !== undefined) {
    writeFileAtomic(join(dir, 'knowledge.md'), String(knowledge));
  } else if (append_knowledge !== undefined && String(append_knowledge).trim()) {
    const base = cur.knowledge.trimEnd();
    const next = base ? `${base}\n\n${String(append_knowledge).trim()}` : String(append_knowledge).trim();
    writeFileAtomic(join(dir, 'knowledge.md'), next + '\n');
  }
  const nextMeta = { ...cur.meta, ...(metaPatch || {}), updated_at: nowIso() };
  writeJsonAtomic(join(dir, 'meta.json'), nextMeta);
  const sync = syncWorkspaceRule(projectId);
  return { data: loadProjectData(projectId), sync };
}

export function applyChatUpdate(meta, cid, patch = {}) {
  const aliases = { ...(meta.aliases || {}) };
  if (patch.alias !== undefined) {
    if (String(patch.alias).trim()) aliases[cid] = String(patch.alias).trim();
    else delete aliases[cid];
  }
  const role_notes = { ...(meta.role_notes || {}) };
  if (patch.role_note !== undefined) {
    if (String(patch.role_note).trim()) role_notes[cid] = String(patch.role_note).trim();
    else delete role_notes[cid];
  }
  const chat_titles = { ...(meta.chat_titles || {}) };
  if (patch.title && String(patch.title).trim()) chat_titles[cid] = String(patch.title).trim();
  let coordinator_id = meta.coordinator_id || '';
  if (patch.set_coordinator === true) coordinator_id = cid;
  else if (patch.set_coordinator === false && coordinator_id === cid) coordinator_id = '';
  let pinned_chats = [...(meta.pinned_chats || [])];
  if (typeof patch.pinned === 'boolean') {
    pinned_chats = patch.pinned ? [...new Set([...pinned_chats, cid])] : pinned_chats.filter((x) => x !== cid);
  }
  let hidden_chats = [...(meta.hidden_chats || [])];
  if (typeof patch.hidden === 'boolean') {
    hidden_chats = patch.hidden ? [...new Set([...hidden_chats, cid])] : hidden_chats.filter((x) => x !== cid);
  }
  let excluded_chats = [...(meta.excluded_chats || [])];
  let draft_handoff = meta.draft_handoff || null;
  if (patch.excluded === true) {
    excluded_chats = [...new Set([...excluded_chats, cid])];
    pinned_chats = pinned_chats.filter((x) => x !== cid);
    hidden_chats = hidden_chats.filter((x) => x !== cid);
    delete aliases[cid];
    delete role_notes[cid];
    if (coordinator_id === cid) coordinator_id = '';
    if (draft_handoff?.target_conversation_id === cid) draft_handoff = null;
  } else if (patch.excluded === false) {
    excluded_chats = excluded_chats.filter((x) => x !== cid);
  }
  return { coordinator_id, aliases, role_notes, chat_titles, pinned_chats, hidden_chats, excluded_chats, draft_handoff };
}

export function mergeChatsWithMeta(rawChats, meta) {
  const pinnedSet = new Set(meta.pinned_chats || []);
  const hiddenSet = new Set(meta.hidden_chats || []);
  const excludedSet = new Set(meta.excluded_chats || []);
  const aliases = meta.aliases || {};
  const roleNotes = meta.role_notes || {};
  const coordId = String(meta.coordinator_id || '');
  const list = rawChats.map((c) => {
    const alias = String(aliases[c.conversation_id] || '');
    return {
      ...c,
      alias,
      is_coordinator: Boolean(coordId && coordId === c.conversation_id),
      role_note: String(roleNotes[c.conversation_id] || ''),
      pinned: pinnedSet.has(c.conversation_id),
      hidden: hiddenSet.has(c.conversation_id),
      excluded: excludedSet.has(c.conversation_id),
      display_name: alias || c.title || c.conversation_id.slice(0, 8),
      link: `conversation://${c.conversation_id}`,
    };
  });
  list.sort((a, b) => {
    if (a.is_coordinator !== b.is_coordinator) return a.is_coordinator ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return String(b.last_modified_time || '').localeCompare(String(a.last_modified_time || ''));
  });
  return list;
}

export function resolveProjectChat(chats, selector) {
  const sel = String(selector || '').trim();
  if (!sel) return { chat: null, ambiguous: [] };
  const byId = chats.find((c) => c.conversation_id === sel);
  if (byId) return { chat: byId, ambiguous: [] };
  const low = sel.toLowerCase();
  const byAlias = chats.filter((c) => c.alias && c.alias.toLowerCase() === low);
  if (byAlias.length === 1) return { chat: byAlias[0], ambiguous: [] };
  if (byAlias.length > 1) return { chat: null, ambiguous: byAlias };
  const byTitle = chats.filter((c) => c.title && c.title.toLowerCase() === low);
  if (byTitle.length === 1) return { chat: byTitle[0], ambiguous: [] };
  if (byTitle.length > 1) return { chat: null, ambiguous: byTitle };
  const byContains = chats.filter((c) => (c.display_name || '').toLowerCase().includes(low));
  if (byContains.length === 1) return { chat: byContains[0], ambiguous: [] };
  return { chat: null, ambiguous: byContains };
}
