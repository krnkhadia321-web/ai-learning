import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { context, propagation, trace } from '@opentelemetry/api';

/**
 * Tracing, as in project 03, with two changes that only matter once the parts are combined.
 *
 * 1. Project 03's file can't be imported here. On SIGTERM it flushes and then calls
 *    process.exit(0). That was fine when it was alone. Here it would kill a worker in the
 *    middle of a job that worker.js was politely waiting for. A module may offer to clean up,
 *    but only the entry point decides when the process ends. Hence `flushTraces`.
 *
 * 2. One request now crosses processes, and may pause for a day. So the trace's id is saved
 *    with the run, and whichever worker picks the run up carries on the same trace.
 */

let sdk = null;

export function startTracing(serviceName) {
  if (process.env.OTEL_ENABLED !== 'true') return;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318';
  sdk = new NodeSDK({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }),
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  });
  sdk.start();
}

export const flushTraces = () => sdk?.shutdown().catch(() => {});

/** The current trace, as one short string that fits in a database column. */
export function currentTraceparent() {
  const carrier = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null; // null when tracing is off
}

/** Run `work` in a new span that belongs to the saved trace. */
export function inSavedTrace(traceparent, name, work) {
  const parent = traceparent ? propagation.extract(context.active(), { traceparent }) : context.active();
  return trace.getTracer('capstone').startActiveSpan(name, {}, parent, async (span) => {
    try {
      return await work(span);
    } catch (err) {
      span.recordException(err);
      throw err;
    } finally {
      span.end();
    }
  });
}
