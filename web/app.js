'use strict';

const CLIP_LINES = 20, CLIP_CHARS = 3000;
const TOOL = 'Tool: ';
const ADAPTERS = {claude, codex};

const noTypes = () => ({conversation: new Set(), records: new Set()});
const $ = id => document.getElementById(id);
let sessions = [];
let trace = null;
let state = {path: '', view: 'conversation', line: 0};
let query = '', types = noTypes(), expandAll = false;
const sources = new Set();

function h(tag, props, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.flat().filter(k => k != null && k !== ''));
  return e;
}

const pretty = v => typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '';
const time = t => t ? new Date(t).toLocaleString() : '';
const num = n => (n || 0).toLocaleString();
const size = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const has = text => !!query && text.toLowerCase().includes(query);
const link = (path, view = 'conversation', line = 0) => '#' + new URLSearchParams({path, view, ...(line && {line})});

function span(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return s || !ms ? s + 's' : '<1s';
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function marked(text) {
  if (!has(text)) return [text];
  const low = text.toLowerCase();
  if (low.length !== text.length) return [text];
  const out = [];
  let at = 0;
  for (let i; (i = low.indexOf(query, at)) >= 0; at = i + query.length) {
    out.push(text.slice(at, i), h('mark', {}, text.slice(i, i + query.length)));
  }
  out.push(text.slice(at));
  return out;
}

function textBlock(value, cls = 'box') {
  const text = pretty(value);
  const lines = text.split('\n');
  const pre = h('pre', {});
  const box = h('div', {className: cls}, pre);
  if (lines.length <= CLIP_LINES * 1.5 && text.length <= CLIP_CHARS * 1.5) {
    pre.append(...marked(text));
    return box;
  }
  const short = lines.slice(0, CLIP_LINES).join('\n').slice(0, CLIP_CHARS);
  let open = has(text) && !has(short);
  const more = h('button', {className: 'more'});
  const draw = () => {
    pre.replaceChildren(...marked(open ? text : short + '…'));
    more.textContent = open ? 'Show less' : `Show all (${num(lines.length)} lines, ${num(text.length)} characters)`;
  };
  more.onclick = () => { open = !open; draw(); };
  draw();
  box.append(more);
  return box;
}

const folds = new ResizeObserver(entries => { for (const e of entries) e.target.measure(); });

function fold(name, blocks) {
  const body = h('div', {}, blocks);
  const button = h('button', {className: 'fold', disabled: true}, ...marked(name));
  const parts = [...body.querySelectorAll('pre, .image')];
  let open = parts.some(p => p.querySelector('mark'));
  const draw = () => {
    body.classList.toggle('folded', !open);
    button.ariaExpanded = button.disabled ? null : String(open);
  };
  body.measure = () => {
    body.classList.add('folded');
    button.disabled = !parts.some(p => p.scrollHeight > p.clientHeight + 1);
    draw();
  };
  button.onclick = () => { open = !open; draw(); };
  draw();
  if (parts.length) folds.observe(body);
  return [button, body];
}

function section(name, blocks, bad) {
  const [button, body] = fold(name, blocks);
  return [h('div', {className: bad ? 'label bad' : 'label'}, button), body];
}

function parse(text) {
  const records = [];
  text.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    let obj = null;
    try { obj = JSON.parse(raw); } catch {}
    if (obj === null || typeof obj !== 'object') obj = {type: 'unparsed line', raw};
    records.push({line: i + 1, raw, obj});
  });
  return records;
}

const adapter = () => trace.adapter;
const kind = o => adapter().kind(o);
const inside = path => path.split('/').slice(3).join('/');

function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'signature') strings(x, out);
  return out;
}

const blocksOf = c => typeof c === 'string' ? [{type: 'text', text: c}] : Array.isArray(c) ? c : c == null ? [] : [c];

const uncached = u => u.input + u.write;

