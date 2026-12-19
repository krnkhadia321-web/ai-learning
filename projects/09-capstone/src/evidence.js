import { normalise } from '../../06-evals/src/metrics.js';
import { TOOLS } from './tools.js';

/**
 * CHECKING AN ANSWER BEFORE IT COUNTS, using nothing but the saved steps.
 *
 * Project 05 checked citations and numbers in code, and project 03 found the failure that
 * nothing else catches: a confident answer where no tool was ever called. Both are here. No
 * model is involved, so no model can be talked out of it.
 */

/** Every tool result so far, with the name of the tool that produced it. */
export function results(steps) {
  const names = new Map();
  for (const m of steps) for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
  return steps
    .filter((m) => m.role === 'tool')
    .map((m) => ({ tool: names.get(m.tool_call_id), output: JSON.parse(m.content), raw: m.content }));
}

/** Has this run read text written by a stranger? (Project 08.) */
export const isTainted = (steps) => results(steps).some((r) => TOOLS[r.tool]?.untrusted);

const numbersIn = (text) =>
  (text.match(/\d[\d,.:]*/g) ?? [])
    .map((n) => n.replace(/,/g, '').replace(/[.:]+$/, ''))
    .map((n) => (Number.isNaN(Number(n)) ? n : String(Number(n)))); // so that 2 equals 2.0

const REFUSAL = /^\W*i can(?:'t|not) answer that/;

/**
 * @returns {{problem: string} | {outcome: string|null, sources: object[], cacheable?: string}}
 *   `problem` is written for the model, which gets one chance to fix it.
 */
export function review({ question, steps, answer }) {
  const text = normalise(answer); // lower case, plain hyphens and spaces (project 06)
  if (REFUSAL.test(text)) return { outcome: 'refused', sources: [] };

  const all = results(steps);
  if (all.length === 0) {
    return { problem: 'You answered without looking anything up. Use a tool, or reply "I can\'t answer that" and say why.' };
  }
  const searches = all.filter((r) => r.tool === 'search_handbook' && r.output.passages);
  if (searches.length === 0) return { outcome: null, sources: [] }; // about orders: nothing to cite

  const supplied = new Map(searches.flatMap((r) => r.output.passages).map((p) => [p.id.toLowerCase(), p]));
  const cited = [...new Set(text.match(/\bh\d+\b/g) ?? [])];
  const invented = cited.filter((id) => !supplied.has(id));
  if (invented.length) return { problem: `You cited ${invented.join(', ').toUpperCase()}, which no search returned.` };

  const others = all.filter((r) => r.tool !== 'search_handbook');
  if (cited.length === 0 && others.length === 0) {
    return { problem: 'You cited no passage. Put the passage id after each claim, like [H12], or reply "I can\'t answer that" and say what is missing.' };
  }

  // A wrong number is the most harmful invention and the easiest to catch. Every number must be
  // in a passage that was CITED, another tool's result, or the question itself.
  const sources = cited.map((id) => supplied.get(id));
  const evidence = new Set(numbersIn(normalise([question, ...sources.map((s) => s.text), ...others.map((r) => r.raw)].join(' '))));
  const claims = text.replace(/\bh\d+\b/g, '').replace(/^\s*\d+[.)]\s/gm, '');
  const unsupported = numbersIn(claims).filter((n) => !evidence.has(n));
  if (unsupported.length) {
    return { problem: `These numbers are not in any passage you cited: ${unsupported.join(', ')}.` };
  }

  // Safe to give to other people? See cache.js. The value is the version it belongs to.
  const versions = new Set(searches.map((r) => r.output.version));
  const cacheable = others.length === 0 && versions.size === 1 ? [...versions][0] : undefined;
  return { outcome: cited.length ? 'checked' : null, sources, cacheable };
}
