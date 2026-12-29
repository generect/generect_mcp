import type { McpServer } from '@modelcontextprotocol/server';
import {
  AI_SEARCH_PROMPTS,
  CHOSEN_ACCOUNT_TOOLS,
  PEOPLE_PROMPTS,
  PEOPLE_TOOLS,
  REPLACED_BY_AI_SEARCH,
} from './access.js';
import { LEADS_OFF_FILTER_TEXTS, LEADS_OFF_TEXTS } from './leads-off-texts.js';
import { PEOPLE_VOCABULARIES, vocabularyUri } from './resources.js';

// ---------------------------------------------------------------------------
// The lists an account without people data sees (PRO-2526, PVP-137)
// ---------------------------------------------------------------------------
// Every tool stays registered with every parameter, so a call that reaches a hidden
// tool or parameter is answered as before (by the API's 403 leads_off, turned into a
// plain next step in tools.ts). Only what is LISTED changes: the people tools, their
// prompts and vocabularies are left out, the shared tools lose the inputs and job
// types about people, and the company tools lose the live mode with its filters.
// The texts are in leads-off-texts.ts.

/** Bulk job types that return no people data. */
const COMPANY_AND_EMAIL_JOBS = ['email_find', 'enrich_companies'];
/** Webhook events for those jobs. */
const COMPANY_AND_EMAIL_EVENTS = ['email.find.bulk.completed', 'enrich.company.bulk.completed'];
/** generate_email inputs that name a person Generect holds; the API refuses them for these accounts. */
const PERSON_INPUTS = ['lead_id', 'linkedin_url'];
/** The live mode, and the approval of a charge that no call without it can reach. */
const LIVE_INPUTS = ['mode', 'confirm_spend_usd'];

/** Tools that are gone, and what a client that still has them in its list is told. */
export const RETIRED_TOOLS: Record<string, string> = {
  find_phone: 'Generect no longer finds phone numbers. Nothing was looked up and nothing was charged.',
};

function narrowEnum(schema: any, allowed: string[]): void {
  if (Array.isArray(schema?.enum)) schema.enum = schema.enum.filter((v: unknown) => allowed.includes(String(v)));
}

/** Filters of the live mode, retired parameters and second names of a parameter. */
const isHiddenInput = (name: string, text: string) =>
  LIVE_INPUTS.includes(name) || /Realtime only|^DEPRECATED|^Alias for/.test(text);

function narrowTool(listed: any): any {
  const tool = structuredClone(listed);
  const props: Record<string, any> = tool.inputSchema?.properties ?? {};

  if (tool.name === 'generate_email') {
    const person = props.candidates?.items;
    for (const key of PERSON_INPUTS) {
      delete props[key];
      delete person?.properties?.[key];
    }
    if (person) person.description = 'One person: {first_name, last_name, domain}, middle_name optional.';
  }
  narrowEnum(props.job_type, COMPANY_AND_EMAIL_JOBS);
  narrowEnum(props.events?.items, COMPANY_AND_EMAIL_EVENTS);

  const texts = LEADS_OFF_TEXTS[tool.name] ?? {};
  for (const [name, prop] of Object.entries(props)) {
    if (isHiddenInput(name, String(prop?.description ?? ''))) delete props[name];
    else {
      const text = texts.params?.[name] ?? LEADS_OFF_FILTER_TEXTS[name];
      if (text) prop.description = text;
    }
  }
  if (texts.description) tool.description = texts.description;
  if (texts.title) {
    tool.title = texts.title;
    if (tool.annotations) tool.annotations.title = texts.title;
  }
  return tool;
}

/**
 * The tools/list result for an account the API marks `leads_off`. Pure: the list it
 * was given is left as it was. The search by description, what the account has the
 * plan for, takes the place of the search by filters.
 */
export function narrowToolsForLeadsOff(tools: any[]): any[] {
  const hasAiSearch = tools.some(tool => CHOSEN_ACCOUNT_TOOLS.has(tool?.name));
  return tools
    .filter(tool => !PEOPLE_TOOLS.has(tool?.name) && !(hasAiSearch && REPLACED_BY_AI_SEARCH.has(tool?.name)))
    .map(narrowTool);
}

/** The prompts/list result for the same accounts. */
export function narrowPromptsForLeadsOff(prompts: any[]): any[] {
  return prompts.filter(prompt => !PEOPLE_PROMPTS.has(prompt?.name));
}

/** The resources/list result for the same accounts: no vocabularies of filters they do not have. */
export function narrowResourcesForLeadsOff(resources: any[]): any[] {
  const hidden = new Set(PEOPLE_VOCABULARIES.map(vocabularyUri));
  return resources.filter(resource => !hidden.has(resource?.uri));
}

/**
 * Wraps the SDK's own list handlers: the SDK builds the full list as always, and an
 * account `leadsOffFor(ctx)` answers true for gets the narrowed one. null (unknown)
 * and false keep the full list. The search by description and its prompts are the other
 * way round: listed only when `hasDescriptionSearch(ctx)` is true (PVP-20). A call of a
 * retired tool is answered here, for every account. A server double without the SDK
 * internals (tests) is left alone.
 */
export function installAccountView(
  server: McpServer,
  leadsOffFor: (ctx: unknown) => Promise<boolean | null>,
  hasDescriptionSearch: (ctx: unknown) => Promise<boolean | null>,
): void {
  const low: any = (server as any)?.server;
  if (!low || typeof low._getRequestHandler !== 'function' || typeof low.setRequestHandler !== 'function') return;

  const wrap = (method: string, view: (inner: () => Promise<any>, ctx: unknown, request: any) => Promise<any>) => {
    const handler = low._getRequestHandler(method);
    if (typeof handler !== 'function') return;
    low.setRequestHandler(method, async (request: any, ctx: any) => view(() => handler(request, ctx), ctx, request));
  };
  const narrow = (method: string, key: string, narrowed: (items: any[]) => any[]) =>
    wrap(method, async (inner, ctx) => {
      const listed = await inner();
      return (await leadsOffFor(ctx)) === true ? { ...listed, [key]: narrowed(listed?.[key] ?? []) } : listed;
    });

  wrap('tools/list', async (inner, ctx) => {
    const listed = await inner();
    const [leadsOff, chosen] = await Promise.all([leadsOffFor(ctx), hasDescriptionSearch(ctx)]);
    let tools: any[] = listed?.tools ?? [];
    if (chosen !== true) tools = tools.filter(tool => !CHOSEN_ACCOUNT_TOOLS.has(tool?.name));
    if (leadsOff === true) tools = narrowToolsForLeadsOff(tools);
    return { ...listed, tools };
  });
  wrap('prompts/list', async (inner, ctx) => {
    const listed = await inner();
    const [leadsOff, chosen] = await Promise.all([leadsOffFor(ctx), hasDescriptionSearch(ctx)]);
    let prompts: any[] = listed?.prompts ?? [];
    if (chosen !== true) prompts = prompts.filter(prompt => !AI_SEARCH_PROMPTS.has(prompt?.name));
    if (leadsOff === true) prompts = narrowPromptsForLeadsOff(prompts);
    return { ...listed, prompts };
  });
  narrow('resources/list', 'resources', narrowResourcesForLeadsOff);

  wrap('tools/call', async (inner, _ctx, request) => {
    const gone = Object.hasOwn(RETIRED_TOOLS, request?.params?.name) ? RETIRED_TOOLS[request.params.name] : undefined;
    return gone ? { isError: true, content: [{ type: 'text', text: gone }] } : inner();
  });
}
