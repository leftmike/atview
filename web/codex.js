'use strict';

// Codex logs messages both as response_item and as event_msg; the event copies are hidden.
const CODEX_HIDDEN = new Set(['session_meta', 'turn_context', 'event_msg/user_message', 'event_msg/agent_message',
  'event_msg/agent_reasoning', 'event_msg/token_count', 'event_msg/task_started', 'event_msg/task_complete',
  'response_item/ghost_snapshot']);

const codex = {
  edits: 'apply_patch',
  shell: 'exec_command',
  noCost: 'not recorded',
  cacheWrites: false,

  kind: o => o.payload?.type ? `${o.type}/${o.payload.type}` : String(o.type),

  preview(o) {
    const {type, ...rest} = o.payload ?? {};
    return typeof rest.message === 'string' ? rest.message : JSON.stringify(rest.content ?? (o.payload ? rest : o));
  },

  read(records) {
    const calls = new Map(), items = [], models = new Set();
    const prompts = new Set(records.filter(r => this.kind(r.obj) === 'event_msg/user_message').map(r => String(r.obj.payload.message).trim()));
    let hidden = 0, started = null, total = 0;
    const add = (rec, kind, role, value, more) => {
      const item = {kind, role, who: role, recs: [rec], value, ...more};
      items.push(item);
      return item;
    };
    for (const rec of records) {
      const o = rec.obj, p = o.payload ?? {}, kind = this.kind(o);
      if (kind === 'response_item/message') {
        const blocks = codexBlocks(p.content);
        if (p.role === 'assistant') {
          for (const b of blocks) add(rec, 'assistant', 'Assistant', b);
        } else {
          const texts = blocks.filter(b => b.type === 'text').map(b => b.text.trim());
          const typed = p.role === 'user' && (prompts.size ? texts.some(t => prompts.has(t)) || prompts.has(texts.join('\n')) : !texts[0]?.startsWith('<'));
          const role = p.role === 'user' ? 'User' : 'Developer';
          for (const b of blocks) add(rec, 'user', role, b, {prompt: typed, who: typed || role !== 'User' ? role : 'User (context)'});
        }
      } else if (kind === 'response_item/reasoning') {
        const thinking = [...(p.summary || []), ...(p.content || [])].map(b => b.text).filter(Boolean).join('\n\n');
        add(rec, 'assistant', 'Assistant', {type: 'thinking', thinking});
      } else if (kind === 'response_item/function_call' || kind === 'response_item/custom_tool_call') {
        let input = p.arguments ?? p.input;
        if (p.arguments != null) try { input = JSON.parse(p.arguments); } catch {}
        calls.set(p.call_id, add(rec, 'assistant', 'Assistant', {type: 'tool_use', id: p.call_id, name: p.name, input}));
      } else if (kind === 'response_item/function_call_output' || kind === 'response_item/custom_tool_call_output') {
        const call = calls.get(p.call_id), result = {type: 'tool_result', tool_use_id: p.call_id, ...codexOutput(p.output)};
        if (!call || call.result) {
          add(rec, 'user', 'User', result);
          continue;
        }
        call.result = result;
        call.recs.push(rec);
        if (call.value.name === 'apply_patch' && !result.is_error) call.edits = patchEdits(call.value.input);
      } else if (o.type === 'response_item' && !CODEX_HIDDEN.has(kind)) {
        add(rec, 'assistant', 'Assistant', p);
      } else if (o.type === 'compacted') {
        add(rec, 'user', 'User', {type: 'text', text: String(p.message ?? '')}, {who: 'Compaction summary'});
      } else {
        if (o.type === 'turn_context' && p.model) models.add(p.model);
        if (kind === 'event_msg/task_started') started = o.timestamp;
        if (kind === 'event_msg/token_count' && p.info?.last_token_usage) {
          const u = p.info.last_token_usage, now = p.info.total_token_usage?.total_tokens;
          const item = items.findLast(i => i.kind === 'assistant') ?? items.at(-1);
          if (now !== total && item) {
            const read = u.cached_input_tokens || 0;
            (item.usages ??= []).push({id: 'line ' + rec.line, input: (u.input_tokens || 0) - read, write: 0, read, output: u.output_tokens || 0});
          }
          total = now;
        }
        if (CODEX_HIDDEN.has(kind)) hidden++;
        else items.push({kind: 'event', recs: [rec], value: o});
        if ((kind === 'event_msg/task_complete' || kind === 'event_msg/turn_aborted') && started && items.length) {
          items.at(-1).took = (items.at(-1).took || 0) + Math.max(0, new Date(o.timestamp) - new Date(started));
          started = null;
        }
      }
    }
    return {items, hidden, cost: null, models: [...models]};
  },
};

function codexBlocks(content) {
  return blocksOf(content).map(b => {
    if (['input_text', 'output_text', 'text'].includes(b.type)) return {type: 'text', text: String(b.text ?? '')};
    const [, media_type, data] = b.type === 'input_image' && /^data:([^;]+);base64,(.*)$/s.exec(b.image_url) || [];
    return data ? {type: 'image', source: {type: 'base64', media_type, data}} : b;
  });
}

function codexOutput(output) {
  let value = output;
  if (typeof output === 'string') try { value = JSON.parse(output); } catch {}
  if (Array.isArray(value) && value.length && value.every(b => b?.type)) return {content: codexBlocks(value), is_error: false};
  if (typeof value?.output === 'string') return {content: value.output, is_error: !!value.metadata?.exit_code};
  const text = pretty(output);
  const code = /Process exited with code (-?\d+)/.exec(text.split('\nOutput:')[0]);
  return {content: text, is_error: code ? code[1] !== '0' : /^\w+ failed for /.test(text)};
}

function patchEdits(patch) {
  const edits = [];
  for (const line of String(patch).split('\n')) {
    const file = /^\*\*\* (?:Add|Update|Delete) File: (.*)$/.exec(line);
    if (file) edits.push({path: file[1], added: 0, removed: 0});
    else if (edits.length && line[0] === '+') edits.at(-1).added++;
    else if (edits.length && line[0] === '-') edits.at(-1).removed++;
  }
  return edits;
}
