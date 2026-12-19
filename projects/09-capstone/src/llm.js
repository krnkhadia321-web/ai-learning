import { setTimeout as sleep } from 'node:timers/promises';
import { SpanKind } from '@opentelemetry/api';

import { parseSseFrames } from '../../01-streaming-gateway/src/providers.js';
import { tracer, GENAI, captureContent, computeCost, failSpan } from '../../03-observability/src/genai.js';
import { reserve, release } from './budget.js';
import { config } from './config.js';

/**
 * One model call, carrying the lessons of four projects: streamed with a stall watchdog (01),
 * able to ask for tools (02), traced and priced (03), and with somewhere else to go when the
 * first model says no (04).
 */

export class LlmError extends Error {
  constructor(status, body) {
    super(`LLM call failed (${status}): ${String(body).slice(0, 300)}`);
    this.status = status;
  }
}

/**
 * When a model is rate limited, use the other one until the limit passes.
 *
 * Project 04 chose a model by how hard the question looked. This chooses by who is available.
 * It's only acceptable because nothing that matters depends on the model being clever: the
 * checks on answers and the locks on spending are code, and are the same for both.
 */
const busyUntil = new Map();
const WORTH_WAITING_MS = 15_000; // here, holding on to the job
const HOPELESS_MS = 77_000; // longer than the queue's retries last, see live.js

/** Every model is busy for longer than we're prepared to wait, such as a used-up daily allowance. */
export class NoModelError extends Error {
  constructor(ms) {
    super(`No model is available for about ${Math.ceil(ms / 60_000)} more minutes. Please try again later`);
  }
}

/** @param onText called with the WHOLE answer so far, not with the newest piece */
export async function callModel({ run, messages, tools, onText, signal }) {
  const models = [...new Set([config.model, config.backupModel])];
  const shortestWait = () => Math.min(...models.map((m) => (busyUntil.get(m) ?? 0) - Date.now()));
  const shortest = shortestWait();
  if (shortest > HOPELESS_MS) throw new NoModelError(shortest);
  // Everything is busy, and the provider told us for how long. Believe it. The queue's own
  // retries can only guess, and only get six guesses: one of the gate's questions once used five
  // of them and 83 seconds, when the answer was "try again in 3 seconds" (project 06).
  if (shortest > 0 && shortest < WORTH_WAITING_MS) await sleep(shortest + Math.random() * 500, null, { signal });
  const available = models.filter((m) => !(busyUntil.get(m) > Date.now()));
  let lastError;
  for (const model of available.length ? available : models) {
    const request = {
      model, messages, tools, temperature: 0, stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: config.maxOutputTokens,
    };
    const callId = await reserve({ run, model, request: { messages, tools }, maxOutputTokens: config.maxOutputTokens });
    try {
      return { callId, ...(await stream({ run, request, onText, signal })) };
    } catch (err) {
      // An HTTP error status means it never started, so nothing was billed. After any other
      // failure we can't know, and the hold stays.
      if (err.status) await release(callId);
      if (err.status !== 429) throw err;
      busyUntil.set(model, Date.now() + err.retryAfterMs);
      console.warn(`[llm] ${model} is rate limited for ${Math.ceil(err.retryAfterMs / 1000)}s`);
      lastError = err;
    }
  }
  if (shortestWait() > HOPELESS_MS) throw new NoModelError(shortestWait());
  throw lastError;
}

function stream({ run, request, onText, signal }) {
  return tracer.startActiveSpan(`chat ${request.model}`, { kind: SpanKind.CLIENT }, async (span) => {
    span.setAttributes({
      [GENAI.OPERATION]: 'chat',
      [GENAI.PROVIDER]: 'groq',
      [GENAI.REQUEST_MODEL]: request.model,
      'enduser.id': run.user_id,
    });
    captureContent(span, 'gen_ai.input.messages', request.messages);

    // One timer, moved forward every time something arrives. A total time limit couldn't tell
    // a long healthy answer from a stream that has gone quiet (project 01).
    const watchdog = new AbortController();
    let timer;
    const expectWithin = (ms, what) => {
      clearTimeout(timer);
      timer = setTimeout(() => watchdog.abort(new Error(`The model sent no ${what} for ${ms / 1000}s`)), ms);
    };

    try {
      expectWithin(config.connectTimeoutMs, 'response');
      const startedAt = Date.now();
      const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify(request),
        signal: AbortSignal.any([signal, watchdog.signal]),
      });
      if (!res.ok) {
        const err = new LlmError(res.status, await res.text().catch(() => ''));
        err.retryAfterMs = (Number(res.headers.get('retry-after')) || 10) * 1000;
        throw err;
      }

      let content = '';
      const toolCalls = [];
      let usage = null;
      for await (const event of parseSseFrames(res.body)) {
        expectWithin(config.idleTimeoutMs, 'output');
        // The 200 is already spent, so a failure from here on arrives inside the stream.
        if (event.error) throw new Error(`The model API failed mid-answer: ${event.error.message}`);
        usage = event.usage ?? event.x_groq?.usage ?? usage;
        const delta = event.choices?.[0]?.delta ?? {};
        if (delta.content) {
          content += delta.content;
          await onText?.(content);
        }
        // A tool call also arrives in pieces: first its id and name, then its arguments.
        for (const part of delta.tool_calls ?? []) {
          const call = (toolCalls[part.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (part.id) call.id = part.id;
          call.function.name += part.function?.name ?? '';
          call.function.arguments += part.function?.arguments ?? '';
        }
      }
      // Cut off is not finished. Without this, half an answer would be saved as the answer.
      if (!usage) throw new Error('The model’s stream ended early');

      const message = { role: 'assistant', content };
      if (toolCalls.length) message.tool_calls = toolCalls.filter(Boolean);
      const bill = {
        model: request.model,
        inputTokens: usage.prompt_tokens ?? 0,
        outputTokens: usage.completion_tokens ?? 0,
      };
      bill.usd = computeCost(bill.model, bill.inputTokens, bill.outputTokens).usd;
      span.setAttributes({
        [GENAI.INPUT_TOKENS]: bill.inputTokens,
        [GENAI.OUTPUT_TOKENS]: bill.outputTokens,
        'gen_ai.usage.cost_usd': bill.usd,
        'gen_ai.response.duration_ms': Date.now() - startedAt,
      });
      captureContent(span, 'gen_ai.output.messages', message);
      return { message, bill };
    } catch (err) {
      failSpan(span, err);
      throw err;
    } finally {
      clearTimeout(timer);
      span.end();
    }
  });
}
