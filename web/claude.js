'use strict';

const CLAUDE_HIDDEN = new Set(['attachment', 'data-flow-records', 'api-request', 'api-request-blob', 'api-request-shape',
  'api-request-route', 'mode', 'permission-mode', 'session-owner', 'last-prompt', 'atis-latch', 'ai-title', 'custom-title',
  'file-history-snapshot', 'file-history-delta', 'tools-used', 'call-started', 'cost-state', 'queue-operation', 'derived-from',
  'system/turn_duration', 'system/away_summary']);

const claude = {
  edits: 'Edit/Write',
  shell: 'Bash',
  noCost: 'not recorded yet',
  cacheWrites: true,

  kind: o => o.subtype ? `${o.type}/${o.subtype}`
    : o.type === 'attachment' && o.attachment?.type ? `attachment/${o.attachment.type}` : String(o.type),

  preview(o) {
    const {type, subtype, uuid, parentUuid, sessionId, timestamp, isSidechain, ...rest} = o;
    const c = o.message?.content;
    return typeof c === 'string' ? c : JSON.stringify(c ?? o.attachment ?? rest);
  },

  read(records) {
    const calls = new Map(), items = [], models = new Set();
    let hidden = 0, cost = null;
    for (const rec of records) {
      const o = rec.obj;
      if (o.type === 'assistant' || o.type === 'user') {
        const base = claudeBase(rec);
        if (o.type === 'assistant') {
          if (cost) cost.stale = true;
          const model = o.message?.model;
          if (model && model !== '<synthetic>') models.add(model);
        }
        const blocks = blocksOf(o.message?.content);
        if (!blocks.length) items.push({...base, kind: 'event', prompt: false, value: o.message});
        for (const b of blocks) {
          const call = b.type === 'tool_result' && calls.get(b.tool_use_id);
          if (call && !call.result) {
            call.result = b;
            call.recs.push(rec);
            call.agent = o.toolUseResult?.agentId;
            call.edits = b.is_error ? [] : claudeEdits(o.toolUseResult);
            continue;
          }
          const item = {...base, recs: [rec], value: b, prompt: base.prompt && b.type !== 'tool_result'};
          if (b.type === 'tool_use') calls.set(b.id, item);
          items.push(item);
        }
      } else if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
        for (const b of blocksOf(o.attachment.prompt)) {
          items.push({kind: 'user', role: 'User', who: 'User', prompt: true, queued: true, note: 'queued', recs: [rec], value: b});
        }
      } else if (CLAUDE_HIDDEN.has(o.type) || CLAUDE_HIDDEN.has(this.kind(o))) {
        if (o.subtype === 'turn_duration' && items.length) items.at(-1).took = (items.at(-1).took || 0) + (o.durationMs || 0);
        if (o.type === 'cost-state' && typeof o.totalCostUSD === 'number') {
          cost = {usd: o.totalCostUSD, atLeast: !!o.hasUnknownModelCost, stale: false};
        }
        hidden++;
      } else {
        items.push({kind: 'event', recs: [rec], value: o});
      }
    }
    return {items, hidden, cost, models: [...models]};
  },
};

function claudeBase(rec) {
  const o = rec.obj, u = o.type === 'assistant' && o.message?.usage;
  const who = o.type === 'assistant' ? 'Assistant' : o.isCompactSummary ? 'Compaction summary' : o.isMeta ? 'User (meta)' : 'User';
  return {
    kind: o.type,
    role: o.type === 'assistant' ? 'Assistant' : 'User',
    who,
    prompt: who === 'User',
    note: o.isSidechain ? 'sidechain' : '',
    apiError: !!o.isApiErrorMessage,
    usages: u ? [{id: o.message.id ?? o.uuid, input: u.input_tokens || 0, write: u.cache_creation_input_tokens || 0,
      read: u.cache_read_input_tokens || 0, output: u.output_tokens || 0}] : [],
    recs: [rec],
  };
}

function claudeEdits(res) {
  if (!res?.filePath || !Array.isArray(res.structuredPatch)) return [];
  const lines = res.structuredPatch.flatMap(p => p.lines || []);
  const created = res.type === 'create' ? String(res.content ?? '').replace(/\n$/, '').split('\n').length : 0;
  return [{path: res.filePath, added: created + lines.filter(l => l[0] === '+').length, removed: lines.filter(l => l[0] === '-').length}];
}
