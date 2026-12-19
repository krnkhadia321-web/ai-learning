import { config } from './config.js';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { initSchema, resetDemo, pool } from './store.js';
import { addUser } from './auth.js';
import * as rag from '../../05-retrieval/src/db.js';
import { ingestFile } from '../../05-retrieval/src/ingest.js';

/**
 * RUNS ONCE PER DEPLOYMENT, then exits. Nothing else starts until it has succeeded.
 *
 * Creates tables, then makes the searchable handbook match the PDFs in docs/. Projects 05 and
 * 08 did this whenever a server started. With several workers starting together, each would
 * read and index the same documents.
 *
 *   node src/setup.js                          prepare the database
 *   node src/setup.js add-user priya staff     add a person, and print their key once
 */

const DAILY_LIMIT_USD = 0.05;
const [command, name, role] = process.argv.slice(2);

// Published in this repo, so they are worth nothing as secrets. Demo mode only.
const DEMO_USERS = [
  { name: 'asha', role: 'staff', key: 'demo-asha' },
  { name: 'ravi', role: 'staff', key: 'demo-ravi' },
  { name: 'lena', role: 'lead', key: 'demo-lena' },
  // Project 06's questions, asked through the front door. It needs a bigger allowance.
  { name: 'gate', role: 'staff', key: 'demo-gate', dailyLimitUsd: 0.5 },
];

if (command === 'add-user') {
  if (!name || !['staff', 'lead'].includes(role)) {
    console.error('Usage: node src/setup.js add-user <name> <staff|lead>');
    process.exit(1);
  }
  const key = await addUser({ name, role, dailyLimitUsd: DAILY_LIMIT_USD });
  console.log(`Access key for ${name} (${role}). It is not stored anywhere and won't be shown again:\n${key}`);
} else {
  await initSchema();
  await rag.initSchema();
  await syncHandbook();

  if (config.demo) {
    for (const user of DEMO_USERS) await addUser({ dailyLimitUsd: DAILY_LIMIT_USD, ...user });
    const { rows } = await pool.query('SELECT 1 FROM orders LIMIT 1');
    if (!rows[0]) await resetDemo();
  } else {
    // Someone may have run this database in demo mode earlier. Those keys are public.
    await pool.query('UPDATE users SET key_hash = $1 || id WHERE id = ANY($2)', [
      'disabled:', DEMO_USERS.map((u) => u.name)]);
  }
  console.log(`▸ ready (demo mode ${config.demo ? 'ON' : 'off'})`);
}
await Promise.all([pool.end(), rag.close()]);

/** Add documents that are new, and remove ones that are gone, such as last year's handbook. */
async function syncHandbook() {
  const dir = fileURLToPath(new URL('../docs/', import.meta.url));
  const files = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith('.pdf'));
  if (files.length === 0) throw new Error(`No PDF in ${dir}`);
  const keep = [];
  for (const file of files) keep.push((await ingestFile(dir + file)).document.id);
  const { rowCount } = await rag.pool.query('DELETE FROM documents WHERE id <> ALL($1::uuid[])', [keep]);
  if (rowCount) console.log(`▸ removed ${rowCount} document(s) no longer in docs/`);
}
