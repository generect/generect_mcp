import type { Operation, PriceBook } from './pricing.js';

// ---------------------------------------------------------------------------
// What an account has and pays, from GET /accounts/me and its price book
// ---------------------------------------------------------------------------
// One place for get_balance, health and the account resources, so the four cannot
// tell a person different things about the same account.

/** The operations an account without people data can pay for (PVP-137). */
const COMPANY_AND_EMAIL_OPERATIONS: readonly Operation[] = [
  'search_database',
  'enrich_database',
  'email_find',
  'email_validate',
];

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const cents = (v: number) => Math.round(v * 10000) / 10000;

/** Wallet and grants from an /accounts/me `credits` block, kept apart as the app shows them (PRO-1749). */
export function balanceFields(credits: any): {
  balance_usd: number | null;
  grants_usd: number | null;
} {
  const perk = num(credits?.perk_usd);
  const plan = num(credits?.plan_usd);
  return {
    // An API without the *_usd fields only has the whole-dollar wallet.
    balance_usd: num(credits?.wallet_usd) ?? num(credits?.balance),
    grants_usd: perk == null && plan == null ? null : cents((perk ?? 0) + (plan ?? 0)),
  };
}

/** Whether `plan_credits` of the API is a plan of the company search by description (api_parser PVP-137). */
export const isSearchPlan = (plan: any): boolean => num(plan?.costs?.match) !== null;

/**
 * `plan_credits` as the tools report it. A plan of the company search is in the words of
 * the app: its credits are whole, and what they buy is a company that matches. Any other
 * plan is passed on as the API describes it.
 */
export function planCredits(plan: any): any {
  if (!isSearchPlan(plan)) return plan;
  return {
    plan: plan.plan_name,
    ...(plan.trial ? { trial: true } : {}),
    credits_left: plan.credits_remaining,
    credits_per_month: plan.credits_per_month,
    renews_at: plan.renews_at,
    credits_per_matching_company: plan.costs.match,
  };
}

/** The money fields of an /accounts/me answer (`data`) as get_balance reports them. */
export function accountMoney(account: any, noPeople: boolean): Record<string, unknown> {
  const { balance_usd, grants_usd } = balanceFields(account?.credits);
  const used_this_month_usd = account?.credits?.used_this_month ?? null;
  const plan = account?.credits?.plan_credits;
  if (!noPeople) {
    return {
      balance_usd,
      grants_usd,
      used_this_month_usd,
      preview_tier: account?.preview_tier ?? null,
      // null off a plan; absent from an API before PRO-2230
      ...(plan !== undefined ? { plan_credits: plan } : {}),
    };
  }
  // The sign-up bonus of these accounts pays for every operation they have, so it is
  // simply their balance: "$0 in the wallet" beside it read as an empty account.
  const plan_credits = planCredits(plan);
  return {
    ...(plan_credits ? { plan_credits } : {}),
    balance_usd: balance_usd === null && grants_usd === null ? null : cents((balance_usd ?? 0) + (grants_usd ?? 0)),
    used_this_month_usd,
  };
}

/** The account's price per operation; for an account without people data, only of what it has. */
export function accountPrices(book: PriceBook, noPeople: boolean): Partial<Record<Operation, number>> {
  if (!noPeople) return book.prices;
  return Object.fromEntries(COMPANY_AND_EMAIL_OPERATIONS.map(op => [op, book.prices[op]]));
}