function usageOf(items) {
  const byID = new Map(items.flatMap(i => i.usages || []).map(u => [u.id, u]));
  const all = [...byID.values()], sum = f => all.reduce((n, u) => n + f(u), 0);
  return {input: sum(uncached), write: sum(u => u.write), read: sum(u => u.read), output: sum(u => u.output),
    peak: Math.max(0, ...all.map(u => uncached(u) + u.read))};
}

const activeTime = items => items.reduce((n, i) => n + (i.took || 0), 0);
const failed = item => !!(item.result?.is_error || item.apiError);

function turnRows(groups) {
  const turns = [];
  for (const g of groups) {
    let t = turns.at(-1);
    if (!g.steps) {
      const text = g.value.type === 'text' ? g.value.text : '';
      const same = t && (g.queued || t.rec === g.recs[0] || text.startsWith('[Request interrupted'));
      if (!same) turns.push(t = {rec: g.recs[0], prompt: '', steps: 0, items: []});
      t.prompt ||= text.trim();
      t.items.push(g);
    } else {
      if (!t) turns.push(t = {rec: (g.steps[0] || g.rest[0]).recs[0], prompt: '(no prompt)', bare: true, steps: 0, items: []});
      t.steps += g.real.length;
      t.items.push(...g.steps, ...g.rest);
    }
  }
  for (const t of turns) {
    Object.assign(t, usageOf(t.items));
    t.took = activeTime(t.items);
    t.errors = t.items.filter(failed).length;
    t.replied = t.items.some(i => i.kind === 'assistant');
  }
  return turns.filter(t => t.replied || t.errors || !(t.bare || t.prompt.startsWith('<')));
}

function toolRows(items) {
  const tools = new Map(), files = new Map();
  for (const i of items) {
    if (i.value?.type !== 'tool_use') continue;
    const name = i.value.name;
    if (!tools.has(name)) tools.set(name, {name, calls: 0, ms: 0, errors: 0});
    const t = tools.get(name);
    t.calls++;
    if (!i.result) continue;
    const [call, done] = i.recs.map(r => r.obj);
    t.ms += Math.max(0, new Date(done.timestamp) - new Date(call.timestamp)) || 0;
    if (i.result.is_error) t.errors++;
    for (const e of i.edits || []) {
      if (!files.has(e.path)) files.set(e.path, {path: e.path, edits: new Map(), added: 0, removed: 0});
      const f = files.get(e.path);
      f.edits.set(name, (f.edits.get(name) || 0) + 1);
      f.added += e.added;
      f.removed += e.removed;
    }
  }
  return {tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path))};
}

function table(title, heads, rows) {
  return rows.length ? h('section', {className: 'summary'}, h('h2', {}, title), h('div', {}, h('table', {},
    h('thead', {}, h('tr', {}, heads.map(t => h('th', {scope: 'col'}, t)))),
    h('tbody', {}, rows.map(cells => h('tr', {}, cells.map(c => h('td', {}, c)))))))) : '';
}

function costText(cost) {
  if (!cost) return adapter().noCost;
  const {usd, atLeast, stale} = cost;
  return (atLeast ? 'at least ' : '') + (usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2)) + (stale ? ' (before latest activity)' : '');
}

