# Architecture

Single-user, read-only personal finance insights app. Data flows one way: institutions → Supabase → dashboard. Nothing in this system can move money.

```
┌─ Institutions ─────────────────────────────┐
│ Plaid (7 Items, OAuth, Trial plan)         │──┐
│ Fidelity CSV (monthly, manual upload)      │──┤
│ One-time CSV backfills (all institutions)  │──┤
└────────────────────────────────────────────┘  │
                                                ▼
┌─ Next.js on Vercel ──────────────────────────────────────────────┐
│ /api/plaid/*     link token, public-token exchange                │
│ /api/sync        Plaid transactions/sync + holdings + liabilities │ ◄── Vercel Cron (daily) + manual button
│ /api/import/csv  parse per-institution CSV → normalized rows      │
│ lib/pipeline/*   normalize → dedupe → transfers → categorize →    │
│                  reimbursements                                   │
│ lib/analytics/*  cash flow, recurring, rewards, returns, net worth│
│ app/(dashboard)  pages read via Supabase session (RLS)            │
└───────────────────────────────────────────────────────────────────┘
                                                │
                                                ▼
┌─ Supabase (Postgres + Auth) ───────────────────────────────────────┐
│ raw: plaid_items, sync_runs, csv_imports                           │
│ core: accounts, transactions, balance_snapshots, holdings,         │
│       securities, investment_transactions, security_prices         │
│ enrichment: categories, merchants, category_rules, llm_cache       │
│ sharing: reimbursement_links, shared_expenses, person_aliases      │
│ config: cards, allowed_users, user_settings, stock_notes,          │
│   recurring_cancels                                                │
│ RLS: owner-only read; pipeline writes via service role             │
└────────────────────────────────────────────────────────────────────┘
```

## 1. Pipeline stages

Every transaction passes through the same stages regardless of source. Stages are idempotent and re-runnable.

