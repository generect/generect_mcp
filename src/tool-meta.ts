import { z } from 'zod';

// ---------------------------------------------------------------------------
// Per-tool protocol metadata: title, annotations, output schema
// ---------------------------------------------------------------------------
// Kept in one table rather than inline at each registration so the whole
// surface can be reviewed at once — "which of our tools claim to be read-only?"
// should be answerable by reading a single screen.
//
// `annotations` are hints the host uses to decide what to auto-approve. Getting
// them wrong is a trust bug, so:
//   readOnlyHint   - true only when the call cannot change state on Generect's
//                    side, and spending the user's balance IS a change: hosts run
//                    read-only tools without asking (Claude auto-approves them), so
//                    every tool that can charge is false and the host asks first.
//                    The one exception is count_*: free by default; a realtime count
//                    ($0.04 at list price) only runs on an explicit mode:"realtime".
//   destructiveHint- reserved for calls that can remove something a customer
//                    depends on or decide where paid data is sent (create_webhook,
//                    update_webhook, delete_webhook). Claude confirms every one.
//   idempotentHint - claimed ONLY for free calls. A repeated billable call has a
//                    very real additional effect: it charges again.
//   openWorldHint  - true everywhere: this server talks to live external data.
//
// `outputSchema` is validated by the SDK against `structuredContent` on every
// successful call, and a mismatch is a hard protocol error. So every field is
// optional and loosely typed on purpose: the schema documents the shape for
// clients without becoming a second place that can break a working call.
// tools-mapping.test.ts asserts each tool's real payload against its own schema.

export interface ToolMeta {
  title: string;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  outputSchema: z.ZodRawShape;
}

const COST = z
  .object({
    operation: z.string().optional(),
    amount_charged_usd: z.number().nullable().optional(),
    billed: z.string().optional(),
    note: z.string().optional(),
    // generate_email: "Probably valid" addresses delivered free (PRO-2027, on in production since 01.12).
    not_billed_probably_valid: z.number().optional(),
  })
  .optional();

const VOCAB_PROBLEMS = z.array(z.any()).optional();

/** Shared tail every tool result may carry. */
const COMMON = {
  // Added centrally to every result made with a `test_…` key (src/testmode.ts).
  test_mode: z.boolean().optional(),
  test_mode_notice: z.string().optional(),
  cost: COST,
  vocabulary_warnings: VOCAB_PROBLEMS,
  deprecated_params_ignored: z.record(z.string(), z.string()).optional(),
};

const COUNT_OUTPUT: z.ZodRawShape = {
  ...COMMON,
  results_count: z.number().nullable().optional(),
  mode: z.string().optional(),
  next_step_estimate: z.any().optional(),
  advice: z.string().optional(),
  needs_realtime: z.array(z.string()).optional(),
  why: z.string().optional(),
  options: z.array(z.string()).optional(),
  status: z.string().optional(),
  blocked_by_vocabulary: VOCAB_PROBLEMS,
  fix: z.string().optional(),
};

const SEARCH_OUTPUT: z.ZodRawShape = {
  ...COMMON,
  returned: z.number().optional(),
  results_count: z.number().nullable().optional(),
  requested_rows: z.number().optional(),
  mode: z.string().optional(),
  escalated_to_realtime_because: z.array(z.string()).optional(),
  escalation_note: z.string().optional(),
  leads: z.array(z.any()).optional(),
  companies: z.array(z.any()).optional(),
  next_page_args: z.any().optional(),
  status: z.string().optional(),
  blocked_by_vocabulary: VOCAB_PROBLEMS,
  fix: z.string().optional(),
  api_returned_more_than_requested: z.number().optional(),
  note: z.string().optional(),
  spend_guard: z.any().optional(),
  // Why nothing was sent: detail "thin" asked in realtime mode (notSent in src/tools.ts).
  why: z.string().optional(),
  // Free thin tier (thinFacts in src/tools.ts).
  detail: z.string().optional(),
  free_tier: z.any().optional(),
  thin_note: z.string().optional(),
  thin_unavailable: z.string().optional(),
  // A credit plan's free full rows this week (weeklyFacts in src/tools.ts, api_parser PRO-2230).
  weekly_search_rows: z.any().optional(),
  weekly_note: z.string().optional(),
  // false on an account without people data (PRO-2526): the company view offers no people search then.
  people_data: z.boolean().optional(),
};

