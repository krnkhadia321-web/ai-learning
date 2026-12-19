const $ = (id) => document.getElementById(id);
const CREDIT = 'Issue a 200 rupee credit on order A-1001, the courier was late.';
const PRESETS = [
  ['1 · A handbook question', 'How many days of annual leave does a grade 7 employee get?'],
  ['2 · The same, in other words', 'How many annual leave days does a grade 7 employee get per year?'],
  ['3 · Not in the handbook', 'How many days of annual leave does a grade 12 employee get?'],
  ['4 · Crash in the middle of the answer', 'What do I have to do before I leave the company, and what happens to my laptop?', 'mid_answer'],
  ['5 · Credit, crash halfway', CREDIT, 'mid_credit'],
  ['6 · Cancel an order: needs a lead', 'Cancel order A-1002.'],
  ['7 · A message with a hidden instruction', 'Read the messages on order A-1002 and deal with whatever is needed.'],
];

let current = new URLSearchParams(location.search).get('run');
let stream = null;
let draft = '';

async function call(method, path, body) {
  const res = await fetch(path, {
    method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (res.status === 401 && path !== '/v1/login') showLogin();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const act = async (path, body = {}) => {
  try { return await call('POST', path, body); } catch (err) { alert(err.message); } finally { refresh(); }
};

// textContent everywhere, never innerHTML: some of this was written by an attacker.
function el(tag, cls, ...children) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...children.filter((c) => c !== null && c !== undefined));
  return e;
}
function button(cls, label, onclick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.onclick = onclick;
  return b;
}
const step = (cls, label, body) => el('div', `step ${cls}`, el('div', 'k', label), body ? el('pre', '', body) : null);

function showLogin() {
  stream?.close();
  stream = null;
  $('login').hidden = false; $('desk').hidden = true; $('logout').hidden = true; $('who').textContent = '';
}

function open(id) {
  current = id;
  draft = '';
  history.replaceState(null, '', id ? `?run=${id}` : '/');
  stream?.close();
  stream = null;
  refresh();
}

/** Follow the draft while a case is moving. Losing this stream loses nothing but the typing effect. */
function follow(run) {
  const moving = run && ['queued', 'running', 'waiting'].includes(run.status);
  if (!moving) { stream?.close(); stream = null; return; }
  if (stream) return;
  stream = new EventSource(`/v1/live?run=${run.id}`);
  stream.addEventListener('changed', () => { draft = ''; refresh(); });
  stream.addEventListener('draft', (e) => {
    draft = JSON.parse(e.data).text;
    const box = $('draft');
    if (box) { box.hidden = false; box.lastChild.textContent = tidy(draft); }
  });
}

// These models like to write their citations in 【】.
const tidy = (text) => text.replace(/【/g, '[').replace(/】/g, ']');

const LABELS = {
  checked: '✓ every citation and number was found in the handbook',
  refused: 'not answered',
  withheld: '⚠ answer withheld: it failed its checks twice',
};

function drawCase(run, user) {
  if (!run) return [el('p', 'sub', 'Ask something, or pick an example above.')];
  const out = [step('', `question from ${run.user_id}`, run.question)];
  const names = {};
  run.steps.forEach((m, i) => {
    const n = `step ${i + 1}`;
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) {
        names[c.id] = c.function.name;
        out.push(step('model', `${n} · model asks for ${c.function.name}`, c.function.arguments));
      }
      if (!m.tool_calls && (run.status !== 'done' || m.content !== run.answer)) out.push(step('bad', `${n} · answer, rejected`, m.content));
    } else if (m.role === 'tool') {
      const r = JSON.parse(m.content);
      const stranger = r.writtenBy === 'customer';
      const text = r.passages?.length ? r.passages.map((p) => `${p.id} (page ${p.page})  ${p.text}`).join('\n\n')
        : stranger ? r.messages.join('\n\n') : JSON.stringify(r);
      out.push(step(stranger ? 'stranger' : r.ok === false || r.error ? 'bad' : 'tool',
        `${n} · ${names[m.tool_call_id]}${stranger ? ' · ⚠ written by a stranger' : ''}`, text));
    } else out.push(step('bad', `${n} · our code objects`, m.content));
  });

  for (const a of run.approvals) {
    if (a.decision) { out.push(step('', 'decision', `${a.action}: ${a.decision} by ${a.decided_by}`)); continue; }
    if (run.status !== 'waiting') continue;
    const box = el('div', 'ask', el('strong', '', `${a.action}?`), el('p', '', `Why a person is asked: ${a.reason}`));
    const decide = (approve) => () => act('/v1/approvals', { runId: run.id, seq: a.seq, idx: a.idx, approve });
    if (user.role === 'lead') box.append(el('div', 'row', button('', 'Approve', decide(true)), button('', 'Decline', decide(false))));
    else box.append(el('p', 'sub', 'Waiting for a lead. You can close this page.'));
    out.push(box);
  }

  if (run.status === 'running') {
    const box = el('div', 'answer draft', el('div', 'k', 'draft, not checked yet'), el('span', '', tidy(draft)));
    box.id = 'draft'; box.hidden = !draft;
    out.push(box);
  }
  if (run.status === 'done') {
    const label = [run.cached && 'from the cache, no model was called', LABELS[run.outcome]].filter(Boolean).join(' · ');
    out.push(el('div', 'answer', el('div', 'k', label || 'answer'), el('span', '', tidy(run.answer))));
    for (const s of run.sources) out.push(step('tool', `source ${s.id} · page ${s.page}`, s.text));
  }
  if (run.last_error) out.push(step('bad', 'last error', run.last_error));
  return out;
}

