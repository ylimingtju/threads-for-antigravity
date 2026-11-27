// Project Hub sidecar backend: Claude Projects-style side panel.
// Supports get-conversation-metadata, new-conversation, and direct send-message with turn-separator formatting.
import { SidecarApp } from 'sidecar_sdk';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, renameSync, statSync, unlinkSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyChatUpdate, failedDir, formatDispatchedMessage, listProjectChatsFromDb, listQueueFiles, loadProjectData,
  mergeChatsWithMeta, processingDir, queueDir, receiptsDir, resolveProjectIdFromDb, saveProjectData, writeJsonAtomic,
} from '../../lib/project_store.mjs';
import { classifyConversation, classifyWith, getConversationKinds } from '../../lib/sidechat.mjs';
import { ID_RE, getBrainDir, readTranscriptSummary, transcriptPath } from '../../lib/transcript.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FALLBACK_EXE = join(homedir(), '.gemini', 'antigravity', 'bin', process.platform === 'win32' ? 'agentapi.exe' : 'agentapi');
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const STALE_MS = 30_000;

function runAgentApi(args, { projectId } = {}) {
  const env = { ...process.env };
  if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || FALLBACK_EXE;
  const execArgs = exe ? ['agentapi', ...args] : args;
  const res = { ok: false, stdout: '', stderr: '', parsed: null };
  try {
    res.stdout = execFileSync(file, execArgs, { encoding: 'utf-8', env, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
    res.ok = true;
  } catch (e) {
    res.stdout = String(e.stdout || '');
    res.stderr = String(e.stderr || e.message || '');
  }
  try { res.parsed = res.stdout.trim() ? JSON.parse(res.stdout) : null; } catch { /* ignore */ }
  if (res.ok && res.parsed?.error) res.ok = false;
  return res;
}

const metaCache = new Map();
function extractMeta(parsed, convId = '') {
  const r = parsed?.response?.conversationMetadata || parsed?.response?.conversation_metadata || parsed?.response || {};
  const md = r.metadata || r;
  const parent = String(md.parentConversationId || md.parent_conversation_id || '');
  const root = String(md.rootConversationId || md.root_conversation_id || '');
  const agentName = String(md.agentName || md.agent_name || '');
  const nestingDepth = Number(md.nestingDepth || md.nesting_depth || 0);
  const battleId = String(md.battleId || md.battle_id || '');
  return {
    title: String(md.title || md.summary || md.name || r.title || r.summary || ''),
    projectId: String(md.projectId || md.project_id || ''),
    agentName,
    isSubagent: Boolean(parent || agentName || nestingDepth > 0 || battleId || md.isSubagent || md.is_subagent || (root && convId && root !== convId)),
  };
}
function fetchMetadataAsync(conv) {
  return new Promise((resolve) => {
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || FALLBACK_EXE;
    const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', conv];
    execFile(file, args, { encoding: 'utf-8', timeout: 3500, env: process.env }, (err, stdout) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout || '{}'); } catch { /* ignore */ }
      if (err || parsed?.error) return resolve(null);
      resolve(extractMeta(parsed, conv));
    });
  });
}
async function ensureMeta(conv) {
  if (!ID_RE.test(conv || '')) return null;
  const hit = metaCache.get(conv);
  if (hit?.value && Date.now() - hit.at < 60_000) return hit.value;
  const v = await fetchMetadataAsync(conv);
  metaCache.set(conv, { at: Date.now(), value: v || hit?.value || null });
  return metaCache.get(conv)?.value || null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

async function listChatsFallback(projectId) {
  const kinds = await getConversationKinds();
  const brain = getBrainDir();
  const entries = [];
  for (const id of readdirSync(brain)) {
    if (!ID_RE.test(id)) continue;
    let mtimeMs;
    try { mtimeMs = statSync(transcriptPath(id)).mtimeMs; } catch { continue; }
    const cls = classifyWith(kinds, id);
    if (cls.is_side_chat || cls.is_subagent) continue;
    entries.push({ id, mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const metas = await mapLimit(entries.slice(0, 200), 6, async ({ id }) => ({ id, meta: await ensureMeta(id) }));
  const chats = [];
  for (const { id, meta } of metas) {
    if (!meta || meta.projectId !== projectId || meta.isSubagent) continue;
    const tr = readTranscriptSummary(id);
    if (!tr.step_count) continue;
    chats.push({
      conversation_id: id,
      title: meta.title || '',
      preview: tr.first_user_preview || '',
      step_count: tr.step_count,
      last_modified_time: tr.last_step_at || '',
      running: false,
    });
  }
  return chats;
}

function execNewChat({ project_id, title, prompt, alias, role_note, model }) {
  if (!ID_RE.test(String(project_id || '')) || String(project_id).startsWith('outside-')) {
    return { ok: false, reason: 'invalid_project_id' };
  }
  const args = ['new-conversation'];
  if (model) args.push(`--model=${model}`);
  if (title) args.push(`--title=${title}`);
  args.push('--', String(prompt || '').trim());
  const r = runAgentApi(args, { projectId: project_id });
  if (!r.ok) return { ok: false, reason: 'agentapi_failed', error: (r.parsed?.error || r.stderr || r.stdout || '').toString().slice(0, 400) };
  const m = r.stdout.match(UUID_RE);
  if (!m) return { ok: false, reason: 'no_conversation_id_in_output', stdout: r.stdout.slice(0, 300) };
  const conversation_id = m[0];
  if ((alias && String(alias).trim()) || (role_note && String(role_note).trim()) || (title && String(title).trim())) {
    const cur = loadProjectData(project_id);
    const metaPatch = {};
    if (alias && String(alias).trim()) metaPatch.aliases = { ...cur.meta.aliases, [conversation_id]: String(alias).trim() };
    if (role_note && String(role_note).trim()) metaPatch.role_notes = { ...cur.meta.role_notes, [conversation_id]: String(role_note).trim() };
    if (title && String(title).trim()) metaPatch.chat_titles = { ...cur.meta.chat_titles, [conversation_id]: String(title).trim() };
    saveProjectData(project_id, { metaPatch });
  }
  return { ok: true, conversation_id };
}

async function execSendMessage({ project_id, conversation_id, prompt, topic = '', sender = '协调者' }) {
  if (!ID_RE.test(String(project_id || '')) || String(project_id).startsWith('outside-')) {
    return { ok: false, reason: 'invalid_project_id' };
  }
  if (!ID_RE.test(String(conversation_id || ''))) {
    return { ok: false, reason: 'invalid_conversation_id' };
  }
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) return { ok: false, reason: 'empty_prompt', error: 'prompt 不能为空' };

  const cur = loadProjectData(project_id);
  if ((cur.meta.excluded_chats || []).includes(conversation_id)) {
    return { ok: false, reason: 'chat_excluded', error: '该对话已移出本项目协作' };
  }
  const dbPid = await resolveProjectIdFromDb(conversation_id);
  const targetPid = dbPid || (await ensureMeta(conversation_id))?.projectId || '';
  if (targetPid && targetPid !== project_id) {
    return { ok: false, reason: 'project_mismatch', error: '目标对话属于其他项目' };
  }

  const { title, body, topic: cleanTopic } = formatDispatchedMessage({ sender, topic, prompt: cleanPrompt });
  const r = runAgentApi(['send-message', `--title=${title}`, conversation_id, body], { projectId: project_id });
  if (!r.ok) {
    return { ok: false, reason: 'agentapi_failed', error: (r.parsed?.error || r.stderr || r.stdout || '').toString().slice(0, 400) };
  }
  if (cur.meta.draft_handoff?.target_conversation_id === conversation_id) {
    saveProjectData(project_id, { metaPatch: { draft_handoff: null } });
  }
  return { ok: true, conversation_id, title, topic: cleanTopic };
}

// ---------- lightweight queue drainer (new-conversation, resolve-meta, list-chats-fallback) ----------
let draining = false;
async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    for (const f of listQueueFiles()) {
      const qp = join(queueDir(), f);
      const pp = join(processingDir(), f);
      try { renameSync(qp, pp); } catch { continue; }
      let req = null;
      try {
        req = JSON.parse(readFileSync(pp, 'utf-8'));
        if (Date.now() - Date.parse(req.created_at || 0) > STALE_MS) {
          renameSync(pp, join(failedDir(), f));
          continue;
        }
        let receipt;
        if (req.type === 'resolve-meta') {
          const meta = await ensureMeta(req.conversation_id);
          receipt = meta ? { ok: true, metadata: meta } : { ok: false, reason: 'metadata_unavailable' };
        } else if (req.type === 'new-conversation') {
          receipt = execNewChat(req);
        } else if (req.type === 'send-message') {
          receipt = await execSendMessage(req);
        } else if (req.type === 'list-chats-fallback') {
          receipt = { ok: true, chats: await listChatsFallback(req.project_id) };
        } else {
          receipt = { ok: false, reason: 'unknown_request_type' };
        }
        writeJsonAtomic(join(receiptsDir(), `${req.request_id}.json`), receipt);
      } catch (e) {
        if (req?.request_id) writeJsonAtomic(join(receiptsDir(), `${req.request_id}.json`), { ok: false, reason: 'sidecar_error', error: String(e.message || e) });
      } finally {
        try { unlinkSync(pp); } catch { /* ignore */ }
      }
    }
  } finally {
    draining = false;
  }
}
function cleanupOld() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const dir of [receiptsDir(), failedDir()]) {
    for (const f of readdirSync(dir)) {
      try { if (statSync(join(dir, f)).mtimeMs < cutoff) unlinkSync(join(dir, f)); } catch { /* ignore */ }
    }
  }
}
cleanupOld();
setInterval(() => { drainQueue().catch(() => {}); }, 400);
try { watch(queueDir(), () => { drainQueue().catch(() => {}); }); } catch { /* ignore */ }

