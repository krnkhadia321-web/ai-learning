import { z } from 'zod/v4';

import { TOOLS as SHOP_TOOLS } from '../../08-durable-agent/src/tools.js';
import { hybridSearch } from '../../05-retrieval/src/retrieve.js';
import { answerVersion } from './cache.js';
import { config } from './config.js';

/**
 * Project 08's four shop tools, unchanged, with all their rules: the ₹500 limit, the second
 * check after a yes, the lock once a stranger's text has been read. Plus project 05's search.
 */
export const TOOLS = {
  search_handbook: {
    description:
      'Search the staff handbook: working hours, leave, expenses, equipment, security and other company rules.',
    parameters: z.object({
      query: z.string().min(3).max(300).describe('What to look for, as a full phrase or question.'),
    }),
    execute: async ({ query }) => {
      // Read the version first. If the handbook is replaced while we search, the answer gets
      // filed under the old version, where nobody will find it.
      const version = await answerVersion();
      const found = await hybridSearch({ query, limit: config.topK });
      // Project 05's first lock: if nothing comes close, don't hand over something unrelated
      // and hope that the model ignores it.
      const best = Math.max(-1, ...found.map((p) => p.similarity ?? -1));
      if (best < config.minSimilarity) return { version, passages: [], note: 'Nothing relevant in the handbook.' };
      return { version, passages: found.map((p) => ({ id: `H${p.id}`, page: p.page, text: p.text })) };
    },
  },
  ...SHOP_TOOLS,
};

export const toolDefinitions = Object.entries(TOOLS).map(([name, { description, parameters }]) => {
  const { $schema, ...schema } = z.toJSONSchema(parameters);
  return { type: 'function', function: { name, description, parameters: schema } };
});
