'use strict';

const CLIP_LINES = 20, CLIP_CHARS = 3000;
const TOOL = 'Tool: ';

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

// The trace has no raw records, so fetch the file the first time one is needed.
function loadRaw(t) {
  return t.raw ??= get('api/file?path=' + encodeURIComponent(t.path)).then(r => r.text()).then(text => {
    const lines = text.split('\n');
    for (const r of t.records) r.raw = lines[r.line - 1] ?? '';
  }).catch(e => { t.raw = null; throw e; });
}

function rawBlock(rec) {
  try { return textBlock(JSON.parse(rec.raw)); } catch { return textBlock(rec.raw); }
}

const inside = path => path.split('/').slice(3).join('/');

function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'signature') strings(x, out);
  return out;
}

const blockText = b => [b.text ?? '', ...strings(b.data)].join('\n');
const resultText = r => r.blocks.map(blockText).join('\n');
const searchText = i => [i.name ?? '', blockText(i), i.tool ? [i.tool.title, ...i.tool.input.map(blockText)].join('\n') : '',
  i.result ? resultText(i.result) : ''].join('\n').toLowerCase();
const speaker = i => i.kind === 'event' ? 'event' : i.role === 'Assistant' ? 'assistant' : 'user';

const uncached = u => u.input + u.write;

function usageOf(items) {
  const byID = new Map(items.flatMap(i => i.usages || []).map(u => [u.id, u]));
  const all = [...byID.values()], sum = f => all.reduce((n, u) => n + f(u), 0);
  return {input: sum(uncached), write: sum(u => u.write), read: sum(u => u.read), output: sum(u => u.output),
    peak: Math.max(0, ...all.map(u => uncached(u) + u.read))};
}

const activeTime = items => items.reduce((n, i) => n + (i.took || 0), 0);
const toolFailed = item => item.kind === 'tool' && !!item.result?.error;
const failed = item => toolFailed(item) || !!item.apiError;

function turnRows(groups) {
  const turns = [];
  for (const g of groups) {
    let t = turns.at(-1);
    if (!g.steps) {
      const text = g.kind === 'text' ? g.text ?? '' : '';
      const same = t && (g.queued || t.line === g.lines[0] || text.startsWith('[Request interrupted'));
      if (!same) turns.push(t = {line: g.lines[0], prompt: '', steps: 0, items: []});
      t.prompt ||= text.trim();
      t.items.push(g);
    } else {
      if (!t) turns.push(t = {line: (g.steps[0] || g.rest[0]).lines[0], prompt: '(no prompt)', bare: true, steps: 0, items: []});
      t.steps += g.real.length;
      t.items.push(...g.steps, ...g.rest);
    }
  }
  for (const t of turns) {
    Object.assign(t, usageOf(t.items));
    t.took = activeTime(t.items);
    t.errors = t.items.filter(failed).length;
    t.replied = t.items.some(i => speaker(i) === 'assistant');
  }
  return turns.filter(t => t.replied || t.errors || !(t.bare || t.prompt.startsWith('<')));
}

