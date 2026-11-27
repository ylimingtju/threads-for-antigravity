// Read-only transcript reader for Project Hub.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const BACK_LINK_RE = /\n*\s*\[← 返回总讨论\]\(conversation:\/\/[^)]*\)\s*$/;

export function getBrainDir() {
  if (process.env.PROJECT_DIRECTOR_BRAIN_DIR) return process.env.PROJECT_DIRECTOR_BRAIN_DIR;
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const brain = join(dirname(d), 'brain');
      if (existsSync(brain)) return brain;
      break;
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function transcriptPath(conversationId) {
  return join(getBrainDir(), conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

function parseLines(path) {
  const raw = readFileSync(path, 'utf-8');
  const steps = [];
  for (const l of raw.split('\n')) {
    if (!l.trim()) continue;
    try {
      const s = JSON.parse(l);
      if (s && typeof s === 'object') steps.push(s);
    } catch { /* ignore partial tail line */ }
  }
  return steps;
}

const toolCallsOf = (s) => (Array.isArray(s.tool_calls) ? s.tool_calls : []);
const oneLine = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
const stripWrapper = (t) => String(t || '')
  .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ')
  .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, ' ')
  .replace(/<\/?USER_REQUEST>/g, ' ')
  .replace(BACK_LINK_RE, '')
  .trim();

export function readTranscriptSummary(conversationId) {
  const empty = { exists: false, step_count: 0, mtime_ms: 0, last_step_at: '', first_user_preview: '', last_reply_preview: '' };
  if (!ID_RE.test(String(conversationId || ''))) return empty;
  const path = transcriptPath(conversationId);
  if (!existsSync(path)) return empty;
  let steps;
  try { steps = parseLines(path); } catch { return empty; }
  let mtime_ms = 0;
  try { mtime_ms = statSync(path).mtimeMs; } catch { /* ignore */ }
  const out = { ...empty, exists: true, step_count: steps.length, mtime_ms };
  if (!steps.length) return out;
  out.last_step_at = steps[steps.length - 1].created_at || '';

  const firstUser = steps.find((s) => s.type === 'USER_INPUT');
  if (firstUser) out.first_user_preview = oneLine(stripWrapper(firstUser.content), 120);

  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.type === 'PLANNER_RESPONSE' && toolCallsOf(s).length === 0 && String(s.content || '').trim()) {
      out.last_reply_preview = oneLine(stripWrapper(s.content), 240);
      break;
    }
  }
  return out;
}

export function readRecentTurns(conversationId, maxTurns = 4) {
  if (!ID_RE.test(String(conversationId || ''))) return [];
  const path = transcriptPath(conversationId);
  if (!existsSync(path)) return [];
  let steps;
  try { steps = parseLines(path); } catch { return []; }
  const picked = steps.filter((s) =>
    s.type === 'USER_INPUT' ||
    (s.type === 'PLANNER_RESPONSE' && toolCallsOf(s).length === 0 && String(s.content || '').trim())
  );
  return picked.slice(-Math.max(1, maxTurns) * 2).map((s) => ({
    step_index: s.step_index,
    role: s.type === 'USER_INPUT' ? 'user' : 'assistant',
    created_at: s.created_at || '',
    content: stripWrapper(s.content).slice(0, 4000),
  }));
}
