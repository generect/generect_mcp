import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
// Tools give a model the ability to call Generect; these give it the procedure.
// They surface in clients as slash commands, which is where a user who has just
// connected the server actually starts. The ones about people open with the free
// step, because the expensive mistake is always the same: paying per row to
// discover that an ICP was wrong. The ones about companies hand the request over in
// the person's own words: turned into an industry filter, it loses what was asked (PVP-96).

function userText(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
}

export function registerPrompts(server: McpServer): void {
  const registerPrompt = (server as any).registerPrompt?.bind(server);
  if (!registerPrompt) return; // a test double without prompt support
  // SDK v2 takes Standard Schema objects and deprecates raw shapes: wrap once here.
  const register = (name: string, config: any, cb: any) =>
    registerPrompt(name, { ...config, argsSchema: z.object(config.argsSchema ?? {}) }, cb);

  register(
    'find_companies',
    {
      title: 'Find companies by what they do',
      description: 'Say in plain words which companies you want, and get those whose own website shows that they fit.',
      argsSchema: {
        who: z
          .string()
          .describe(
            'The companies in plain words, in any language, e.g. "coffee roasters in Texas that sell to offices".',
          ),
        count: z.string().optional().describe('How many companies are wanted, e.g. "20". Default 10.'),
      },
    },
    ({ who, count }: { who: string; count?: string }) => {
      const wanted = count?.trim() || '10';
      return userText(
        [
          `Find ${wanted} companies: ${who}`,
          '',
          'Do it in this order:',
          `1. Call ai_company_search with this request as the query, in the same words, and matches: ${wanted}. Do not turn it into industry or size filters yourself: \`filters\` in the answer shows how it was read. If something was read wrong, call again with those filters corrected.`,
          '2. Show the companies with the verdict "match": the name, the website, what it does in one line, and the sentence of its website that shows it.',
          `3. If the answer has fewer than ${wanted} matches and next_page_args, call again with next_page_args. Do not repeat the search in other words to get more: next_page_args brings the next companies and none of the ones shown. When \`message\` says that there are no more, say so.`,
          '4. List the "unsure" ones apart and say what is not clear about each. Leave out the rest.',
          '5. Finish with what it cost, added up from `cost` of every answer.',
        ].join('\n'),
      );
    },
  );

  register(
    'find_my_customers',
    {
      title: 'Find companies that could buy from me',
      description: 'Say what you sell and where, and get companies that are likely to need it, each with the reason.',
      argsSchema: {
        product: z
          .string()
          .describe('What you sell and to whom, or your website, e.g. "accounting software for dentists".'),
        where: z.string().optional().describe('Countries or cities, e.g. "Germany and Austria".'),
      },
    },
    ({ product, where }: { product: string; where?: string }) =>
      userText(
        [
          `Find companies that could buy this from me: ${product}`,
          ...(where?.trim() ? [`Where: ${where.trim()}`] : []),
          '',
          'Do it in this order:',
          '1. Say in one sentence which companies need this and why. If you cannot tell from what I wrote, ask me one question first.',
          '2. Call ai_company_search with a query that describes those companies, not my product: what they do, how big they are if it matters, and where.',
          '3. Show the ones with the verdict "match": the name, the website, and the sentence of its website that makes it a likely customer.',
          '4. If `message` says that few of the companies fit, change the description rather than going on, and say what you changed.',
          '5. Finish with what it cost, added up from `cost` of every answer.',
        ].join('\n'),
      ),
  );

  register(
    'size_an_audience',
    {
      title: 'Size an audience (free)',
      description:
        'Turn a plain-language ICP into filters and find out how many people match, without spending anything.',
      argsSchema: {
        icp: z.string().describe('The audience in plain language, e.g. "heads of partnerships at German fintechs".'),
      },
    },
    ({ icp }: { icp: string }) =>
      userText(
        [
          `Find out how large this audience is, without spending any credits: ${icp}`,
          '',
          'Do it in this order:',
          '1. Read generect://vocabulary/industries (and seniorities if the request implies a level) and pick the EXACT names. Do not guess: an unknown industry or seniority returns a successful, empty, free result, which looks identical to "this audience does not exist".',
          '2. Call count_leads with those filters. It is free.',
          '3. Report the count and, from next_step_estimate, what pulling 25 and 100 rows would cost at this account’s real rates.',
          '4. If the count is 0 or implausibly large, say which single filter you would change and why. Do not run a paid search.',
        ].join('\n'),
      ),
  );

  register(
    'build_prospect_list',
    {
      title: 'Build a prospect list safely',
      description: 'Count, preview, then buy only the rows the user approved, and report the exact spend.',
      argsSchema: {
        icp: z.string().describe('The audience in plain language.'),
        count: z.string().describe('How many contacts are wanted, e.g. "20".'),
        with_emails: z.string().optional().describe('"yes" to also resolve verified work emails.'),
      },
    },
    ({ icp, count, with_emails }: { icp: string; count: string; with_emails?: string }) =>
      userText(
        [
          `Build a list of ${count} contacts matching: ${icp}`,
          '',
          'Rules:',
          '- Start with count_leads (free). Report the size and the estimated cost before spending anything.',
          '- If the audience is much larger than needed, narrow it rather than paying for rows that will be discarded.',
          '- Use preview_leads to show a handful of real people and confirm the shape is right before the paid search.',
          `- Then search_leads with limit_by exactly ${count}. Never more.`,
          with_emails?.toLowerCase() === 'yes'
            ? '- Then generate_email on the ids that survived, and do not validate an address the finder already returned as valid.'
            : '- Do not resolve emails unless asked.',
          '- Finish with the real total from each response’s cost.amount_charged_usd, and where the file was written.',
        ].join('\n'),
      ),
  );

  register(
    'enrich_my_list',
    {
      title: 'Enrich a list I already have',
      description: 'Deduplicate, drop unusable rows, enrich, and report the spend.',
      argsSchema: {
        source: z.string().describe('Path to the CSV/JSON file, or a description of where the records are.'),
      },
    },
    ({ source }: { source: string }) =>
      userText(
        [
          `Enrich the records in: ${source}`,
          '',
          '1. Read the file and deduplicate first: duplicates are duplicate charges.',
          '2. Drop rows with no usable identifier (Generect id, LinkedIn URL, email, or name + company domain). Enriching an unusable row costs the same as a real one.',
          '3. Check get_balance and tell me what the batch will cost before starting.',
          '4. Up to 10 records: enrich_lead each. More: start_bulk_job (max 50 per job) then get_bulk_job.',
          '5. Score against the ICP in code, not by buying more data.',
          '6. Write the enriched file next to the input and report the exact spend.',
        ].join('\n'),
      ),
  );

  register(
    'spend_report',
    {
      title: 'What did we spend?',
      description: 'Balance, month-to-date usage by operation, and the most recent charges.',
      argsSchema: {},
    },
    () =>
      userText(
        [
          'Report Generect spend.',
          '',
          'Call get_balance with include_usage:true and include_transactions:20, then summarise:',
          '- current balance',
          '- spend this month broken down by operation',
          '- the largest recent charges and what they were for',
          '- this account’s per-operation prices, so the numbers can be checked',
          'All of this is free to read.',
        ].join('\n'),
      ),
  );
}
