import { listPrice } from './pricing.js';

// ---------------------------------------------------------------------------
// How the tools read to an account without people data (PVP-137)
// ---------------------------------------------------------------------------
// The first thing a person sees after connecting is the model's own answer to
// "what can you do?", and it writes that answer from these texts. Written for the
// accounts of 2025, they made it open with a price list for things the account does
// not have, a "live mode", a $5 ceiling and a $0 wallet. This is the same surface
// for the accounts of the new app (api_parser `legal.leads_off`): what a tool does,
// then what it costs, in one line each.
//
// Facts only, never instructions to the model: test/directory-portal.test.ts reads
// this list too. Prices are the base ones; get_balance has the account's own.

/** What the company search by description does; what it costs depends on the account. */
export const AI_SEARCH_DESCRIPTION =
  'Companies found by what they do, make or sell, asked for in plain words in any language: "small companies in France that make cheese", "logistics companies in Spain", "hospitals in Canada with more than 1,000 people", "who could need our HR software in Sweden". The request goes in as it was said: countries, cities, sizes, founding years and industries in it become exact filters, and the rest is matched with what each company does. So one request covers a plain industry, a niche and the customers of a product. Every company is checked on its own website: `verdict` (match or unsure), `probability` from 0 to 1, a line about it and the sentence of the website that shows it, with a translation. `matches` is how many companies that fit are wanted: websites are read until there are so many or no more companies to read, and `message` says how many were checked and why it stopped. `next_page_args` goes on with the same search and brings no company twice. An answer usually takes 10 to 60 seconds. `filters` in it is what the text was read as.';

/** What it takes from a plan. Credits and plans: api_parser subscription/search_plans.py (COSTS, FREE_TIER). */
const AI_SEARCH_PRICE = '10 for each company that matches, nothing for the others';

/** What the step after a count costs an account whose company search this is. */
export const AI_SEARCH_NEXT_STEP = `free without the website check (check_websites: false); with it, credits of the plan: ${AI_SEARCH_PRICE}`;

const SHORT_RECORD = 'Default true: a short summary of each company. false: the whole record.';

export interface ToolTexts {
  title?: string;
  description?: string;
  /** Descriptions of input parameters, by name. */
  params?: Record<string, string>;
}

export const LEADS_OFF_TEXTS: Record<string, ToolTexts> = {
  ai_company_search: {
    description: `${AI_SEARCH_DESCRIPTION} Paid with the plan's monthly credits: ${AI_SEARCH_PRICE}. The Free plan has 1,250 credits a month.`,
  },
  count_companies: {
    title: 'Count companies by filters',
    description:
      'How many companies fit exact filters: industry, headcount, HQ location, company type. The answer is the number, without the companies. Free.',
  },
  search_companies: {
    title: 'List companies by filters',
    description: `Companies that fit exact filters: industry, headcount, HQ location, company type, technologies. Free, up to a daily number of rows. Rows are short and have no website; enrich_company returns it. detail "full" returns whole records at about $${listPrice('search_database')} a row, and only when it is asked for.`,
    params: {
      detail:
        'thin (default): id, name, industry, headcount range, country and city, type and founding year; free, up to a daily number of rows that starts over at 00:00 UTC. full: the whole record, billed per row.',
      limit_by: 'Rows to return (1 to 100, default 25).',
      compact: SHORT_RECORD,
    },
  },
  enrich_company: {
    description: `The record of one known company, by domain, name, LinkedIn URL or Generect id: website, industry, headcount, HQ location. About $${listPrice('enrich_database')} for a company that is found, nothing when it is not. Domain is the most reliable identifier after id; name matching is fuzzy.`,
    params: { compact: SHORT_RECORD },
  },
  generate_email: {
    title: 'Find a work email',
    description: `Find and check a work email from a person's first name, last name and company domain. About $${listPrice('email_find')} for a confirmed address; a miss is free. \`candidates\` takes several people in one call; more than 10 become a bulk job with a job_id for get_bulk_job. \`email_status\` in each result says how sure the address is.`,
    params: {
      candidates: 'Several people in one call. Each entry names one person by first_name, last_name and domain.',
    },
  },
  validate_email: {
    title: 'Check email addresses',
    description: `Whether email addresses you already have accept mail. About $${listPrice('email_validate')} an address, whatever the answer. An address generate_email returned as verified is already checked.`,
    params: { emails: 'Email addresses to check.' },
  },
  start_bulk_job: {
    title: 'Start a bulk job',
    description:
      'Up to 50 records in one job: work emails from first name, last name and company domain, or company records. Each record costs what it costs in a single call. The whole amount is set aside when the job starts, and what was not found is given back. get_bulk_job returns the results, and a webhook can report the end.',
    params: {
      job_type: 'What to do with the items: find work emails, or enrich companies.',
      items:
        'Max 50. email_find: {first_name, last_name, domain}. enrich_companies: {id} | {linkedin_url} | {domain} | {name}.',
    },
  },
  get_bulk_job: {
    title: 'Results of a bulk job',
    description:
      'Status and results of a bulk job. Free. While the job runs, the call waits for it up to wait_seconds. A job of 50 takes a minute or two, and processed stays 0 until it ends.',
    params: { job_type: 'The job_type the job was started with.' },
  },
  get_balance: {
    title: 'Plan, credits and balance',
    description:
      "The plan and its credits, the balance and what each operation costs. Free. plan_credits: the plan's credits this month, how many are left and when they renew; the company search by description spends them. balance_usd is the money for company records, work emails and email checks.",
    params: {
      include_transactions: 'Also return the N most recent charges.',
      include_prices: 'Include what each operation costs. Default true.',
      include_usage: "Also return this month's usage by operation.",
      include_token_analytics: 'Also return the requests of the last 30 days by API key.',
    },
  },
  health: {
    title: 'Connection check',
    description: 'Whether the server is up and the sign-in works, with the server version. Free.',
  },
  list_webhooks: { title: 'List webhooks' },
  create_webhook: { title: 'Create a webhook' },
  update_webhook: { title: 'Update a webhook' },
  delete_webhook: { title: 'Delete a webhook' },
  test_webhook: { title: 'Send a test webhook event' },
};

/** Company filters that read differently without a live mode. */
export const LEADS_OFF_FILTER_TEXTS: Record<string, string> = {
  company_names: 'Only these companies, by name; one call takes the whole list.',
  linkedins_links: 'Only these companies, by LinkedIn page.',
  technologies: 'Technologies the company uses, from the specialities it lists.',
  allow_unlisted_values:
    'Default false: an industry, headcount or company type this server does not know is reported back with its closest names, and nothing is sent. true sends the values as they are.',
};
