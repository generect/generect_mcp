import type { McpServer } from '@modelcontextprotocol/server';
import { CHOSEN_ACCOUNT_TOOLS, PEOPLE_PROMPTS, PEOPLE_TOOLS } from './access.js';

// ---------------------------------------------------------------------------
// The tool and prompt lists an account without people data sees (PRO-2526)
// ---------------------------------------------------------------------------
// Every tool stays registered, so a call that reaches a hidden tool is answered
// (by the API's 403 leads_off, turned into a plain next step in tools.ts). Only
// what is LISTED changes: the people tools and the prompts built on them are
// left out, and the tools both kinds of account share lose the inputs that name
// a person we hold (generate_email by lead_id or LinkedIn URL) and the job types
// that return people data (phones, people enrichment).

/** Bulk job types that return no people data. */
const COMPANY_AND_EMAIL_JOBS = ['email_find', 'enrich_companies'];
/** Webhook events for those jobs. */
const COMPANY_AND_EMAIL_EVENTS = ['email.find.bulk.completed', 'enrich.company.bulk.completed'];
/** generate_email inputs that name a person Generect holds; the API refuses them for these accounts. */
const PERSON_INPUTS = ['lead_id', 'linkedin_url'];

/** Tool descriptions that differ for an account without people data. */
export interface LeadsOffTexts {
  generate_email: string;
  start_bulk_job: string;
}

function narrowEnum(schema: any, allowed: string[]): void {
  if (Array.isArray(schema?.enum)) schema.enum = schema.enum.filter((v: unknown) => allowed.includes(String(v)));
}

/**
 * The tools/list result for an account the API marks `leads_off`. Pure: the
 * tools it changes are copied, the input list is left as it was.
 */
export function narrowToolsForLeadsOff(tools: any[], texts: LeadsOffTexts): any[] {
  return tools
    .filter(tool => !PEOPLE_TOOLS.has(tool?.name))
    .map(tool => {
      switch (tool?.name) {
        case 'generate_email': {
          const t = structuredClone(tool);
          t.description = texts.generate_email;
          const props = t.inputSchema?.properties ?? {};
          for (const key of PERSON_INPUTS) delete props[key];
          const candidates = props.candidates;
          if (candidates) {
            candidates.description = 'Batch mode. Each entry names one person by first_name, last_name and domain.';
            const item = candidates.items;
            if (item?.properties) for (const key of PERSON_INPUTS) delete item.properties[key];
            if (item) item.description = 'One person: {first_name, last_name, domain}, middle_name optional.';
          }
          return t;
        }
        case 'start_bulk_job': {
          const t = structuredClone(tool);
          t.description = texts.start_bulk_job;
          const props = t.inputSchema?.properties ?? {};
          if (props.job_type) {
            narrowEnum(props.job_type, COMPANY_AND_EMAIL_JOBS);
            props.job_type.description = 'What to do with the items: find work emails, or enrich companies.';
          }
          if (props.items) {
            props.items.description =
              'Max 50. email_find: {first_name, last_name, domain}. enrich_companies: {id} | {linkedin_url} | {domain} | {name}.';
          }
          if (props.mode)
            props.mode.description = 'enrich_companies only: cached (cheaper) or live. Default "database".';
          return t;
        }
        case 'get_bulk_job': {
          const t = structuredClone(tool);
          narrowEnum(t.inputSchema?.properties?.job_type, COMPANY_AND_EMAIL_JOBS);
          return t;
        }
        case 'create_webhook':
        case 'update_webhook': {
          const t = structuredClone(tool);
          narrowEnum(t.inputSchema?.properties?.events?.items, COMPANY_AND_EMAIL_EVENTS);
          return t;
        }
        default:
          return tool;
      }
    });
}

/** The prompts/list result for the same accounts. */
export function narrowPromptsForLeadsOff(prompts: any[]): any[] {
  return prompts.filter(prompt => !PEOPLE_PROMPTS.has(prompt?.name));
}

/**
 * Wraps the SDK's own tools/list and prompts/list handlers: the SDK builds the
 * full list as always, and an account `leadsOffFor(ctx)` answers true for gets
 * the narrowed one. null (unknown) and false keep the full list. The tools for
 * chosen accounts are the other way round: listed only when `hasDescriptionSearch(ctx)`
 * is true (PVP-20). A server double without the SDK internals (tests) is left alone.
 */
export function installAccountView(
  server: McpServer,
  leadsOffFor: (ctx: unknown) => Promise<boolean | null>,
  hasDescriptionSearch: (ctx: unknown) => Promise<boolean | null>,
  texts: LeadsOffTexts,
): void {
  const low: any = (server as any)?.server;
  if (!low || typeof low._getRequestHandler !== 'function' || typeof low.setRequestHandler !== 'function') return;

  const wrap = (method: 'tools/list' | 'prompts/list', view: (listed: any, ctx: unknown) => Promise<any>) => {
    const inner = low._getRequestHandler(method);
    if (typeof inner !== 'function') return;
    low.setRequestHandler(method, async (request: any, ctx: any) => view(await inner(request, ctx), ctx));
  };

  wrap('tools/list', async (listed, ctx) => {
    const [leadsOff, chosen] = await Promise.all([leadsOffFor(ctx), hasDescriptionSearch(ctx)]);
    let tools: any[] = listed?.tools ?? [];
    if (chosen !== true) tools = tools.filter(tool => !CHOSEN_ACCOUNT_TOOLS.has(tool?.name));
    if (leadsOff === true) tools = narrowToolsForLeadsOff(tools, texts);
    return { ...listed, tools };
  });
  wrap('prompts/list', async (listed, ctx) =>
    (await leadsOffFor(ctx)) === true
      ? { ...listed, prompts: narrowPromptsForLeadsOff(listed?.prompts ?? []) }
      : listed,
  );
}
