import { z } from "zod";

export const providerSchema = z.object({
  upstream: z.url(),
  apiPath: z.string().optional(),
});

export const serverSchema = z.object({
  port: z.number().int().positive().default(8080),
  host: z.string().default("127.0.0.1"),
  // A stalled TCP/TLS handshake used to hold an upstream slot until the OS gave
  // up (~75s) or the request timeout fired (120s). Failed handshakes are routine
  // on flaky/VPN networks, so fail them fast and free the slot.
  connectTimeoutMs: z.number().int().positive().default(15_000),
  // Socket inactivity cap once the request is on the wire. Extended thinking and
  // large tool-use payloads can pause well over a minute before the next chunk.
  upstreamTimeoutMs: z.number().int().positive().default(120_000),
});

export const sessionsSchema = z.object({
  idleTimeoutMs: z.number().int().positive().default(300_000),
});

export const storageSchema = z.object({
  dir: z.string().default("data"),
});

export const modelPricingSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheInputPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

export const throttleSchema = z.object({
  // Per-provider concurrency cap. Every request holds a slot for the whole
  // response stream, so this bounds how many agents can talk at once before the
  // proxy starts queueing them. Several agents sharing one proxy routinely
  // exceed the default, so raise it (the proxy logs when it queues).
  maxConcurrent: z.number().int().positive().default(8),
  maxQueued: z.number().int().positive().default(64),
  timeoutMs: z.number().int().positive().default(180_000),
});

// Full-text search index over captured traces (search.sqlite). Indexing runs
// off the hot path; disable to skip the background tick entirely.
export const searchSchema = z.object({
  enabled: z.boolean().default(true),
  intervalMs: z.number().int().positive().default(5000),
  batchSize: z.number().int().positive().default(50),
});

// Cost estimation behaviour. Explicit [pricing] entries always win; this only
// controls whether the bundled catalogue is used when a model has no entry.
export const costSchema = z.object({
  builtin: z.boolean().default(true),
});

// Tool surface advertised by `aap mcp`.
//   "query"   — `query` + `describe` (2 tools, hard result caps). Default.
//   "classic" — the original 23 named tools, kept for existing prompts.
// A 23-tool surface costs a model more than the answers are worth; `describe`
// hands back the schema and worked queries on demand instead.
export const mcpSurfaceValues = ["query", "classic"] as const;
export type McpSurface = (typeof mcpSurfaceValues)[number];

export const mcpSchema = z.object({
  surface: z.enum(mcpSurfaceValues).default("query"),
});

export const configSchema = z.object({
  server: serverSchema.prefault({}),
  sessions: sessionsSchema.prefault({}),
  storage: storageSchema.prefault({}),
  throttle: throttleSchema.prefault({}),
  search: searchSchema.prefault({}),
  cost: costSchema.prefault({}),
  mcp: mcpSchema.prefault({}),
  providers: z
    .record(z.string(), providerSchema)
    .refine((p) => Object.keys(p).length > 0, {
      message: "at least one provider must be configured",
    }),
  pricing: z.record(z.string(), modelPricingSchema).default({}),
});

export type Config = z.infer<typeof configSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;
export type ModelPricing = z.infer<typeof modelPricingSchema>;