function toolRows(items) {
  const tools = new Map(), files = new Map();
  for (const i of items) {
    if (i.kind !== 'tool') continue;
    const name = i.name ?? '';
    if (!tools.has(name)) tools.set(name, {name, calls: 0, ms: 0, errors: 0});
    const t = tools.get(name);
    t.calls++;
    if (!i.result) continue;
    t.ms += Math.max(0, new Date(i.end) - new Date(i.time)) || 0;
    if (i.result.error) t.errors++;
    for (const e of i.tool.edits || []) {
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
  if (!cost) return trace.labels.noCost;
  const {usd, atLeast, stale} = cost;
  return (atLeast ? 'at least ' : '') + (usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2)) + (stale ? ' (before latest activity)' : '');
}

function summaryView() {
  const s = trace.summary, turns = turnRows(trace.groups), {tools, files} = toolRows(trace.items);
  const errors = n => n ? h('span', {className: 'bad'}, num(n)) : '';
  const total = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v));
  return [
    h('dl', {className: 'totals'}, total('Cost', costText(s.cost)), total('Turns', num(turns.length)),
      total('Active', s.active ? span(s.active) : 'not recorded'), total('Peak context', num(s.peak) + ' tokens'),
      total('Errors', num(turns.reduce((n, t) => n + t.errors, 0)))),
    table('Turns', ['Prompt', 'Steps', 'Time', 'Uncached input', 'Output', 'Errors'], turns.map(t => [
      h('a', {href: link(state.path, 'conversation', t.line), title: t.prompt.slice(0, 500)}, t.prompt.slice(0, 200) || '(image)'),
      num(t.steps), t.took ? span(t.took) : '', num(t.input), num(t.output), errors(t.errors)])),
    table('Tools', ['Tool', 'Calls', 'Time (approx.)', 'Errors'], tools.map(t => [t.name, num(t.calls), span(t.ms), errors(t.errors)])),
    table('Files changed with ' + trace.labels.edits, ['File', 'Edits', 'Added', 'Removed'], files.map(f => [f.path,
      [...f.edits].map(([n, c]) => `${n} ${c}`).join(' · '), '+' + num(f.added), '−' + num(f.removed)])),
    tools.length ? h('p', {className: 'dim'}, `Tool time runs from call to result, including any wait for approval. Files changed through other tools, such as ${trace.labels.shell}, are not listed.`) : '',
  ].filter(Boolean);
}

const summarize = ({start, end, items, models, cost}) =>
  ({start, end, active: activeTime(items), models, cost, ...usageOf(items)});

const label = (text, bad) => h('div', {className: bad ? 'label bad' : 'label'}, ...marked(text));

const BOX = {add: 'box add', del: 'box del'};

function blockView(b) {
  if (b.image && /^image\/(png|jpeg|gif|webp)$/.test(b.image.mediaType)) {
    return h('div', {className: 'image'}, h('img', {src: `data:${b.image.mediaType};base64,${b.image.data}`, alt: 'Image from trace'}));
  }
  const text = b.data ?? b.image ?? b.text ?? '';
  return textBlock(b.style === 'command' ? '$ ' + text : text, BOX[b.style]);
}

function relatedLinks(agent, text) {
  return trace.files.filter(f => {
    const name = f.path.split('/').pop();
    return text.includes(name) || (agent && name === `agent-${agent}.jsonl`);
  }).map(f => h('div', {className: 'label'}, h('a', {href: link(f.path)}, 'Open ' + inside(f.path))));
}

function toolResult(r) {
  const name = r.error ? 'Error result' : r.blocks.length ? 'Result' : 'Empty result';
  return [...section(name, r.blocks.map(blockView), r.error), ...relatedLinks(r.agent, resultText(r))];
}