// ---------- Project Hub API ----------
async function resolveCurrentProjectId(conversationId) {
  const meta = await ensureMeta(conversationId);
  const pid = meta?.projectId || (await resolveProjectIdFromDb(conversationId));
  return { projectId: pid && !pid.startsWith('outside-') ? pid : '', meta };
}

async function getProjectBoard(conversationId) {
  const kind = await classifyConversation(conversationId);
  const { projectId, meta } = await resolveCurrentProjectId(conversationId);
  const isBackgroundAgent = Boolean(kind.is_subagent || meta?.isSubagent);
  const agentName = kind.agent_name || meta?.agentName || '';
  if (!projectId) {
    return {
      inProject: false,
      currentConversationId: conversationId,
      currentIsSideChat: kind.is_side_chat,
      currentIsBackgroundAgent: isBackgroundAgent,
      currentAgentName: agentName,
    };
  }
  const data = loadProjectData(projectId);
  const dbRes = await listProjectChatsFromDb(projectId);
  const rawChats = dbRes.ok ? dbRes.chats : await listChatsFallback(projectId);

  if (ID_RE.test(conversationId) && !kind.is_side_chat && !isBackgroundAgent && !rawChats.some((c) => c.conversation_id === conversationId)) {
    const tr = readTranscriptSummary(conversationId);
    rawChats.unshift({
      conversation_id: conversationId,
      title: meta?.title || '',
      preview: tr.first_user_preview || '',
      step_count: tr.step_count,
      last_modified_time: tr.last_step_at || new Date().toISOString(),
      running: false,
    });
  }

  const chats = mergeChatsWithMeta(rawChats, data.meta);
  return {
    inProject: true,
    currentConversationId: conversationId,
    currentIsSideChat: kind.is_side_chat,
    currentIsBackgroundAgent: isBackgroundAgent,
    currentAgentName: agentName,
    currentIsExcluded: data.meta.excluded_chats.includes(conversationId),
    project: {
      project_id: data.project_id,
      project_name: data.project_name,
      workspace_path: data.workspace_path,
      coordinator_id: data.meta.coordinator_id || '',
      instructions: data.instructions,
      knowledge: data.knowledge,
      workspace_rules: data.workspace_rules || [],
      pinned_files: data.meta.pinned_files,
      sync_to_workspace: data.meta.sync_to_workspace,
      draft_handoff: data.meta.draft_handoff,
    },
    chats,
  };
}

