// Classifies conversations as /btw side chats or subagents using Antigravity's own bookkeeping
// (~/.gemini/antigravity/conversation_summaries.db). Read-only; every failure degrades to a heuristic.
//  - side chat  : listed in table `conversation_parents` (child -> parent), has no row in `conversation_summaries`
//  - subagent   : row in `conversation_summaries` with non-empty `parent_conversation_id`, non-empty `agent_name`, `nesting_depth > 0`, or non-empty `battle_id`
// Fallback when the DB cannot be read: a transcript whose first step has step_index > 0 starts mid-stream,
// i.e. it was forked from a parent's context (what /btw does).
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ID_RE, getBrainDir, transcriptPath } from './transcript.mjs';

const TTL_MS = 3000;
let cache = { at: 0, value: null };

export function dbPath() {
  return process.env.PROJECT_DIRECTOR_SUMMARIES_DB || join(dirname(getBrainDir()), 'conversation_summaries.db');
}

async function openDb(path) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(path, { readOnly: true });
}

function readKinds(db) {
  const sideChats = new Map();
  const subagents = new Map();
  for (const r of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) {
    sideChats.set(String(r.conversation_id), String(r.parent_id));
  }
  for (const r of db.prepare(`
    SELECT conversation_id, parent_conversation_id, agent_name
    FROM conversation_summaries
    WHERE parent_conversation_id != ''
       OR agent_name != ''
       OR nesting_depth > 0
       OR battle_id != ''
  `).all()) {
    subagents.set(String(r.conversation_id), {
      parent_id: String(r.parent_conversation_id || ''),
      agent_name: String(r.agent_name || ''),
    });
  }
  return { sideChats, subagents };
}

async function loadKinds() {
  const path = dbPath();
  if (!existsSync(path)) return { ok: false, reason: 'db_missing', sideChats: new Map(), subagents: new Map() };
  // 1) direct read-only open
  try {
    const db = await openDb(path);
    try { return { ok: true, source: 'db', ...readKinds(db) }; } finally { db.close(); }
  } catch { /* fall through to copy */ }
  // 2) copy db (+wal/shm) to a temp dir and read the copy
  let tmp = '';
  try {
    tmp = mkdtempSync(join(tmpdir(), 'pd-sum-'));
    for (const ext of ['', '-wal', '-shm']) if (existsSync(path + ext)) copyFileSync(path + ext, join(tmp, 'c.db' + ext));
    const db = await openDb(join(tmp, 'c.db'));
    try { return { ok: true, source: 'db-copy', ...readKinds(db) }; } finally { db.close(); }
  } catch (e) {
    return { ok: false, reason: 'db_unreadable', error: String(e.message || e), sideChats: new Map(), subagents: new Map() };
  } finally {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

export async function getConversationKinds() {
  if (cache.value && Date.now() - cache.at < TTL_MS) return cache.value;
  const value = await loadKinds();
  cache = { at: Date.now(), value };
  return value;
}

// First transcript step starts mid-stream (step_index > 0): the conversation was forked from a parent's context.
export function startsMidStream(conversationId) {
  if (!ID_RE.test(String(conversationId || ''))) return false;
  const p = transcriptPath(conversationId);
  if (!existsSync(p)) return false;
  let fd;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.slice(0, n).toString('utf-8').split('\n')[0];
    const s = JSON.parse(line);
    return Number.isInteger(s.step_index) && s.step_index > 0;
  } catch { return false; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

// -> { is_side_chat, side_chat_parent, is_subagent, agent_name, basis: 'db' | 'heuristic' }
export function classifyWith(kinds, conversationId) {
  const sideParent = kinds.sideChats.get(conversationId);
  const subInfo = kinds.subagents.get(conversationId);
  if (kinds.ok) {
    return {
      is_side_chat: sideParent !== undefined,
      side_chat_parent: sideParent || '',
      is_subagent: subInfo !== undefined,
      agent_name: subInfo?.agent_name || '',
      basis: 'db',
    };
  }
  return { is_side_chat: startsMidStream(conversationId), side_chat_parent: '', is_subagent: false, agent_name: '', basis: 'heuristic' };
}

export async function classifyConversation(conversationId) {
  return classifyWith(await getConversationKinds(), conversationId);
}