const RECORD_OUTPUT: z.ZodRawShape = {
  ...COMMON,
  found: z.boolean().optional(),
  mode: z.string().optional(),
  lead: z.any().optional(),
  company: z.any().optional(),
  people_data: z.boolean().optional(),
};

/** Changes state on Generect's side but removes nothing. */
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
/** Removes something a customer's pipeline may depend on, or sends paid data somewhere new. */
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const WEBHOOK_OUTPUT: z.ZodRawShape = {
  ...COMMON,
  action: z.string().optional(),
  webhooks: z.any().optional(),
};

/** Reads data but can charge the balance: not read-only, and not destructive either. */
const PAID = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const FREE_READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const;

const PROFILE_URL_OUTPUT = {
  ...COMMON,
  // one `url`
  found: z.boolean().optional(),
  profile: z.any().optional(),
  // a `profiles` batch
  total: z.number().optional(),
  resolved: z.any().optional(),
  profiles: z.array(z.any()).optional(),
};

export const TOOL_META: Record<string, ToolMeta> = {
  // ---- free ----
  count_leads: {
    title: 'Count matching leads (free)',
    annotations: FREE_READ_ONLY,
    outputSchema: COUNT_OUTPUT,
  },
  count_companies: {
    title: 'Count matching companies (free)',
    annotations: FREE_READ_ONLY,
    outputSchema: COUNT_OUTPUT,
  },
  get_balance: {
    title: 'Balance, usage and your prices (free)',
    annotations: FREE_READ_ONLY,
    outputSchema: {
      ...COMMON,
      email: z.string().nullable().optional(),
      balance_usd: z.number().nullable().optional(),
      grants_usd: z.number().nullable().optional(),
      used_this_month_usd: z.number().nullable().optional(),
      preview_tier: z.boolean().nullable().optional(),
      your_prices_usd: z.any().optional(),
      prices_source: z.string().optional(),
      recent_transactions: z.any().optional(),
      usage: z.any().optional(),
      token_analytics: z.any().optional(),
      // The credit plan in its own credits; null off a plan (api_parser PRO-2230).
      plan_credits: z.any().optional(),
    },
  },
  get_bulk_job: {
    title: 'Poll a bulk job (free)',
    annotations: FREE_READ_ONLY,
    outputSchema: {
      ...COMMON,
      job_type: z.string().optional(),
      job_id: z.string().optional(),
      job: z.any().optional(),
      results: z.any().optional(),
      // While the job runs, after waiting for it (PRO-2278).
      still_running: z.boolean().optional(),
      waited_seconds: z.number().optional(),
      next_step: z.string().optional(),
    },
  },
  health: {
    title: 'Server and credential health (free)',
    annotations: FREE_READ_ONLY,
    outputSchema: {
      ...COMMON,
      ok: z.boolean().optional(),
      server: z.string().optional(),
      version: z.string().optional(),
      api_base: z.string().optional(),
      has_credential: z.boolean().optional(),
      credential_valid: z.boolean().optional(),
      credential_error: z.any().optional(),
      account: z.string().nullable().optional(),
      balance_usd: z.number().nullable().optional(),
      ms: z.number().optional(),
    },
  },
  // Webhook endpoints: free, one tool per operation. Listing reads; sending a test
  // event (a sample with no data) writes but removes nothing. Bulk-job completion
  // events carry the job's results (emails, records) in their body, so creating a
  // webhook or changing its URL decides where paid data goes, and deleting one can
  // cut off a pipeline that depends on it: those three are destructive.
  list_webhooks: { title: 'List webhooks (free)', annotations: FREE_READ_ONLY, outputSchema: WEBHOOK_OUTPUT },
  create_webhook: { title: 'Create a webhook (free)', annotations: DESTRUCTIVE, outputSchema: WEBHOOK_OUTPUT },
  update_webhook: { title: 'Update a webhook (free)', annotations: DESTRUCTIVE, outputSchema: WEBHOOK_OUTPUT },
  delete_webhook: { title: 'Delete a webhook (free)', annotations: DESTRUCTIVE, outputSchema: WEBHOOK_OUTPUT },
  test_webhook: { title: 'Send a test webhook event (free)', annotations: WRITE, outputSchema: WEBHOOK_OUTPUT },

  // ---- billable ----
  search_leads: {
    title: 'Search leads (free thin rows, full rows billed)',
    annotations: PAID,
    outputSchema: SEARCH_OUTPUT,
  },
  search_companies: {
    title: 'Search companies (free thin rows, full rows billed)',
    annotations: PAID,
    outputSchema: SEARCH_OUTPUT,
  },
  // PAID though it charges nothing yet: the API sets the price, and a tool that may
  // start to charge must already be one the host asks about.
  ai_company_search: {
    title: 'AI company search',
    annotations: PAID,
    outputSchema: {
      ...COMMON,
      request_id: z.string().optional(),
      // Only for who sends matches or search_id (src/tools.ts): a cached list does not know them.
      matched: z.number().optional(),
      checked: z.number().optional(),
      // ok | degraded (less precise) | declined (not a company search, see message)
      status: z.string().optional(),
      message: z.string().optional(),
      returned: z.number().optional(),
      companies: z.any().optional(),
      filters: z.any().optional(),
      not_applied: z.any().optional(),
      warnings: z.any().optional(),
      not_checked: z.string().optional(),
      next_page_args: z.any().optional(),
    },
  },
  preview_leads: {
    title: 'Preview leads (cheapest paid look)',
    annotations: PAID,
    outputSchema: SEARCH_OUTPUT,
  },
  enrich_lead: { title: 'Enrich one lead', annotations: PAID, outputSchema: RECORD_OUTPUT },
  enrich_company: { title: 'Enrich one company', annotations: PAID, outputSchema: RECORD_OUTPUT },
  get_lead_by_url: {
    title: 'Enrich a lead by LinkedIn URL (alias)',
    annotations: PAID,
    outputSchema: RECORD_OUTPUT,
  },
  normalize_profile_url: {
    title: 'Normalize a LinkedIn profile URL',
    annotations: PAID,
    outputSchema: PROFILE_URL_OUTPUT,
  },
  // The name normalize_profile_url had until 0.15.0 (PRO-2469), kept so existing clients keep working.
  resolve_profile: {
    title: 'Normalize a LinkedIn profile URL (alias)',
    annotations: PAID,
    outputSchema: PROFILE_URL_OUTPUT,
  },
  generate_email: {
    title: 'Find a verified work email',
    annotations: PAID,
    outputSchema: {
      ...COMMON,
      requested: z.number().optional(),
      results: z.array(z.any()).optional(),
      mode: z.string().optional(),
      submitted: z.number().optional(),
      dropped: z.number().optional(),
      // Why `dropped`: the bulk endpoint takes 50 candidates at most.
      note: z.string().optional(),
      job: z.any().optional(),
      next_step: z.string().optional(),
      // Candidates refused for want of credits or money, and the plan they ran out on (api_parser PRO-2230).
      refused_for_funds: z.number().optional(),
      plan_credits: z.any().optional(),
      // Candidates named by lead_id or LinkedIn URL on an account without people data (403 leads_off, PRO-2526).
      refused_people_data: z.number().optional(),
    },
  },
  validate_email: {
    title: 'Validate email deliverability',
    annotations: PAID,
    outputSchema: { ...COMMON, submitted: z.number().optional(), results: z.any().optional() },
  },
  start_bulk_job: {
    title: 'Submit a bulk job',
    annotations: PAID,
    outputSchema: {
      ...COMMON,
      job_type: z.string().optional(),
      submitted: z.number().optional(),
      dropped: z.number().optional(),
      mode: z.string().optional(),
      job: z.any().optional(),
      reserved_worst_case_usd: z.number().optional(),
      reservation_note: z.string().optional(),
      next_step: z.string().optional(),
      // A job above the per-call spend ceiling is not submitted (spendCeiling in src/tools.ts).
      status: z.string().optional(),
      spend_guard: z.any().optional(),
    },
  },
};

/** Registration order for tools/list — free pre-flight first, priciest last. */
export const TOOL_ORDER: readonly string[] = [
  'count_leads',
  // Listed only to accounts that have it. Before the other company tools, so that a request for companies in words finds
  // it first, and after count_leads, so that a request for people does not (PVP-96, measured: docs/OPERATIONS.md).
  'ai_company_search',
  'count_companies',
  'get_balance',
  'health',
  'preview_leads',
  'search_leads',
  'search_companies',
  'normalize_profile_url',
  'enrich_lead',
  'enrich_company',
  'get_lead_by_url',
  'resolve_profile',
  'generate_email',
  'validate_email',
  'start_bulk_job',
  'get_bulk_job',
  'list_webhooks',
  'create_webhook',
  'update_webhook',
  'delete_webhook',
  'test_webhook',
];