1. **Acquire.** Plaid `transactions/sync` with a stored cursor per Item (added / modified / removed). Pages are collected in memory and written, with the new cursor, only once `has_more` is false; on `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION` the loop restarts from the cursor it began with (up to 3 times). Syncs of 1 Item take turns on a lock row `sync_lock:<id>` in `analytics_cache` and reread the cursor; the shared stages (transfers, categories, reimbursements, `?recategorize=1`, the Scan button, CSV imports) take turns on `pipeline_lock`; an import that waited the whole window is not recorded, so uploading the same file again finishes it. A waiter that times out skips the locked work instead of running beside the holder, and runs left `running` past 6 minutes are marked timed out. Each sync also refreshes `plaid_items.consent_expires_at` from the Item that `/accounts/get` returns. Investment accounts additionally call `investments/holdings/get` and `investments/transactions/get` (24 months for an account with none stored, else from 30 days before the oldest account's newest stored row, so a failed pull or a new account leaves no gap). Credit accounts call `liabilities/get` for statement close, due date, last statement balance, APRs. CSV uploads go through a per-institution parser in `lib/importers/` (`banks.ts`, `brokerages.ts`, `p2p.ts`) that yields the same `NormalizedTxn` shape.
2. **Normalize.** Signed amount convention: **negative = money leaves the account, positive = money arrives**, for every account type (Plaid's sign is inverted on ingest). Dates are `posted_date` (authoritative) and `authorized_date`. `raw_description` is kept verbatim; `merchant_norm` is a cleaned key (uppercase, strip store numbers, dates, `SQ *`, `TST*`, trailing city/state).
3. **Dedupe.** Upsert on `(account_id, source_id)`. Plaid `transaction_id` is the source_id for Plaid rows; CSV rows use `sha256(account_id | posted_date | amount | raw_description | row_ordinal_within_day)`. When Plaid history and a CSV backfill overlap, a second pass matches `(account_id, amount, posted_date ± 3 days)` and marks the CSV row `superseded_by` the Plaid row so it is excluded from analytics but kept for audit. The 2 rows must share a description word (Plaid's `original_description` is the bank's own line, so the same charge always does), so 2 different charges of the same amount stay counted. Plaid source ids are `transaction_id`; brokerage CSV ids are date, action, ticker, amount and quantity plus a count within the file, so an overlapping export gives a trade the same id. When a pending charge posts, Plaid removes the pending row; the owner's category, transfer mark, exclusion, note, repayment links and shared-expense settings move to the posted row (`lib/pipeline/carry.ts`) before the pending row is deleted; a confirmed link that no longer fits the posted amount moves as a suggestion.
4. **Transfers.** Pair opposite-sign equal amounts across the user's own accounts within ± 5 days (card payments, Venmo cash-outs, brokerage deposits, savings moves). 2 payments to or from people never pair (a Venmo to 1 friend and a Zelle from another). Both legs get `is_transfer = true` and a shared `transfer_group_id`, and are excluded from income and spending (1 update, rolled back if only 1 leg took it). Unmarking either leg (transactions page or MCP `mark_transfer`) clears both, files them as the owner's (`category_source = 'user'`, which pairing skips) and sends them to the review queue. Bank-side `VENMO` / `PAYPAL` lines whose counterpart exists in the Venmo/PayPal feed are transfers; unmatched ones stand as real spend/income. Credit-card payments are `LOAN_PAYMENTS.CREDIT_CARD_PAYMENT`, shown separately, never as spending.
5. **Categorize** (first match wins, each stage records `category_source` and `category_confidence`):
   1. `user`: a locked merchant or a manual edit on the transaction.
   2. `rule`: `category_rules` ordered by priority (regex or substring on `merchant_norm` / `raw_description`, optional account and amount bounds).
   3. Person to person (recorded as `rule` when filed, `none` while waiting): a person-to-person row (Venmo, PayPal or Cash App balance payment, or a Zelle line). An inflow goes to `TRANSFER_IN_OTHER_TRANSFER_IN` so it is never income; an outflow takes its category from the memo (keyword and emoji lexicon), the owner's past choices for that memo word or person, or the outing it belongs to (`lib/reimbursements/context.ts`: payments to and from people within 3 days that share a person or memo word, plus a purchase the memo names). A memo guess is filed only when its kind is trusted (90%+ of 10+ one-at-a-time owner decisions, else confidence 0.6+); outing and usual-person guesses, and everything else, wait on `/reimbursements` with the suggestion set, which counts in totals until sorted. A row with no guess counts nowhere until sorted. A row whose category would not change is not rewritten. A Plaid wallet row that is neither a quoted payment nor tied by Plaid to a merchant, bank, cash move or crypto trade, and a bank line for a payment app sent to or from someone, wait for review and never reach the LLM; a wallet row sends Plaid's merchant name, not its own line. These rows stop here: a friend's name never reaches the merchant cache or the LLM.
   4. `merchant`: cached decision in `merchants` for this `merchant_norm`.
   5. `plaid`: Plaid Personal Finance Category when `confidence_level` is `HIGH` or `VERY_HIGH`.
   6. `llm`: Gemini, batched per unique unresolved `merchant_norm`, strict JSON `{category, confidence, reason}`, result written to `merchants` so it runs once per merchant forever. Low confidence lands in the review queue. When Gemini fails or has no key, the rows take Plaid's guess for review and nothing is cached, so the merchant is asked again.
6. **Reimbursements.** `lib/reimbursements/match.ts` links P2P inflows from a person to the purchase they pay back and writes `reimbursement_links` (see D13).
   - Candidates: a non-transfer outflow of $5 or more, no smaller than the repayment, dated from 60 days before to 5 days after it (the purchase's `authorized_date` when known, so a repayment that lands before the purchase posts still matches).
   - Score = 0.45 amount (equal share to the cent 1, full amount 0.8, share rounded to 50 cents 0.7, other partial 0.3) + 0.35 memo (names the merchant 1, fits the category 0.7, none 0.25, unrelated 0.15) + 0.20 date, minus 0.15 when the memo points at another category, plus 0.1 when 2+ people sent the same share and it is their best match. A memo that resembles the merchant (1 typo, a prefix) counts 0.85. The same person sending back the exact amount within 7 days (a wash) scores 0.95. A payment the owner sent to another person is a candidate only for a $200+ bill that 2+ people paid the same share of.
   - A link is auto-confirmed only when it has proof (memo names the merchant, a wash whose memos agree, or an exact share 2+ people paid at 0.8+ with a memo that names the merchant or fits its category), no memo points at another category, the score is 0.75+, the runner-up purchase is 0.1 behind and the whole repayment applies. Once 10+ owner decisions exist for a link kind and 90%+ were yes, that kind also confirms at 0.15 above the suggestion bar. Everything else at 0.45+ is a suggestion on `/reimbursements`. Gift memos are skipped.
   - Owner decisions (`source = 'user'`) are never recomputed; automatic links in the scan window are rebuilt each run. A repayment with a rejected link is left for manual linking. Suggestions are rebuilt on every run. One deposit can be linked to several purchases by hand (Venmo cash-outs).
   - Only confirmed links change totals: `v_ledger.net_amount` is the expense plus its repayments, in the purchase's month and category, and a repayment's applied part is not income. `v_monthly_cash_flow` sums `net_amount`, signed, so merchant refunds reduce spending too.
   - Owed money: `shared_expenses` holds what the owner expects back (a total or per-person shares) and write-offs. Without a row, expected = received. `person_aliases` merges a Venmo display name with a Zelle legal name.
7. **Snapshot.** Every sync writes one `balance_snapshots` row per account per day. Net worth history is derived from snapshots, never recomputed from transactions.
8. **Derive.** Analytics are SQL views and TypeScript functions over the core tables (no separate warehouse). Heavy ones (recurring detection, reward leak, TWR) are computed on request and memoized in `analytics_cache` keyed by `(kind, params_hash, max(updated_at) of inputs)`.

## 2. Data model (Postgres)

See `supabase/migrations/20261004200000_init.sql` and the later migrations for the authoritative DDL. Key choices:

- `categories.id` is the Plaid PFC detailed code (`FOOD_AND_DRINK_RESTAURANT`) with `parent_id` = primary (`FOOD_AND_DRINK`). Each has `kind` (income / expense / transfer / investment), `bucket` (need / want / save / income / transfer) for 50/30/20, and a stable `color` from the Paul Tol muted palette assigned at the primary level.
- `transactions.amount` is `numeric(14,2)`, signed as described. `is_transfer`, `is_excluded`, `superseded_by` gate what analytics see; the view `v_ledger` applies all three, and analytics sum its `net_amount` (amount net of confirmed reimbursements), not `amount`.
- `accounts.kind` ∈ depository / credit / investment / loan / other; `accounts.card_id` links a credit account to its `cards` reward profile.
- `cards.reward_program` is JSON interpreted by `lib/analytics/rewards.ts` (fixed tiers, rotating quarters, auto-top-category, caps).
- `plaid_items.access_token` is readable only by the service role (column-level `REVOKE` from `authenticated` and `anon`).
- `allowed_users(email)` seeds the single owner; `is_owner()` is the RLS predicate on every table.

## 3. Security model

- Supabase Auth magic link; `proxy.ts` refreshes the session and redirects unauthenticated requests to `/login`; the dashboard layout additionally rejects any session whose email is not in `ALLOWED_EMAIL`.
- Browser only ever holds the anon key + the user's JWT; RLS makes every table owner-only. The browser roles cannot delete ledger rows (transactions, accounts, merchants, cards, securities, settings, categories) or truncate any table.
- Pipeline routes (`/api/sync`, `/api/import/*`, `/api/plaid/*`) run server-side with the service role and require either an owner session or the `CRON_SECRET` bearer header.
- `POST /api/plaid/webhook` is the one public route: it verifies the `Plaid-Verification` JWT (ES256 only, key by `kid` from `/webhook_verification_key/get` cached in memory, `iat` at most 5 minutes old, constant-time compare of the body SHA-256) in `src/lib/plaid-webhook.ts` and answers 401 without touching data otherwise.
- Plaid access tokens never leave the server. Products requested: `transactions`, `investments`, `liabilities` only (no `auth`, no `transfer`, no `payment_initiation`).
- No financial data in git: `.gitignore` blocks `data/`, `*.csv`, `*.ofx`, `*.qfx`, `*.pdf`, `*.db`. Secrets live in macOS Keychain (`kc`, read by `src/lib/load-env.ts`) and Vercel env, never in a plaintext file.
- LLM calls receive `merchant_norm`, amount bucket, account kind, and the category list. Never account numbers, names, or notes.

## 4. Pages (route group `(dashboard)`)

| Route | Purpose | Status |
|---|---|---|
| `/` | Net-worth hero, KPI strip, review-queue button, "Anything look off?" card (duplicates, fees, price increases, large charges, categories running hot), 6-month cash-flow bars, recent | done except upcoming recurring and narrative card |
| `/transactions` | Table, filters, inline category picker, review queue. Drill-through target for every other page: `?month=YYYY-MM`, `?category=<id>` (a primary id covers its children, `none` = uncategorized), `?merchant=<merchant_norm>`, `?q=` | done |
| `/reimbursements` | Review tab: payments to sort and repayments to link, grouped by person or outing, with the evidence rows, 1-click accept, bulk accept with undo, keys j/k/a/r/c, a family switch per person (a `category_rules` row that files their payments as transfers). Owed and Settled tabs: still owed per purchase and per person | done |
| `/accounts` | Accounts by institution, balances, Link button, CSV upload; a connection that needs attention (sign-in, webhook warning, consent ending within 30 days, sync stopped) shows 1 plain line and a Fix button (update mode, then `/api/plaid/repair` resets and syncs it). The home page's "Anything look off?" card links here with a sync health line | slice |
| `/cash-flow` | Month KPIs, on-demand Gemini summary, categories vs last month and 3-month avg ("▲ high" flags), 12-month trend, 50/30/20, top merchants, largest purchases; `[`/`]` switch months; every number links to its rows | done (no Sankey, no MAD anomalies) |
| `/recurring` | Detected subscriptions and bills, upcoming 14 days, price increases, stopped series; a Cancelled button (`recurring_cancels`) stops a series at once and flags any later charge | done |
| `/cards` | Balance, utilization, due dates from Plaid liabilities; which-card matrix; reward leak over 90 days | done (no Discover activation or cap tracking) |
| `/investments` | All / Taxable / Roth tabs, holdings, gain, allocation, concentration flag, TWR/XIRR vs SPY, recent activity, watchlist, portfolio notes | done (no lots, wash-sale scan) |
| `/investments/[ticker]` | Live price, my position, chart vs SPY with my trades, risk and return stats, thesis and journal, SEC filings, my transactions | done |
| `/net-worth` | History from daily snapshots, by-account breakdown, emergency-fund months | done (no contributions-vs-market split, no scenarios) |
| `/reports` | Redirects to `/cash-flow` (summary moved there); chat runs through the local MCP server (`docs/MCP.md`) | merged |
| `/settings` | Cards config, rules, categories, Plaid item health, data export | slice (minimal) |

## 5. Scheduled jobs (Vercel Cron, Hobby = daily max)

- `0 12 * * *` → `GET /api/sync` (all Items; also keeps Supabase awake).
- Manual "Sync now" button calls the same route with the owner session.
- Plaid webhooks (`/api/plaid/webhook`): `TRANSACTIONS SYNC_UPDATES_AVAILABLE`, `HOLDINGS` and `INVESTMENTS_TRANSACTIONS DEFAULT_UPDATE` sync that Item after the 200 (`sync_runs.trigger = 'webhook'`); `ITEM` webhooks set `status`, `error_code` and a plain `error_message`. New Items get the URL at link time in production and Fix repoints an Item whose webhook is missing or stale with `/item/webhook/update` once Link succeeds; `npm run plaid:webhooks -- --yes` sets it on existing ones.
- Local backup (LaunchAgent `local.personal-finance-backup`, daily 03:30 on this Mac): `npm run backup` then `npm run backup -- --verify` in the main checkout, writing `~/dev/backups/personal-finance/YYYY-MM-DD.json.gz` (newest 30 kept, mode 600), log in `~/dev/logs/personal-finance-backup.log`.

## 6. Build phases

1. **Slice (this session):** repo, schema, auth, Plaid sandbox link, sync, categorization, transactions and accounts pages, home KPIs, deploy to finance.sfjc.dev.
2. **Real data:** switch `PLAID_ENV` to production, link 7 Items, Fidelity CSV importer, backfill importers (WF, Chase, US Bank, Discover, PayPal, Venmo, Robinhood), overlap reconciliation, transfer detection tuning on real data.
3. **Cash flow + recurring:** Sankey, trends, recurring detector, anomalies, review queue polish, ⌘K.
4. **Cards:** reward program engine for the 5 cards, which-card matrix, retrospective leak, statement/due tracking from liabilities.
5. **Investments + net worth:** holdings, prices (Plaid close + daily price fetch), TWR/XIRR, VTI replay benchmark, allocation drift, lots and wash-sale scan, Roth contribution tracking, scenario model.
6. **Reports + MCP:** on-demand narrative, monthly report pages, local MCP server so Claude can query the ledger and clear the review queues in chat (`docs/MCP.md`).
