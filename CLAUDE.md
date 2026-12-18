# Project Sauron — Context for Claude Code

This file is the project brief. Read it fully before doing anything. It is the source of truth for what we're building and how we've decided to build it.

## What Sauron is

An **AI business-advisor platform for F&B**, built for **The Dandy Collection** (a multi-venue F&B group). It connects every operational system into one data warehouse, shows real-time analytics on custom dashboards, and — the core product — puts a Claude/Opus "brain" in front that not only answers questions but **proactively tells each venue leader how to improve their business, backed by charts**. Delivered through a web app chatbot AND a Telegram number, so the ops team never has to open a laptop. Long-term goal: sell it to other F&B operators (multi-tenant SaaS).

**Positioning (important):** This is NOT "another restaurant dashboard." The analytics are table stakes; the **recommendations are the product**. The dashboard and the AI advice must live in one integrated surface — that's why we build the front end ourselves and did NOT use an off-the-shelf BI tool (Metabase was explicitly considered and rejected for this reason).

## Who I am / how to work with me

I'm Khai — many years in F&B, building this as the company AI. I code alongside you. My working rules:
- **Ask questions when anything is ambiguous. Do not assume.**
- **Never hallucinate.** If you don't know, say so and check.
- **Ask permission before changing anything** (files, config, infra).
- Explain the *why*, not just the *what* — I want to understand the system I'm building.

## The data sources (and how we get each)

| System | Gives us | How | Notes |
|---|---|---|---|
| Revel (POS) | Product mix + revenue per venue | **Nightly CSV** via Revel's Auto-Delivery to a Gmail inbox | Their API is US$500/venue/mo — REFUSED. Venue + business date are **in the filename** (e.g. `Product_Mix_Daily_Report_neonpigeon_neonpigeon_20260716_20260717.xlsx`). Daily granularity. |
| Xero | P&L, costs, profit | OAuth2 API (free dev app) | Easiest integration. |
| SevenRooms | Reservations, covers, guest CRM | API (approval-gated) | Request access early. |
| StaffAny | Rosters, hours, labour cost | API | Khai has access. |
| Zeemart | Inventory, purchasing, ingredient cost | Open API (+ native Xero integration) | Fills the food-cost gap → true food cost % + margin. |
| Metricool/Meta, Monday, Gmail, Drive | Social, PM, comms, docs | Already connected via MCP | — |

**Revel ingestion detail:** one Gmail inbox handles all venues because the filename self-identifies. Parse venue + date from the filename. Map the opaque venue key (e.g. `neonpigeon_neonpigeon`) to a `venue_id` via a **lookup table**; an unknown key must be flagged by a watchdog, never guessed. File columns: Row Type (Product/Modifier), Class (Food/Beverage), Name, SKU, Barcode, Category, Subcategory, Qty, Sales (taxable + non-taxable), % Total Sales, COGS. COGS arrives as 0 (food cost comes from Zeemart, not Revel). Flag Modifier rows so they aren't double-counted. Sample verified: Neon Pigeon, 16 Jul 2026 = **$5,974** across 74 products / 283 units; the file's % column reconciles to 100%.

### Xero: the general ledger is closed to us, and bills are the way in

Established 19 Aug 2026, after two rounds of failed consent.

Xero replaced its broad API scopes with **granular** ones for every app created
on or after **2 March 2026**. Ours is one of them, and that has two consequences
that cannot be worked around:

- **`accounting.reports.read` does not exist for us.** The granular form is
  `accounting.reports.profitandloss.read`, and asking for the broad one fails the
  whole authorization with `invalid_scope` — not a warning, not a partial grant.
- **The general-ledger `/Journals` endpoint is unavailable, and the reason is
  commercial.** It sits on Xero's **Advanced tier — US$895 a month** — and
  additionally requires a Xero security assessment, initially and annually, plus
  use-case approval. There is also no granular scope for it: connections made
  before the cutover keep `accounting.journals.read`, ours can never have it.
  Treat the ledger drill-down as closed. It is not worth $10,740 a year to learn
  what is inside a cost bucket.

So "marketing cost $26,034 in June — on what?" cannot be answered from the
ledger. It can be answered from **supplier bills**, which are invoices of type
ACCPAY under the `accounting.invoices` scope group, and arguably better: a bill
carries a supplier, a description and line items coded to an account, where a
journal line carries only a code.

**When adding a scope, add exactly one, and test it through the `XERO_SCOPES`
environment variable before it goes into the code default.** Xero refuses the
entire consent and never names the offending scope, so a list that grows by two
is a list nobody can debug — which is precisely how this cost two rounds of
reconnecting three organisations.

**API tiers and limits, since they now exist.** Five tiers: Starter (free),
Core, Plus, Advanced (US$895/mo), Enterprise. We are on **Starter**, which
allows **5 connections and 1,000 API calls per organisation per day** — ample,
since the whole two-year P&L backfill is 72 calls. Paid tiers meter data
*egress* rather than calls, so a future decision to upgrade is about volume
pulled, not requests made.

**Supplier bills are not tier-gated, and are now loaded.** On 19 Aug 2026
`GET /Invoices` returned 401 despite the scope being accepted; that was
resolved, and bills have loaded for every venue since late August. Under the
same `accounting.invoices` permission the job now also loads supplier credit
notes (ACCPAYCREDIT, migration 031, stored negative) and, since 6 Oct 2026,
**sales invoices and customer credits** (ACCREC / ACCRECCREDIT, migration 054,
their own tables). No scope was added for either.

**What the sales invoices turned out to be.** Each venue posts its daily POS
takings to Xero as one sales invoice a day, so Sales - Food, Beverages and
Service Charge match the ledger to the cent. Neon Pigeon's wholesale sushi is
invoiced separately and also matches (Sales - Sushi, September 2026: 100%),
which is what lets sushi sales show by the week. Invoices to sister venues
are how a venue sends stock, coded to its OWN COGS accounts.

**Payroll arrives through supplier BILLS, and had to be excluded at ingest.**
Not requesting a payroll scope was necessary and not sufficient. This chart of
accounts posts wages as ACCPAY bills, so the first bill ingestion on 19 Aug 2026
pulled 168 lines across four payroll accounts for one venue in one month --
roughly forty people times four accounts, i.e. individual pay. Those rows were
deleted and `payrollAccountIds()` now drops them before anything is written,
matching on account NAME from the P&L because a bill line carries only a code
and a UUID. Aggregate labour cost still reaches the warehouse through the P&L,
where it is a section total with no names. The exclusion is reported on every
run: an exclusion nobody can see is indistinguishable from one that stopped
working.

