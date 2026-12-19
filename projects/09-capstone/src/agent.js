import { trace } from '@opentelemetry/api';

import { TOOLS, toolDefinitions } from './tools.js';
import { callModel, NoModelError } from './llm.js';
import { settle, OverBudgetError } from './budget.js';
import { findCached, storeAnswer } from './cache.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { review, isTainted } from './evidence.js';
import { announce } from './live.js';
import {
  pool, loadRun, pickUp, commitStep, askPerson, failRun, disarmCrash, logEvent, LostRaceError,
} from './store.js';

/**
 * Project 08's loop: read the case file, work out the one next step, do it, write it down.
 * It still has no memory and still no code for resuming.
 *
 * What's new is what happens around a model call: look in the cache first, put a hold on the
 * budget, stream a draft, and check the answer before it counts.
 */

const MAX_MODEL_CALLS = 8;
const MAX_PICKUPS_WITHOUT_PROGRESS = 6;
const DRAFT_EVERY_MS = 80;

export const WITHHELD =
  'I found something, but could not back it up from the handbook, so I am not going to show it. Please check the handbook or ask HR.';

export async function advance(runId, signal) {
  const picked = await pickUp(runId);
  if (!picked) return;
  if (picked.pickups > MAX_PICKUPS_WITHOUT_PROGRESS) {
    await failRun(runId, `Gave up after ${picked.pickups - 1} attempts at the same step.`);
    await logEvent(runId, 'gave up: no progress after repeated attempts');
    return;
  }

  let first = true;
  while (true) {
    const run = await loadRun(runId);
    if (run?.status !== 'running') return;
    if (first) {
      await logEvent(runId, `picked up, ${run.steps.length} step(s) already done`);
      first = false;
    }
    const call = nextToolCall(run.steps);
    if (call) await doToolCall(run, call);
    else if (!(await tryCache(run))) await askModel(run, signal);
    await announce({ type: 'changed', runId });
  }
}

async function tryCache(run) {
  if (run.steps.length > 0 || !run.use_cache) return false;
  const hit = await findCached(run.question);
  if (!hit) return false;
  await commitStep({
    run,
    build: () => [{ role: 'assistant', content: hit.answer }],
    finish: { answer: hit.answer, outcome: 'checked', sources: hit.sources, cached: true },
  });
  // The matched question goes to the log, not to the page. Somebody else typed it.
  console.log(`[cache] ${run.id.slice(0, 8)} matched "${hit.question}" at ${hit.similarity.toFixed(3)}`);
  await logEvent(run.id, `answered from the cache (similarity ${hit.similarity.toFixed(2)}). No model was called`);
  return true;
}

async function askModel(run, signal) {
  const asked = run.steps.filter((m) => m.role === 'assistant').length;
  if (asked >= MAX_MODEL_CALLS) {
    await failRun(run.id, `Stopped after ${MAX_MODEL_CALLS} model calls without an answer.`);
    return;
  }

  let lastDraft = 0;
  const onText = async (text) => {
    if (run.crash === 'mid_answer' && text.length > 40) {
      await disarmCrash(run.id);
      await crash(run, 'in the middle of writing the answer');
    }
    if (Date.now() - lastDraft < DRAFT_EVERY_MS) return;
    lastDraft = Date.now();
    // The whole text so far, every time. So it doesn't matter if one gets lost, if a browser
    // joins late, or if a new worker starts the answer again: the next draft replaces it all.
    await announce({ type: 'draft', runId: run.id, text });
  };

  let reply;
  try {
    reply = await callModel({
      run, tools: toolDefinitions, onText, signal,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: run.question },
        ...run.steps,
      ],
    });
  } catch (err) {
    // Two kinds of "no" that trying again won't change.
    if (!(err instanceof OverBudgetError || err instanceof NoModelError)) throw err;
    await failRun(run.id, err.message);
    await logEvent(run.id, `stopped: ${err.message}`);
    return;
  }

  const { message, callId, bill } = reply;
  const save = async (messages, finish) => {
    try {
      await commitStep({
        run, finish,
        build: async (db) => { await settle(db, callId, bill); return messages; },
      });
    } catch (err) {
      // Cancelled, or another worker was first. The step is void, but the call was still made.
      if (err instanceof LostRaceError) await settle(pool, callId, bill);
      throw err;
    }
  };

  if (message.tool_calls) {
    await save([message]);
    await logEvent(run.id, `asked for ${message.tool_calls.map((c) => c.function.name).join(', ')} (${bill.model})`);
    return;
  }

  const verdict = review({ question: run.question, steps: run.steps, answer: message.content });
  if (!verdict.problem) {
    await save([message], { answer: message.content, outcome: verdict.outcome, sources: verdict.sources });
    await logEvent(run.id, `answered (${bill.model})`);
    if (verdict.cacheable && run.use_cache) {
      await storeAnswer({ question: run.question, answer: message.content, sources: verdict.sources, version: verdict.cacheable });
    }
    return;
  }

  // One chance to fix it. More than that, and you're paying a model to guess what passes.
  await logEvent(run.id, `answer rejected: ${verdict.problem}`);
  const secondFailure = run.steps.some((m) => m.role === 'user');
  if (secondFailure) await save([message], { answer: WITHHELD, outcome: 'withheld', sources: [] });
  else await save([message, { role: 'user', content: `Your answer was not accepted. ${verdict.problem}` }]);
}