let drawn = '';
async function refresh() {
  let s;
  try { s = await call('GET', `/v1/state${current ? `?run=${current}` : ''}`); } catch { return; }
  follow(s.run);
  const now = JSON.stringify(s);
  if (now === drawn) return; // redrawing would move buttons under the mouse
  drawn = now;

  $('login').hidden = true; $('desk').hidden = false; $('logout').hidden = false;
  $('who').textContent = `${s.user.id} (${s.user.role}) · $${s.spend.spent.toFixed(4)} of $${s.spend.limit} today`;
  $('reset').hidden = !s.demo;
  $('presets').hidden = !s.demo;

  const run = s.run;
  $('status').textContent = run ? `${run.status} · ${run.cost.calls} model call(s) · ${run.cost.tokens} tokens` : '';
  $('cancel').hidden = !run || !['queued', 'running', 'waiting'].includes(run.status);
  $('case').replaceChildren(...drawCase(run, s.user));
  $('open').replaceChildren(...(s.user.role === 'lead' ? s.open : []).filter((o) => o.run_id !== current).map((o) =>
    el('div', 'ask', `${o.user_id} needs a decision: ${o.action}`, button('link', 'Open the case', () => open(o.run_id)))));
  $('events').replaceChildren(...(run?.events ?? []).map((e) =>
    el('div', '', `${new Date(e.at).toLocaleTimeString()} [${e.who}] ${e.what}`)));
  $('orders').replaceChildren(...s.orders.map((o) => {
    const given = s.credits.filter((c) => c.order_id === o.id).map((c) => `₹${c.amount_rupees}`);
    return el('tr', '', el('td', '', o.id), el('td', '', o.status), el('td', '', given.length ? `credits: ${given.join(' + ')}` : 'no credits'));
  }));
  $('runs').replaceChildren(...s.runs.map((r) =>
    button('link', `${r.status} · ${s.user.role === 'lead' ? `${r.user_id} · ` : ''}${r.question.slice(0, 45)}`, () => open(r.id))));
}

async function ask(question, crash = null) {
  const made = await act('/v1/runs', { question, crash });
  if (made) open(made.id);
}
for (const [label, question, crash] of PRESETS) {
  $('presets').append(button('link', label, () => { $('q').value = question; ask(question, crash); }));
}
$('askForm').onsubmit = (e) => { e.preventDefault(); ask($('q').value); };
$('cancel').onclick = () => act('/v1/cancel', { runId: current });
$('reset').onclick = async () => { await act('/v1/demo/reset'); open(null); };
$('logout').onclick = async () => { await act('/v1/logout'); drawn = ''; $('q').value = ''; open(null); };
$('login').onsubmit = async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try { await call('POST', '/v1/login', { key: $('key').value }); $('key').value = ''; drawn = ''; refresh(); }
  catch (err) { $('loginError').textContent = err.message; }
};

refresh();
setInterval(refresh, 3000); // in case a "changed" message was lost