function summaryView() {
  const s = trace.summary, turns = turnRows(trace.groups), {tools, files} = toolRows(trace.conversation.items);
  const errors = n => n ? h('span', {className: 'bad'}, num(n)) : '';
  const total = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v));
  return [
    h('dl', {className: 'totals'}, total('Cost', costText(s.cost)), total('Turns', num(turns.length)),
      total('Active', s.active ? span(s.active) : 'not recorded'), total('Peak context', num(s.peak) + ' tokens'),
      total('Errors', num(turns.reduce((n, t) => n + t.errors, 0)))),
    table('Turns', ['Prompt', 'Steps', 'Time', 'Uncached input', 'Output', 'Errors'], turns.map(t => [
      h('a', {href: link(state.path, 'conversation', t.rec.line), title: t.prompt.slice(0, 500)}, t.prompt.slice(0, 200) || '(image)'),
      num(t.steps), t.took ? span(t.took) : '', num(t.input), num(t.output), errors(t.errors)])),
    table('Tools', ['Tool', 'Calls', 'Time (approx.)', 'Errors'], tools.map(t => [t.name, num(t.calls), span(t.ms), errors(t.errors)])),
    table('Files changed with ' + adapter().edits, ['File', 'Edits', 'Added', 'Removed'], files.map(f => [f.path,
      [...f.edits].map(([n, c]) => `${n} ${c}`).join(' · '), '+' + num(f.added), '−' + num(f.removed)])),
    tools.length ? h('p', {className: 'dim'}, `Tool time runs from call to result, including any wait for approval. Files changed through other tools, such as ${adapter().shell}, are not listed.`) : '',
  ].filter(Boolean);
}

function summarize(records, {items, models, cost}) {
  let start = '', end = '';
  for (const {obj: {timestamp: t}} of records) {
    if (typeof t !== 'string') continue;
    if (!start || t < start) start = t;
    if (t > end) end = t;
  }
  return {start, end, active: activeTime(items), models, cost, ...usageOf(items)};
}

const label = (text, bad) => h('div', {className: bad ? 'label bad' : 'label'}, ...marked(text));

function image(b) {
  const s = b.source;
  if (s?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(s.media_type)) {
    return h('div', {className: 'image'}, h('img', {src: `data:${s.media_type};base64,${s.data}`, alt: 'Image from trace'}));
  }
  return textBlock(b);
}

function toolInput(b) {
  if (typeof b.input === 'string') return section('Input', [textBlock(b.input)]);
  const input = b.input && typeof b.input === 'object' ? b.input : {input: b.input};
  const out = [], rest = {...input};
  let name = 'Input';
  const take = k => { const v = rest[k]; delete rest[k]; return v; };
  const is = (...keys) => keys.every(k => typeof input[k] === 'string');
  if (b.name === 'exec_command' && is('cmd')) {
    out.push(textBlock('$ ' + take('cmd')));
  } else if (b.name === 'Bash' && is('command')) {
    if (is('description')) name = take('description');
    out.push(textBlock('$ ' + take('command')));
  } else if (b.name === 'Edit' && is('file_path', 'old_string', 'new_string')) {
    name = take('file_path');
    out.push(textBlock(take('old_string'), 'box del'), textBlock(take('new_string'), 'box add'));
  } else if (b.name === 'Write' && is('file_path', 'content')) {
    name = take('file_path');
    out.push(textBlock(take('content'), 'box add'));
  }
  if (Object.keys(rest).length) out.push(textBlock(rest));
  return section(name, out);
}

function relatedLinks(agent, text) {
  return trace.files.filter(f => {
    const name = f.path.split('/').pop();
    return text.includes(name) || (agent && name === `agent-${agent}.jsonl`);
  }).map(f => h('div', {className: 'label'}, h('a', {href: link(f.path)}, 'Open ' + inside(f.path))));
}

function toolResult(b, agent) {
  const blocks = blocksOf(b.content);
  const out = [];
  for (const c of blocks) out.push(c.type === 'text' ? textBlock(c.text) : c.type === 'image' ? image(c) : textBlock(c));
  const name = b.is_error ? 'Error result' : blocks.length ? 'Result' : 'Empty result';
  return [...section(name, out, b.is_error), ...relatedLinks(agent, strings(b.content).join('\n'))];
}