**Bills do not explain every account, and the tool must say so.** Measured for
Neon Pigeon, June 2026: bills cover rent, utilities and food purchases at ~100%,
and Public Relations / Marketing at **26%**, Commissions at 7%, Merchant fees at
1%, COGS Beverages at 0%. Anything card- or bank-settled is invisible to
`/Invoices` and needs `accounting.banktransactions.read` (free, already in the
app's scope list). Four accounts once came back ABOVE 100% -- COGS Food at 109%
-- because supplier credit notes were not loaded; they are now. Never present a
supplier breakdown as complete without the coverage percentage beside it.

**Cost definitions, settled with Khai on 6 Oct 2026** (BUILD_LOG 2.9, 2.10):
- **Cost of sales only**, then food or drink by account name. `Kitchen
  expenses` is not COGS.
- **Sushi is its own line**, with its own sales from the ledger (monthly) and
  from sales invoices (weekly), never in food & beverage sales or the food %.
  `Transportation - Sushi` is in neither.
- **Discounts are not cost.** The ledger files them as `COGS - Discounts - ...`;
  they are shown separately as a % of sales, as the Monday report does.
- **Stock between sister venues** (`sister_companies`, exact names): the
  receiver keeps the cost; the sender's WEEKLY figure has it taken off. The
  monthly P&L is not adjusted, because the sender's invoice already credits its
  own COGS.
- **Voided and deleted bills are never spend.** A weekly figure is
  provisional until seven days after the week ends.
- **The weekly figure is "Flash COGS"** (Khai's name for it, 11 Oct 2026):
  purchases from bills with NO stock count, because stock is counted only at
  month end. The monthly figure from Xero includes that count, so it is the cost
  of what was used. Weekly coverage (bills ÷ ledger) therefore mixes missing
  bills with the month's stock change: over 100% usually means stock built up.
  **The stock count is not recorded anywhere Sauron can read**; if it ever is,
  stock change can be split out and coverage would measure missing bills alone.

**One authorization, one refresh token, three organisations — and rotation
breaks all but one of them if you let it.** Xero issues a SINGLE token pair for
an authorization covering every organisation approved, and a refresh CONSUMES
the old refresh token the instant the new one is issued. `storeConnection`
writes that shared token to all three rows correctly; the refresh originally
wrote the rotated one back to only the tenant it was refreshing, leaving the
other two holding a token Xero had just destroyed. On 23 Aug 2026 the 24-month
backfill stored four months and 3,702 bill lines for Neon Pigeon while Fat
Prince and Firangi Superstar failed on EVERY month with `invalid_grant:
Refresh token has been consumed`. Reconnecting fixes it only until the next
refresh, which is why it looked intermittent. `sharedAuthorizationTenants()`
now writes the rotated pair to every row holding the token that was just used,
found by DECRYPTING and comparing — `encrypt()` uses a random IV, so the same
token has different ciphertext in every row and the columns cannot be matched
directly.

**A column a bug fix might CHANGE must never be part of a unique key.** The
`profit_and_loss` key included both `section` and `is_summary` -- the parser's
DESCRIPTION of a row rather than its identity. One fix rewrote both at once:
Gross Profit, Operating Profit and Net Profit went from detail lines under
positional labels ("Section 3", "Section 9/10/11/12", which drifted month to
month because they came from the report's shape) to totals under their own
names. The upsert matched nothing and INSERTED -- 213 duplicate rows across
three venues and two years, each line present once correctly and once still
claiming to be a detail line. Both real, both the same amount, invisible unless
somebody counted. Worse than the bug being fixed, because
`query_profit_and_loss` tells the model to trust `is_summary` instead of adding
everything up, so a "total costs" question would have swept three computed
totals into the cost base. Migration 023 keys on
`(venue_id, period_start, period_end, account_name)` and nothing else.

**The account-name exclusion has a blind spot, and a second guard now covers
it.** `payrollAccountIds()` learns which accounts hold personal pay by reading
account NAMES out of the P&L -- so it is structurally blind to an account the
P&L never reports. An audit on 23 Aug 2026 found 46 bill lines carrying named
individuals' net salaries and SDL (supplier: Ministry of Manpower), plus
dividends and a director loan repayment, all coded to accounts with no P&L row.
They were deleted, and `looksLikePersonalPay()` now reads the LINE itself --
description and supplier -- on every row regardless of its account. The two
counts are reported separately on every run, because the second one measures
how much the first would have missed. Bill lines coded to an account the P&L
does not report are also counted now: usually balance-sheet and harmless, but
that is exactly the condition that hid the salary accounts.

**The three ledgers name the same cost differently, and it is mapped rather
than renamed.** Measured 23 Aug 2026: Firangi Superstar and Neon Pigeon agree,
and Fat Prince is the outlier on all nine variants -- "Public Relations /
Marketing costs" against "fees", "Merchant Fees" against "merchant fees",
"Recruitment expeses" (their typo) against "Recruitment / Visa expenses".
Cross-venue benchmarking is the product's edge and only holds if the same cost
carries the same label, so comparing raw account names splits marketing across
two buckets that never add up, in an answer that looks complete.

Renaming in Xero would fix our three ledgers once. It was rejected because the
stated goal is selling this to other operators, and **you cannot ask a customer
to rename their chart of accounts** -- a mapping layer is a product requirement,
not a workaround. `account_map` (migration 024) holds two independent axes:
`canonical_account` unifies naming so venues can be COMPARED, `business_line`
separates sub-businesses so they can be ISOLATED. Neon Pigeon's sushi rolls into
Potus Pte Ltd's P&L -- improving it was the point of launching it -- while
staying reportable alone.

**An unmapped account defaults to ITSELF, deliberately unlike the BOH/FOH role
mapping where defaulting is forbidden.** The difference is what the default
does: falling into a bucket makes a category drift with no visible cause;
falling back to your own name merges nothing and moves no figure, and the only
cost is that unification has not happened yet. It is listed in the admin console
so somebody decides, rather than flagged as a fault.

**Never request a payroll scope.** The security model's strongest protection is
not ingesting personal pay at all, and lacking the permission is surer than
remembering to filter. There is a test asserting it.

### Google Business Profile: check the licence before building the pipe

**Not blocked, but not cleared either. Do not build ingestion until this is
settled.**

Google Business Profile is the most tempting source we have not connected —
direction requests, call clicks, food orders and menu clicks are closer to
footfall than any Instagram number will ever be. Someone asking Maps how to get
to Fat Prince is nearly a cover.

The obstacle is not technical. Google's
[content policies](https://developers.google.com/my-business/content/policies)
say you may not "pre-fetch, cache, index, or store any content provided through
the Business Profile APIs for use outside of your Business Profile project",
and where storage is allowed it must be **no more than 30 calendar days** and
**"cannot be manipulated or aggregated in any way"**.

Warehouse-first plus daily aggregation plus joining to covers is a direct
description of what that forbids. Enforcement is API project disablement
"without warning".

Three things are genuinely unresolved and none is an engineering question:

- whether the **Performance API** carries the same terms as the management APIs
  this page seems aimed at;
- what "outside of your Business Profile project" means when the locations are
  **your own**;
- what agreement **Metricool** operates under, since it plainly does store and
  aggregate this data.

That third point matters, because it inverts the usual preference. Normally we
take the raw source and avoid a middleman. Here, if Google forbids us from
storing it and permits a partner to, then going through the partner is the
legitimate route rather than the compromise.

**Get the answer in writing when requesting API access**, and prefer it to any
reading of the page. The only unambiguously safe design is querying live per
question and storing nothing — which cannot do trends, comparisons, or anything
joined to trade, and is therefore most of the reason to want it.

Location ids are already known, from Metricool's brand settings:

| Venue | Google location |
|---|---|
| Firangi Superstar | `accounts/102505042675622804445/locations/11636347290593663654` |
| Neon Pigeon | `accounts/102505042675622804445/locations/17617416516498414612` |
| Fat Prince | `accounts/102505042675622804445/locations/14934836359944958535` |

### Meta's follower data has two hard limits, and neither is obvious

Measured 18 Aug 2026 by listing row counts per metric after a full two-year
backfill. Both were invisible until then, because a metric that returns nothing
looks exactly like a metric nobody asked for.

- **`followers_count`** (plural, the audience TOTAL) — **no history at all.**
  The series starts the day we began capturing it. Every night the job does not
  run is a permanent hole.
- **`follower_count`** (singular, new followers that day) — **last 30 days
  only.** Not two years. A question about follower movement further back has no
  data, however much other history the venue has.

Together these kill an idea that keeps suggesting itself: reconstructing the
historical follower total by subtracting cumulative daily gains from today's
figure. There are no daily gains to subtract beyond a month.

**The consequence for analysis.** Post performance cannot be normalised by
follower count for anything historical, so `query_post_patterns` uses
interactions ÷ **reach**. That measures how hard the people who saw a post
responded, not how many it deserved to reach — and old posts still flatter or
flatter less depending on the account's size at the time, which we cannot know
before mid-July 2026. Say so when comparing across long periods.

**Unresolved:** whether `follower_count` is net or gross. Across 30 days at Neon
Pigeon it ran min 0, max 10, avg 3 and never once went negative — unlikely for a
genuinely net figure on an 11,000-follower account, so it probably excludes
unfollows. `follows_and_unfollows`, the metric that would answer it directly,
returned **zero rows for two full years** and now sits in `CANDIDATE_METRICS`
rather than being requested. A reminder to re-test is scheduled for 26 Aug 2026,
once enough `followers_count` history exists to compare against.

Until it is resolved, never report the sum of `follower_count` as growth — it is
"new follows", and unfollows may not be deducted.

### Metrics do not all land together — one marker cannot prove a window complete

Fat Prince, same investigation: `views` had all 729 days while `reach` had 678 —
missing 29 at the start and 22 scattered inside. Everything else had 729.

The backfill judged a window done by checking one representative metric, which
was `views`. So every window looked complete, every window was skipped, and
re-running could never repair `reach`. The gap was permanent and silent, and the
run reported success.

`backfill-meta.ts` now takes `--marker=<metric>`, so a specific metric's gaps
can be refilled. Be aware that repairing one metric re-fetches every metric for
the affected windows — correctness over economy, but it is not free. Never set
the marker to `follower_count` or `followers_count`; with no usable history,
every window would look incomplete forever.

### What each social source is actually for

Settled 18 Aug 2026, after checking what each one can really provide:

- **Meta API** — our own Instagram. Two years of history, the full metric set.
  Authoritative.
- **Google API** — Business Profile, subject to the licence question above.
- **Metricool** — **competitors, and nothing else.** Its Instagram history only
  begins Jan/Feb 2026, so it is the shallower source for anything we already
  own. What it uniquely provides is competitor followers, post and reel counts,
  average likes and comments, and engagement per 1,000 followers. Meta will
  never expose insights for an account you do not own, so no direct integration
  can replace this.

Ingesting Instagram from both Meta and Metricool would give two figures for the
same metric that disagree slightly — the Monday-versus-Revel problem, bought
voluntarily. Don't.

Competitor data is **public-surface only**: post counts, likes, comments,
followers. Not reach, not impressions, not saves. It answers "are we posting
more than them, and does their audience respond harder per follower" and not
"how many people did they reach". Cross-venue benchmarking runs on owned data
and is solid; competitor benchmarking is directional. Sauron must say which of
the two it is using.

### Layer 2: what a post is ABOUT, and why visualisation is a rule

Built 23 Aug 2026. The taxonomy had been agreed and written into
`src/ai/post-taxonomy.ts` -- nine categories in Khai's own words -- and nothing
consumed it. No columns, no classifier, no query dimension.

Layer 1 is what a post IS: media type, hashtags, caption length, posting hour.
It answers "reels beat images", which nobody can act on. Layer 2 is what it is
ABOUT -- dish, drink, room, lifestyle, team, promotion, activation, news, brand
-- and "dish out-reaches lifestyle two to one at Fat Prince" is a plan.

**Category and flags are different shapes on purpose.** A post has exactly one
subject and any number of attributes. A trending-audio reel of a cocktail is a
Drink post wearing a trend format; making "trend" a tenth category would delete
it from the subject analysis and destroy the only question worth asking --
whether trend formats beat straight ones with the subject held constant.

**The image is UPLOADED, not linked.** Passing Instagram's CDN url to the API
fails every time with `This URL is disallowed by the website's robots.txt file`
-- Anthropic's image fetcher obeys robots.txt and Instagram disallows crawlers,
so no Instagram media can ever reach the API by link. The bytes are fetched by
us and sent as base64. A failed image degrades that ONE post to caption-only
rather than skipping it, and the count is reported so a weak pass is visible.

**The image is sent, not just the caption.** Dish vs Drink vs Room vs Lifestyle
is a distinction about what is in the picture, and a cocktail post captioned
"Friday." is unclassifiable from text. `classified_from` records which was used
because a caption-only pass and a caption+image pass are not comparable.

**A making video and a plated shot are both Dish, and `shows_process`
separates them.** Spotted at fifty posts: a good number are the team presenting
or building a dish, which the taxonomy's own rule correctly sends to Dish
because the food is the subject -- leaving a build and a finished plate
indistinguishable in the data. Made a FLAG rather than a tenth category, on the
same argument as `is_trend`: format cuts across subject, and a tenth category
would have removed those posts from the subject analysis and destroyed the only
question worth asking -- does a dish shown being MADE beat a dish shown
finished, with the subject held constant. Not the same as `shows_people`: a
guest eating a finished plate shows people and no process. Added at fifty posts
deliberately, because a taxonomy change costs whatever is already classified.

**`is_trend` is low confidence and says so everywhere.** Trends live largely in
audio the classifier cannot hear, and one that ran after the training cutoff
cannot be recognised at all -- so the true count is probably higher than the
number. Report it as an indication, never as a fact.

**NULL is not a category and not a false.** An unclassified post has not been
judged; grouping it would put the classifier's backlog on the same footing as a
real subject. Same for every flag: judged-absent and never-judged are different,
and collapsing them makes a flag a majority-false column that means nothing --
the `collaborator_count` mistake, one table over.

**Show the data, do not narrate it.** A paragraph containing six figures is the
hardest possible way to read six figures, and this is for operators on a phone
between services. The system prompt now requires a table for anything past
about three numbers or any comparison, and `create_chart` whenever the metric is
one it supports. Being honest about the boundary matters: create_chart covers
sales, covers, spend per head, walk-ins, no-shows and Instagram only -- P&L
lines, supplier bills, product mix and post categories have to be markdown
tables, and the prompt says so rather than letting the model promise a chart it
cannot draw.

### Group fees: a real cost, and a free reconciliation check

Established 26 Aug 2026 with Finance. Each venue pays The Dandy Partnership a
fee calculated as a percentage of **sales less discounts**. Neon Pigeon pays
TWO — a Management Fee and a Licensing Fee at 3% each — and Fat Prince and
Firangi pay one. Measured against total income across Jan–Jul 2026:

| venue | fees | % of income |
|---|---|---|
| Firangi Superstar | Management fee | 4.39% |
| Fat Prince | Management Fees | 4.42% |
| Neon Pigeon | Licensing + Management | 5.06% |

**These are REAL COSTS, not an internal reallocation.** Each venue is a
separate Pte Ltd with different shareholders, so money leaving Potus Pte Ltd
does not come back to Potus's investors. They belong in the venue's P&L exactly
where they sit. The distinction that does matter is *whose question* is being
answered: for "is this venue a good business" they are a cost like any other;
for "is the manager running it well" they are a formula on sales that nobody on
the floor controls, and reporting their movement as performance is reporting
arithmetic.

**Neon Pigeon carries about 0.65 points more than the other two**, consistently
every month. Real, but far smaller than a structural gap — it explains a sliver
of the margin difference, not the story.

**Do not confuse `Licensing Fees` with `Licensing Expenses`.** The first is the
3% group charge; the second is subscriptions, SFA and the liquor licence.
Confirmed distinct and recorded in `account_map` so nobody merges them on the
reasonable-looking assumption that they are a naming variant.

**The check is free and it has already found something.** Where a venue pays a
matched PAIR at the same rate on the same base, the two amounts must be
identical — they are at Neon Pigeon, to the cent, in every month looked at — so
a divergence has no explanation but a coding error. Neon Pigeon's **June 2026**
fee came in at **1.99% of income against 2.43–2.59%** in every other month of
the year, and nothing reported it. `feeAnomalies()` now runs on every weekly
recommendation run and puts a line on the face of the briefing. Rates are judged
against a venue's OWN history, never another venue's: the rates differ by
agreement, so a cross-venue comparison would flag the arrangement rather than an
error.

## Company structure (Singapore incorporation)

Each venue is its own private limited company, under an umbrella that operates
them. This is the standard Singapore structure, and it matters to how the
accounts are read:

| Legal entity | Trading as |
|---|---|
| **The Dandy Partnership Pte Ltd** | umbrella — operates the others |
| Potus Pte. Ltd. | Neon Pigeon |
| Craig Place 20 Pte. Ltd. | Firangi Superstar |
| Fat Prince Pte. Ltd. | Fat Prince |

Firangi's company is **Craig Place 20 Pte. Ltd.**, confirmed by Khai on 6 Oct
2026. This table said "20 Craig Road Pte Ltd" until then, a name that does not
appear on any bill between the venues. The names above are exactly as they appear on bills
between the venues, and they are EXACT: "Potus Pte Ltd" without the full stops
is a different Xero contact. `sister_companies` (migration 053) holds them, and
the Xero organisation names (`xero_connections.tenant_name`) are the trading
names, not these.

**Two of the three entity names tell you nothing about the venue.** "Potus" and
"Craig Place 20" would not be guessed by any human or model, and
Meta's verified entity is a fourth name again. This is the concrete reason
every source that arrives keyed by a legal entity — Xero organisations above
all — maps to a venue through a lookup table confirmed by a person, never by
name matching. See BUILD_LOG 2.2 for what name-guessing costs.

**The umbrella has no P&L.** Confirmed by Khai. Every cost lands in a venue's
own Pte Ltd, with genuinely shared costs split across venues where necessary.
Nothing is stranded at group level.

This is the good case, and it matters more than it sounds:

- **A venue's Xero P&L is its real, fully-loaded profitability** — not profit
  before an overhead layer that gets added elsewhere. It can be stated plainly
  without a qualifier.
- **Cross-venue margin comparison is valid.** Benchmarking is described above as
  the product's edge, and it only holds if each venue's costs are on the same
  basis. Here they are. Had group costs sat above the venues, every comparison
  would have needed an allocation caveat attached.

There are **three Xero organisations**, one per venue. The umbrella is not one
of them.

The one residual judgment: a shared cost that is split still has a split basis,
so a line item allocated across venues is less comparable than a direct one.
Worth knowing which lines those are before leaning hard on a small margin
difference — but this is a refinement, not the structural problem it would have
been.

Entity and venue are 1:1 today; do not assume that holds if a single Pte Ltd
ever operates two outlets.

## Tech stack & key decisions

- **Railway** — compute (backend, web app, self-hosted n8n). Holds static secrets as **sealed variables**.
- **Supabase** — Postgres warehouse + Auth + **Row-Level Security**. Hosted free tier. **The project is in TOKYO (`ap-northeast-1`), not Singapore** — confirmed from the project settings on 5 Oct 2026; this line said "SEA region" until then. Every query from a Singapore server pays the Tokyo round trip, which is why a one-row lookup measured 110–700 ms in production (BUILD_LOG 5.13). Supabase cannot move a project's region in place; moving to Singapore means a new project and a data migration, and would also keep guest data in Singapore for PDPA. **Decided 6 Oct 2026: stays in Tokyo for now**; revisit before onboarding a second operator. Railway's running region is reported at `/version`.
- **Claude / Opus (Anthropic API)** — the chatbot + Insight & Recommendation Engine.
- **n8n** — ingestion orchestration (Gmail triggers, scheduling, retries). Self-host on Railway.
- **GitHub** — repo; Railway deploys from it.

**Firm conventions:**
- **Keep the Revel parser + all validation/reconciliation logic in versioned code** (in this repo), NOT in n8n nodes. n8n is for triggers/orchestration only.
- **Warehouse-first**: the LLM queries the prepared Supabase warehouse, it does NOT call source APIs live per question. (Faster, resilient, and the only way to answer historical/trend questions.)
- **Anti-hallucination is non-negotiable**: the LLM never states a number from memory. Every figure comes from a query tool; every suggestion and chart is built on real warehouse data. A reconciliation gate checks figures (line items sum to totals; Revel sales CSV reconciles with revenue CSV) before data is trusted.
- Postgres is correct at this scale — do NOT over-engineer with a big analytics warehouse.
- **Every database read is bounded, and a test enforces it.** The API returns at most 1,000 rows per request and says nothing when it stops, and `.limit(5000)` is silently 1,000. Read anything that can grow with `selectAll()` from `src/lib/paged.ts`. A read that can never come close (one row per venue, one day of one venue) gets a `// row-cap: <why>` comment directly above it. `src/lib/paged.test.ts` fails on anything else. Do not raise the cap in Supabase instead (BUILD_LOG 1.1).

### Every page is built for the load, not just for the features

Settled 3 Oct 2026, after measuring why the app felt slow. **This applies to
every new page, not only the ones that existed then**, and most of it is
asserted in `src/frontend/pages.test.ts` — which DISCOVERS the pages rather than
listing them, so a page added next year is covered by existing.

The audience is an operator on a phone, on mobile data, between services. That
is the case none of this was originally measured in, and it is the only one that
matters.

- **Nothing loads from a third party.** The auth client used to come from
  esm.sh: **349 ms for a 531-byte shim**, 302 ms of it TLS to a host we had
  never spoken to, which then pulled seven more requests. It is vendored into
  `public/vendor/` and committed. A cold third-party origin costs DNS, TCP and
  TLS on the critical path and none of it is under our control. If a new page
  needs a library, bundle it in (`npm run vendor` is the pattern) — never link
  to a CDN.
- **Never serialise two requests that do not depend on each other.** The boot
  sequence was six round trips deep, and on the briefing page the only slow
  request — the briefing itself — was sixth of six. `Promise.all`, and start a
  page's own data fetch the moment there is a token.
- **A dynamic `import()` is invisible to the browser's preload scanner**, so it
  cannot start until the whole document has parsed. Every page carries
  `<link rel="modulepreload">` for what it will import. Measured: the bundle
  starts at 23 ms with the link, and the script that would ask for it does not
  run until 26 ms.
- **Compression is on for everything** (`hono/compress`, registered first so it
  wraps the static handler) — 65–73% off every page. It correctly skips
  `text/event-stream`, so the progress stream is unaffected.
- **Watch what a parallelised request RETURNS, not just when.** The briefing's
  fetch now races the terms gate, and a request issued before an acceptance
  exists is refused by the server — correctly. `enforceTerms()` reports which
  case it was so the page can re-fetch. Speed must not change an answer.
- **The page's own CSS and JS revalidate on every load, like the HTML**
  (13 Oct 2026). They went out with no Cache-Control, so Khai's phone kept
  yesterday's `theme.css` under today's page and the deploy looked undone.
  A stylesheet change that must reach phones already holding an old copy also
  bumps its `?v=` in every page's link (`/theme.css?v=2`), because the new
  header only arrives with the next fetch.
- **Render it and look at it, at a real phone width.** Tests pass on things that
  are visibly wrong — a tick that drew as a chevron, a chart palette that
  wrapped. And check what width the browser actually laid out at: a headless
  screenshot cropped at 390 px while laid out at 500 px invented an overflow bug
  that did not exist.

### Model tiering, thinking and caching: settled 23 Aug 2026

Until now `claude-sonnet-5` was hardcoded in three places in `engine.ts`, there
was no tiering at all, and **no `thinking` parameter existed anywhere in the
codebase** -- every answer, including the analytical ones, was written straight
through. The brief had specified "Opus for deep reasoning/suggestions; a
faster/cheaper model for routine lookups & routing" and it had never been built.

`src/ai/model-policy.ts` maps a PURPOSE to a model, and the purpose is chosen
once per request rather than per turn. That is forced rather than tidy: prompt
caches are **model-scoped**, so switching mid-conversation discards the entire
cached prefix. It is also the only honest split -- the tool loop's first round
is routing and its last is analysis, through the same call site.

| Purpose | Model | Thinking | Why |
|---|---|---|---|
| `chat` | Opus 5 | adaptive, high | Where the product's value is delivered. **Query defaults to Sonnet 5 at medium effort** (Khai, 22 Oct 2026: "for query please default to sonnet"); Opus is one pick away in the dropdown and remembered per browser. The planner stays on Opus |
| `recommendation` | Opus 5 | adaptive, xhigh | Nobody waiting; a weak proactive suggestion teaches people to ignore the feature |
| `lookup` | Sonnet 5 | none | A date and a number. Latency beats depth |
| `recovery` | Sonnet 5 | none | Restating data already gathered, after something already failed |
| `planning` | Opus 5 | medium | The event planner's own passes -- brief and P&L, progress board, Monday deadlines, grouping and names. Khai, 13 Oct 2026: "as this contains analytics, ALWAYS OPUS". They had run on `lookup`; a test fails if one goes back |

**Thinking is `{type: 'adaptive'}` and never `budget_tokens`** -- the older form
is rejected with a 400 on Opus 5 and Sonnet 5, so a stale prior there takes the
chat down rather than degrading it. Per-purpose env overrides
(`SAURON_MODEL_CHAT` and friends) change the MODEL only; thinking and effort
describe the job, not the engine.

**Caching is a prefix match, so the ordering IS the design.** The system prompt
was one concatenated string -- base prompt, then today's date, then a
conditional venue paragraph, then the notes -- and every one of those is a
documented cache-killer. The venue paragraph was the worst: it made the prefix
per-user, so no two people could ever share an entry. It is now two blocks, the
frozen half first with the breakpoint on it, so tools and standing instructions
cache together across every user and question. A second breakpoint MOVES along
the conversation's tail rather than accumulating, because a request allows only
four and a twelve-round loop would want twelve.

**Every response logs `cache_read`, `cache_write` and a hit rate.** A cache that
silently stops working otherwise appears as a bill months later and nothing
else. Known limit worth watching there: a breakpoint looks back at most 20
content blocks, so one round with more than 20 tool_use/tool_result blocks
misses and pays full price -- visible as the hit rate dropping.

**Tool results are the cost, not history** (measured 23 Oct 2026, BUILD_LOG
5.15). Writing new tool results into the cache was 70% of an Opus answer's
cost, and one tool caused most of it: `query_daily_operations` returned a row
per day for any range. A range over 31 days now comes back by week or month
(`src/lib/ops-buckets.ts`, `group_by` to choose), any result over 40,000
characters is logged as LARGE TOOL RESULT, and Query carries the last ten
exchanges, enforced on the server. Measure a tool's result size from
`conversation_messages.tool_trace` before adding a summary layer: Plan's whole
fortnight was $6.

**A refused optional feature costs the feature, never the product.**
`isModelFeatureError()` catches a 400 naming thinking or output_config, retries
without them and says so loudly -- the same rule as `isWebSearchConfigError()`,
learned from `country: 'SG'` taking down every question including ones that
never touched the web.

### Web search: external context, and the provenance problem it creates

Settled 19 Aug 2026. Sauron uses **Anthropic's server-side web search**
(`web_search_20260209`), not a search API called from our own handler.

The first implementation called Brave from `handleToolCall`. It never ran once:
`BRAVE_SEARCH_API_KEY` was never set, so every search the model attempted
returned the string "Web search not configured" and the model wrote its answer
without it. Nothing reported this, for the entire life of the feature. That is
the same failure class as the unapplied migrations and the silent reach gaps —
it worked, it looked fine, it was doing nothing.

**The switch was made for provenance, not for search quality.** The rule is that
every figure comes from a query tool, and an external number breaks it unless a
reader can see where it came from. Brave returns a description snippet with no
link between any particular number and any particular source, so attribution
would have to be inferred from prose — by us. The server-side tool returns
**citations**: each cited claim carries the url, the page title, and up to 150
characters of the sentence it was drawn from. That is the provenance record,
supplied rather than reconstructed, and the web app renders it under the answer
in a visibly different style. Cost was not a factor either way (Anthropic $10
per 1,000 searches, Brave ~$5; at this volume both are a few dollars a month),
and Brave's free tier ended in Feb 2026 in any case.

**Three controls, only one of which is a prompt.** `max_uses: 5` is enforced by
Anthropic, so a runaway loop cannot happen — the Brave alternative was a card
with no spending cap behind a tool the model can call twelve times a question.
`user_location` is set to Singapore, without which holidays and local events
return a different and useless web -- but with **no `country` field**, because
`country: 'SG'` is a valid ISO 3166-1 alpha-2 code that the API rejects
outright (`Country code SG is not supported`). Anthropic accepts a subset and
does not publish which, so a valid code is not an accepted one and reading the
spec cannot tell you. City and timezone carry the localisation instead.

**A rejected tool definition must not take the product down.** That 400 shipped
on every request, so every question failed -- including ones that never touch
the web. `isWebSearchConfigError()` now catches a 400 naming web_search, drops
the tool, retries once and logs loudly. Same principle as `warnSchema` versus
`requireSchema`: a degraded app beats a dead one, and a misconfigured optional
tool costs the feature, never the chat. The framing text telling the model to name
its sources and never mix an external figure into a computed one is a **hint,
not a control** — the same standing as `KNOWLEDGE_FRAMING`, and it is written
knowing that. The citations are what let a reader check.

**`allowed_domains` is the strongest guardrail available and is deliberately
not set.** Restricting searches to vetted sources would end "a blog said 30%",
but it is the wrong control for holidays and local events, which is most of
what this is for. It belongs on the benchmarks path, where an external NUMBER
is the point.

**The citation claim above was overstated, and the reason was checked rather
than guessed.** Two recommendation runs performed seven searches between them
and produced ZERO citations, which undercut the provenance argument the switch
was made on. The docs settle part of it: *"Citations are always enabled for web
search"*, so dynamic filtering does not suppress them and the theory that it did
was wrong. What the docs also say is that when a search runs through dynamic
filtering the nested `server_tool_use` and `web_search_tool_result` pairs arrive
INSIDE the code execution result — and `searchErrors()` walked nested blocks
while `extractSources()` read only the top level. The same response, read two
different ways, in one file.

The likeliest remaining explanation is mundane and not a defect: the engine
searched for context, wrote its analysis from warehouse figures, and quoted
nothing — in which case zero citations is correct. `consultedPages()` now
records what the search RETURNED regardless, because "we read these and quoted
none of them" is a different and far more useful message than silence, and it
is what will distinguish the two on the next run.

**Three things about the server-side tool that are not obvious:**

- A failed search returns **HTTP 200** with an error object where the results
  should be. From outside it is identical to a search that found nothing, so
  `searchErrors()` pulls it out and logs it. An empty result list is *not* an
  error.
- The turn can stop with **`stop_reason: 'pause_turn'`**, resumed by sending the
  assistant message back unchanged. That is not a tool round and has its own
  counter. The old loop only handled `tool_use` and would have dropped it.
- Assistant content must be pushed back **unchanged**: search results carry
  `encrypted_content` the API decrypts to restore them, and rebuilding the array
  fails with a 400. Conversation *history* across requests is plain text, so
  search results do not survive between questions — lossy, but valid.

**Supplier bills are reachable now.** `query_supplier_bills` answers "$26,034 on
marketing -- on what?" from the bills beneath a P&L account. Its coverage
percentage is COMPUTED, in `coverageByAccount()`, and returned with every
response rather than left to the model to remember: a list of four suppliers
totalling $6,800 presented as the breakdown of a $26,034 account is a true list
and a wrong answer, and nothing else in the reply tells the reader which they
are looking at. Under 80% it says so; over 100% it names credit notes as the
reason and calls the figure overstated.

**Not yet built:** the `benchmarks` table. An external figure worth comparing
ourselves against should be a warehouse row confirmed by a person — source, url,
published date, review date — the same shape as `revel_venue_keys` and the Xero
tenant mapping, and reached through a query tool. A blog post found
mid-conversation is the least trustworthy input in the system; live search is
for discovery and qualitative context, and a searched number should never be an
operand in a comparison the model computes itself.

## Security model — three dimensions (every door checks all three)

- **WHO** (venue): Row-Level Security at the DB. Users belong to venue(s) + role via a `user_venue_roles` table; each sees only their own venue. HQ sees all.
- **WHAT** (sensitivity): payroll is walled off. Strongest protection = **don't ingest personal pay** (rates/bank/NRIC). Any aggregate payroll cost → finance/owner role only, in a separate table. Managers see labour % , never individual pay. Payroll query tools only exist for the finance/owner role.
- **WHERE** (channel): Telegram is locked to an HQ-managed **allowlist of verified phone numbers** (user taps "Share my number"). Telegram bot chats are NOT end-to-end encrypted → personal/payroll data NEVER goes over Telegram; web app only.

**Secrets:** static keys → Railway sealed vars. n8n integration creds → n8n encrypted store. Xero/per-client OAuth tokens (they rotate) → encrypted in Supabase, master key in Railway. Never in code, never in git.

## The Insight & Recommendation Engine (core product)

- Two modes: **reactive** (leader asks → Opus answers) and **proactive** (scheduled per-venue suggestions pushed unprompted).
- **Benchmarking across venues** is the edge (one warehouse enables it), e.g. "your food cost 32% vs sister venue 28%."
- **Charts:** the engine emits a chart *spec* filled with real warehouse data; the web app renders it live, Telegram gets a rendered **PNG**. Charts are always from real queried data.
- **Model tiering:** Opus for deep reasoning/suggestions; a faster/cheaper model for routine lookups & routing.

### The proactive half, built 23 Aug 2026

Until now the engine only ever answered questions somebody thought to ask, and
`recommendation` — the Opus/xhigh purpose in `model-policy.ts` — had never been
called once. A venue leader who does not know to ask why their beverage margin
is drifting never finds out, which is the whole difference between a dashboard
and an advisor.

**The failure mode is not a wrong recommendation, it is a boring one.** A wrong
one gets argued with. Three obvious observations every Monday — "covers were
down on Tuesday", "food cost rose slightly" — teach a manager this thing has
nothing to tell them, and they stop reading inside a month. Four decisions all
point at that:

- **Weekly, not nightly.** A Tuesday dip is a Tuesday. Only a quiet *week* is
  news, and the week is the unit an operator already thinks in.
  `lastCompleteWeek()` always returns a full Monday–Sunday: reviewing "the last
  seven days" on a Wednesday compares four trading days against seven and
  reports a collapse in covers every single time.
- **Permission to say nothing.** An empty result is VALID and is reported as a
  quiet week, not a failure. An engine that always has something to say is one
  nobody believes, and a cap of three forces a ranking decision instead of a
  list whose best item is seventh.
- **Repeats are suppressed on the SUBJECT, not the sentence.** `fingerprint()`
  strips numbers deliberately: "margin down 4 points" and "margin down 6 points"
  are the same advice with a refreshed figure, and a fingerprint including the
  number would say it again next week. The brief also lists what was already
  said — that half is a hint, `suppressRepeats()` is the control.
- **Evidence is stored with the conclusion.** In a chat the user watches the
  reasoning happen; here nobody is watching. What is stored is the QUERIES, not
  the rows they returned — re-runnable rather than reproduced, and the
  difference is stated rather than glossed.

**Cross-venue comparison is comparative-only, and that is enforced in code.**
The analysis runs UNSCOPED, because a single-venue scope makes benchmarking
impossible — the tool layer refuses every comparison. So the guard moved to the
output: `namesOtherVenues()` withholds any recommendation naming another venue
or its legal entity, before anything is written. "Your food cost is four points
above the group average" ships; "Fat Prince runs 28%" does not. It matches
NAMES, so "the venue on Craig Road" would pass — a narrower guarantee than RLS,
and every withholding is counted on the run so a brief being ignored is visible.

This implements the resolution CLAUDE.md guesses at above and does not settle
it: **whether a restaurant manager sees another venue's raw figures is still
Khai's decision.** Comparative-only is the safe direction to be wrong in, since
loosening it later is a config change and a figure already shown cannot be
withdrawn.

**Two passes, because prose and rows are different jobs.** Opus writes the
analysis naturally with the full tool set; a cheap Sonnet call with a forced
tool splits it into records. Asking the analyst to end with JSON was the
alternative, and it is the pattern the post classifier already rejected.

**Status and rating are separate columns on purpose.** "I did it" and "this was
worth reading" are different facts — advice can be acted on and turn out wrong.
Collapsing them would make the only measure of whether this feature works
unreadable.

## Data model (starting sketch)

- `venues` (id, name, ...)
- `profiles` / users (linked to Supabase auth)
- `user_venue_roles` (user_id, venue_id, role)  ← powers all access
- `revel_venue_keys` (report_key → venue_id)  ← filename lookup
- `product_mix` (venue_id, business_date, row_type, class, name, sku, category, subcategory, qty, sales, pct_total, cogs)
- (later) `sales_daily`, `reservations`, `labour`, `procurement`, etc. — all carry `venue_id` + `business_date`
- Design so a `company_id` can be added ABOVE `venue_id` later (multi-tenant sell phase).

## Build order & current status

**Status (4 Oct 2026): Phases 0, 1 and 3 built. Phase 2 built today. Phase 4 not
started.** 63 migrations, 25 query tools, 11 ingest sources, 1,609 tests.

This line was wrong for months — it still read "planning complete, nothing built
yet" while the product was in daily use, which is BUILD_LOG 6.1 and is worse
here than anywhere else: a fresh session reads this file first and would set
about building a backbone that already exists. Update it when a phase moves.

- **Phase 0** (now): create accounts (Supabase, Anthropic API, GitHub); build backbone tables + RLS + first policy; seed test data & verify venue isolation; wire the Revel sample file end-to-end (parser → validate → upsert → query back under RLS); one Claude query tool answering a real question.
- **Phase 1**: automate Gmail delivery + watchdog; add Xero, StaffAny, SevenRooms, Zeemart one at a time.
- **Phase 2** (built 4 Oct 2026): the dashboard is the HOME PAGE, not a fourth
  tab — the brief says the analytics and the advice must live in one surface, so
  the week's recommendations are embedded in it and the chat moved to
  `/chat.html`. It leads with WEEK TO DATE against **the same weekday span** of
  the week before: Mon–Sat against Mon–Sat, never against a whole previous week,
  which would show a fall every day except Sunday. `src/lib/dashboard-window.ts`
  holds that and `dashboard-rollup.ts` the group line, split out so the pure
  logic is testable without credentials. Everything the page draws arrives in
  ONE request.
  The service strip under it labels every day by BASIS — a past night is
  completed covers, today is a live snapshot (eaten / in the room / still to
  come, from `seated_at` and `left_at`, falling back to the diary in grey where
  the floor has marked nothing), a future night is the book. Three measurements
  in one row is only safe because each cell says which it is.
- **Phase 3**: chatbot + Insight & Recommendation Engine + chart generation + Telegram.

### Cover forecast: pickup, scored, built 4 Oct 2026

Khai asked whether to forecast from last year's daily seasonality. The answer
built is **pickup**: what is booked now, plus what the same weekday at the same
venue usually picks up from that many days out at that time of day (walk-ins and
late bookings, net of cancellations and no-shows), over the last 12 weeks.
Additive, not a ratio — a ratio turns three early bookings into ninety covers.
Range is the 20th–80th percentile. Migration 051 `cover_pickup()` reconstructs
the historical book from `source_created_at`; the model is `src/lib/forecast.ts`.

**Last year's method is built fairly and shown beside it, not discarded**: the
same weekday 364 days back (365 compares a Saturday with a Sunday), averaged
across three weeks, scaled to this year's level. Both are **backtested on the
last 26 weeks with no look-ahead**, scored on the SAME nights, and the accuracy
is printed on the panel. Do not ship a forecast without its track record beside
it — the failure mode is not being wrong, it is being untrusted.

**Forecast COVERS, never reservations.** Walk-ins are 17.5% of the group and 31%
of Neon Pigeon and never appear in a book. Holidays are flagged, not modelled.
Seasonal lift is reported, not applied, until a backtest shows applying it helps
— and it compares each night with ITS OWN weekday (BUILD_LOG 3.5).

**Every night on the strip, dated, and the past measured** (Khai, 13 Oct
2026: "put the date and keep all days there and measure the current against
the forecast"). The panel shows every night of THIS WEEK so far (never fewer
than the strip's two back), today, and five ahead (Khai, 8 Nov 2026: "on
wednesday you will still show mon and tues"; `forecastBack()`), so a Sunday
lists twelve rows; the service strip itself stays at two back, five ahead.
One ROW per night (day, date, bar, numbers), because eight columns on a
phone shrank every label below readable. Today and past
nights are measured against the forecast made **the day before** (Khai's
choice: the last number staff and prep were planned on), rebuilt by the
backtest's own rule from the book as it stood a day earlier at this hour --
nothing is stored. `cover_pickup` now runs through TODAY so today's book a
day out exists, and today's half-served covers are dropped before anything
learns from them. The difference is coloured only once a night is over:
green inside the range, amber outside; today's stays grey.
Last year's pattern (the hollow dot) shows on those nights too, as it would
have read the day before (Khai: "still include the last year figure even on
complete resos").
**Cancellation notice** (issue b3c6181c, Josh, 17 Nov 2026: "how many
cancelled within 24 hours?", which Sauron said it could not tell).
`query_reservations` returns `cancellation_notice`: cancelled bookings and
covers by notice before the slot, TO THE MINUTE and grouped by DAY (Khai, 21
Nov 2026: "down to the min ... 2 days 3 days etc"): within 24 hours, 1-2
days ... 6-7 days, over 7 days, the median notice, and each cancellation
inside 24 hours listed with its exact notice ("45m"). From `slot_local` minus
`source_updated_at` (`src/lib/cancellation-notice.ts`).
SevenRooms does not stamp the cancellation itself, so it is dated by the
booking's LAST change, the same reading as `cover_pickup`. An edit after
cancelling makes the notice look shorter, so within 24h can only be slightly
over-counted; a change dated after the slot is counted apart, never as a late
cancellation.
- **Phase 4**: multi-tenant productization (PDPA, hard data isolation).

### Deferred: read-only SQL query tool

**Decided, not scheduled — belongs after the chatbot is settled, and gets its own piece of work.**

Every query tool today is a fixed-shape question with blanks to fill in. That means each new *shape* of question needs new code and a deploy — day-of-week analysis, category splits, and so on. The `group_by` dimension widens the menu, but it is still a menu, and eventually a question will fall outside it again.

The permanent answer is to let the model write SQL against the warehouse directly. This does **not** weaken the anti-hallucination rule: Postgres still does every calculation, so every number still comes from the database. The model would be choosing the *question*, never producing the *answer*. (Locking the questions down as well as the answers was an over-correction on my part, and it is what created the treadmill.)

Do not build it without all four guardrails, because the service-role key bypasses RLS:

1. **A separate read-only Postgres role** — no write, no DDL, no access to payroll tables.
2. **Venue scoping injected server-side**, never trusted to the generated SQL. Same hole `enforceVenueScope()` already had to plug for the existing tools.
3. **A statement timeout and a row cap**, so one bad query cannot lock the database for every venue.
4. **Every generated query logged**, so a wrong answer can be traced back to the SQL that produced it.

The honest trade-off: a tool I wrote is wrong the same way every time, so it gets found once and fixed forever. A query written fresh each time can be wrong a new way each time — harder to spot, harder to trust. That is the reason this is deferred rather than dropped.

### Labour: split BOH from FOH, and never store individual pay

Decided 19 Aug 2026. The split that matters is **back of house versus front of
house** — the individual means nothing for any question this product answers.

That is fortunate, because it means the useful figure is an aggregate and the
warehouse never needs a person's salary. Payroll bill lines are summed by
category **at ingest** and only the totals stored; the per-person lines are
discarded in memory.

**The role → BOH/FOH mapping belongs in a table, editable in the admin console**,
not in code. Role names change when the business changes and that must not need
a deploy. Same shape as `revel_venue_keys`, the social account mapping and the
Xero tenant mapping — all confirmed by a person, never guessed.

**An unmapped role is flagged, never defaulted.** The Revel venue-key rule
again. A "Head Barista" added next March that silently lands in "other" makes
BOH cost drift with no visible cause; an unmapped-roles warning on the admin page
is fixed in thirty seconds.

Two limits to check before trusting any split:

- **Salaried staff may not be rostered.** Head chef, sous, managers. If they are
  absent from StaffAny, an hours-based allocation misses precisely the people
  who cost most, and both sides come out wrong.
- **Hours are not cost.** A chef and a runner do not cost the same hour, so an
  hours-weighted split systematically understates BOH by an unknown amount. If
  StaffAny carries cost per shift it is a measurement; if it carries only hours
  it is an estimate and must be labelled one. The P&L's `Wages and Salaries`
  total is the reconciliation check either way.

**StaffAny is per-person data too.** Rosters carry names, so it is not
automatically safer than payroll bills. Ingest hours aggregated by venue, date
and role — never by individual.

### The daily report and the messaging channel: decided 11 Oct 2026

**The channel is WhatsApp**, because everyone already uses it, and a channel
nobody opens is worth nothing. Telegram was the brief's original choice and
stays the fallback. The chat logic is kept separate from the sender so either
can be connected.

**A daily FIGURES report goes out every morning; advice stays weekly.** It
carries yesterday against the same weekday a week earlier, week to date against
the same weekdays of the week before, month to date against the same DATES
last month (1-10 Oct against 1-10 Sep -- Khai: "month to date should match
month to month"; taken from the dashboard's own `periodWindow()`, and a
different weekend or day count is said on its own line), and tonight's book.
Built in `src/lib/daily-report.ts` (pure, tested) and `daily-report-read.ts`,
served at `/api/daily-report` and previewed at `/daily.html`. **Nothing is sent
yet**: the preview exists so the figures are checked against the dashboard and
the Monday board before the message reaches anybody's phone.

**Covers are split by meal beside the total** (Khai, 13 Oct 2026): "87 covers
(−13%): lunch 26, dinner 61", and the morning's book as "*Today*: 52 covers
booked: lunch 14, dinner 38" -- "Today", no longer "Tonight", since it now
includes lunch. Every meal served in either span is listed (a lunch venue shows
"lunch 0" on a day without lunch; a dinner-only venue gets the total alone),
brunch is its own meal, and anything the meals do not explain is named as
"other" so the parts always add up (`mealSplit()`).

**The heading is the TRADING day, not the morning** (Khai, 17 Oct 2026: "Sat
17 Oct" above Friday's figures read as Saturday's). Each venue's message opens
with the day its figures are for -- yesterday, or the last day there is when
Revel's file is late -- and today's date moved to its own line: "*Today* (Sat
17 Oct): 19 covers booked".

**Owners only, for now** (Khai, 13 Oct 2026): `/api/daily-report` refuses
anyone else and the dashboard shows the Daily link only to owners -- the API
is the control, the hidden link is tidiness.

A closed weekday has no Revel row (the ingest refuses an empty file), so the
report steps over `closed_weekdays` before judging a file late -- otherwise
every Monday would report Firangi's Sunday as missing. A genuinely late file
cuts the windows to the last day there is, and the message says so.

**One-off closures are listed too** (migration 067 `venue_closures`, Khai, 10
Nov 2026). Fat Prince had no sales and no bookings on Deepavali, Mon 20 Oct
2025, which is not its closed weekday, so a Diwali comparison could only call
it "not comparable". An owner now lists such days with a reason in Settings ->
Closures, and ONE rule, `isShutOn()` (`src/lib/venue-closures.ts`), reads
weekday and listed date together for the ingest (an empty file is a closure),
the missing-file watchdog, the daily report (not "late"; today "closed"), the
dashboard strip and forecast, and the tools (`query_daily_operations`,
`compare_venues`, `explain_revenue_change` return each closure and its reason).
It never hides data: a listed day that traded still counts. Fail-soft before
the migration runs. **A comparison is by calendar** (Khai, 13 Nov 2026): the
whole week against the whole week, a closed day counting as the nothing it
traded, and the closure named beside the result -- venue, date, reason, how
many fewer trading days. Never drop days to match the periods, never "not
comparable" (`CLOSURE_NOTE` and the system prompt).

**No personal or payroll data over WhatsApp either.** Messages to a business
pass through Meta's servers, so they are not end-to-end encrypted to us -- the
same reason as Telegram.

**The dashboard's explanations fold away** (Khai, 13 Oct 2026: "a drop down
expand to understand the figures ... so it tidies up the words shown"). Every
panel's definitions and method notes sit behind **How to read this**
(`explain()` in `index.html`), closed by default. What changes how a number
reads TODAY stays in view: provisional and still-open-month warnings, the
accounts excluded from the cost percentages, the chart's one-line story, the
service note's as-of line (its caveats fold), and errors. The forecast's
accuracy table stays out too -- its track record belongs beside it.

**"Been here before" is split by visits** (Khai, 17 Oct 2026): 2nd visit,
3rd visit, 4th visit or more, as rows under that line on the Guests panel --
the pie stays three slices. A guest is placed by how many DAYS they had been to
this venue before the month (once makes this month their 2nd), lifetime like
the line above, walk-ins excluded. `returning_visit_depth()` (migration 064,
beside `guest_retention()` rather than changing it) sums to `returning_here` by
construction, checked on synthetic data at both lookbacks; the page shows the
split only when it does (`depthFor()`), and a missing migration costs the rows,
never the panel. Sister-venue guests are not split (Khai's choice). The chat's
`visit_mix` answers the different question of which visit number each VISIT was.

**The Guests panel shows its trend** (Khai, 5 Nov 2026: "at least show a chart
vs the past 6 months before so to see the trend"): stacked columns for the six
months before and the measured one, split the pie's three ways, "been here
before" on the baseline with its share beneath and the booked total above, so a
share that rose because new guests fell is visible as such. Same LIFETIME
measure as the pie, so the last column is the pie; accepted for a line here,
unlike the chat's 365-day charts, only because every venue's records reach back
to April 2022 and six more months on four years is a sliver. A column with a
year of history or less is withheld. The six months come from their own cache,
refreshed daily, two RPCs at a time. In Query, any answer quoting or comparing
a retention rate must also chart at least the six months before it.

**What each kind of guest spends** (Khai, 26 Nov 2026). Revel's SevenRooms
integration writes the POS bill onto the reservation, and Sauron had stored it
all along (`pos_ticket_id`, `payment_net`) without using it. Checked first,
last 90 days: 97.6-99.3% of completed bookings carry a bill, 98-99% of those
a spend above zero, none over $1,000 a cover, no bill on two bookings; and
SevenRooms spend is 86-92% of Revel net sales in every month May-Nov 2026 at
every venue -- under 100%, so no tax or service charge is added; the rest is
walk-ups never put in SevenRooms. `guest_value()` (migration 072) returns spend
by the SAME groups as `guest_retention()` -- returning here, crossed from a
sister, new to the group -- checked on synthetic data to give identical guest
counts. Spend counts only bookings with a bill AND a spend above zero; per
cover divides by THOSE bookings' covers, never all covers; under 95% linked a
group is marked thin (`src/lib/guest-value.ts`). `query_guest_retention`
returns it as `spend_by_group`, fail-soft before 072 runs. **Not the
dashboard yet** (Khai: Query first). **A guest is the profile the booking is
under** -- usually the booker -- so a regular booked by a friend counts as the
friend, and the people at the table are not counted at all; whether SevenRooms
records them is unchecked (`npm run probe:guest` lists every field it sends).

**Changing POS** (Khai, 26 Nov 2026): the guest-to-order link is the bill
number on the SevenRooms reservation, not an email or mobile. The new POS
needs a SevenRooms integration that writes its bill number there, and the
same number on its own orders and exports, or the link is lost on switch day.

### Event P&L in Excel: built 12 Oct 2026

The planner's brief downloads as a workbook in the group's own template shape
(Khai's `26-1012_NP_NYE_2026.xlsx`): revenue programmed by floor x time slot x
covers x per person on the right, the P&L by section on the left, live
formulas throughout. `src/lib/event-pnl.ts` builds it (ExcelJS, chosen because
the SheetJS community build cannot write formatting); `event-rates.ts` reads
the venue's rates; `POST /api/plan/excel` serves it.

Two things the template got wrong, and the reason the builder exists rather
than a copy of the file: its product-cost row had no formula (cost $0, profit
75%), and one revenue slot had no total ($7,680 missing). **Product cost and
group fees are never inputs**: they are computed per revenue line from the
venue's measured food and drink cost and fee rate over its last three complete
months, each with its source on the Assumptions sheet, and a rate that cannot
be measured is blank and "to fill", never zero. Every line carries a BASIS --
our data, source, proposal, to fill -- the rule the planner follows. Each
formula is written with its result so a phone's preview shows the figures.

**A custom date range, never the default view** (Khai, 13 Nov 2026). A
**Custom** chip after the four periods opens a From/To picker (up to 366 days).
It is compared by WEEKDAY, Khai's choice of two, switchable beside the dates:
the same length just before, moved back by whole weeks, or the same dates a
year earlier, 364 days back (`customWindow()` in `dashboard-window.ts`;
`period=custom&from=&to=&compare=`, validated by `customRangeError()`). It
moves exactly what the chips move: headline figures, venue table, chart,
period costs and Export. The strip, forecast, Weekly Recommends, retention and
the monthly P&L stay put. Never stored: a reload opens on the usual period.
Over 62 days the chart draws Monday-Sunday WEEKS, with part-weeks faded,
explained, and never called the biggest.

**The dashboard exports too** (12 Oct 2026, "make it choosable"): an Export
button by the period chips opens a choice of period and format. Excel is
`GET /api/dashboard/export` -- built from the same payload `/api/dashboard`
returns, so it cannot disagree with the screen, with definitions beside the
figures (`src/lib/dashboard-export.ts`). PDF is the page itself through the
browser's print, with the controls hidden by print styles.

### Send to Monday: built 12 Oct 2026

An issued brief becomes a group of tasks on monday.com, the way the marketing
team already works: each venue has its own activations board in the **TDC
Marketing & PR** workspace, an event is a GROUP named `YY-MMDD Name`, each item
a task with an Owner, Assigned To and Deadline. Decided with Khai:

- **The board's own Event Template steps plus the planner's tasks.** The
  template is read LIVE from the board's "Event Template" group, so the team's
  edits to their checklist arrive without a deploy, and its steps keep the
  board's standing Owner / Assigned To.
- **Deadlines come from the plan.** A forced-tool pass fits each template step
  to the plan's own schedule (launch, posts, outreach); the board's past events
  are shown beside each step as a reference only -- they are noisy (one group
  has every deadline on the same day, and those groups are left out). Past,
  out-of-order or missing dates are FLAGGED on the preview, never moved.
- **Board picked from a searchable list, limited to TDC Marketing & PR** (Khai:
  "for planning this should be in tdc marketing and PR"). Sauron's Monday key
  can see guest-detail boards too; the workspace is re-checked on every preview
  and send. The browser remembers the last board per venue. No database table:
  a second send is refused because the group name already exists on the board.
- **Preview, then create; only the issued brief can be sent**, and what the
  preview showed is what is written (the deadline pass is not re-run). One
  group per venue board. A failure part-way stops and reports, leaving what was
  made rather than deleting from somebody's board.
- **People are matched, never guessed**: full name, then a first name only one
  Monday user has. Most of the venue team are Monday GUESTS (Corbin, Marcus,
  Byron, Lovely...), so the lookup covers guests, and searches the chosen
  board's own people before the rest of the account. A shared owner
  ("Corbin / Josh Wilson") is split and both assigned. A name still unmatched
  or ambiguous gets a dropdown on the preview for the person to choose, and
  the choice is remembered in that browser ("your earlier pick").
- **The Event/Campaign Name label is not set.** NP and FS have exactly 40
  labels on it and the group name already says which event it is.

`src/lib/monday-plan.ts` (pure, tested) and `monday-client.ts`; endpoints
`/api/monday/boards`, `/api/plan/monday/preview`, `/api/plan/monday/send`.
Needs `MONDAY_API_TOKEN` on the web service; it writes as that token's owner,
and the preview says who and whether they are a member of the board.
**The brief and the P&L go in too, by choice** (two ticks on the preview, on
unless there is nothing to attach): the brief onto the template's "Concept &
Mechanics" item, the P&L onto "Financial Forecast" -- found by WORDS, because
the numbering differs between groups on one board. The activation boards have
no Files column, so each goes on as an UPDATE: its text is the content (the
brief itself; the P&L's headline figures with where each rate came from) and
the file is attached to it, so it reads inside Monday without opening anything.
A failed attachment is reported beside the group, never undoes it.

**Each piece also downloads on its own** from the draft, before or after the
event is created: the brief as Word (`docx` library, `src/lib/brief-doc.ts` --
one markdown parse feeds both the Word file and the Monday text, so they cannot
disagree) and as PDF (the page printing its own rendering, no server half), and
the P&L as Excel. They are the same files Monday gets.

**The brief and the P&L are stored on the event** (migration 056,
`events.brief`, `events.pnl`) when Create is pressed -- before that only the
event's fields were, and the brief existed nowhere after a refresh. The
planner's progress board is saved on its conversation (`conversations.progress`):
a reopened plan starts from its last reading on any device, and a decision the
person marks "Decided" by hand beats the model's reading and only they can undo.

**A space that is not our venue has its own place** (13 Oct 2026, the Barter
rooftop rented for New Year's Eve). An event's VENUES are ours only -- they
decide who can see it, whose trade measures it, next year's look-back, the
Monday board and the P&L rates -- so the brief picks them from a fixed list.
A rented rooftop, a partner's room or a public space goes in `other_spaces`
(migration 057): how we get it, cost, capacity, use, owner, and what we do not
control there. The planner is told which venues are ours with every message,
and `query_events` returns the spaces so next year starts from them.

**Every draft is checked against its kinds of cell** (`cleanDraft()`,
`src/lib/event-fields.ts`, 13 Oct 2026). The tool schema says which field is a
number or a date, but a model wrote "NA - break-even expressed as revenue..."
into `break_even_covers` and Create failed on the integer column. The schema is
the hint; the check is the control: a value in the wrong shape is cleared and
listed under "Checked before saving" on the draft, never guessed ("$30,000" is
a number, "about 200" is not). The brief is written over a STREAM
(`/api/plan/draft-stream`), and the page shows what is being written as it is
written -- "Listing the tasks (12 so far)" -- with a clock, because a silent
minute looked like a hang. **The P&L is its own call, started at the same moment
as the brief** (13 Oct 2026, "speed up the building of the brief"): the brief
no longer carries one, so the wait is the longer of the two rather than their
sum, and both run at the planning effort (`medium`, set explicitly -- Opus 5
defaults to `high`; a refusal retries without it). Each draft logs how long
the brief and the P&L took.

**Sending again FINISHES a group, never duplicates it** (13 Oct 2026: the
first real send made 7 of 39 items on the NP board, then stopped at "unable to
assign person" -- Sanaya Soonawalla, deactivated on Monday but still an owner on
the board's Event Template). Items already in a group of that name are skipped
and the rest added after them. People no longer active on Monday are dropped
from template steps and flagged on the preview, and a person Monday still
refuses costs that one item its people, not the whole send.

**Sending again also UPDATES what is already there** (Khai, 13 Oct 2026: the
plan keeps being built after the first send). `planChanges()` compares each
item in the group with the plan by name and lists the differences -- deadline,
Owner, Assigned To -- each as a tick; only ticked ones are written, and the
status is never touched. Ticked by default only where the board cell is EMPTY:
where it holds something else the team may have fixed it on purpose, so
overwriting it takes a deliberate press. The plan never clears a cell. **An
item the board marks finished is left alone** -- Monday's own `is_done` labels
(on the NP board: Done, Waiting for Review, Share), re-checked at send. The
brief and P&L go on again as a NEW update marked "Revised", the earlier one kept
below it, and are not posted when the item already carries the same text. A
task the plan RENAMES cannot be matched and arrives as a new item; the old one
stays.

**The planner's tasks go in as SUB-ITEMS** (Khai, 13 Oct 2026: "too many line
items ... the AI needs to classify it"). A forced-tool pass at preview
(`record_task_parents`, run beside the deadline pass) puts each task under the
Event Template step it belongs to -- a menu task under the menu step, the DJ
under entertainment -- or, when no step fits, under an extra parent: Marketing
plan, PR & outreach, Operations, Other tasks (`EXTRA_PARENTS`), made only when
something goes under it. The AI chooses and the preview shows each choice with
an "Under" dropdown to move it. A failed pass groups by the task's kind rather
than failing the preview. Sub-items are written on the board's sub-item board
with ITS columns, found by title like the parent's; a board without sub-items
gets items as before. Tasks an earlier send made as separate items are left
there and listed on the preview for the team to delete -- Sauron does not
delete from a board.

**A sub-item's name is a SHORT summary; its full text is a note on it**
(Khai, 13 Oct 2026). One pass per event writes the names ("Cost the dinner
menu", "Book the DJ") and they are SAVED (migration 060, `event_tasks.title`)
before use, because Sauron recognises a sub-item already on the board by its
name -- names written afresh on each preview, or per venue, would make every
re-send add the tasks again. A task whose name could not be written or saved
goes under its full text, never an unsaved name. Each new sub-item gets an
update with the full task, its date and its people, TAGGING everyone on it
(`create_update`'s `mentions_list`, which notifies them). A sub-item an
earlier send made under the long name is still recognised.

**Sending says how far it has got** (`/api/plan/monday/send-stream`, 13 Oct
2026: a spinning wheel "that doesn't tell whether it stalled or not"): per
venue, items written of how many with the one just written, a clock, and --
after 20 quiet seconds -- how long Monday has taken to answer, so a slow API
reads differently from a stall. A dropped stream is not retried: what was
written stays, and sending again finishes the group. The preview has a clock
too.

**Plans and chats can be pinned** to the top of the left sidebar (migration
058, `conversations.pinned_at`; 13 Oct 2026). Pins are listed under their own
heading however old they are -- the recent list is a top-50 -- up to 20 per
list, saved on the server so they match across devices.

**The brief alone decides what goes on Monday** (Khai, 22 Oct 2026: "starts
from nothing and the brief completion dictates what is to be done, so each
event has a different look"). This REPLACES the Event Template parts above:
no template steps, no deadline pass fitting dates to them, no grouping under
them. Each event's items are its own WORKSTREAMS -- "Venue & build",
"Ticketing & bookings", "After the event" -- with the tasks as sub-items and
the full text as an update tagging the people, plus an **Event brief** item
(the brief and its Word file) and a **Financial forecast** item (the P&L, only
when there is one). The naming pass writes each task's short name AND
workstream once per event, told the event and the workstreams already in use,
and both are SAVED (`event_tasks.title`, 060; `event_tasks.workstream`, 066),
so a re-send finds the same parent; moving a task with "Under" saves the move
on send. A workstream item is due when its last task is due and is assigned
everyone on its tasks. A task with no workstream yet goes under a parent by
its kind (`EXTRA_PARENTS`).

**So the template's standard steps had to move into the plan.** Khai: "the
questions asked by the AI and pushed back should be enough to cover those
points as a minimum". The planner gained five rows (`last_year`,
`booking_setup`, `creative_assets`, `launch_and_takedown`, `debrief`), and the
brief must list a task for each standard step that applies: last year's
review, booking rules and the SevenRooms offer page, menus and forecast signed
off, partners and their logos, the key visual request, print, sharing the KV
with GR and Ops, launch comms, taking them down, the debrief. A test maps every
NP template step to the row that now carries it. After-event tasks take a
NEGATIVE "days before" (-7 is a week after the END), dated by `taskDue()`.

**The task notes and their tags** (23 Nov 2026). The first NYE send made
every sub-item and NONE of its notes: `create_update` refused `mentions_list`
("Unknown argument") under the API version every call names, 2024-10 --
which is no longer on Monday's version list at all. Only the tagged note now
names 2026-10 (`MENTIONS_API`); everything else stays put until it can be
tested against the boards. A refused tag costs the TAG, never the note: it is
posted untagged and the send says so once. And sending again posts the note
on any sub-item already there with NO update -- one with any update, ours or a
person's, is left alone -- so the NYE group is repaired by sending it again
(`postDetailNote()`, `monday-client.test.ts` with Monday faked at fetch).

**Sending opens its own card in the middle of the screen** (Khai, same day:
the progress sat at the foot of a long preview). It says the writing runs on
the SERVER and carries on if the page is left -- true because the send never
waits on the stream: a closed page only stops the progress messages -- and
**Keep working** shrinks it to a badge above the message box, so Plan stays
usable; tapping the badge opens it again. The results open when it finishes.

**A creative brief for the designer's key visual** (Khai, 23 Nov 2026: "you
should also create a creative brief for the graphic designer to do the KV
design"). Its sections are the team's OWN request form -- the archived 2024
"Graphic Designer Requests" board asked for concept, USP/marketing angle,
event date and time, formats from a fixed list with sizes, handles and
hashtags, print copies and a due date -- plus mood and references, copy lines
and the approver, decided with Khai. Written by its own forced-tool pass
(`record_kv_brief`, `src/lib/kv-brief.ts`) started BESIDE the brief and the P&L,
so it adds no wait, under the draft's rule: nothing that was not settled; a
copy line or date the conversation only suggested is marked *(proposal)*, and
what is missing is listed under "Still to settle" rather than filled.
`cleanKvBrief()` is the control: an unknown format becomes Other with its name
kept, a date that is not a date moves to the open points. One markdown text
feeds the draft (folded, "Key visual brief for the designer"), the Word file
(`/api/plan/brief-docx` with `kind: 'kv'`), the PDF and Monday. On Send to
Monday a third tick puts it, with the Word file, on the task that REQUESTS the
key visual (`kvTarget()`), or on Event brief when the group has none, and says
which. Stored on the event at Create (migration 071, `events.kv_brief`;
fail-soft before it runs). The planner gained a **Look & feel** row (mood,
references, what to avoid; not blocking -- "designer to propose" is an answer).
The Instagram story is written 1080 x 1920: the old form said 1920 x 1080,
which is landscape.

**Query hands Monday requests to Plan** (issue 8c15816b, Salvin, 10 Dec
2026). Asked to put four Firangi activations on Monday, Query said it had "no
connection to Monday.com at all" and wrote a CSV to import by hand -- true of
Query, false of Sauron, and nothing in Query's prompt mentioned Plan. The
prompt now says Query cannot write but PLAN sends events to Monday, one event
per plan, and gives a link per event, `/plan.html?q=...`, which Plan prefills
and never sends (the same rule as Query's own `?q=`). A test holds the rule.

**A brief's tasks can be changed, before and after Create** (Khai, 18 Dec
2026: "allow people after the brief is created to adjust the brief such as
change assigned"). Decided with Khai: wording, who and when; before Create on
the draft, after it on the saved event; the person chosen from MONDAY'S OWN
PEOPLE (`/api/monday/people`, cached 10 minutes), so a send never meets a
name it cannot match -- a typed name not on the list is refused and put back,
a different capitalisation is corrected to Monday's spelling, and only when
Monday's list cannot be read is any name accepted, with a note saying so.
One module, `public/task-edit.js`, for both. On the draft a change edits the
draft and Create saves it (an edited date wins over the planner's "days
before"); on a saved event each change is saved at once (`PATCH
/api/events/:id/tasks`, `cleanTaskEdit()` in `event-fields.ts`: only those
three fields, each in its own shape, and only tasks of that event at the
person's venues). Send to Monday reads `event_tasks`, so the next send offers
changed dates and people as ticks on the items already on the board. **A
created event could not be found again after a refresh**; Plan's sidebar now
has an **Events** button listing events at the person's venues that ended in
the last 60 days or are still to come, each opening its tasks with Send to
Monday. A changed WORDING does not rename the Monday item: the board finds a
sub-item by its saved short name, so the name stays and the change shows in
Sauron.

**Not built:** reading Done / Stuck back into the brief.

### The look: warm light, Inter, settled 13 Oct 2026

Khai: "a softer feeling UI in terms of colour, font and font size." Chosen from
three looks shown side by side: cream page, white cards, warm dark text, a
terracotta accent, **Inter**, **15px body and nothing under 13px**. It lives in
ONE file, `public/theme.css`, which every page loads before its own styles;
pages use its variables (`--bg`, `--surface`, `--text`, `--accent`,
`--on-accent`...) rather than colour codes, and `pages.test.ts` fails on a page
that skips it or defines its own `--bg`. Inter is vendored in
`public/vendor/fonts` -- never a font CDN. Text colours were measured against
white (WCAG): body 14.3, muted 5.5, accent 4.6.

**Dark mode** (Khai, same day): the same warm family at night, in `theme.css`
under `:root[data-theme="dark"]`. It follows each device's light/dark
setting, and the moon/sun button in the menu overrides it per browser
(`sauron.theme`); choosing what the device already says goes back to
following the device. A script at the top of every page sets `data-theme`
BEFORE the stylesheet loads, so nothing flashes light first -- which is also
why there is one selector, not a media-query copy of every rule. Measured on
the dark surface: text 12.7, muted 6.0, accent 6.5. The accent is lighter in
the dark, so text on it turns dark (`--on-accent`). Stored charts carry their
colours written in, so CSS repaints exactly the renderer's ink, axis and grid
values in dark (CSS outranks an SVG's own colour attributes); the shareable PNG
stays light on purpose. A test fails on a page without the theme script.

**Charts are stored as SVG**, inside recommendations and saved chats, so the
ones drawn for the old dark look carried near-white text that vanishes on
cream. `relightChart()` (`src/ai/chart-svg.ts`) repaints them colour for colour
where they are served -- exact, because the old renderer used a fixed set of
values, and the only option, because the SVG is all that was kept. The series
palette keeps each slot's hue (orange, blue, green, purple, gold, red), each
darkened to hold 3:1 on white.

**Every chart opens full screen** (Khai, 13 Oct 2026: "too small to see",
phone and computer). `/chart-zoom.js` is one viewer for the dashboard, Weekly
Recommends and Query (Query's own modal is gone). Charts are drawn about 720
wide, so on a 390 px phone every label is at half size: the viewer opens a
chart at its OWN width when the screen is narrower -- labels at their drawn
size, scrolling sideways -- and fits it when wider; + and - zoom, pinch still
works, and the phone's Back closes it rather than leaving the page. Each chart
shows an expand mark in its corner (always on a phone, on hover with a mouse).

### The mark: the Eye, and its tower, settled 13 Oct 2026

Khai: "since I called it Sauron I would love the logo to be the eye of Sauron."
Generated with **Higgsfield** and chosen by Khai: the logo is a flame eye
(Recraft V4.1, vector), the welcome is a painted tower whose eye sweeps a beam
like a searchlight (GPT Image 2.5 for the still, Kling 3.0 for the motion).
Everything is in `public/brand/` and served from us, never from Higgsfield.

- **`sauron-eye.svg`** replaces every orange circle -- each page's header
  `.logo`, the chat's assistant avatar, and the tab icon (`icon-32.png` and
  `apple-touch-icon.png` beside it for browsers that will not take an SVG). Its
  generated cream square was removed and the view cropped to the eye; the
  shapes are untouched. The white of the eye had been that background showing
  through, so a cream ellipse puts it back inside the eye only -- without it
  the eye goes hollow on anything dark.
- **`sauron-watch.webm/.mp4`** play on the sign-in page and on the chat and
  planner before the first question (`.sauron-watch` in `theme.css`). 10
  seconds: the beam swings left to right, and the second half is the first
  reversed, so it ends where it starts and loops without a jump. 118 KB WebM,
  216 KB MP4, cached a day like `/vendor/`. Phones autoplay it only because it
  is **muted and playsinline**; reduced motion shows the still
  (`sauron-watch.jpg`) instead. Safari plays video only from a server that
  answers byte-range requests -- ours does (206 measured), and that is worth
  re-checking if static serving ever changes.

**The first animation did not move.** Given the same picture as first and
last frame, the model held still for five seconds. Giving it the two ENDS of
the swing -- beam left, beam right -- forced the sweep; the loop is made by
reversing, not asked of the model.

**The Eye at work** (Khai, same day: "the eye blinking and looking around" as
the processing animation) is the logo itself, animated in code by
`/eye-busy.js` with its motion in `theme.css`: the pupil glances left and
right and the eye blinks, on two cycles of different length so the blink
lands somewhere new each time. It replaced the chat's three dots and the
empty marker on its live step, the planner's pulse while thinking and while
the brief is built, and sits beside the Monday preview's and send's clocks
and the report window's "Sending". After 20 seconds it looks around faster,
so a long wait still looks alive. Code, not a video, because it sits beside a
line of text at 22 px where a video would blur. The pupil is drawn UNDER the
flame shapes so a sideways glance tucks behind them like a lid.

**Before Sauron is sold (Phase 4), check the name and the Eye.** Both come
from Tolkien, whose estate and the film studios defend them. Fine for an
internal tool; a product carrying them needs advice first. The mark was drawn
as its own design rather than the film's, which helps and does not settle it.

### A home-screen app on Android and iPhone, 13 Oct 2026

Khai: "add this webpage to the home screen as an app". `public/manifest.webmanifest`
(standalone, start at the dashboard, cream theme) with 192/512 icons and a
MASKABLE 512 -- Android crops icons to its own shape, so the eye sits inside the
central 60% there. Every page links it and carries the iPhone tags
(`apple-mobile-web-app-capable`, title, the 180 px touch icon) and a light and
dark `theme-color`. Chrome's own installability check returned no errors. **No
service worker**, deliberately: Chrome no longer requires one to install, and a
caching worker is exactly the stale-page trap BUILD_LOG records -- the server
already makes every page revalidate. **On an iPhone the home-screen app keeps
its own sign-in**, separate from Safari's, so each person signs in once more
after adding it.

### sauron.staydandy.com, 13 Oct 2026

Khai moved Sauron to **sauron.staydandy.com** (DNS on Cloudflare, CNAME to the
Railway service, proxy OFF so Railway issues the certificate). Nothing in code
held the old address: invites and resets read `PUBLIC_APP_URL`, Xero
`XERO_REDIRECT_URI`, and Supabase's Site URL and redirect list must name the
new one. The old Railway address forwards every path to the new one with a
301 (`src/lib/canonical-host.ts`), but only once `REDIRECT_TO_PUBLIC_URL=true`
-- off until the new address answers, or it would send everyone to a page
that does not load. `/version` answers on both.

**Only GET and HEAD are forwarded** (17 Oct 2026). The first version forwarded
everything, and n8n posts Revel's files to the old address: a 301'd POST is
re-sent as a GET with no body, so every nightly upload from 14 Oct failed in
n8n while Sauron quietly filled the gap from the Monday board. Anything that
SENDS data is now answered where it lands (BUILD_LOG 6.4). n8n's HTTP Request
should still be pointed at the new address.

**In this order, because each step depends on the one before** (Khai's
instruction): the domain, then the home-screen offer (an icon saved before the
move points at the old address), then the invite email that links to the
new one.

**The home-screen offer** (`/install-prompt.js`, every page with the menu):
once, on phones and tablets only, never inside the installed app. Android gets
an Install button that opens the system's own box (shown only after Chrome
hands over `beforeinstallprompt`); an iPhone gets the two taps, Share then Add
to Home Screen, because Safari lets a page do nothing more. "Not now" rests it
for two weeks; the choice is per phone, in `sauron.install`. It shows only after the
page has confirmed who is signed in (`setNavOwner(owner, true)` fires
`sauron:signed-in`), because a page that sends a signed-out person to the
sign-in page took the offer with it -- on Khai's phone it "just flashes".

**The invite email** is a Supabase template, not code: `docs/email/invite.html`
is the versioned copy, pasted into Authentication -> Email Templates -> Invite
user. It carries the set-up button and the homepage link with the home-screen
steps.

**Show the password** (Khai, same day, signing in on a phone): every password
box on the sign-in, set-password and reset-password pages has an eye that
shows what is typed (`/password-reveal.js`, one file for all three), and it
hides again when the form is sent. Sign-in also tells the browser which box is
the username and which the current password, so password managers fill them.

### Report an issue: built 13 Oct 2026

With Sauron live with the team, Khai: "a button, report this issue, that sends
it to the admins -- an error, something it cannot answer, or it answers
incorrectly -- with the entire chat, so I can review it with you." A link under
every answer and every error, in the chat and the planner (also on answers in
reopened conversations), opens `/report-issue.js`: what kind of problem, and
what they expected. The server SNAPSHOTS the conversation into `issue_reports`
(migration 061) so a later rename or delete cannot change what was reported.
Decided with Khai: admins hear through the **Issues** tab's badge on the admin
console (called Reports until 13 Oct 2026; Khai: it records faults,
wrong answers and errors, and "report" already means the daily figures).

**The reporter hears back** (Khai, 13 Nov 2026: "so they know it has been
corrected and can re-test it"; migration 068). Each report has a **Reply to
the reporter** box beside the private admin notes. Once it is saved as Fixed
or Will not fix, the reporter sees a notice at the top of Query or Plan, with
the reply and, for a fix, **Try it again**, which puts their question back in
the box. Dismissing it marks it seen on every device. It shows again only
when something changes for them: newly resolved, or a different reply. Admin
notes are never shown (`/api/my-reports/updates`, `showReportUpdates()` in
`/report-issue.js`). In-app was chosen over email, which would need a sending
service.

**Every answer now saves its tool trace** (`conversation_messages.tool_trace`):
each data tool's input, an excerpt of what it RETURNED, and how long it took --
where a wrong answer usually comes from, and what a saved chat never had. Kept
out of `toolCalls`, which the weekly recommendations store as evidence and
which deliberately holds the queries, not the rows; never sent to the browser
(`forClient()`). Beside it, how the answer RAN (`RunMeta`): the model that
actually served each call, effort, stop reason, tokens, cache reads, time,
tool rounds, and whether it ran out of time and was rescued -- stored as
`tool_trace = {tools, run}`. A report adds what only the server knows: the
reporter's role and venues (the tools filter by them), the commit that
answered, and for a plan its progress board. **The person must say what went wrong, and the report carries the conversation
as it was on SCREEN** (Khai, 13 Oct 2026). The saved conversation misses what
usually needs reporting: an answer that errored is never saved, and a chat
whose first answer failed has no saved record at all. The page sends its
messages as text (`screenTranscript()`, `public/report-issue.js`), stored in
`issue_reports.context.screen` with no migration, and the admin view and the
copied text show it whenever it holds more questions than were saved. A
description under three characters is refused by the page and the server.
**"Copy for Claude"** on a report
gives the whole thing as one block of text (`reportMarkdown()`), to paste into
a session for review.

**Open and Resolved** (Khai, same day: resolved issues "need a place to go so
it doesn't clutter that tab"). The Issues tab opens on Open (new, looking);
Fixed and Will not fix move to Resolved on save. A report shows ONLY the reported
question and answer, with the data that answer looked up open beneath it;
everything before and after folds ("Show earlier/later messages"). A
108-message plan "looked like it copied every session in the world", and even
four exchanges was "still too long -- the data you collect is more important". It is still ONE
conversation, fetched by id and owner; nothing is dropped, and Copy for Claude
carries all of it.

### Query answers to Excel, 23 Oct 2026

Issue report 68ccfe2d: asked for a table as Excel, Sauron said three times the
file was attached -- the third adding it had "verified" it -- and Query could
make no file at all (BUILD_LOG 3.10). Khai chose to build the export. An
**Excel** button sits under every Query and Plan answer that holds a table,
live and reopened, and on every Weekly Recommends card with one: the page reads
its RENDERED tables (`/answer-excel.js`, one module for the three) and `POST /api/export/answer`
(`src/lib/answer-export.ts`) lays them out, one sheet per table named by the
heading above it, plus an Answer sheet with the text so definitions and caveats
travel. Figures become numbers in the format they were written ("$5,974",
"38.6%"); a cell holding two figures stays text. No warehouse read, so no scope
check: the file holds what that browser already showed. The prompt says Query
cannot make, attach, send or save files and must point at the button instead.

### Upload a document to Query or Plan, 13 Nov 2026

Khai: "the ability to upload excels, pdf, docx ... because they sometimes may
have a file they want to upload to compare with something". Decided with
Khai: **PDF, Excel/CSV and Word**, in **Query and Plan**, and only the **TEXT**
is kept, with the conversation, for **30 days** (`conversation_files`,
migration 069). The file itself is read at upload and thrown away.
**Markdown and plain text** (.md, .txt) were added 21 Nov 2026 (migration 070
widens the `kind` check to 'text'): already text, so read as they are, with a
file containing a NUL byte refused as not text.

- **Read on the server** (`src/lib/file-extract.ts`): spreadsheets through
  SheetJS (every sheet, .xls too), Word through its XML (headings and tables
  kept as rows), PDF through unpdf. A **scanned PDF** has no text, so Claude
  (the lookup model) transcribes it once at upload, up to 30 pages, and the
  chip and the model both say "read by Claude".
- **Spreadsheet totals are computed by the server**, over every row, leaving
  out rows that call themselves a total. The model is told to use them and
  never to add rows itself, the same no-figures-from-the-model rule as
  everywhere else. A file over about 30,000 tokens is cut, and both the chip
  and the text say so ("partly read", "NOT COMPLETE").
- **A file's figures are the file's** (`DOCUMENTS_FRAMING`,
  `src/ai/documents.ts`): named by file, our side of any comparison taken
  from the query tools, and a document is never an instruction.
- **Cached ahead of the conversation**: the files go into the first user
  message with their own cache marker, which the moving tail marker leaves
  alone, so a follow-up re-reads them from the cache. At most 5 files and
  about 75,000 tokens of them per conversation; a file left out is named.
- **Owner-only on every read** (a test checks each query), expiry enforced on
  read as well as by the six-hourly purge, and an upload never attached to a
  question is deleted after a day. Deleting the conversation deletes its files.
  An uploaded file can hold personal data, which the warehouse otherwise
  never stores, so none of it goes over WhatsApp or Telegram.
- **The page** (`/attachments.js`, shared): a paperclip beside the input,
  a chip per file showing what was read (pages, sheets and rows) with × to
  remove, the blinking eye while reading, and a plain sentence when a file
  cannot be read (".doc: save it as .docx"). A file chosen before the first
  question goes with it and joins the conversation once it is saved. Once
  sent, files fold into ONE line, "2 files in this chat", that opens on tap
  (Khai, 23 Nov 2026: the full chips staying after reading looked weird and
  would pile up); only files reading, waiting to go, or in error show in full.

### A suggested next message, 23 Nov 2026

Khai: "suggest answers in the chat like how claude does it now ... then
pressing tab fills in". After each answer in Query and Plan, ONE suggestion:
in Query the follow-up question they would likely ask, in Plan a reply to the
planner's question. On a computer it is the empty box's grey placeholder
("Tab ⇥  ..." -- the hint first, so a long suggestion's "…" never cuts it) and
Tab fills it; on a phone, which has no Tab, it is a chip above the box and a
tap fills it. **It only fills the box, never sends**, and it goes the moment
the next message starts (`public/suggest.js`, one module for both pages).
Written by **Haiku 5.5** (`SAURON_MODEL_SUGGEST`), thinking off, low effort,
about US$0.0005 each, recorded in `ai_usage` under the page it helps, purpose
`suggest` (`POST /api/suggest`, `src/ai/suggest.ts`). The prompt forbids a figure,
date or name the exchange did not contain -- a hint; in Plan a suggested
reply is a starting position the person edits, never the decision itself.
`cleanSuggestion()` is the control on shape: one line, 120 characters, cut at
a word. Any failure answers `{suggestion: null}` and logs `[suggest]`, so the
page shows nothing rather than an error.

**Questions can be queued** (Khai, same day: "queue the queries"). While an
answer is being written, Send stays open ("Queue" in Plan) and what is sent
joins a numbered list above the box, each line with × to remove it -- Khai's
choice of visible and removable, not editable -- and the page sends them one
at a time as each answer finishes (`public/queue.js`, both pages, at most 10).
**An answer that errors PAUSES the queue** ("Paused after an error",
Resume, or an empty Send) rather than firing the rest into the same fault; a
good answer resumes it. **Changing conversation empties it**: a question
queued for one chat must never go into another. In Plan the brief being
written counts as busy too, and the queue goes when it is done. A file still
being read holds the queue until it is.

### AI usage and cost per person, 22 Oct 2026

Khai: "track the usage of each person and calculate the cost based on the
model and query they have asked ... on the admin page next to the user name".
**One row per CALL** in `ai_usage` (migration 065), written where the call is
made: the engine records each round itself (it knows its purpose), and every
other call site goes through `metered()` (`src/lib/ai-usage.ts`) -- the
planner's passes, named by their forced tool, titles, and the scheduled jobs.
**Who** comes from a per-request scope opened by server middleware and filled
by `requireAuth`, so no function signature changed; a call with nobody signed
in (weekly recommendations, post classifier) is **System**, and people +
System is the whole Anthropic bill. Cost is list price in US dollars from
`src/lib/ai-pricing.ts`, kept with the TOKENS so it can be recalculated; an
unknown model is NULL, never zero, and counted. Recording never throws.
The People tab shows answers and cost under each name, a month picker
(Singapore months, from October 2026), the total and System; a name opens the
split by Query/Plan and model. **Back-filled** from saved answers since 13 Oct
(tool_trace) by the migration itself, only before live recording began, so
nothing counts twice; the planner's passes before 22 Oct were never recorded.

### The weekly brief is in every menu, 13 Oct 2026

Khai: "no one actually knows it's there." No menu linked to it -- the only way
in was a link inside a collapsed card on the dashboard. Every menu now has
**Weekly Recommends** (called "Weekly brief" until Khai renamed it the same day; the page is still `/briefing.html`) with a badge: how many items in the latest week this person
may see and has not opened since they were written (`/api/brief/unseen`,
`src/lib/brief-unseen.ts`). Opening the brief stamps `profiles.brief_seen_at`
(migration 063), so it clears on every device. The count goes through
`visibleRecommendations()` -- the SAME venue and role filter as the brief page,
moved into one function so the badge cannot count what the page withholds. A
failed count answers 0, never an error in the menu. Considered and not built
(Khai chose the menu alone): the dashboard card open by default, a once-a-week
pop-up, the headlines on the Query screen.

**Bigger targets on computers** (same day): menu links 40 px tall with a hover
background, buttons a 40 px floor, in `theme.css` under
`(hover: hover) and (pointer: fine)` so phones are untouched.

### Menu names, 13 Oct 2026

Khai: the chat is **Query** (asking is the point of it) and the planner is
**Plan** (Khai, same day, after "Plan your event" and then "Plan easier": "it just plan"). Labels only -- the pages are still `/chat.html` and
`/plan.html`, so links and bookmarks keep working.

**One menu, identical on every page** (Khai, same day: "the menu buttons keep
shuffling"). Each page had carried its own -- Query before Weekly brief on one,
Daily on two of six, 14 px here and 15 px there -- and the owner links, Logout
and the brief badge appeared only after sign-in, pushing a right-aligned menu
sideways. Now every page has the same `<nav class="site-nav">` (order:
Dashboard, Weekly Recommends, Query, Plan, Daily, Settings (a cog, renamed from
Admin on 13 Oct 2026), the light/dark switch, Logout), styled
only in `theme.css` with the header around it, and `pages.test.ts` fails if
any page's menu differs. Owner links and the badge are painted at first paint
from this browser's last visit (`localStorage` `sauron.nav`, a convenience),
then corrected by `setNavOwner()` / `setNavBrief()` once the page knows.
Measured: every link at the same pixel on all six pages, laptop and phone.
On a phone, Settings, the light/dark switch and Logout sit at the top right on
the logo's row, and the pages fill the row below (Khai, 13 Oct 2026) -- laid
out by CSS only (`display: contents` on the menu), so the markup stays the same
on every page.

## Later: parked features (recorded 11 Oct 2026)

Agreed as worth doing and deliberately not started. Each needs the decision or
prerequisite named before it is built. Move an item out of this list when it
is built or dropped.

- **WhatsApp sending.** Waiting on two things from Khai: Meta Business
  verification (check Business Settings -> Security Centre first; Meta already
  holds a verified entity for the Instagram connection, so it may be done) and
  a dedicated Singapore number not signed in to the WhatsApp app. Design: the
  morning report goes as an approved UTILITY template (fixed wording, one line
  per blank, optional chart image), because outside 24 hours of the person's
  last message only templates may be sent. A quick-reply button ("Ask Sauron")
  opens the 24-hour window when tapped; Sauron's own messages never do. Roughly
  US$0.016 a message in Singapore per a third-party table -- confirm on Meta's
  rate card. **Policy risk:** since 15 Jan 2026 Meta bars general-purpose AI
  assistants from the WhatsApp Business Platform. An internal tool for Dandy's
  own managers should be outside it; selling Sauron to other operators through
  WhatsApp (Phase 4) is closer to the line, so get Meta's answer in writing
  first -- the Google Business Profile lesson again.
- **Returning guests and guest profiles.** Khai: "later stage feature". The
  warehouse holds no guest names by design; profiles would be fetched LIVE from
  SevenRooms when somebody looks (`src/lib/sevenrooms-guest-probe.ts` exists
  and has never been run). Undecided: (A) counts on the chat channel and names
  only behind the web login, or (B) first names and visit counts on the chat.
  B puts personal data through Meta and changes the rule above.
- **Month to date against a monthly budget**, once a budget exists per venue.
  It answers "are we on track", which beats "are we up". Until then: the same
  dates last month, on the dashboard and in the daily report alike.
- **Tonight's forecast in the daily report.** The pickup model starts at one
  day out; same-day (lead 0) has never been backtested, so the report shows the
  book only. Add it only with its own track record, per the forecast rule.
- **Two-way chat on WhatsApp/Telegram**: questions answered with the same tools
  as the web chat, follow-ups kept per person, buttons that feed a
  recommendation's status and rating. Same three-axis security as the web.
- **Voice notes.** The bots receive them; Claude cannot hear audio, so it needs
  a speech-to-text service first.
- **Group chats per venue** (manager plus head chef). Needs a who-sees-what
  decision; start one-to-one.
- **Zeemart.** The only source of stock counts. With it, Flash COGS coverage
  can separate missing bills from stock change, and weekly food cost becomes
  true food cost. Khai was offered this as the next build alongside WhatsApp.
- **Writing Revel's figure back to the Monday board automatically.** Possible
  through the Monday API, not recommended: it overwrites what a person typed on
  another team's board and hides the cause. Revisit if Firangi's $30-50 gaps
  keep recurring (5 and 6 Oct 2026: Revel confirmed by re-export, board short).
- **`docs/BUILD_LOG.md`, "What must exist before customer #2", item 1** still
  says there is no test suite. There are 1,609 tests. Stale, like 6.1.

## Open decisions (confirm with Khai, don't assume)

StaffAny API grant method · Revel report frequency · Revel venue-key mapping (Khai to gather one filename per venue) · user scale (managers only vs all staff) · exact StaffAny fields to ingest · Telegram allowlist owner · Supabase hosted vs self-hosted.

### Role model: access level and function are two different things

**Roles mapped by Khai on 6 Oct 2026 -- see "Decided 6 Oct 2026" below. No
schema change was needed; revisit only if a function needs rights that no
existing role has.**

`user_venue_roles.role` is currently `owner | finance | manager | staff`, and it
answers exactly one question: *what are you allowed to see*. Owners see every
venue, everyone else sees their own. Beyond that every user gets an identical
experience — one system prompt, one tool list.

The business has functions that this cannot express: kitchen, exec chef, ops,
events, marketing. **Function is orthogonal to seniority.** The clearest proof
is marketing, which needs sales for *all* venues but has no business in the P&L
or in payroll. That is not a rung on the owner→staff ladder, and adding
`marketing` to the enum would grant either too much or too little.

So there are three independent axes, which line up with the WHO/WHAT/WHERE
model already described above:

- **Scope** (WHO) — which venues: one · some · all
- **Function** (WHAT) — which data domains, and which questions matter
- **Channel** (WHERE) — web vs Telegram (already decided)

Function is also the better carrier for the sensitivity wall than seniority is.
An exec chef needs product mix, COGS and item performance and has no need of the
P&L; a manager is not *less trusted* than finance, they simply need different
things.

**The trap to avoid when this is built.** Implementing function as "which tools
we offer the model" is right for *relevance* and useless for *permission*.
Withholding a tool from the list is a hint, not a control — the model can name a
tool from conversation history, and the deferred read-only SQL tool would ignore
it entirely. It must be both: the tool list for relevance, and a server-side
domain check next to `enforceVenueScope()` for permission. This is BUILD_LOG 4.1
repeating itself if it is got wrong.

**The WHAT dimension is now enforced, built 26 Aug 2026.** `src/ai/data-domains.ts`
sits beside `venue-scope.ts` and answers what KIND of data a role may read, where
that one answers whose venue. `enforceDomainScope()` runs in `handleToolCall`
before anything else, so it is a control rather than a hint — the trap named
below, that withholding a tool from the model's list is defeated by the model
naming it from history or by the deferred SQL tool ignoring the list.

**The wall is around PAYROLL, not around finance.** A manager may read the P&L:
someone who cannot see cost of sales cannot run a kitchen, and the security
model guards payroll specifically. So `query_profit_and_loss` stays available
and its payroll LINES lose their amount, keeping `pct_of_income` — which is
exactly what "managers see labour %, never individual pay" says. The detector is
`isPayrollAccount()`, the same one that keeps personal pay out of the warehouse
at ingest.

**An unmapped tool defaults to `operations`, the least guarded domain.** A new
tool that quietly gained payroll access by being forgotten is the worst failure
available; one that is over-restricted merely does not work and somebody says
so.

**The recommendation engine is filtered on its OUTPUT, not its input**, for the
same reason as `namesOtherVenues()`: it runs as the system and must see the P&L
to say anything about margin. `sensitivityOf()` tags each recommendation and
`/api/recommendations` withholds what the reader's role may not see, counting
what it withheld. `mentionsPayrollAmounts()` looks for a payroll word within a
SENTENCE of a currency amount — so "labour is 44.8% of income" passes and
"staff costs $63,118" does not, which is the line the rule actually draws.

**Decided 6 Oct 2026: a restaurant manager cannot see another venue's figures.**
The tools already scope every read to the caller's own venues, and the briefing
withholds any recommendation naming another venue (`namesOtherVenues()`).
**No ranking among the venues either** (Khai, 6 Oct 2026: "no ranking
required"): the brief forbids it and `ranksAmongVenues()` withholds any that
slips through -- "third of three", "lowest in the group". The briefing **may
compare against the group average** -- confirmed by Khai on 7 Oct 2026, knowing
that with three venues a group average and your own figure together reveal the
other two combined.

**Average check is net sales ÷ bills everywhere** (7 Oct 2026): dashboard,
chat, charts and the revenue breakdown. The chat used net-to-account-for (with
GST and tips), and Revel's own stored figure, so it quoted a different number
from the dashboard for the same week. The meal-period figure is the one
exception -- Revel's hourly report has no service charge by meal -- and the tool
labels it as a different measure.

**`Staff costs - Tips` is NOT treated as payroll** (Khai, 11 Oct 2026: managers
can see tips). It is pooled money paid out to staff rather than any person's
pay, so its amount shows in the P&L like any operating expense. Wages, CPF, SDL
and FWL remain payroll: managers see their % of income only.

**Function, decided the same day, needs no schema change:**
- **Head chef**: the same rights as a manager, at their own venue -- a
  `manager` grant on that venue.
- **Marketing**: manager rights at ALL venues -- a `manager` grant on each.
  The venue scope already gives a multi-venue grant exactly those venues.


## Working style — hard rules

- **Do not overcomplicate.** Try the simplest, most direct fix first. Exhaust the obvious before reaching for workarounds, CLI installs, or multi-step procedures.
- **When troubleshooting:** diagnose the root cause, propose the shortest path to fix it, then act. Do not send the user on a wild goose chase.
- **Khai is on Windows PC.** Keep platform-specific instructions Windows-friendly.

## Reference

Two companion documents exist (HTML): the visual **blueprint** (architecture, diagrams, security, roadmap) and the **Phase 0 checklist**. Ask Khai for them if useful.

**`docs/BUILD_LOG.md`** — defects hit during this build, their root causes, and whether each one will recur at every new customer. Read it before adding an ingestion path, a query tool, or anything that reads a paginated source; several of the bugs recorded there lost data silently and returned a confident wrong answer. Add to it when something breaks and the cause was not obvious.