function groupSteps(items) {
  const out = [];
  let turn = [], split = false;
  const flush = turnEnds => {
    const last = turn.findLastIndex(i => speaker(i) === 'assistant');
    const reply = turnEnds && last >= 0 && turn[last].kind === 'text' && !turn[last].apiError ? turn[last] : null;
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
    const t = speaker(i) === 'user' && i.kind === 'text' ? i.who : itemType(i).replace(TOOL, '');
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const errors = group.real.filter(toolFailed).length;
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
  switch (item.kind) {
    case 'event': return [item.name, [blockView(item)]];
    case 'text': return [item.who, [textBlock(item.text ?? '', 'body')]];
    case 'image': return [item.who, [blockView(item)]];
    case 'thinking': return item.text ? ['Thinking', [blockView(item)]] : ['Thinking (text not recorded)', []];
    case 'tool': return [item.name ?? '', [], [...section(item.tool.title, item.tool.input.map(blockView)),
      ...(item.result ? toolResult(item.result) : [label('No result recorded')])]];
    case 'result': return ['Unpaired tool result', [], toolResult(item.result)];
    default: return [`${item.who}: ${item.name}`, [blockView(item)]];
  }
}

function itemType(item) {
  switch (item.kind) {
    case 'event': return item.name;
    case 'tool': return TOOL + (item.name ?? '');
    case 'thinking': return 'Thinking';
    case 'result': return 'Unpaired tool result';
    case 'text': return item.role;
    default: return `${item.role}: ${item.name ?? item.kind}`;
  }
}

function itemView(item) {
  const line = item.lines[0];
  const [name, blocks, extra = []] = describe(item);
  const [title, body] = blocks.length ? fold(name, blocks) : [h('span', {}, ...marked(name)), ''];
  let raw = null;
  const el = h('section', {className: 'item ' + speaker(item) + (item.isReply ? ' reply' : '') + (failed(item) ? ' error' : '')});
  el.dataset.line = line;
  const toggle = h('button', {ariaExpanded: 'false', async onclick() {
    if (raw) { raw.remove(); raw = null; }
    else {
      const box = raw = h('div', {}, label('Loading…')), t = trace;
      el.append(box);
      try {
        await loadRaw(t);
        box.replaceChildren(...t.records.filter(r => item.lines.includes(r.line)).flatMap(r => [label('Line ' + r.line), rawBlock(r)]));
      } catch (e) {
        box.replaceChildren(label('Could not load the raw records: ' + e.message, true));
      }
    }
    toggle.ariaExpanded = String(!!raw);
  }}, 'raw');
  el.append(h('div', {className: 'head'}, h('b', {}, title), item.note,
    item.apiError ? 'API error' : '', h('span', {}, time(item.time)), h('span', {className: 'space'}),
    h('a', {href: link(state.path, 'records', line), title: 'Show in all records'}, '#' + line), toggle), body, ...extra);
  if (item.kind !== 'event') for (const p of el.querySelectorAll('.body pre')) p.className = 'text';
  return el;
}

function snippet(rec) {
  if (query) {
    const i = rec.raw.toLowerCase().indexOf(rawQuery());
    if (i >= 0) return (i > 30 ? '…' : '') + rec.raw.slice(Math.max(0, i - 30), i + 200);
  }
  return rec.preview;
}

const rawQuery = () => JSON.stringify(query).slice(1, -1);

function recordView(rec) {
  const d = h('details', {className: 'rec', id: 'L' + rec.line},
    h('summary', {}, h('span', {className: 'dim'}, String(rec.line)), h('span', {className: 'dim'}, time(rec.time)),
      h('span', {}, rec.kind), h('span', {className: 'dim'}, ...marked(snippet(rec))),
      h('span', {className: 'dim'}, size(rec.size))));
  d.ontoggle = () => { if (d.open && d.children.length === 1) d.append(rawBlock(rec)); };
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
    const rows = trace.records.filter(r => typeOK(r.kind) && (!query || r.raw.toLowerCase().includes(q)));
    $('count').textContent = `${num(rows.length)} of ${num(trace.records.length)} records`;
    body.replaceChildren(...rows.map(recordView));
  } else {
    const {items, hidden} = trace;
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
    fact('Active', s.active && span(s.active)), fact('Uncached input', `${num(s.input)} tokens` + (trace.labels.cacheWrites ? ` (${num(s.write)} written to cache)` : '')),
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
  if (state.view !== 'summary') controls.append(search, picker(state.view === 'records' ? trace.records.map(r => r.kind) : trace.items.map(itemType),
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
    let loaded;
    try {
      const path = encodeURIComponent(next.path);
      loaded = next.path.endsWith('.jsonl') ? await (await get('api/trace?path=' + path)).json()
        : {text: await (await get('api/file?path=' + path)).text()};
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
    trace = {...loaded, path: next.path, session, files: session?.files || []};
    if (trace.items) {
      for (const i of trace.items) i.search = searchText(i);
      trace.groups = groupSteps(trace.items);
      trace.summary = summarize(trace);
    }
  }
  if (next.view === 'records' && trace.records) {
    try {
      await loadRaw(trace);
    } catch (e) {
      if (id !== loading) return;
      state = next;
      renderSessions();
      $('main').replaceChildren(h('p', {className: 'empty'}, `Could not load the raw records of ${next.path}: ${e.message}`));
      return;
    }
    if (id !== loading) return;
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