function groupSteps(items) {
  const out = [];
  let turn = [], split = false;
  const flush = turnEnds => {
    const last = turn.findLastIndex(i => i.kind === 'assistant');
    const reply = turnEnds && last >= 0 && turn[last].value.type === 'text' && !turn[last].apiError ? turn[last] : null;
    if (reply) reply.isReply = true;
    const steps = turn.filter(i => i !== reply && !i.apiError);
    const real = steps.filter(i => i.kind !== 'event');
    if (turn.length) {
      const took = split || !turnEnds ? 0 : turn.find(i => i.took)?.took;
      out.push({steps, real, rest: turn.filter(i => !steps.includes(i)), took, unfinished: turnEnds && last >= 0 && !reply, open: expandAll});
    }
    turn = [];
    split = !turnEnds;
  };
  for (const item of items) {
    if (item.prompt) {
      flush(!item.queued);
      out.push(item);
    } else turn.push(item);
  }
  flush(true);
  return out;
}

function turnView(group) {
  const rest = group.rest.map(itemView);
  if (!group.steps.length) return h('div', {className: 'turn'}, rest);
  const counts = new Map();
  const counted = group.real.length ? group.real : group.steps;
  const total = `${num(counted.length)} ${group.real.length ? 'step' : 'event'}${counted.length === 1 ? '' : 's'}`;
  for (const i of counted) {
    const t = i.kind === 'user' && i.value.type === 'text' ? i.who : itemType(i).replace(TOOL, '');
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const errors = group.real.filter(i => i.result?.is_error).length;
  const notes = [[...counts].map(([t, n]) => `${t} ${n}`).join(' · '), group.took && span(group.took)].filter(Boolean).join(' · ');
  const d = h('details', {className: 'steps', open: group.open}, h('summary', {}, h('b', {}, total),
    h('span', {}, notes), errors ? h('span', {className: 'bad'}, errors === 1 ? '1 error' : `${num(errors)} errors`) : null,
    group.unfinished ? h('span', {className: 'bad'}, 'No final reply') : null));
  const draw = () => { if (d.open && d.children.length === 1) d.append(h('div', {}, group.steps.map(itemView))); };
  d.ontoggle = () => { group.open = d.open; draw(); };
  draw();
  return h('div', {className: 'turn'}, d, rest);
}

function describe(item) {
  const b = item.value, o = item.recs[0].obj;
  if (item.kind === 'event') return [kind(o), [textBlock(eventText(o))]];
  const who = item.who;
  switch (b.type) {
    case 'text': return [who, [textBlock(b.text, 'body')]];
    case 'image': return [who, [image(b)]];
    case 'thinking': return b.thinking ? ['Thinking', [textBlock(b.thinking)]] : ['Thinking (text not recorded)', []];
    case 'tool_use': return [b.name, [], [...toolInput(b),
      ...(item.result ? toolResult(item.result, item.agent) : [label('No result recorded')])]];
    case 'tool_result': return ['Unpaired tool result', [], toolResult(b)];
    default: return [`${who}: ${b.type}`, [textBlock(b)]];
  }
}

function itemType(item) {
  const b = item.value;
  if (item.kind === 'event') return kind(item.recs[0].obj);
  if (b.type === 'tool_use') return TOOL + b.name;
  if (b.type === 'thinking') return 'Thinking';
  if (b.type === 'tool_result') return 'Unpaired tool result';
  return b.type === 'text' ? item.role : `${item.role}: ${b.type}`;
}

function eventText(o) {
  if (typeof o.content === 'string') return o.content;
  return o;
}

function itemView(item) {
  const rec = item.recs[0], o = rec.obj;
  const [name, blocks, extra = []] = describe(item);
  const [title, body] = blocks.length ? fold(name, blocks) : [h('span', {}, ...marked(name)), ''];
  let raw = null;
  const el = h('section', {className: 'item ' + item.kind + (item.isReply ? ' reply' : '') + (failed(item) ? ' error' : '')});
  el.dataset.line = rec.line;
  const toggle = h('button', {ariaExpanded: 'false', onclick() {
    if (raw) { raw.remove(); raw = null; }
    else el.append(raw = h('div', {}, item.recs.flatMap(r => [label('Line ' + r.line), textBlock(r.obj)])));
    toggle.ariaExpanded = String(!!raw);
  }}, 'raw');
  el.append(h('div', {className: 'head'}, h('b', {}, title), item.note,
    item.apiError ? 'API error' : '', h('span', {}, time(o.timestamp)), h('span', {className: 'space'}),
    h('a', {href: link(state.path, 'records', rec.line), title: 'Show in all records'}, '#' + rec.line), toggle), body, ...extra);
  if (item.kind !== 'event') for (const p of el.querySelectorAll('.body pre')) p.className = 'text';
  return el;
}

function snippet(rec) {
  if (query) {
    const i = rec.raw.toLowerCase().indexOf(rawQuery());
    if (i >= 0) return (i > 30 ? '…' : '') + rec.raw.slice(Math.max(0, i - 30), i + 200);
  }
  return adapter().preview(rec.obj).slice(0, 200);
}

const rawQuery = () => JSON.stringify(query).slice(1, -1);

function recordView(rec) {
  const d = h('details', {className: 'rec', id: 'L' + rec.line},
    h('summary', {}, h('span', {className: 'dim'}, String(rec.line)), h('span', {className: 'dim'}, time(rec.obj.timestamp)),
      h('span', {}, kind(rec.obj)), h('span', {className: 'dim'}, ...marked(snippet(rec))),
      h('span', {className: 'dim'}, size(rec.raw.length))));
  d.ontoggle = () => { if (d.open && d.children.length === 1) d.append(textBlock(rec.obj)); };
  return d;
}

function renderBody() {
  const body = $('body');
  if (!body) return;
  folds.disconnect();
  if (state.view === 'summary') {
    body.replaceChildren(...summaryView());
    return;
  }
  const picked = types[state.view];
  const typeOK = t => !picked.size || picked.has(t);
  if (state.view === 'records') {
    const q = rawQuery();
    const rows = trace.records.filter(r => typeOK(kind(r.obj)) && (!query || r.raw.toLowerCase().includes(q)));
    $('count').textContent = `${num(rows.length)} of ${num(trace.records.length)} records`;
    body.replaceChildren(...rows.map(recordView));
  } else {
    const {items, hidden} = trace.conversation;
    const shown = items.filter(i => typeOK(itemType(i)) && (!query || i.search.includes(query)));
    $('count').textContent = `${num(shown.length)} of ${num(items.length)} items`;
    const flat = !!query || picked.size > 0;
    $('expand').disabled = flat;
    body.className = flat ? 'flat' : '';
    body.replaceChildren(...(flat ? shown.map(itemView) : trace.groups.map(g => g.steps ? turnView(g) : itemView(g))));
    if (hidden) body.append(h('p', {className: 'empty'}, `${num(hidden)} bookkeeping records are not shown here. `,
      h('a', {href: link(state.path, 'records')}, 'Show all records')));
  }
  if (!body.children.length) body.append(h('p', {className: 'empty'}, query || picked.size ? 'No matches.' : 'This file is empty.'));
}

function picker(all, picked, noun, change) {
  const counts = new Map(), boxes = [];
  for (const t of all) counts.set(t, (counts.get(t) || 0) + 1);
  const title = h('summary', {});
  const update = () => {
    for (const {box, members} of boxes) {
      const n = members.filter(t => picked.has(t)).length;
      box.checked = n === members.length;
      box.indeterminate = n > 0 && n < members.length;
    }
    title.textContent = !picked.size ? `All ${noun}` : picked.size === 1 ? [...picked][0] : `${picked.size} ${noun}`;
    clear.disabled = !picked.size;
  };
  const clear = h('button', {onclick() { picked.clear(); update(); change(); }}, 'Clear');
  const option = (name, members, className = '') => {
    const box = h('input', {type: 'checkbox', onchange() {
      for (const t of members) if (box.checked) picked.add(t); else picked.delete(t);
      update();
      change();
    }});
    boxes.push({box, members});
    const count = members.reduce((n, t) => n + counts.get(t), 0);
    return h('label', {className}, box, h('span', {}, name), h('span', {className: 'dim'}, num(count)));
  };
  const byName = (a, b) => a.localeCompare(b);
  const tools = [...counts.keys()].filter(t => t.startsWith(TOOL)).sort(byName);
  const names = [...counts.keys()].filter(t => !t.startsWith(TOOL));
  if (tools.length) names.push('Tools');
  const options = names.sort(byName).flatMap(t => t === 'Tools' && tools.length
    ? [option(t, tools), ...tools.map(tool => option(tool.slice(TOOL.length), [tool], 'sub'))]
    : [option(t, [t])]);
  update();
  return h('details', {className: 'types'}, title, h('div', {}, clear, options));
}

function renderTrace() {
  const main = $('main'), ses = trace.session, s = trace.summary;
  const parent = ses && ses.path !== state.path;
  const title = parent ? inside(state.path) : ses?.title || ses?.firstPrompt || state.path;
  document.title = title + ' · atview';
  const head = h('header', {}, h('h1', {}, title));
  if (parent) head.append(h('a', {href: link(ses.path)}, 'Back to session'));
  if (trace.text != null) {
    main.replaceChildren(head, h('pre', {}, trace.text));
    return;
  }
  const fact = (k, v) => v ? h('span', {}, `${k}: ${v}`) : null;
  head.append(h('div', {className: 'facts'}, fact('Model', s.models.join(', ')), fact('Started', time(s.start)), fact('Ended', time(s.end)),
    fact('Active', s.active && span(s.active)), fact('Uncached input', `${num(s.input)} tokens` + (adapter().cacheWrites ? ` (${num(s.write)} written to cache)` : '')),
    fact('Cache read', num(s.read) + ' tokens'),
    fact('Output', num(s.output) + ' tokens')));
  const others = trace.files.filter(f => f.path !== state.path);
  if (others.length) head.append(h('details', {className: 'files'}, h('summary', {}, `Related files (${others.length})`),
    others.map(f => h('div', {}, h('a', {href: link(f.path)}, inside(f.path)), ' ' + size(f.size)))));

  const tab = (view, name) => h('button', {className: state.view === view ? 'on' : '', ariaPressed: String(state.view === view),
    onclick() { location.hash = link(state.path, view); }}, name);
  const search = h('input', {type: 'search', id: 'search', placeholder: 'Search this trace', ariaLabel: 'Search this trace', value: query});
  let timer;
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { query = search.value.trim().toLowerCase(); renderBody(); }, 200);
  };
  const controls = h('div', {className: 'controls'}, tab('conversation', 'Conversation'), tab('summary', 'Summary'), tab('records', 'All records'));
  if (state.view !== 'summary') controls.append(search, picker(state.view === 'records' ? trace.records.map(r => kind(r.obj)) : trace.conversation.items.map(itemType),
    types[state.view], 'types', renderBody));
  if (state.view === 'conversation') {
    const name = () => expandAll ? 'Collapse all' : 'Expand all';
    const expand = h('button', {id: 'expand', title: 'Show or hide the steps between messages', onclick() {
      expandAll = !expandAll;
      expand.textContent = name();
      for (const g of trace.groups) if (g.steps) g.open = expandAll;
      renderBody();
    }}, name());
    controls.append(expand);
  }
  if (state.view !== 'summary') controls.append(h('span', {id: 'count', className: 'dim'}));
  head.append(controls);
  main.replaceChildren(head, h('div', {id: 'body'}));
  renderBody();
  main.scrollTop = 0;
  const prompt = state.view === 'conversation' && state.line && main.querySelector(`[data-line="${state.line}"]`);
  if (prompt) {
    let frames = 10;
    const align = () => {
      const top = Math.max(main.getBoundingClientRect().top, head.getBoundingClientRect().bottom);
      main.scrollTop += prompt.getBoundingClientRect().top - top - 12;
      if (--frames && prompt.isConnected) requestAnimationFrame(align);
    };
    align();
  }
  const target = state.line && $('L' + state.line);
  if (target) {
    target.open = true;
    target.scrollIntoView({block: 'center'});
  }
}

