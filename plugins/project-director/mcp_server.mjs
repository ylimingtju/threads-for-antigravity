// Project Hub MCP server (stdio, zero dependencies).
// Claude Projects-style: shared project instructions & knowledge, same-project chat listing/reading,
// direct follow-up dispatch (with turn-separator formatting), handoff drafts, and native new-chat creation via Sidecar.
import { createInterface } from 'node:readline';
import {
  applyChatUpdate, enqueueRequest, findProjectIdByWorkspace, listProjectChatsFromDb, loadProjectData,
  mergeChatsWithMeta, nowIso, readProjectConfig, resolveProjectChat, resolveProjectIdFromDb,
  saveProjectData, waitForReceipt,
} from './lib/project_store.mjs';
import { ID_RE, readRecentTurns } from './lib/transcript.mjs';

const PANEL = 'sidecar://project-director/panel/';
const str = { type: 'string' };

const TOOLS = [
  {
    name: 'project_get_context',
    description: '读取当前项目的共享说明（instructions）、共享记忆（knowledge）、关键文件及工作区同步规则路径。',
    inputSchema: { type: 'object', properties: { conversation_id: str, workspace_path: str, project_id: str } },
  },
  {
    name: 'project_update_knowledge',
    description: '更新项目的共享说明、共享记忆或关键文件，并自动同步到工作区 .agents/rules/project-knowledge.md，让本项目所有对话自动共享。',
    inputSchema: { type: 'object', properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      instructions: str, knowledge: str, append_knowledge: str,
      pinned_files: { type: 'array', items: str }, sync_to_workspace: { type: 'boolean' },
    } },
  },
  {
    name: 'project_list_chats',
    description: '列出当前项目下的所有主对话（严格按 project_id 过滤，自动排除 /btw 旁支聊天和子智能体）。',
    inputSchema: { type: 'object', properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      include_hidden: { type: 'boolean' }, include_excluded: { type: 'boolean' },
    } },
  },
  {
    name: 'project_read_chat',
    description: '读取本项目下指定对话的最近几轮原文。严格限定同一项目，跨项目 ID 会被拒绝。',
    inputSchema: { type: 'object', required: ['target_chat'], properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      target_chat: str, max_turns: { type: 'number' },
    } },
  },
  {
    name: 'project_send_message',
    description: '直接向本项目内某个已有的专题对话发送新一轮追问或派发任务（免用户复制粘贴，立即唤醒目标对话执行；系统会自动附加轮次分隔排版要求，避免回复与上一轮粘连）。可选同步追加共享记忆（knowledge_note）。',
    inputSchema: { type: 'object', required: ['target_chat', 'prompt'], properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      target_chat: str,
      topic: { type: 'string', description: '简短主题（建议 6-20 字），会显示在目标对话新一轮回复开头的分隔标题中。' },
      prompt: str,
      knowledge_note: str,
    } },
  },
  {
    name: 'project_prepare_handoff',
    description: '仅在用户明确要求“先草拟给我看、我自己改完再发”时使用：把待发送提问暂存到项目空间顶部，方便用户审阅或「复制并打开」。常规追问/派活请直接用 project_send_message。',
    inputSchema: { type: 'object', required: ['target_chat', 'prompt'], properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      target_chat: str, prompt: str, knowledge_note: str,
    } },
  },
  {
    name: 'project_new_chat',
    description: '在当前项目下新开一个专题对话（原生首条用户消息气泡）。仅在用户明确同意开新对话时使用。',
    inputSchema: { type: 'object', required: ['title', 'prompt'], properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      title: str, prompt: str, alias: str, role_note: str, model: str,
    } },
  },
  {
    name: 'project_manage_chat',
    description: '管理本项目对话的角色（设为/取消协调者）、一句话分工（role_note）、简称（alias）、星标置顶（pinned）、隐藏（hidden）或移出本项目协作（excluded: true 清掉分工并移出协作，false 重新加入；不删除原对话）。支持传 target_chat 单个更新，或传 updates 数组批量整理多个对话。',
    inputSchema: { type: 'object', properties: {
      conversation_id: str, workspace_path: str, project_id: str,
      target_chat: str, alias: str, role_note: str, set_coordinator: { type: 'boolean' },
      pinned: { type: 'boolean' }, hidden: { type: 'boolean' }, excluded: { type: 'boolean' },
      updates: {
        type: 'array',
        description: '批量更新列表，每项包含 target_chat 及要更新的字段（alias / role_note / set_coordinator / pinned / hidden / excluded）。',
        items: {
          type: 'object',
          required: ['target_chat'],
          properties: {
            target_chat: str, alias: str, role_note: str,
            set_coordinator: { type: 'boolean' }, pinned: { type: 'boolean' },
            hidden: { type: 'boolean' }, excluded: { type: 'boolean' },
          },
        },
      },
    } },
  },
];