const app = new SidecarApp();
app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api('/api/project', async (data) => getProjectBoard(String(data.conversationId || app.config.conversationId || '')), 'GET');

app.api('/api/knowledge', (data) => {
  const pid = String(data.projectId || '');
  if (!ID_RE.test(pid)) return { ok: false, reason: 'invalid_project_id' };
  const metaPatch = {};
  if (typeof data.sync_to_workspace === 'boolean') metaPatch.sync_to_workspace = data.sync_to_workspace;
  if (Array.isArray(data.pinned_files)) metaPatch.pinned_files = data.pinned_files;
  const { sync } = saveProjectData(pid, {
    instructions: data.instructions,
    knowledge: data.knowledge,
    metaPatch,
  });
  return { ok: true, sync };
}, 'POST');

app.api('/api/chat', (data) => {
  const pid = String(data.projectId || '');
  const cid = String(data.conversationId || '');
  if (!ID_RE.test(pid) || !ID_RE.test(cid)) return { ok: false, reason: 'invalid_id' };
  const cur = loadProjectData(pid).meta;
  const patch = applyChatUpdate(cur, cid, {
    alias: data.alias,
    role_note: data.role_note,
    title: data.title,
    set_coordinator: data.set_coordinator,
    pinned: data.pinned,
    hidden: data.hidden,
    excluded: data.excluded,
  });
  saveProjectData(pid, { metaPatch: patch });
  return { ok: true };
}, 'POST');

app.api('/api/handoff/clear', (data) => {
  const pid = String(data.projectId || '');
  if (!ID_RE.test(pid)) return { ok: false, reason: 'invalid_project_id' };
  saveProjectData(pid, { metaPatch: { draft_handoff: null } });
  return { ok: true };
}, 'POST');

app.api('/api/new-chat', (data) => execNewChat({
  project_id: String(data.projectId || ''),
  title: String(data.title || ''),
  prompt: String(data.prompt || ''),
  alias: String(data.alias || ''),
  role_note: String(data.role_note || ''),
  model: String(data.model || ''),
}), 'POST');

app.api('/api/send-message', async (data) => execSendMessage({
  project_id: String(data.projectId || ''),
  conversation_id: String(data.conversationId || ''),
  prompt: String(data.prompt || ''),
  topic: String(data.topic || ''),
  sender: String(data.sender || '项目空间'),
}), 'POST');

await app.run();