/** The first tool call with no result yet, worked out from the steps alone (project 08). */
function nextToolCall(steps) {
  const seq = steps.findLastIndex((m) => m.role === 'assistant');
  const idx = steps.length - 1 - seq;
  const call = steps[seq]?.tool_calls?.[idx];
  return call ? { call, seq, idx } : null;
}

async function doToolCall(run, { call, seq, idx }) {
  const name = call.function.name;
  const save = (produce) =>
    commitStep({
      run,
      build: async (db) => [{ role: 'tool', tool_call_id: call.id, content: JSON.stringify(await produce(db)) }],
    });
  const refuse = async (payload) => {
    await save(() => payload);
    await logEvent(run.id, `${name}: refused`);
  };

  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) return refuse({ error: `Unknown tool "${name}".` });

  let parsed;
  try {
    parsed = tool.parameters.safeParse(JSON.parse(call.function.arguments || '{}'));
  } catch {
    return refuse({ error: 'Arguments were not valid JSON.' });
  }
  if (!parsed.success) {
    return refuse({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  }
  const args = parsed.data;

  return trace.getTracer('capstone').startActiveSpan(`execute_tool ${name}`, async (span) => {
    try {
      // Looking something up changes nothing, so it happens BEFORE the transaction. Searching
      // can take seconds, and a transaction would hold the run's lock all that time.
      if (!tool.needsApproval) {
        const output = await tool.execute(args, { db: pool });
        await save(() => output);
        await logEvent(run.id, `${name}: done and saved`);
        return;
      }

      const approval = run.approvals.find((a) => a.seq === seq && a.idx === idx);
      if (approval?.decision === 'declined') {
        await save(() => ({ ok: false, reason: 'A person declined this. Do not try again.' }));
        await logEvent(run.id, `${name}: declined by ${approval.decided_by}`);
        return;
      }
      const approved = approval?.decision === 'approved';
      if (!approved) {
        const problem = await tool.precheck?.(args, { db: pool });
        if (problem) return await refuse(problem);
        const reason = await tool.needsApproval(args, { db: pool, tainted: isTainted(run.steps) });
        if (reason) {
          await askPerson({ runId: run.id, seq, idx, action: tool.describe(args), reason });
          await logEvent(run.id, `${name}: waiting for a lead. Nothing is running now`);
          return;
        }
      }

      // Acting and writing it down are ONE transaction (project 08).
      const crashHere = name === 'issue_credit' && run.crash === 'mid_credit';
      if (crashHere) await disarmCrash(run.id);
      let output;
      await save(async (db) => {
        output = await tool.execute(args, { db, runId: run.id, approved });
        if (crashHere) await crash(run, 'after issuing the credit, before writing it down');
        return output;
      });
      await logEvent(run.id, `${name}: ${output.ok === false ? 'could not be done, saved' : 'done and saved'}`);
    } finally {
      span.end();
    }
  });
}

/** Die the way real processes die: at once, with no chance to tidy up. Demo mode only. */
async function crash(run, where) {
  await logEvent(run.id, `💥 CRASH ${where}`);
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
}