async function resolveProjectContext(a = {}) {
  let pid = String(a.project_id || '');
  if (pid && !pid.startsWith('outside-') && ID_RE.test(pid)) return pid;

  const cid = String(a.conversation_id || '');
  if (ID_RE.test(cid)) {
    pid = await resolveProjectIdFromDb(cid);
    if (pid) return pid;
  }
  if (a.workspace_path) {
    pid = findProjectIdByWorkspace(a.workspace_path);
    if (pid) return pid;
  }
  if (ID_RE.test(cid)) {
    const rid = enqueueRequest({ type: 'resolve-meta', conversation_id: cid });
    const r = await waitForReceipt(rid, 3000);
    const metaPid = String(r?.metadata?.projectId || '');
    if (metaPid && !metaPid.startsWith('outside-')) return metaPid;
  }
  throw new Error('无法确定当前所属项目（请传入 conversation_id 或 workspace_path，且不能在未绑定项目的独立对话中使用）。');
}

async function getProjectChats(projectId, { includeHidden = false, includeExcluded = false } = {}) {
  const data = loadProjectData(projectId);
  let raw = null;
  const dbRes = await listProjectChatsFromDb(projectId);
  if (dbRes.ok) {
    raw = dbRes.chats;
  } else {
    const rid = enqueueRequest({ type: 'list-chats-fallback', project_id: projectId });
    const r = await waitForReceipt(rid, 10_000);
    if (!r.ok) throw new Error(r.reason === 'sidecar_timeout' ? `无法读取对话列表，请先打开 ${PANEL} 面板后重试。` : (r.error || '读取对话列表失败'));
    raw = r.chats || [];
  }
  const merged = mergeChatsWithMeta(raw, data.meta);
  const chats = merged.filter((c) => (includeExcluded || !c.excluded) && (includeHidden || !c.hidden));
  return { data, chats, allChats: merged };
}

function pickChat(allChats, selector) {
  const { chat, ambiguous } = resolveProjectChat(allChats, selector);
  if (chat) return chat;
  if (ambiguous.length) {
    const opts = ambiguous.map((c) => `${c.display_name}(${c.conversation_id})`).join(', ');
    throw new Error(`「${selector}」匹配到多个对话：${opts}，请用更精确的名称或对话 ID。`);
  }
  return null;
}