function renderSessions() {
  const q = $('filter').value.trim().toLowerCase();
  const groups = new Map();
  for (const s of sessions) {
    if (sources.size && !sources.has(s.source)) continue;
    if (q && ![s.title, s.firstPrompt, s.cwd, s.project, s.id, s.source].join('\n').toLowerCase().includes(q)) continue;
    if (!groups.has(s.project)) groups.set(s.project, []);
    groups.get(s.project).push(s);
  }
  const current = trace?.session;
  $('sessions').replaceChildren(...[...groups].flatMap(([project, list]) => [
    h('h2', {}, list.find(s => s.cwd)?.cwd || project),
    ...list.map(s => h('a', {href: link(s.path), className: s === current ? 'on' : '', title: s.firstPrompt || s.id},
      h('span', {}, s.title || s.firstPrompt || s.id), h('small', {}, `${s.source} · ${time(s.end)} · ${size(s.size)}`))),
  ]));
  if (!groups.size) $('sessions').append(h('p', {className: 'empty bar'}, sessions.length ? 'No matching sessions.' : 'No sessions found.'));
}

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).trim()}`);
  return r;
}

let loading = 0;
async function route(force) {
  const p = new URLSearchParams(location.hash.slice(1));
  const next = {path: p.get('path') || '', view: ['records', 'summary'].includes(p.get('view')) ? p.get('view') : 'conversation', line: +p.get('line') || 0};
  const id = ++loading;
  if (!next.path) {
    state = next;
    trace = null;
    renderSessions();
    $('main').replaceChildren(h('p', {className: 'empty'}, 'Select a session.'));
    return;
  }
  if (next.path !== state.path || next.line) { query = ''; types = noTypes(); }
  if (force || !trace || next.path !== state.path) {
    let text;
    try {
      text = await (await get('api/file?path=' + encodeURIComponent(next.path))).text();
    } catch (e) {
      if (id !== loading) return;
      state = next;
      trace = null;
      renderSessions();
      $('main').replaceChildren(h('p', {className: 'empty'}, `Could not load ${next.path}: ${e.message}`));
      return;
    }
    if (id !== loading) return;
    const session = sessions.find(s => s.path === next.path || s.files.some(f => f.path === next.path));
    trace = {session, files: session?.files || [], adapter: ADAPTERS[next.path.split('/')[0]] ?? claude};
    if (next.path.endsWith('.jsonl')) {
      trace.records = parse(text);
      trace.conversation = trace.adapter.read(trace.records);
      for (const i of trace.conversation.items) i.search = strings([i.value, i.result]).join('\n').toLowerCase();
      trace.groups = groupSteps(trace.conversation.items);
      trace.summary = summarize(trace.records, trace.conversation);
    } else trace.text = text;
  }
  state = next;
  renderSessions();
  renderTrace();
}

async function load() {
  try {
    sessions = await (await get('api/sessions')).json();
  } catch (e) {
    $('main').replaceChildren(h('p', {className: 'empty'}, 'Could not load sessions: ' + e.message));
    return;
  }
  const names = sessions.map(s => s.source);
  $('sources').replaceChildren(...(new Set(names).size > 1 ? [picker(names, sources, 'sources', renderSessions)] : []));
  await route(true);
}

document.addEventListener('click', e => {
  for (const d of document.querySelectorAll('.types[open]')) if (!d.contains(e.target)) d.open = false;
});
document.addEventListener('keydown', e => {
  const d = e.key === 'Escape' && document.querySelector('.types[open]');
  if (d) { d.open = false; d.firstChild.focus(); }
});
$('filter').oninput = renderSessions;
$('reload').onclick = load;
window.onhashchange = () => route(false);
load();
