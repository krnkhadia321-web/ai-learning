/**
 * Every setting, in one place. MUST be the first import of any entry point.
 *
 * Project 05's database module reads PG_URL the moment it is imported, and in the shared .env
 * that points at project 05's own database. So PG_URL is replaced here, before anything from
 * project 05 loads. Otherwise the capstone would quietly search the wrong filing cabinet.
 */

const number = (name, fallback) => {
  const value = Number(process.env[name] || fallback);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
};

export const config = {
  port: number('PORT_09', 8794),
  pgUrl: process.env.CAPSTONE_PG_URL || 'postgresql://capstone:capstone@localhost:5435/capstone',
  redisUrl: process.env.CAPSTONE_REDIS_URL || 'redis://localhost:6381',

  // Demo mode adds sample data, three published access keys and the crash buttons. Off unless
  // asked for: forgetting a setting must not publish a service with known keys.
  demo: process.env.CAPSTONE_DEMO === 'true',

  llmBaseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
  model: process.env.GROQ_TOOL_MODEL || 'openai/gpt-oss-120b',
  // Used while the first model is rate limited. Each Groq model has its own allowance.
  backupModel: process.env.CAPSTONE_BACKUP_MODEL || 'openai/gpt-oss-20b',
  // Also bounds the worst case one call can cost, which is what budget.js reserves.
  maxOutputTokens: number('CAPSTONE_MAX_OUTPUT_TOKENS', 1500),
  connectTimeoutMs: number('CONNECT_TIMEOUT_MS', 10_000),
  idleTimeoutMs: number('IDLE_TIMEOUT_MS', 20_000),

  cacheThreshold: number('CACHE_THRESHOLD', 0.85),
  cacheTtlSeconds: number('CACHE_TTL_SECONDS', 3600),
  minSimilarity: number('MIN_SIMILARITY', 0.25),
  topK: number('ANSWER_TOP_K', 5),
};

process.env.PG_URL = config.pgUrl;