async function callTool(name, a = {}) {
  const projectId = await resolveProjectContext(a);

  if (name === 'project_get_context') {
    const d = loadProjectData(projectId);
    const coordId = d.meta.coordinator_id || '';
    const coordName = coordId ? (d.meta.aliases?.[coordId] || d.meta.chat_titles?.[coordId] || coordId.slice(0, 8)) : '';
    return {
      project_id: d.project_id,
      project_name: d.project_name,
      workspace_path: d.workspace_path,
      coordinator_id: coordId,
      coordinator_name: coordName,
      current_role: coordId && a.conversation_id === coordId ? 'coordinator' : 'chat',
      role_notes: d.meta.role_notes || {},
      instructions: d.instructions,
      knowledge: d.knowledge,
      workspace_rules: d.workspace_rules || [],
      has_knowledge: Boolean(d.instructions.trim() || d.knowledge.trim() || d.meta.pinned_files.length),
      pinned_files: d.meta.pinned_files,
      sync_to_workspace: d.meta.sync_to_workspace,
      synced_rule_path: d.workspace_path ? `${d.workspace_path}/.agents/rules/project-knowledge.md` : '',
      panel: PANEL,
    };
  }

  if (name === 'project_update_knowledge') {
    const metaPatch = {};
    if (Array.isArray(a.pinned_files)) metaPatch.pinned_files = a.pinned_files;
    if (typeof a.sync_to_workspace === 'boolean') metaPatch.sync_to_workspace = a.sync_to_workspace;
    const { sync } = saveProjectData(projectId, {
      instructions: a.instructions,
      knowledge: a.knowledge,
      append_knowledge: a.append_knowledge,
      metaPatch,
    });
    return { ok: true, project_id: projectId, synced: sync.synced, rule_path: sync.rule_path, bytes: sync.bytes, panel: PANEL };
  }

  if (name === 'project_list_chats') {
    const { data, chats } = await getProjectChats(projectId, { includeHidden: !!a.include_hidden, includeExcluded: !!a.include_excluded });
    return {
      project_id: projectId,
      project_name: data.project_name,
      coordinator_id: data.meta.coordinator_id || '',
      panel: PANEL,
      chats: chats.map((c) => ({
        conversation_id: c.conversation_id,
        display_name: c.display_name,
        title: c.title,
        alias: c.alias,
        is_coordinator: c.is_coordinator,
        role_note: c.role_note,
        pinned: c.pinned,
        running: c.running,
        step_count: c.step_count,
        last_modified_time: c.last_modified_time,
        preview: c.preview,
        link: c.link,
      })),
    };
  }

  if (name === 'project_read_chat') {
    const { allChats } = await getProjectChats(projectId, { includeHidden: true });
    const chat = pickChat(allChats, a.target_chat);
    if (!chat) {
      if (ID_RE.test(String(a.target_chat || ''))) {
        const foreignPid = await resolveProjectIdFromDb(a.target_chat);
        if (foreignPid && foreignPid !== projectId) {
          return { ok: false, reason: 'project_mismatch', detail: '目标对话属于其他项目，已拒绝读取。' };
        }
      }
      throw new Error(`在本项目中找不到对话「${a.target_chat}」。`);
    }
    if (chat.excluded) {
      return { ok: false, reason: 'chat_excluded', detail: '该对话已移出本项目协作；如需重新纳入，请在项目空间面板将其重新加入。' };
    }
    return {
      ok: true,
      conversation_id: chat.conversation_id,
      display_name: chat.display_name,
      title: chat.title,
      link: chat.link,
      turns: readRecentTurns(chat.conversation_id, a.max_turns || 4),
    };
  }

  if (name === 'project_send_message') {
    const { allChats } = await getProjectChats(projectId, { includeHidden: true });
    const chat = pickChat(allChats, a.target_chat);
    if (!chat) {
      if (ID_RE.test(String(a.target_chat || ''))) {
        const foreignPid = await resolveProjectIdFromDb(a.target_chat);
        if (foreignPid && foreignPid !== projectId) {
          return { ok: false, reason: 'project_mismatch', detail: '目标对话属于其他项目，已拒绝操作。' };
        }
      }
      throw new Error(`在本项目中找不到对话「${a.target_chat}」。`);
    }
    if (chat.excluded) {
      return { ok: false, reason: 'chat_excluded', detail: '该对话已移出本项目协作；如需重新纳入，请在项目空间面板将其重新加入。' };
    }
    if (a.conversation_id && chat.conversation_id === a.conversation_id) {
      return { ok: false, reason: 'cannot_send_to_self', detail: '不能向当前对话自身派发追问，请指定其他专题对话。' };
    }
    const prompt = String(a.prompt || '').trim();
    if (!prompt) throw new Error('prompt 不能为空');
    const hasNote = Boolean(a.knowledge_note && String(a.knowledge_note).trim());
    if (hasNote) {
      saveProjectData(projectId, { append_knowledge: a.knowledge_note });
    }
    const rid = enqueueRequest({
      type: 'send-message',
      project_id: projectId,
      conversation_id: chat.conversation_id,
      prompt,
      topic: String(a.topic || ''),
      sender: '协调者',
    });
    const receipt = await waitForReceipt(rid, 15_000);
    if (receipt.ok) {
      return {
        ok: true,
        target_conversation_id: chat.conversation_id,
        target_name: chat.display_name,
        link: chat.link,
        title: receipt.title,
        topic: receipt.topic,
        knowledge_updated: hasNote,
      };
    }
    if (receipt.reason === 'sidecar_timeout') {
      return { ok: false, reason: 'sidecar_not_running', hint: `请先打开 ${PANEL} 面板后重试。` };
    }
    return { ok: false, ...receipt };
  }

  if (name === 'project_prepare_handoff') {
    const { data, allChats } = await getProjectChats(projectId, { includeHidden: true });
    const chat = pickChat(allChats, a.target_chat);
    if (!chat) {
      if (ID_RE.test(String(a.target_chat || ''))) {
        const foreignPid = await resolveProjectIdFromDb(a.target_chat);
        if (foreignPid && foreignPid !== projectId) {
          return { ok: false, reason: 'project_mismatch', detail: '目标对话属于其他项目，已拒绝操作。' };
        }
      }
      throw new Error(`在本项目中找不到对话「${a.target_chat}」。`);
    }
    if (chat.excluded) {
      return { ok: false, reason: 'chat_excluded', detail: '该对话已移出本项目协作；如需重新纳入，请在项目空间面板将其重新加入。' };
    }
    const prompt = String(a.prompt || '').trim();
    if (!prompt) throw new Error('prompt 不能为空');
    const handoff = {
      target_conversation_id: chat.conversation_id,
      target_name: chat.display_name,
      prompt,
      created_at: nowIso(),
    };
    saveProjectData(projectId, {
      append_knowledge: a.knowledge_note,
      metaPatch: { draft_handoff: handoff },
    });
    return {
      ok: true,
      target_conversation_id: chat.conversation_id,
      target_name: chat.display_name,
      link: chat.link,
      prompt,
      knowledge_updated: Boolean(a.knowledge_note && String(a.knowledge_note).trim()),
      panel: PANEL,
    };
  }

  if (name === 'project_new_chat') {
    const rid = enqueueRequest({
      type: 'new-conversation',
      project_id: projectId,
      title: String(a.title || ''),
      prompt: String(a.prompt || ''),
      alias: String(a.alias || ''),
      role_note: String(a.role_note || ''),
      model: String(a.model || ''),
    });
    const receipt = await waitForReceipt(rid, 15_000);
    if (receipt.ok) {
      return { ok: true, conversation_id: receipt.conversation_id, title: a.title, link: `conversation://${receipt.conversation_id}` };
    }
    if (receipt.reason === 'sidecar_timeout') {
      return { ok: false, reason: 'sidecar_not_running', hint: `请先打开 ${PANEL} 面板后重试。` };
    }
    return { ok: false, ...receipt };
  }

  if (name === 'project_manage_chat') {
    const { data, allChats } = await getProjectChats(projectId, { includeHidden: true, includeExcluded: true });
    const items = Array.isArray(a.updates) && a.updates.length ? a.updates : (a.target_chat ? [a] : []);
    if (!items.length) throw new Error('请提供 target_chat 或 updates 数组。');
    let patch = data.meta;
    const results = [];
    for (const item of items) {
      const chat = pickChat(allChats, item.target_chat);
      if (!chat) throw new Error(`在本项目中找不到对话「${item.target_chat}」。`);
      const cid = chat.conversation_id;
      patch = applyChatUpdate(patch, cid, {
        alias: item.alias, role_note: item.role_note, title: chat.title,
        set_coordinator: item.set_coordinator, pinned: item.pinned, hidden: item.hidden, excluded: item.excluded,
      });
      results.push({
        conversation_id: cid,
        is_coordinator: patch.coordinator_id === cid,
        alias: patch.aliases[cid] || '',
        role_note: patch.role_notes[cid] || '',
        pinned: patch.pinned_chats.includes(cid),
        hidden: patch.hidden_chats.includes(cid),
        excluded: patch.excluded_chats.includes(cid),
      });
    }
    saveProjectData(projectId, { metaPatch: patch });
    return results.length === 1 ? { ok: true, ...results[0] } : { ok: true, updated: results };
  }

  throw new Error(`未知工具 ${name}`);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'project-director', version: '2.0.0' },
    } });
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  } else if (method === 'tools/call') {
    try {
      const res = await callTool(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] } });
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } });
    }
  } else if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
});
