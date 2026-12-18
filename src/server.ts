import 'dotenv/config';
import { selectAll, readAllPages } from './lib/paged.js';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { buildDashboard, invalidateAfterSalesIngest, type DashboardTimings } from './lib/dashboard.js';
import { HourlyCache } from './lib/hourly-cache.js';

const venuesCache = new HourlyCache<Array<{ id: string; name: string; slug: string }>>();
const recommendationsCache = new HourlyCache<any[]>();
import { SUGGEST_MODEL, suggestPrompt, cleanSuggestion, type SuggestPage } from './ai/suggest.js';
import { saveUpload, listFiles, deleteFile, documentsFor, attachFiles, purgeExpiredFiles } from './lib/file-store.js';
import { isPeriodKind, customRangeError, type PeriodKind, type CustomRange, type CustomCompare } from './lib/dashboard-window.js';
import { buildDailyReport } from './lib/daily-report-read.js';
import { cors } from 'hono/cors';
import { compress } from 'hono/compress';
import { streamSSE } from 'hono/streaming';
import { injectConfig } from './lib/inject-config.js';
import { parseFilename, parseProductMix, parseOperationsReport, parseHourlySalesXlsx, parseHourlySalesCsv, reconcile, paymentsReconcile, classSplitReconciles } from './parsers/revel/index.js';
import { resolveVenueId, resolveVenueSlug, ingestProductMix, ingestOperations, ingestHourlySales, getClosedWeekdays } from './ingest/revel.js';
import { closedDatesFor } from './lib/venue-closures-read.js';
import { classifyIngestFailure, isEmptyReportError } from './ingest/closures.js';
import { warnSchema } from './lib/schema-check.js';
import { humanApiError } from './lib/api-fatal.js';
import { summarisePostLockChange, applyPostLockChange } from './ingest/monday.js';
import { boardMatchesRevel, boardFoodBev } from './lib/revel-drift.js';
import { newState, verifyState, buildAuthorizeUrl, exchangeCode, fetchTenants, storeConnection, XERO_SCOPES } from './ingest/xero.js';
import { ingestProfitAndLoss } from './ingest/xero-pl.js';
import { discoverAccounts, ingestMetaInsights, probeMetrics, fetchInsights, redactTokens, calibrateDayAlignment, askMetaForValidMetrics } from './ingest/meta.js';
import { loadKey } from './lib/crypto.js';
import { logIngestion, checkDataGaps } from './ingest/log.js';
import { countUnresolved } from './ingest/resolved.js';
import { askSauron, QUERY_HISTORY_MAX } from './ai/engine.js';
import { relightCharts } from './ai/chart-svg.js';
import { unseenCount } from './lib/brief-unseen.js';
import { canonicalRedirect } from './lib/canonical-host.js';
import { noteVenueAllowed, knowledgeHealth } from './ai/knowledge.js';
import { effectiveRole, mayRead, sensitivityOf, describeAllRoles } from './ai/data-domains.js';
import { queryTools } from './ai/tools.js';
import {
  createConversation, appendTurn, listConversations, readConversation,
  renameConversation, deleteConversation, titleConversation,
  isConversationKind, type ConversationKind, getPlanProgress, savePlanProgress, setPinned, inTurnOrder,
} from './ai/conversations.js';
import { cleanReportInput, reportMarkdown, MIN_DESCRIPTION, REPORT_STATUSES, type StoredReport, type TranscriptEntry } from './lib/issue-reports.js';
import { EVENT_AGENT_PROMPT, eventDraftTool, eventPnlTool } from './ai/event-agent.js';
import { progressTool, summariseProgress, planTranscript, decisionGuide, boardNote, cleanPrevious, withPrevious, parseStored, applyManual, toggleManual } from './ai/plan-progress.js';
import { buildEventPnlWorkbook, computePnl } from './lib/event-pnl.js';
import { briefDocx, briefMondayHtml } from './lib/brief-doc.js';
import { kvBriefTool, cleanKvBrief, kvBriefMarkdown } from './lib/kv-brief.js';
import { buildDashboardWorkbook } from './lib/dashboard-export.js';
import { buildAnswerWorkbook, exportFileName, invalidExport } from './lib/answer-export.js';
import { venueRates } from './lib/event-rates.js';
import { cleanEventNumbers, cleanDraft, taskDue, offsetFromStart, cleanTaskEdit, type TaskEdit } from './lib/event-fields.js';
import { draftStage } from './lib/draft-stages.js';
import { groupTitle, buildItems, EXTRA_PARENTS, titleTool, titlePrompt, TITLE_SYSTEM, readTitles, readWorkstreams, workstreamOf, workstreams, briefItems, sanitiseItems, sanitiseUpdates, planChanges, alreadyPosted, attachTargets, kvTarget, pnlUpdateHtml, type PlannerTask } from './lib/monday-plan.js';
import { listPlanningBoards, readBoardForPlan, readPeople, readInactiveNames, createGroupWithItems, updateItems, itemUpdateTexts, postUpdateWithFile } from './lib/monday-client.js';
import { modelFor, isModelFeatureError } from './ai/model-policy.js';
import { prettyVenue } from './ai/progress.js';
import type { ProgressEvent } from './ai/progress.js';
import Anthropic from '@anthropic-ai/sdk';
import { metered, withUsageScope, setCaller, setFeature } from './lib/ai-usage.js';
import { monthWindow, summariseUsage, type SummaryRow } from './lib/ai-usage-summary.js';

/**
 * A direct client for the ONE call that is not a conversation: the forced tool
 * that turns a settled plan into a draft. Everything else goes through the
 * engine, which owns the tool loop, the retries and the caching.
 */
// Metered: every call through this client is the planner's, and is costed to
// whoever is signed in (src/lib/ai-usage.ts).
const anthropic = metered(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }), 'plan_other');
// The suggested next message (23 Nov 2026), costed as its own purpose.
const suggester = metered(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }), 'suggest');
import { socialFreshness } from './lib/social-freshness.js';
import { rlsAudit } from './lib/rls-audit.js';
import { probeStaffAny } from './lib/staffany-probe.js';
import { fetchSections } from './lib/staffany-client.js';
import { validateSession, noteActivity, listUsers, inviteUser, renameUser, assignRole, removeRole, deleteUser, resetUserPassword, acceptTerms, supabaseAdmin } from './auth/session.js';
import { TERMS_VERSION, TERMS_TITLE, TERMS_BODY } from './auth/terms.js';
import type { ChatMessage } from './ai/engine.js';
import type { SessionUser } from './auth/session.js';
import type { ProductMixRow, OperationsData, HourlySalesData } from './parsers/revel/types.js';

const app = new Hono();

/**
 * Compress every response, and register it FIRST so it wraps everything
 * including the static files.
 *
 * WHY. Nothing here was compressed at all -- admin.html went down the wire at
 * 87,178 bytes where gzip makes it 23,731, and index.html at 40,801 against
 * 12,874. That is 73% and 69% of the two pages people actually wait for,
 * given away for one line, and on a phone on mobile data it is the single
 * largest win available.
 *
 * MIDDLEWARE ORDER IS THE WHOLE POINT. Compression has to see the body on the
 * way back out, so it must be the OUTERMOST layer -- registered before the
 * handler that produces the body, so its `await next()` returns with the
 * finished response. Put it after serveStatic and it compresses nothing,
 * silently, while looking exactly as installed as it does here.
 *
 * THE /ask/stream EVENT STREAM IS SAFE HERE, and it was checked rather than
 * assumed, because the hazard is real: a gzip stream buffers until it has
 * enough bytes to be worth emitting, and an SSE progress frame is about eighty
 * of them. Compressed naively, those frames would sit in the compressor and
 * arrive together at the END of the answer -- the one moment they are
 * worthless, and a failure with nothing in any log to explain it.
 *
 * Hono already prevents that. `text/event-stream` is excluded from
 * COMPRESSIBLE_CONTENT_TYPE_REGEX by an explicit negative lookahead, so
 * compress() passes the stream through untouched. Measured end to end: with
 * `Accept-Encoding: gzip`, frames arrive at 0.00s, 0.40s, 0.80s, 1.20s, 1.60s
 * -- identical to an uncompressed route, in five separate chunks.
 *
 * So there is NO path exclusion here on purpose; one was written and removed
 * once this was measured, because a redundant guard that looks load-bearing is
 * its own kind of lie. `server.compress.test.ts` pins the behaviour, so a
 * future `contentTypeFilter` option cannot quietly take the protection away.
 */
/**
 * Each request gets its own usage scope, so every AI call it makes is costed
 * to whoever signed in (requireAuth fills it in). First, so it wraps the rest.
 */
app.use('*', (c, next) => withUsageScope(() => next()));

app.use('*', compress());

/**
 * The old Railway address moves to sauron.staydandy.com once that is switched
 * on (src/lib/canonical-host.ts). 301, so browsers and phones remember it.
 * GET and HEAD only: a POST (n8n's nightly Revel upload) is served in place.
 */
app.use('*', async (c, next) => {
  const to = canonicalRedirect(c.req.url, process.env, c.req.method);
  if (to) return c.redirect(to, 301);
  await next();
});

/**
 * How long a slow request actually took, and which one it was.
 *
 * WHY. "The admin page loads slowly" took an afternoon to diagnose from the
 * code alone, and the answer — validateSession making four serial round trips
 * on each of twelve requests — was invisible from both ends: the browser sees
 * twelve slow requests, and the server said nothing at all. One line per slow
 * request turns the next report into a lookup.
 *
 * ONLY WHAT IS SLOW. A line per request would bury the ingest logs that
 * actually matter, so the threshold is 400ms: fast enough that a genuinely
 * sluggish endpoint always appears, slow enough that a healthy page load is
 * silent. A page that is slow because of TWELVE requests at 300ms each would
 * not trip it — which is why the count matters as much as the duration, and is
 * why the fix was a cache rather than a faster query.
 */
const SLOW_REQUEST_MS = 400;

app.use('*', async (c, next) => {
  const started = Date.now();
  await next();
  const ms = Date.now() - started;
  if (ms >= SLOW_REQUEST_MS) {
    console.warn(`[slow] ${c.req.method} ${c.req.path} — ${ms}ms (status ${c.res.status})`);
  }
});

app.use('/ask', cors());
app.use('/ask/stream', cors());
app.use('/api/*', cors());
app.use('/admin/api/*', cors());

// --- Public config endpoint (anon key + URL for frontend auth) ---

app.get('/api/config', (c) => {
  return c.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
  });
});

// --- Ingest auth (API key) ---

const API_KEY = process.env.INGEST_API_KEY;

app.use('/ingest/*', async (c, next) => {
  if (!API_KEY) return next();
  const auth = c.req.header('Authorization');
  if (auth !== `Bearer ${API_KEY}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
});

/**
 * A Revel file that landed must show on the very next dashboard load. The
 * dashboard caches its "last day with sales" lookup, which costs a full round
 * trip and changes once a day; this resets it after any successful ingest, the
 * n8n delivery and the admin page's manual upload alike -- both arrive here.
 * Registered after the key check, so a refused request never reaches it.
 */
app.use('/ingest/*', async (c, next) => {
  await next();
  if (c.res.status < 300) invalidateAfterSalesIngest();
});

// --- User auth middleware (session token) ---

async function requireAuth(c: any): Promise<SessionUser | null> {
  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  const user = await validateSession(token);
  // When they last USED Sauron, for "last seen" on the admin page.
  if (user) noteActivity(user.id);
  // Whose AI calls these are, for the usage and cost on the admin page.
  if (user) setCaller(user.id);
  return user;
}

async function requireOwner(c: any): Promise<SessionUser | null> {
  const user = await requireAuth(c);
  if (!user || !user.isOwner) return null;
  return user;
}

// --- Health ---

app.get('/health', (c) => c.json({ status: 'ok', service: 'eyeofsauron' }));

// Which build is actually live. A deploy pointing at a stale branch is
// otherwise invisible from the outside -- the app answers normally, just with
// old tools. `tools` lists the AI tool names in this build, so a missing tool
// is diagnosable without reading deploy logs.
app.get('/version', async (c) => {
  const { queryTools } = await import('./ai/tools.js');
  return c.json({
    service: 'eyeofsauron',
    commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? 'unknown',
    branch: process.env.RAILWAY_GIT_BRANCH ?? 'unknown',
    /**
     * WHERE THIS COPY IS RUNNING. The database is in Tokyo (ap-northeast-1,
     * confirmed 5 Oct 2026), so every query pays the distance from here to
     * there -- and the workspace's "preferred region" setting only governs NEW
     * services, so it cannot answer this. Railway sets the variable per replica.
     */
    region: process.env.RAILWAY_REPLICA_REGION ?? 'unknown',
    deployed_at: process.env.RAILWAY_DEPLOYMENT_ID ? undefined : 'local',
    tools: queryTools.map(t => t.name),
  });
});

// --- Auth info ---

app.get('/api/me', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated' }, 401);
  return c.json({
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    venues: user.venues,
    isOwner: user.isOwner,
    // Drives the blocking screen. The browser reads this to decide whether to
    // show the terms; the server refuses regardless, so a page that ignored it
    // would get a 403 rather than an answer.
    acceptedTerms: user.acceptedTerms,
    termsVersion: TERMS_VERSION,
  });
});

// --- Ingest (unchanged) ---

/**
 * Decide what an ingestion failure should be logged as.
 *
 * An empty report from a venue that is shut that weekday is a closure, not an
 * error -- otherwise Firangi's Sundays turn the watchdog permanently red and
 * nobody reads it any more. Anything that cannot be resolved falls back to the
 * caller's original status, so a failure is never quietly downgraded.
 */
async function ingestFailureStatus<T extends string>(
  filename: string,
  message: string,
  fallback: T,
): Promise<T | 'closed'> {
  if (!isEmptyReportError(message)) return fallback;
  try {
    const meta = parseFilename(filename);
    const venueId = await resolveVenueId(meta.venueKey);
    const [closed, oneOff] = await Promise.all([
      getClosedWeekdays(venueId),
      closedDatesFor(venueId, meta.businessDate, meta.businessDate),
    ]);
    return classifyIngestFailure(message, closed, meta.businessDate, fallback, oneOff);
  } catch {
    return fallback;
  }
}

app.post('/ingest/revel', async (c) => {
  const body = await c.req.parseBody({ all: true });

  let uploads = body['files'];
  if (!uploads) return c.json({ error: 'No files provided. Send as multipart field "files".' }, 400);
  if (!Array.isArray(uploads)) uploads = [uploads];

  const files = uploads.filter((f): f is File => f instanceof File);
  if (files.length === 0) return c.json({ error: 'No valid files found in upload.' }, 400);

  const results: Array<{ filename: string; status: string; detail?: string }> = [];

  const parsed: Array<{
    filename: string;
    venueKey: string;
    businessDate: string;
    productMix?: ProductMixRow[];
    operations?: OperationsData;
    hourlySales?: HourlySalesData;
  }> = [];

  for (const file of files) {
    /**
     * Declared OUTSIDE the try so the failure path can use it.
     *
     * A parse error used to be logged with no venue, no business date, and
     * report_type hardcoded to 'product_mix' — so an Operations report that
     * failed to parse was recorded as a product-mix failure for an unknown
     * venue on an unknown day. Two things went wrong with that: the admin
     * console could not tell anybody WHICH day needed re-sending, and the
     * resolved-check could never match a later success against it, so the
     * failure sat on the page as outstanding for ever even after the file was
     * re-sent and loaded.
     *
     * The filename carries both, and parsing the filename is a different step
     * from parsing the contents — it is the CONTENTS that failed.
     */
    let meta: ReturnType<typeof parseFilename> | null = null;
    try {
      meta = parseFilename(file.name);

      if (meta.reportType === 'product_mix') {
        const content = await file.text();
        parsed.push({ filename: file.name, venueKey: meta.venueKey, businessDate: meta.businessDate, productMix: parseProductMix(content) });
      } else if (meta.reportType === 'hourly_sales') {
        const ext = file.name.split('.').pop()?.toLowerCase();
        let hourlySales: HourlySalesData;
        if (ext === 'xlsx') {
          const buf = Buffer.from(await file.arrayBuffer());
          hourlySales = parseHourlySalesXlsx(buf);
        } else {
          hourlySales = parseHourlySalesCsv(await file.text());
        }
        parsed.push({ filename: file.name, venueKey: meta.venueKey, businessDate: meta.businessDate, hourlySales });
      } else {
        const content = await file.text();
        parsed.push({ filename: file.name, venueKey: meta.venueKey, businessDate: meta.businessDate, operations: parseOperationsReport(content) });
      }
    } catch (e: any) {
      const status = await ingestFailureStatus(file.name, e.message, 'parse_error');
      results.push({ filename: file.name, status, detail: e.message });

      /**
       * Everything the filename told us, even though the contents failed.
       *
       * venue_key rather than venue_id: resolving the key needs a database
       * lookup that can itself fail, and this is already the failure path. The
       * date and the report type are what let somebody see which day to
       * re-send, and what lets a later successful load of that same day mark
       * this resolved instead of leaving it outstanding for ever.
       */
      await logIngestion({
        filename: file.name,
        venue_key: meta?.venueKey,
        business_date: meta?.businessDate,
        report_type: meta?.reportType ?? 'product_mix',
        status,
        error_message: e.message,
      });
    }
  }

  const groups = new Map<string, { pm?: typeof parsed[0]; ops?: typeof parsed[0] }>();
  for (const p of parsed) {
    const key = `${p.venueKey}|${p.businessDate}`;
    const group = groups.get(key) ?? {};
    if (p.productMix) group.pm = p;
    if (p.operations) group.ops = p;
    groups.set(key, group);
  }

  for (const [key, { pm, ops }] of groups) {
    const [venueKey, businessDate] = key.split('|');

    let venueId: string;
    try {
      venueId = await resolveVenueId(venueKey);
    } catch (e: any) {
      if (pm) {
        results.push({ filename: pm.filename, status: 'error', detail: e.message });
        await logIngestion({ venue_key: venueKey, business_date: businessDate, filename: pm.filename, report_type: 'product_mix', status: 'unknown_venue', error_message: e.message });
      }
      if (ops) {
        results.push({ filename: ops.filename, status: 'error', detail: e.message });
        await logIngestion({ venue_key: venueKey, business_date: businessDate, filename: ops.filename, report_type: 'operations', status: 'unknown_venue', error_message: e.message });
      }
      continue;
    }

    if (pm?.productMix && ops?.operations) {
      const recon = reconcile(pm.productMix, ops.operations);
      if (!recon.passed) {
        const detail = `diff $${recon.difference.toFixed(2)}`;
        results.push({ filename: pm.filename, status: 'reconciliation_failed', detail });
        results.push({ filename: ops.filename, status: 'reconciliation_failed', detail });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: pm.filename, report_type: 'product_mix', status: 'reconciliation_failed', error_message: detail });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: ops.filename, report_type: 'operations', status: 'reconciliation_failed', error_message: detail });
        continue;
      }
    }

    if (pm?.productMix) {
      try {
        const count = await ingestProductMix(venueId, businessDate, pm.productMix);
        results.push({ filename: pm.filename, status: 'ingested', detail: `${count} rows` });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: pm.filename, report_type: 'product_mix', status: 'success', row_count: count });
      } catch (e: any) {
        const status = classifyIngestFailure(e.message, await getClosedWeekdays(venueId), businessDate, 'ingestion_error', await closedDatesFor(venueId, businessDate, businessDate));
        results.push({ filename: pm.filename, status: status === 'closed' ? 'closed' : 'error', detail: e.message });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: pm.filename, report_type: 'product_mix', status, error_message: e.message });
      }
    }

    if (ops?.operations) {
      try {
        const opsRows = await ingestOperations(venueId, businessDate, ops.operations);

        /**
         * Do the payment METHODS add up to the report's own Grand Total?
         *
         * WARNING, NOT A BLOCK, and the distinction is the whole design. A
         * mismatch here means our hardcoded method/card-brand list does not
         * recognise something — the way `NETS` was read as a sub-type of House
         * Account — and not that the figures are wrong. The payment rows are
         * stored verbatim either way, so refusing the day would throw away real
         * sales over a classification question. Losing the day is the larger
         * harm.
         *
         * It is REPORTED rather than only logged, because a check nobody can
         * see is indistinguishable from one that stopped working — the same
         * argument as the payroll exclusion counts on every Xero run.
         */
        let detail = `${opsRows} sales-by-class rows`;
        const pay = paymentsReconcile(ops.operations.payments);
        if (pay && !pay.passed) {
          const warning =
            `payment methods sum to $${pay.methodsTotal.toFixed(2)} against a stated ` +
            `Grand Total of $${pay.grandTotal.toFixed(2)} — a payment type is probably ` +
            `being read as a card brand, or the other way round`;
          detail += ` — WARNING: ${warning}`;
          console.warn(`[revel] ${ops.filename}: ${warning}`);
        }

        // Same standing as the payments check: a warning on the upload, never a
        // refusal. A class the split does not cover means every food and drink
        // figure for the day is short by it, which is worth knowing loudly.
        const split = classSplitReconciles(ops.operations);
        if (split && !split.passed) {
          const warning = split.otherClasses.length > 0
            ? `sales in class(es) ${split.otherClasses.join(', ')} are neither food nor drink, so food & beverage ` +
              `($${split.foodAndBeverage.toFixed(2)}) is below gross product sales ($${split.grossProductSales.toFixed(2)})`
            : `sales classes sum to $${split.classesTotal.toFixed(2)}, the class Total row says ` +
              `$${split.totalRow.toFixed(2)} and gross product sales $${split.grossProductSales.toFixed(2)}`;
          detail += ` — WARNING: ${warning}`;
          console.warn(`[revel] ${ops.filename}: ${warning}`);
        }

        results.push({ filename: ops.filename, status: 'ingested', detail });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: ops.filename, report_type: 'operations', status: 'success', row_count: opsRows });
      } catch (e: any) {
        const status = classifyIngestFailure(e.message, await getClosedWeekdays(venueId), businessDate, 'ingestion_error', await closedDatesFor(venueId, businessDate, businessDate));
        results.push({ filename: ops.filename, status: status === 'closed' ? 'closed' : 'error', detail: e.message });
        await logIngestion({ venue_id: venueId, venue_key: venueKey, business_date: businessDate, filename: ops.filename, report_type: 'operations', status, error_message: e.message });
      }
    }
  }

  const hourlyFiles = parsed.filter(p => p.hourlySales);
  for (const hf of hourlyFiles) {
    let venueId: string;
    try {
      venueId = await resolveVenueId(hf.venueKey);
    } catch (e: any) {
      results.push({ filename: hf.filename, status: 'error', detail: e.message });
      await logIngestion({ venue_key: hf.venueKey, business_date: hf.businessDate, filename: hf.filename, report_type: 'hourly_sales', status: 'unknown_venue', error_message: e.message });
      continue;
    }

    try {
      const venueSlug = await resolveVenueSlug(venueId);
      const count = await ingestHourlySales(venueId, venueSlug, hf.businessDate, hf.hourlySales!);
      results.push({ filename: hf.filename, status: 'ingested', detail: `${count} hours` });
      await logIngestion({ venue_id: venueId, venue_key: hf.venueKey, business_date: hf.businessDate, filename: hf.filename, report_type: 'hourly_sales', status: 'success', row_count: count });
    } catch (e: any) {
      results.push({ filename: hf.filename, status: 'error', detail: e.message });
      await logIngestion({ venue_id: venueId, venue_key: hf.venueKey, business_date: hf.businessDate, filename: hf.filename, report_type: 'hourly_sales', status: 'ingestion_error', error_message: e.message });
    }
  }

  const hasErrors = results.some(r => r.status !== 'ingested');
  return c.json({ results }, hasErrors ? 207 : 200);
});


/**
 * The last ten exchanges of a Query conversation, whatever the page sent. A
 * reopened chat used to send every saved message on its next question.
 * Plan is not trimmed: the planner argues toward a brief and needs all of it.
 */
function queryHistory(history: ChatMessage[] | undefined): ChatMessage[] {
  return Array.isArray(history) ? history.slice(-QUERY_HISTORY_MAX) : [];
}

// --- Chat history (each person's own, and nobody else's) ---------------------

/**
 * The reader's CURRENT scope, for re-checking stored answers.
 *
 * Built fresh on every read, which is the whole point: a conversation saved
 * when somebody was finance at Fat Prince is re-tested against who they are
 * today. An owner passes null venues, meaning unrestricted — the same shape the
 * tool layer uses.
 */
function readerScope(user: SessionUser) {
  return {
    role: effectiveRole(user),
    venues: user.isOwner ? null : user.venues.map(v => v.slug),
  };
}

app.get('/api/conversations', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  // ?kind=plan for the planner's list; chats when absent. Validated, not
  // defaulted, so a typo cannot show one page the other page's threads.
  const kind = c.req.query('kind') ?? 'chat';
  if (!isConversationKind(kind)) return c.json({ error: `Unknown kind "${kind}".` }, 400);
  return c.json({ conversations: await listConversations(user.id, kind) });
});

app.get('/api/conversations/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const convo = await readConversation(user.id, c.req.param('id'), readerScope(user));
  /**
   * 404 for somebody else's thread, not 403.
   *
   * "Exists but is not yours" and "does not exist" must be indistinguishable
   * from outside, or the id space becomes something a stranger can probe.
   */
  if (!convo) return c.json({ error: 'Conversation not found' }, 404);
  return c.json(convo);
});

app.patch('/api/conversations/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const body = await c.req.json<{ title?: string; pinned?: boolean }>();
  // Pin or unpin to the top of the sidebar (migration 058).
  if (typeof body.pinned === 'boolean') {
    const r = await setPinned(user.id, c.req.param('id'), body.pinned);
    if (!r.ok) return c.json({ error: r.error }, 400);
    if (body.title === undefined) return c.json({ ok: true });
  }
  const ok = await renameConversation(user.id, c.req.param('id'), body.title ?? '');
  if (!ok) return c.json({ error: 'Could not rename that conversation' }, 400);
  return c.json({ ok: true });
});

app.delete('/api/conversations/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const ok = await deleteConversation(user.id, c.req.param('id'));
  if (!ok) return c.json({ error: 'Could not delete that conversation' }, 400);
  return c.json({ ok: true });
});

/**
 * Save one exchange, and never let saving break answering.
 *
 * Called after the reply has already been produced. Every failure inside is
 * logged and swallowed: the person asked a question and got an answer, and
 * losing the transcript is a far smaller harm than losing the reply. Before
 * migration 050 is run these tables do not exist at all, so this must be
 * survivable by construction.
 */
/** An answer as the browser gets it: the tool trace stays on the server. */
function forClient<T extends { trace?: unknown; run?: unknown }>(result: T): Omit<T, 'trace' | 'run'> {
  const { trace: _trace, run: _run, ...rest } = result;
  return rest;
}

async function saveTurn(
  user: SessionUser,
  conversationId: string | null | undefined,
  question: string,
  result: { answer?: string; toolCalls?: any[]; charts?: any; trace?: any[]; run?: any },
  kind: ConversationKind = 'chat',
): Promise<string | null> {
  try {
    const isNew = !conversationId;
    const id = conversationId || await createConversation(user.id, question, kind);
    if (!id) return null;
    await appendTurn(id, question, result.answer ?? '', result.toolCalls ?? [], result.charts ?? null, result.trace ?? [], result.run ?? null);

    /**
     * NOT AWAITED. The row already has a usable title — the first sixty
     * characters of the question — and a better one is worth a second of a
     * cheap model's time but not a second of the person's. This runs after the
     * response has gone, and its failure mode is that the fallback stands.
     *
     * Only on a new thread: re-titling on every message would rename a
     * conversation out from under somebody as it went on, and would undo a
     * rename they had done by hand.
     */
    if (isNew) {
      void titleConversation(id, question).catch(() => { /* logged inside */ });
    }
    return id;
  } catch (e: any) {
    console.error(`[conversations] could not save a turn: ${e?.message ?? e}`);
    return null;
  }
}

// --- Uploaded documents (069, Khai, 13 Nov 2026) ---

/**
 * Upload a document to Query or Plan. Read at once; only its TEXT is kept,
 * with the conversation, for 30 days. `conversation_id` when the conversation
 * already exists; otherwise the page sends the returned id with its next
 * question and the server attaches it once that conversation is saved.
 */
app.post('/api/files', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const body = await c.req.parseBody().catch(() => null);
  const f = body?.['file'];
  if (!(f instanceof File)) return c.json({ error: 'No file came through. Please choose it again.' }, 400);
  const cid = typeof body?.['conversation_id'] === 'string' && body['conversation_id'] ? String(body['conversation_id']) : null;
  const r = await saveUpload(user.id, { name: f.name, bytes: Buffer.from(await f.arrayBuffer()) }, cid);
  if (!r.ok) return c.json({ error: r.error }, (r.status ?? 400) as 400 | 404);
  return c.json({ file: r.file });
});

app.get('/api/conversations/:id/files', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  return c.json({ files: await listFiles(user.id, c.req.param('id')) });
});

app.delete('/api/files/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const ok = await deleteFile(user.id, c.req.param('id'));
  return ok ? c.json({ ok: true }) : c.json({ error: 'Could not remove that file.' }, 400);
});

/**
 * The suggested next message after an answer (Khai, 23 Nov 2026). Called by
 * the page once the answer is on screen, so it never slows the answer. Never
 * fails the page: anything that goes wrong is no suggestion.
 */
app.post('/api/suggest', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const body = await c.req.json().catch(() => null) as { page?: string; question?: string; answer?: string } | null;
  const page: SuggestPage = body?.page === 'plan' ? 'plan' : 'chat';
  // Costed to the page it helps (ai_usage.feature allows query/plan/system);
  // the purpose 'suggest' still tells it apart there.
  setFeature(page === 'plan' ? 'plan' : 'query');
  const question = typeof body?.question === 'string' ? body.question : '';
  const answer = typeof body?.answer === 'string' ? body.answer : '';
  if (!answer.trim()) return c.json({ suggestion: null });
  const p = suggestPrompt(page, question, answer);
  try {
    const r = await suggester.messages.create({
      model: SUGGEST_MODEL,
      max_tokens: 400,
      // A one-line suggestion needs no deliberation; low effort, no thinking.
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      system: p.system,
      messages: [{ role: 'user', content: p.user }],
    } as any);
    const text = (r.content as any[]).filter(b => b.type === 'text').map(b => b.text).join('');
    return c.json({ suggestion: cleanSuggestion(text) });
  } catch (e: any) {
    console.warn(`[suggest] no suggestion for ${user.email ?? user.id}: ${String(e?.message ?? e).slice(0, 200)}`);
    return c.json({ suggestion: null });
  }
});

// --- AI query endpoint (auth required) ---

/**
 * The same question as /ask, answered over an event stream.
 *
 * WHY IT EXISTS. A question that runs a twelve-round tool loop takes well over
 * a minute, and until now the only thing on screen was three bouncing dots.
 * Worse than dull: the error handler on /ask already records that "a six-minute
 * answer and a crash look identical from the front end and are nothing alike".
 * This makes them different, and it does it with the engine's own account of
 * what it is doing rather than a guess.
 *
 * ADDITIVE, NOT A REPLACEMENT, and /ask below is untouched. A browser that
 * cannot hold a stream -- or an intermediary that buffers one, which is a real
 * thing and invisible when it happens -- falls back to /ask and gets exactly
 * today's behaviour. Converting /ask in place would have made a proxy's
 * buffering into a broken product instead of a missing nicety.
 *
 * THE STREAM CARRIES THE ANSWER TOO, in a final `done` event, so there is no
 * second request and no window where the work is finished but the reply has not
 * arrived. An `error` event carries the same sentence /ask would have returned.
 */
/**
 * Query answers on Sonnet unless the person picks Opus (Khai, 22 Oct 2026:
 * "for query please default to sonnet"). The Query page sends its choice;
 * this covers a request that sends none. The planner and the weekly
 * recommendations are untouched -- they stay on Opus.
 */
const QUERY_DEFAULT_MODEL = 'sonnet';

app.post('/ask/stream', async (c) => {
  setFeature('query');
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ question: string; history?: ChatMessage[]; model?: string; conversation_id?: string; file_ids?: string[] }>();
  if (!body.question) return c.json({ error: 'Missing "question" field' }, 400);

  const venueFilter = user.isOwner ? undefined : user.venues.map(v => v.slug);
  // Files uploaded to this conversation, and any uploaded just now (069).
  const documents = await documentsFor(user.id, body.conversation_id, body.file_ids);

  /**
   * Which venues a progress label may NAME. Labels only; not a boundary.
   *
   * A label is drawn from the model's chosen tool input BEFORE the tool runs,
   * so before enforceVenueScope() has refused anything. Without this, a model
   * that asked for a venue this reader cannot see would have had that venue's
   * name printed on their screen, by us, a moment before we refused the query.
   *
   * An owner passes `null`, meaning unrestricted -- there is no venue they may
   * not be told about, and the same `undefined` venueFilter is what the tool
   * layer already gets for them. Everyone else gets exactly their own venues,
   * and anything else renders as "another venue".
   */
  const venueNames = user.isOwner
    ? null
    : Object.fromEntries(user.venues.map(v => [v.slug, prettyVenue(v.slug)]));

  return streamSSE(c, async (stream) => {
    /**
     * Writes are CHAINED, not fired in parallel.
     *
     * The engine reports synchronously and writeSSE is async, so calling it
     * without sequencing would interleave frames under load and put a `done`
     * event on the wire before the `working` event that preceded it. A promise
     * chain keeps the order the engine produced, and never makes the engine
     * wait: the callback returns immediately whatever the socket is doing.
     */
    let chain: Promise<void> = Promise.resolve();
    const push = (event: ProgressEvent | { kind: 'done' | 'error'; [k: string]: any }) => {
      chain = chain
        .then(() => stream.writeSSE({ data: JSON.stringify(event) }))
        /**
         * A closed socket is the normal case, not an incident: the person
         * navigated away or closed the tab. Swallowed so it cannot reject the
         * chain and silence every write after it.
         */
        .catch(() => {});
    };

    /**
     * A comment frame every fifteen seconds.
     *
     * Not decoration. A single model call can think for well over a minute with
     * nothing to report, and an idle connection is exactly what a proxy or load
     * balancer decides to close -- which would look to the reader like the
     * answer dying partway through. ": " starts an SSE comment, which clients
     * ignore and intermediaries count as traffic.
     */
    const heartbeat = setInterval(() => {
      chain = chain.then(async () => { await stream.write(': ping\n\n'); }).catch(() => {});
    }, 15_000);

    try {
      const result = await askSauron(
        body.question, queryHistory(body.history), venueFilter, 'chat',
        effectiveRole(user), undefined, body.model || QUERY_DEFAULT_MODEL, undefined,
        push, venueNames, documents,
      );
      const conversationId = await saveTurn(user, body.conversation_id, body.question, result);
      await attachFiles(user.id, conversationId, body.file_ids);
      push({ kind: 'done', result: { ...forClient(result), conversation_id: conversationId } });
    } catch (e: any) {
      // Logged for the same reason /ask logs: this used to be invisible in
      // Railway, and a log export covering a real failure held one line.
      console.error(`[ask/stream] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
      push({ kind: 'error', error: humanApiError(e) });
    } finally {
      clearInterval(heartbeat);
      // The chain holds every queued write; the stream must not close before
      // they have gone out, or the `done` event is lost and the browser sees a
      // clean end with no answer in it.
      await chain;
    }
  });
});

app.post('/ask', async (c) => {
  setFeature('query');
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ question: string; history?: ChatMessage[]; model?: string; conversation_id?: string; file_ids?: string[] }>();
  if (!body.question) return c.json({ error: 'Missing "question" field' }, 400);

  try {
    const venueFilter = user.isOwner ? undefined : user.venues.map(v => v.slug);
    const documents = await documentsFor(user.id, body.conversation_id, body.file_ids);
    // WHO and WHAT are independent: the filter decides which venues, the role
    // decides which kinds of data. Both are enforced server-side in the tool
    // layer, never by what the model was offered.
    /**
     * The model the person asking chose, if they chose one.
     *
     * Offered because the tiering cannot know what a given question is worth to
     * the person paying for it -- and because 'lookup', the cheap tier the
     * brief specifies, was never wired to anything and so has never once run.
     * An explicit choice is honest where an automatic one would need to
     * classify the question before answering it, which costs a call on every
     * question to save on some of them.
     *
     * Unvalidated here on purpose: modelFor holds the allowlist, so an unknown
     * value degrades to the configured default rather than failing the
     * question, and no browser can point our API key at an arbitrary model.
     */
    const result = await askSauron(
      body.question, queryHistory(body.history), venueFilter, 'chat',
      effectiveRole(user), undefined, body.model || QUERY_DEFAULT_MODEL,
      undefined, undefined, undefined, documents,
    );
    // After the answer exists, never before. See saveTurn.
    const conversationId = await saveTurn(user, body.conversation_id, body.question, result);
    await attachFiles(user.id, conversationId, body.file_ids);
    return c.json({ ...forClient(result), conversation_id: conversationId });
  } catch (e: any) {
    /**
     * LOGGED, not just returned. This handed the message to the browser and
     * wrote nothing to the console, so every chat failure since it was written
     * was invisible in Railway -- and on 1 Sep 2026 a log export covering the
     * failure contained a single line, because there was nothing else to find.
     *
     * Worth knowing what this catch does NOT cover: the browser's "Request
     * failed" is its own fallback for a body that will not parse as JSON, and
     * this returns valid JSON. So that message means the response never came
     * from here at all -- the request outlived the edge timeout. A six-minute
     * answer and a crash look identical from the front end and are nothing
     * alike, which is exactly why this line has to exist.
     */
    console.error(`[ask] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    // The log gets the raw error; the person gets a sentence. Returning the
    // raw one put `{"type":"error","error":{"type":"overloaded_error",...,
    // "request_id":"req_011Cec..."}` in front of a venue manager, which tells
    // them nothing and reads as a broken product rather than a busy minute.
    return c.json({ error: humanApiError(e) }, 500);
  }
});

// --- Event planning (its own surface, and the only one that ends in a write) ---

/**
 * A turn of the planning conversation.
 *
 * SEPARATE FROM /ask because it is a separate job. Sauron answers questions
 * about what happened; this argues a concept toward a plan and refuses to
 * finish while a blocking decision is open. Same engine, same tools, same venue
 * and role enforcement -- a different standing prompt, and therefore a
 * different cached prefix, which is correct rather than wasteful.
 */
app.post('/api/plan', async (c) => {
  setFeature('plan');
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ message: string; history?: ChatMessage[]; conversation_id?: string; board_open?: string[]; file_ids?: string[] }>();
  if (!body.message) return c.json({ error: 'Missing "message" field' }, 400);

  try {
    const venueFilter = user.isOwner ? undefined : user.venues.map(v => v.slug);
    // The board's open blocking decisions ride along with the message so the
    // planner cannot call the plan finished while the board says otherwise.
    // Sent to the model only; the saved conversation keeps what was typed.
    // Which venues are ours, so a rented or partner space is recognised as
    // not ours from the moment it comes up. Names only -- no figures.
    const ours = await venuesInScope({ isOwner: true, venues: [] });
    const venuesNote = ours.length ? `\n\n[OUR VENUES: ${ours.map(v => v.name).join(', ')}. Any other space is not ours.]` : '';
    const documents = await documentsFor(user.id, body.conversation_id, body.file_ids);
    const result = await askSauron(
      body.message + boardNote(body.board_open) + venuesNote, body.history ?? [], venueFilter, 'chat',
      effectiveRole(user), undefined, undefined, EVENT_AGENT_PROMPT,
      undefined, undefined, documents,
    );
    // Saved like a chat, listed apart from them. Saving never fails the answer.
    const conversationId = await saveTurn(user, body.conversation_id, body.message, result, 'plan');
    await attachFiles(user.id, conversationId, body.file_ids);
    return c.json({ ...forClient(result), conversation_id: conversationId });
  } catch (e: any) {
    console.error(`[plan] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: humanApiError(e) }, 500);
  }
});

/**
 * The draft request, shared by the plain route and the streamed one so the two
 * cannot drift. Who "you" is and which venues exist are said outright: without
 * it the draft wrote the person planning down as an owner called "Planner",
 * and listed Barter -- a rooftop being RENTED -- as one of our venues, which
 * Create then refused (Khai, 13 Oct 2026).
 */
async function draftRequest(user: SessionUser, history: ChatMessage[]) {
  const transcript = planTranscript(history);
  const scoped = await venuesInScope(user);
  const facts = `THE PERSON PLANNING is ${user.fullName || user.email}. Where the conversation makes "you" or "me" the owner of a task, write that name -- never "Planner" or "You".\n` +
    `OUR VENUES -- the only values allowed in venue_slugs: ${scoped.map(v => `${v.slug} (${v.name})`).join(', ') || 'none'}. A space being rented or a partner's venue is NOT one of ours: describe it in the concept and the brief, never in venue_slugs.\n\n`;
  return {
    model: modelFor('planning', process.env).model,
    max_tokens: 16384,
    // Medium, not Opus 5's default high: turning a finished conversation into
    // a document needs less reasoning than the conversation did, and the
    // thinking before the answer is most of what effort changes (13 Oct 2026).
    output_config: { effort: modelFor('planning', process.env).effort },
    system: [{
      type: 'text' as const,
      text: 'You are turning a finished planning conversation into a structured brief. Everything must already be in the transcript: do not add a decision, do not invent a figure, and do not fill a field that was never settled — leave it out. Numbers appear only where the conversation quoted them from a query tool.',
      cache_control: { type: 'ephemeral' as const },
    }],
    tools: [eventDraftTool(scoped.map(v => v.slug)) as any],
    tool_choice: { type: 'tool' as const, name: 'record_event_draft' },
    messages: [{ role: 'user' as const, content: `${facts}The planning conversation:\n\n${transcript}` }],
  };
}

/**
 * A planning call with its effort, retried WITHOUT it if the API refuses the
 * setting -- a refused optional feature costs the feature, never the brief
 * (the same rule as isModelFeatureError everywhere else).
 */
async function withEffortFallback<T>(params: any, run: (p: any) => Promise<T>): Promise<T> {
  try {
    return await run(params);
  } catch (e: any) {
    if (!params.output_config || !isModelFeatureError(e)) throw e;
    console.error(`[plan] the API refused output_config.effort, retrying without it: ${e?.message ?? e}`);
    const { output_config: _drop, ...rest } = params;
    return run(rest);
  }
}

/**
 * The P&L's own call, started at the SAME TIME as the brief (Khai, 13 Oct
 * 2026: "is there a way to speed up the building of the brief"). It used to
 * run only after the brief, when the brief had left it out, which doubled the
 * wait. Never throws: a failed P&L is a note on the draft, not a lost brief.
 */
async function pnlPass(user: SessionUser, history: ChatMessage[]): Promise<{ pnl: any | null; ms: number }> {
  const t0 = Date.now();
  try {
    const base = await draftRequest(user, history);
    const r = await withEffortFallback({
      ...base,
      tools: [eventPnlTool() as any],
      tool_choice: { type: 'tool' as const, name: 'record_event_pnl' },
    }, p => anthropic.messages.create(p));
    const call = r.content.find((b: any) => b.type === 'tool_use') as any;
    return { pnl: call?.input?.pnl ?? null, ms: Date.now() - t0 };
  } catch (e: any) {
    console.error(`[plan/draft] P&L pass failed for ${user.email ?? user.id}: ${e?.message ?? e}`);
    return { pnl: null, ms: Date.now() - t0 };
  }
}

/**
 * The creative brief for the graphic designer's key visual (Khai, 23 Nov
 * 2026), from the same transcript, started at the same moment as the brief
 * and the P&L so it adds no wait. Never throws: a failed KV brief is a note on
 * the draft, never a lost one. Returned as markdown, the one text the page,
 * the Word file and Monday all use.
 */
async function kvPass(user: SessionUser, history: ChatMessage[]): Promise<{ kv: string | null; ms: number }> {
  const t0 = Date.now();
  try {
    const base = await draftRequest(user, history);
    const r = await withEffortFallback({
      ...base,
      tools: [kvBriefTool() as any],
      tool_choice: { type: 'tool' as const, name: 'record_kv_brief' },
    }, p => anthropic.messages.create(p));
    const call = r.content.find((b: any) => b.type === 'tool_use') as any;
    const kv = cleanKvBrief(call?.input?.kv);
    return { kv: kv ? kvBriefMarkdown(kv) : null, ms: Date.now() - t0 };
  } catch (e: any) {
    console.error(`[plan/draft] KV brief pass failed for ${user.email ?? user.id}: ${e?.message ?? e}`);
    return { kv: null, ms: Date.now() - t0 };
  }
}

/**
 * Finish a fresh draft: the P&L from its own pass, then every field checked
 * against its kind of cell. Shared by both draft routes. If there is no P&L,
 * the draft SAYS so rather than the download button quietly not being there.
 */
async function finishDraft(
  user: SessionUser, input: any, stopReason: string | null,
  pnl: Promise<{ pnl: any | null; ms: number }>, onStage?: (label: string) => void,
  timing?: { started: number; briefMs: number },
  kvBrief?: Promise<{ kv: string | null; ms: number }>,
) {
  const notes: string[] = [];
  if (stopReason === 'max_tokens') {
    notes.push('The brief writer ran out of room, so the end of the brief may be cut short. Press "Prepare the brief" again if anything is missing.');
  }
  onStage?.('Finishing the P&L');
  const p = await pnl;
  let d = { ...input, ...(p.pnl ? { pnl: p.pnl } : {}) };
  onStage?.('Finishing the key visual brief');
  const k = kvBrief ? await kvBrief : { kv: null, ms: 0 };
  if (k.kv) d = { ...d, kv_brief: k.kv };
  else if (kvBrief) notes.push('No key visual brief in this draft: it could not be written from this conversation. Prepare the brief again, or settle the look and the formats with the planner first.');
  if (!hasPnl(d)) {
    notes.push('No P&L in this draft: the conversation never set out the revenue lines (rooms, times, covers and prices). Settle them with the planner, then prepare the brief again.');
  }
  // How long each half took, so "faster" is measured rather than felt.
  if (timing) {
    console.log(`[plan/draft] ${user.email ?? user.id}: brief ${(timing.briefMs / 1000).toFixed(1)}s, P&L ${(p.ms / 1000).toFixed(1)}s, KV brief ${(k.ms / 1000).toFixed(1)}s (in parallel), total ${((Date.now() - timing.started) / 1000).toFixed(1)}s, effort ${modelFor('planning', process.env).effort}`);
  }
  const checked = cleanDraft(d);
  return { ...checked.draft, _notes: [...notes, ...checked.notes] };
}

/**
 * Turn a settled conversation into a draft. WRITES NOTHING.
 *
 * A forced tool over the transcript, the same shape the recommendation engine
 * uses. The draft comes back to the browser, a person reads it and clicks, and
 * POST /api/events does the writing. The page uses the streamed route below;
 * this one stays as its fallback.
 */
app.post('/api/plan/draft', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ history?: ChatMessage[] }>();
  const history = body.history ?? [];
  if (history.length === 0) return c.json({ error: 'Nothing to draft yet.' }, 400);

  try {
    const started = Date.now();
    const pnl = pnlPass(user, history);
    const kv = kvPass(user, history);
    const structured = await withEffortFallback(await draftRequest(user, history), p => anthropic.messages.create(p));
    const briefMs = Date.now() - started;
    const call = structured.content.find((b: any) => b.type === 'tool_use') as any;
    if (!call?.input) return c.json({ error: 'Could not build a draft from this conversation.' }, 422);
    return c.json({ draft: await finishDraft(user, call.input, structured.stop_reason ?? null, pnl, undefined, { started, briefMs }, kv) });
  } catch (e: any) {
    console.error(`[plan/draft] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: humanApiError(e) }, 500);
  }
});

/**
 * The same draft, streamed, so the page shows what is being written.
 *
 * Khai, 13 Oct 2026: a static "Putting the brief together..." for minutes
 * "makes it feel like the process hanged". The tool input arrives as streamed
 * JSON; the field it is on now is the honest progress (draftStage), sent as it
 * changes. The steady traffic also keeps a long draft from looking idle to a
 * proxy -- the likely end of the earlier "Could not build a draft".
 */
app.post('/api/plan/draft-stream', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ history?: ChatMessage[] }>().catch(() => ({} as { history?: ChatMessage[] }));
  const history = body.history ?? [];
  if (history.length === 0) return c.json({ error: 'Nothing to draft yet.' }, 400);

  return streamSSE(c, async (stream) => {
    let chain: Promise<void> = Promise.resolve();
    const push = (event: Record<string, unknown>) => {
      chain = chain.then(() => stream.writeSSE({ data: JSON.stringify(event) })).catch(() => {});
    };
    const heartbeat = setInterval(() => {
      chain = chain.then(async () => { await stream.write(': ping\n\n'); }).catch(() => {});
    }, 15_000);

    try {
      push({ kind: 'stage', label: 'Reading the conversation' });
      // The P&L starts now, beside the brief, not after it.
      const started = Date.now();
      const pnl = pnlPass(user, history);
      const kv = kvPass(user, history);
      let last = '';
      const msg = await withEffortFallback(await draftRequest(user, history), p => {
        const s = anthropic.messages.stream(p);
        s.on('inputJson', (_partial: string, snapshot: unknown) => {
          const st = draftStage(snapshot);
          if (st && st.label !== last) { last = st.label; push({ kind: 'stage', label: st.label }); }
        });
        return s.finalMessage();
      });
      const briefMs = Date.now() - started;
      const call = msg.content.find((b: any) => b.type === 'tool_use') as any;
      if (!call?.input) push({ kind: 'error', error: 'Could not build a draft from this conversation.' });
      else {
        // The P&L from its own pass, then every field checked against its
        // kind of cell, before the person sees it.
        const draft = await finishDraft(user, call.input, msg.stop_reason ?? null, pnl,
          label => push({ kind: 'stage', label }), { started, briefMs }, kv);
        push({ kind: 'done', draft });
      }
    } catch (e: any) {
      console.error(`[plan/draft-stream] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
      push({ kind: 'error', error: humanApiError(e) });
    } finally {
      clearInterval(heartbeat);
      await chain;
    }
  });
});

/**
 * How far the plan has got: which of the playbook's decisions are settled.
 *
 * Asked for by the page AFTER an answer has rendered, so it never adds a second
 * to the reply. A cheap forced-tool pass over the transcript, like the draft --
 * the planner's own claim to progress would be the model marking its own work.
 * Reads the conversation it is given and writes nothing.
 */
app.post('/api/plan/progress', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ history?: ChatMessage[]; previous?: unknown; conversation_id?: string }>();
  const history = body.history ?? [];
  if (history.length === 0) return c.json(summariseProgress(null));
  // The last reading of this plan, carried forward so the board does not
  // re-decide everything from scratch on every answer. The SAVED reading wins
  // (migration 056) -- it survives a refresh and another device; the page's
  // own copy is the fallback for a plan not saved yet. Hand marks are laid
  // over it, so the model sees them as settled too.
  const stored = body.conversation_id ? parseStored(await getPlanProgress(user.id, body.conversation_id)) : null;
  const manual = stored?.manual ?? [];
  const previous = cleanPrevious(stored?.reading ? applyManual(stored.reading, manual) : body.previous);
  const previousText = previous
    ? `\n\nPREVIOUS READING of this same conversation. Treat it as settled unless the conversation has since GENUINELY reopened something -- then list it in reopened with the reason. Missing it on this read is not a reason. Settled: ${previous.settled.map(p => `${p.key} (${p.summary})`).join('; ') || 'none'}. Not applicable: ${previous.not_applicable.join(', ') || 'none'}.`
    : '';

  try {
    const res = await anthropic.messages.create({
      model: modelFor('planning', process.env).model,
      max_tokens: modelFor('planning', process.env).maxTokens,
      system: [{
        type: 'text',
        text: 'You read an event-planning conversation and record which decisions THE PERSON PLANNING has settled -- by saying so, or by agreeing when the director proposed it. A question the director asked that was not answered is not settled. Be strict: a vague answer settles nothing. File each fact under the decision it actually answers, using the definitions below; one fact can settle at most the decisions it plainly answers. Summaries use the conversation\'s own words and never add a figure that is not in it.\n\nTHE DECISIONS:\n' + decisionGuide(),
        cache_control: { type: 'ephemeral' },
      }],
      tools: [progressTool() as any],
      tool_choice: { type: 'tool', name: 'record_plan_progress' },
      messages: [{ role: 'user', content: `The planning conversation:\n\n${planTranscript(history)}${previousText}` }],
    });
    const call = res.content.find((b: any) => b.type === 'tool_use') as any;
    const reading = withPrevious(call?.input, previous);
    if (body.conversation_id) await savePlanProgress(user.id, body.conversation_id, { reading, manual });
    return c.json(summariseProgress(applyManual(reading, manual)));
  } catch (e: any) {
    console.error(`[plan/progress] failed for ${user.email ?? user.id}: ${e?.message ?? e}`);
    return c.json({ error: humanApiError(e) }, 500);
  }
});

/**
 * A plan's saved board, for opening it: no model call, so a reopened plan
 * shows where it stood at once and on any device. Null when nothing is saved
 * (a new plan, or migration 056 not yet run) -- the page then reads afresh.
 */
app.get('/api/plan/progress/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const stored = parseStored(await getPlanProgress(user.id, c.req.param('id')));
  if (!stored || (!stored.reading && stored.manual.length === 0)) return c.json({ progress: null });
  return c.json({ progress: summariseProgress(applyManual(stored.reading, stored.manual)) });
});

/**
 * The person marks a decision as decided, or takes the mark off. Their word
 * beats the board's reading (Khai, 13 Oct 2026). Saved on the plan, so it
 * holds across refreshes; only the person can undo it.
 */
app.post('/api/plan/progress/mark', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const body = await c.req.json<{ conversation_id?: string; key?: string; decided?: boolean; reading?: unknown }>().catch(() => null);
  if (!body?.conversation_id || !body.key) return c.json({ error: 'Send a message first, so the plan is saved.' }, 400);
  const stored = parseStored(await getPlanProgress(user.id, body.conversation_id));
  // The page's own reading stands in when none is saved yet.
  const reading = stored?.reading ?? withPrevious(null, cleanPrevious(body.reading));
  const manual = toggleManual(stored?.manual ?? [], body.key, body.decided !== false);
  const ok = await savePlanProgress(user.id, body.conversation_id, { reading, manual });
  if (!ok) return c.json({ error: 'Could not save that. If this keeps happening, migration 056 may not have been run yet.' }, 500);
  return c.json({ progress: summariseProgress(applyManual(reading, manual)) });
});

/**
 * The brief's P&L as an Excel workbook, in the group's own template shape.
 *
 * WRITES NOTHING to the database. Product cost and group fees are computed in
 * the workbook from the venue's MEASURED rates over its last three complete
 * months, read here -- never from the draft, which came through a browser and
 * could say anything. Venue scope is checked like every other read: a rate is a
 * venue's figure, and a manager gets only their own.
 */
app.post('/api/plan/excel', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const d = await c.req.json<any>().catch(() => null);
  const pnl = d?.pnl;
  if (!pnl || !Array.isArray(pnl.programming) || pnl.programming.length === 0) {
    return c.json({ error: 'This brief has no revenue lines to put in a P&L yet. Ask the planner to set out the programming -- rooms, times, covers and prices -- then prepare the brief again.' }, 400);
  }

  const scoped = await venuesInScope(user);
  const slugs: string[] = Array.isArray(d.venue_slugs) ? d.venue_slugs : [];
  const chosen = scoped.filter(v => slugs.includes(v.slug));
  if (chosen.length === 0) return c.json({ error: 'Name a venue you have access to.' }, 403);

  try {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const { buf, file } = await eventPnlFile(d, chosen[0], chosen.map(v => v.name), today);
    return new Response(buf, {
      headers: {
        'Content-Type': XLSX_TYPE,
        'Content-Disposition': `attachment; filename="${file}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e: any) {
    console.error(`[plan/excel] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: 'Could not build the P&L workbook.' }, 500);
  }
});

/**
 * The brief's P&L workbook for one venue's rates: shared by the download and
 * by "Send to Monday", so the file attached to Financial Forecast is the same
 * file the download gives. Product cost and group fees come from the venue's
 * MEASURED rates, read here -- never from the draft.
 */
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const safeFileName = (name: string, fallback: string) =>
  String(name || fallback).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || fallback;
const hasPnl = (d: any) => Array.isArray(d?.pnl?.programming) && d.pnl.programming.length > 0;

async function eventPnlFile(d: any, venue: { id: string }, venueNames: string[], today: string) {
  const rates = await venueRates(venue.id, today);
  const input = {
    name: String(d.name || 'Event'),
    venues: venueNames,
    dates: d.start_date === d.end_date || !d.end_date ? String(d.start_date ?? '') : `${d.start_date} to ${d.end_date}`,
    service_charge_pct: d.pnl.service_charge_pct ?? null,
    programming: d.pnl.programming,
    costs: Array.isArray(d.pnl.costs) ? d.pnl.costs : [],
  };
  const wb = await buildEventPnlWorkbook(input, rates, today);
  const buf = await wb.xlsx.writeBuffer() as ArrayBuffer;
  return { buf, file: `${safeFileName(d.name, 'Event')}_PnL.xlsx`, figures: computePnl(input, rates), rates };
}

/**
 * The brief as a Word document. WRITES NOTHING. The PDF is the page printing
 * its own rendering of the same text, so it needs no server half.
 */
app.post('/api/plan/brief-docx', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const d = await c.req.json<any>().catch(() => null);
  // kind 'kv': the designer's key visual brief, built the same way (Khai, 23 Nov 2026).
  const kv = d?.kind === 'kv';
  const text = kv ? d?.kv_brief : d?.brief;
  if (!text || typeof text !== 'string') return c.json({ error: kv ? 'This draft has no key visual brief.' : 'This draft has no brief text yet.' }, 400);
  try {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    // The KV brief's own "# Key visual brief: ..." line becomes the file's title.
    const buf = await briefDocx((kv ? text.replace(/^# [^\n]*\n+/, '') : text).slice(0, 100_000), {
      title: kv ? `Key visual brief: ${String(d.name || 'event')}` : String(d.name || 'Event brief'),
      kind: kv ? 'Creative brief for the designer' : undefined,
      subtitle: d.start_date ? (d.start_date === d.end_date || !d.end_date ? d.start_date : `${d.start_date} to ${d.end_date}`) : undefined,
      generatedOn: today,
    });
    return new Response(new Uint8Array(buf), {
      headers: {
        'Content-Type': DOCX_TYPE,
        'Content-Disposition': `attachment; filename="${safeFileName(d.name, 'Event')}_${kv ? 'KV_Brief' : 'Brief'}.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e: any) {
    console.error(`[plan/brief-docx] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: 'Could not build the Word document.' }, 500);
  }
});

/**
 * Create the event. THE ONLY WRITE PATH, and a person is on the end of it.
 *
 * WHY THE MODEL CANNOT REACH THIS. If a write were a tool, the model could call
 * it having merely believed the person agreed -- and "the user confirmed" is
 * precisely the claim a language model is worst at, and the kind of mistake
 * nobody notices until a row is wrong. So the confirmation is a click that
 * happened rather than a sentence that was generated.
 *
 * Everything below is re-checked here rather than trusted from the draft: the
 * venues against what this user may see, the dates, the shape. The draft
 * arrived through a browser and a browser can send anything.
 */
app.post('/api/events', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const gated = requireTerms(c, user);
  if (gated) return gated;

  const d = await c.req.json<any>().catch(() => null);
  if (!d?.name || !d?.start_date || !d?.end_date) {
    return c.json({ error: 'An event needs a name and both dates.' }, 400);
  }
  if (d.end_date < d.start_date) {
    return c.json({ error: 'The end date is before the start date.' }, 400);
  }

  // row-cap: one row per venue.
  const { data: allVenues } = await supabaseAdmin.from('venues').select('id, slug, name');
  const mayUse = user.isOwner
    ? (allVenues ?? [])
    : (allVenues ?? []).filter(v => user.venues.some(uv => uv.venue_id === v.id));

  const slugs: string[] = Array.isArray(d.venue_slugs) ? d.venue_slugs : [];
  const chosen = mayUse.filter(v => slugs.includes(v.slug));
  // A name that is not one of OUR venues at all -- "barter", a rented rooftop
  // -- is not an access question. It is dropped and said, not refused: the
  // space is in the brief, it just is not a venue of ours.
  const notOurs = slugs.filter(sl => !(allVenues ?? []).some(v => v.slug === sl));

  // An empty list is NOT "all venues" — it is a half-written event, and the
  // migration makes those owner-only by construction. Refuse it here so
  // nobody creates one by accident.
  if (chosen.length === 0) {
    return c.json({ error: 'Name at least one venue you have access to.' }, 400);
  }
  const refused = slugs.filter(sl => !notOurs.includes(sl) && !chosen.some(v => v.slug === sl));
  if (refused.length > 0) {
    return c.json({ error: `You do not have access to: ${refused.join(', ')}` }, 403);
  }

  /**
   * The brief's text and P&L are stored with the event (migration 056) -- the
   * thing the person confirmed, not just its fields. Before 056 is run the
   * columns do not exist and the insert would fail outright, taking the event
   * with it; so a refusal naming them retries without them and says so.
   */
  // A sentence in a number field is dropped and named rather than failing the
  // whole save (13 Oct 2026: break-even written as a paragraph).
  const numbers = cleanEventNumbers(d);
  const eventRow: Record<string, unknown> = {
    name: d.name,
    start_date: d.start_date,
    end_date: d.end_date,
    occasion: d.occasion ?? null,
    concept_type: d.concept_type ?? null,
    partner: d.partner ?? null,
    format: d.format ?? null,
    demographic: d.demographic ?? null,
    concept: d.concept ?? null,
    usp: d.usp ?? null,
    venue_fit: d.venue_fit ?? null,
    target_net_sales: numbers.values.target_net_sales,
    target_covers: numbers.values.target_covers,
    target_spend_per_head: numbers.values.target_spend_per_head,
    baseline_net_sales: numbers.values.baseline_net_sales,
    baseline_covers: numbers.values.baseline_covers,
    baseline_spend_per_head: numbers.values.baseline_spend_per_head,
    baseline_basis: d.baseline_basis ?? null,
    price: numbers.values.price,
    price_basis_food_avg: numbers.values.price_basis_food_avg,
    price_basis_bev_avg: numbers.values.price_basis_bev_avg,
    cost_lines: Array.isArray(d.cost_lines) ? d.cost_lines : [],
    cost_total: numbers.values.cost_total,
    break_even_covers: numbers.values.break_even_covers,
    ad_budget: numbers.values.ad_budget,
    ad_plan: d.ad_plan ?? null,
    status: 'brief_issued',
    created_by: user.id,
  };
  const spaces = Array.isArray(d.other_spaces)
    ? d.other_spaces.filter((x: any) => x && typeof x.name === 'string' && x.name.trim()).slice(0, 10) : [];
  const withBrief = {
    ...eventRow,
    brief: typeof d.brief === 'string' ? d.brief.slice(0, 100_000) : null,
    pnl: d.pnl ?? null,
    other_spaces: spaces.length ? spaces : null,
  };
  // The designer's KV brief (migration 071), kept like the brief: before the
  // migration runs it is left off rather than costing the event its brief.
  const kvBriefText = typeof d.kv_brief === 'string' && d.kv_brief.trim() ? d.kv_brief.slice(0, 100_000) : null;
  let { data: created, error } = await supabaseAdmin.from('events')
    .insert((kvBriefText ? { ...withBrief, kv_brief: kvBriefText } : withBrief) as typeof withBrief).select('id').single();
  if (error && /kv_brief/.test(error.message)) {
    console.error(`[events] KV brief not stored (is migration 071 applied?): ${error.message}`);
    ({ data: created, error } = await supabaseAdmin.from('events').insert(withBrief).select('id').single());
  }
  if (error && /\b(brief|pnl|other_spaces)\b/.test(error.message)) {
    console.error(`[events] brief/pnl/other spaces not stored (are migrations 056 and 057 applied?): ${error.message}`);
    ({ data: created, error } = await supabaseAdmin.from('events').insert(eventRow).select('id').single());
  }

  if (error || !created) {
    console.error(`[events] insert failed for ${user.email ?? user.id}: ${error?.message}`);
    return c.json({ error: `Could not create the event: ${error?.message ?? 'unknown'}` }, 400);
  }

  const { error: venueError } = await supabaseAdmin
    .from('event_venues')
    .insert(chosen.map(v => ({ event_id: created.id, venue_id: v.id })));

  if (venueError) {
    /**
     * An event with no venues is owner-only and invisible to the person who
     * just made it, so a half-succeeded write is worse than none. Undo it and
     * say so rather than leaving a row nobody can see.
     */
    await supabaseAdmin.from('events').delete().eq('id', created.id);
    console.error(`[events] venue link failed, event rolled back: ${venueError.message}`);
    return c.json({ error: `Could not attach the venues: ${venueError.message}` }, 400);
  }

  const tasks = Array.isArray(d.tasks) ? d.tasks : [];
  if (tasks.length > 0) {
    const { error: taskError } = await supabaseAdmin.from('event_tasks').insert(
      tasks.map((t: any) => {
        // A date the person set on the draft wins over the planner's "days
        // before" (18 Dec 2026, editing before Create); the same check as an
        // edit made after it.
        const picked = typeof t.due_date === 'string' ? cleanTaskEdit({ id: created.id, due_date: t.due_date }).edit?.due_date : null;
        const due = picked
          ? { offset: offsetFromStart(d.start_date, picked), date: picked }
          : taskDue(d.start_date, d.end_date ?? d.start_date, Number(t.t_minus_days));
        return {
          event_id: created.id,
          kind: ['content', 'outreach', 'ops', 'other'].includes(t.kind) ? t.kind : 'other',
          description: String(t.description ?? '').slice(0, 2000),
          channel: t.channel ?? null,
          t_minus_days: due.offset,
          due_date: due.date,
          owner_name: t.owner_name ?? null,
        };
      }),
    );
    // Not fatal: the event and its venues are real, and losing the schedule is
    // recoverable by hand where losing the event is not. Reported so nobody
    // discovers an empty task list a week later.
    if (taskError) {
      console.error(`[events] tasks failed for ${created.id}: ${taskError.message}`);
      return c.json({
        id: created.id,
        venues: chosen.map(v => v.name),
        venue_list: chosen.map(v => ({ slug: v.slug, name: v.name })),
        warning: `The event was created but its schedule was not: ${taskError.message}`,
      });
    }
  }

  /**
   * What the planner found in the city while working, written back.
   *
   * THIS IS HOW city_events FILLS. Nobody can maintain a calendar of everything
   * happening in Singapore by hand -- Khai's objection, and it is correct. The
   * table holds the anchors; the long tail arrives as a byproduct of somebody
   * planning around it, and the next planner finds it already there instead of
   * searching again.
   *
   * WRITTEN UNCONFIRMED, ALWAYS. These came from a search during a chat, which
   * is the weakest evidence in the system, and the query tool reports the
   * confirmed flag with every row so a reader knows which they are looking at.
   * A person promotes one by checking it.
   *
   * NEVER FATAL. The event is the thing that was asked for; a calendar row is a
   * bonus, and losing it must not take the event with it.
   */
  const found = Array.isArray(d.city_events_found) ? d.city_events_found : [];
  let calendarAdded = 0;

  if (found.length > 0) {
    const rows = found
      // A row with no source is worse than no row: it is an assertion nobody
      // can check, sitting in the table that everything else trusts.
      .filter((e: any) => e?.name && e?.start_date && e?.end_date && e?.source_url)
      .slice(0, 20)
      .map((e: any) => ({
        name: String(e.name).slice(0, 300),
        start_date: e.start_date,
        end_date: e.end_date,
        category: ['sport', 'festival', 'concert', 'nightlife', 'conference'].includes(e.category) ? e.category : 'other',
        location: e.location ?? null,
        ticket_price_low: Number.isFinite(Number(e.ticket_price_low)) ? Number(e.ticket_price_low) : null,
        ticket_price_high: Number.isFinite(Number(e.ticket_price_high)) ? Number(e.ticket_price_high) : null,
        audience: e.audience ?? null,
        source: 'Found while planning an event',
        source_url: String(e.source_url).slice(0, 1000),
        confirmed: false,
      }));

    if (rows.length > 0) {
      const { error: cityError } = await supabaseAdmin
        .from('city_events')
        .upsert(rows, { onConflict: 'name,start_date', ignoreDuplicates: true });
      if (cityError) console.error(`[events] city calendar additions failed: ${cityError.message}`);
      else calendarAdded = rows.length;
    }
  }

  console.log(`[events] ${user.email ?? user.id} created "${d.name}" (${created.id}) at ${chosen.map(v => v.slug).join(', ')} with ${tasks.length} task(s)${calendarAdded ? `, ${calendarAdded} city calendar row(s) added unconfirmed` : ''}`);
  return c.json({
    id: created.id,
    venues: chosen.map(v => v.name),
    venue_list: chosen.map(v => ({ slug: v.slug, name: v.name })),
    warning: [
      notOurs.length ? `${notOurs.join(', ')} is not one of our venues, so it stays in the brief but is not linked as a venue.` : '',
      numbers.dropped.length ? `Not saved as figures because the draft wrote words there: ${numbers.dropped.join(', ')}. They are still in the brief.` : '',
    ].filter(Boolean).join(' ') || undefined,
    tasks: tasks.length,
    city_events_added: calendarAdded || undefined,
  });
});

// --- Change an event after it is created (Khai, 18 Dec 2026) ---
//
// "Allow people after the brief is created to adjust the brief such as change
// assigned." Decided with Khai: before AND after Create; wording, who and
// when; the person chosen from Monday's own people, so a send never meets a
// name it cannot match. The changes go into event_tasks, which is what Send to
// Monday reads -- so the next send offers them as ticks on the items already
// on the board (planChanges), the same as any other change.

/** Monday's people, for choosing who a task is assigned to. Cached 10 minutes. */
let mondayPeopleCache: { at: number; names: string[] } | null = null;
app.get('/api/monday/people', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  if (mondayPeopleCache && Date.now() - mondayPeopleCache.at < 10 * 60_000) return c.json({ people: mondayPeopleCache.names });
  try {
    const { users } = await readPeople();
    const names = [...new Set(users.map(u => u.name.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    mondayPeopleCache = { at: Date.now(), names };
    return c.json({ people: names });
  } catch (e: any) {
    console.warn(`[monday/people] could not list Monday's people: ${e?.message ?? e}`);
    return c.json({ people: [], error: 'Could not read Monday\'s people just now.' });
  }
});

/** The events this person can see, recent and coming, newest first. */
app.get('/api/events/recent', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const scoped = await venuesInScope(user);
  if (!scoped.length) return c.json({ events: [] });
  // Ended within the last 60 days or still to come: what is still worth changing.
  const since = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
  const evs = await selectAll(() => supabaseAdmin.from('events')
    .select('id, name, start_date, end_date, created_at')
    .or(`end_date.gte.${since},start_date.gte.${since}`));
  if (evs.error) return c.json({ error: evs.error.message }, 500);
  const ids = ((evs.data ?? []) as any[]).map(e => e.id);
  if (!ids.length) return c.json({ events: [] });
  // row-cap: the venue links of the recent events only -- a few per event, and
  // the group runs a handful of events a month.
  const { data: links, error: linkError } = await supabaseAdmin.from('event_venues')
    .select('event_id, venue_id').in('event_id', ids.slice(0, 300));
  if (linkError) return c.json({ error: linkError.message }, 500);
  const byEvent = new Map<string, string[]>();
  for (const l of (links ?? []) as any[]) {
    const name = scoped.find(v => v.id === l.venue_id)?.name;
    if (name) byEvent.set(l.event_id, [...(byEvent.get(l.event_id) ?? []), name]);
  }
  // Only events at one of this person's venues; newest first.
  const mine = ((evs.data ?? []) as any[]).filter(e => byEvent.has(e.id))
    .sort((a, b) => String(b.start_date ?? '').localeCompare(String(a.start_date ?? '')));
  return c.json({ events: mine.map(e => ({ ...e, venues: byEvent.get(e.id) ?? [] })) });
});

/** One event to change: its fields, files and tasks, for this person's venues only. */
app.get('/api/events/:id', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const issued = await issuedEvent(user, c.req.param('id')).catch(() => null);
  if (!issued) return c.json({ error: 'That event was not found, or none of its venues are yours.' }, 404);
  // The brief, P&L and KV brief (056, 071), each read without the next if its
  // migration is missing, so the panel still opens.
  let files: any = null;
  for (const cols of ['brief, pnl, kv_brief', 'brief, pnl', 'brief']) {
    // row-cap: one event by id.
    const r = await supabaseAdmin.from('events').select(cols).eq('id', issued.ev.id).maybeSingle();
    if (!r.error) { files = r.data; break; }
  }
  // row-cap: the tasks of one event, read for their stored day offset.
  const extra = await supabaseAdmin.from('event_tasks').select('id, t_minus_days').eq('event_id', issued.ev.id);
  const offset = new Map(((extra.data ?? []) as any[]).map(t => [t.id, t.t_minus_days]));
  return c.json({
    event: { ...issued.ev, brief: files?.brief ?? null, pnl: files?.pnl ?? null, kv_brief: files?.kv_brief ?? null },
    venue_list: issued.venues.map((v: any) => ({ slug: v.slug, name: v.name })),
    tasks: issued.tasks.map((t: any) => ({ ...t, t_minus_days: offset.get(t.id) ?? null })),
  });
});

/** Change tasks: wording, who and when. Every task must belong to this event. */
app.patch('/api/events/:id/tasks', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const issued = await issuedEvent(user, c.req.param('id')).catch(() => null);
  if (!issued) return c.json({ error: 'That event was not found, or none of its venues are yours.' }, 404);
  const body = await c.req.json<{ tasks?: unknown[] }>().catch(() => ({} as { tasks?: unknown[] }));
  const raw = Array.isArray(body.tasks) ? body.tasks.slice(0, 200) : [];
  const ours = new Set(issued.tasks.map((t: any) => t.id));
  const edits: TaskEdit[] = [];
  const problems: string[] = [];
  for (const r of raw) {
    const { edit, problems: p } = cleanTaskEdit(r);
    if (!edit) { problems.push(...p); continue; }
    if (!ours.has(edit.id)) { problems.push('a task that is not in this event'); continue; }
    edits.push(edit);
  }
  if (problems.length) return c.json({ error: `Not saved: ${[...new Set(problems)].join('; ')}.` }, 400);
  for (const e of edits) {
    const row: Record<string, unknown> = {};
    if (e.description !== undefined) row.description = e.description;
    if (e.owner_name !== undefined) row.owner_name = e.owner_name;
    if (e.due_date !== undefined) {
      row.due_date = e.due_date;
      row.t_minus_days = e.due_date ? offsetFromStart(issued.ev.start_date, e.due_date) : null;
    }
    if (!Object.keys(row).length) continue;
    const { error } = await supabaseAdmin.from('event_tasks').update(row).eq('id', e.id).eq('event_id', issued.ev.id);
    if (error) return c.json({ error: `Not saved: ${error.message}` }, 500);
  }
  console.log(`[events] ${user.email ?? user.id} changed ${edits.length} task(s) on "${issued.ev.name}" (${issued.ev.id})`);
  return c.json({ saved: edits.length });
});

// --- Send an issued brief to monday.com ---

/**
 * The event as it was ISSUED, for "Send to Monday": the row, its venues within
 * this user's scope, and its stored schedule. Read from the database rather
 * than taken from the browser, because the brief was the moment of record and
 * Monday should get what was recorded.
 */
async function issuedEvent(user: SessionUser, eventId: string) {
  // row-cap: one event by id.
  const { data: ev } = await supabaseAdmin.from('events')
    .select('id, name, start_date, end_date, concept, ad_plan').eq('id', eventId).maybeSingle();
  if (!ev) return null;
  // row-cap: the venues of one event.
  const { data: links } = await supabaseAdmin.from('event_venues').select('venue_id').eq('event_id', eventId);
  const scoped = await venuesInScope(user);
  const venues = scoped.filter(v => (links ?? []).some((l: any) => l.venue_id === v.id));
  if (venues.length === 0) return null;
  // `title` (migration 060) is the short Monday name and `workstream` (066)
  // the parent it goes under; read without each until its migration is
  // applied, so the send keeps working in between.
  const cols = 'id, description, channel, kind, due_date, owner_name';
  let tasks = await selectAll(() => supabaseAdmin.from('event_tasks')
    .select(`${cols}, title, workstream`).eq('event_id', eventId).order('id'));
  if (tasks.error && /workstream/.test(tasks.error.message)) {
    tasks = await selectAll(() => supabaseAdmin.from('event_tasks')
      .select(`${cols}, title`).eq('event_id', eventId).order('id'));
  }
  if (tasks.error && /title/.test(tasks.error.message)) {
    tasks = await selectAll(() => supabaseAdmin.from('event_tasks')
      .select(cols).eq('event_id', eventId).order('id'));
  }
  if (tasks.error) throw new Error(tasks.error.message);
  return { ev: ev as any, venues, tasks: (tasks.data ?? []) as PlannerTask[] };
}

/**
 * Short Monday names and WORKSTREAMS for the tasks that have none yet, written
 * ONCE per event and saved before use (migrations 060 and 066). Sauron finds a
 * sub-item already on the board by its name and its parent, so both must be
 * the same on every preview and send. Read back after saving: if two previews
 * ran at once, the stored value wins. Anything that fails leaves a task with
 * its full text as its name and its kind deciding its parent -- never with an
 * unsaved one.
 */
async function withTaskNames(tasks: PlannerTask[], ev: { name: string; concept?: string | null }): Promise<PlannerTask[]> {
  const missing = tasks.filter(t => t.id && (!t.title || !t.workstream));
  if (missing.length === 0) return tasks;
  try {
    const inUse = [...new Set(tasks.map(t => t.workstream).filter((w): w is string => !!w))];
    const res = await anthropic.messages.create({
      model: modelFor('planning', process.env).model,
      max_tokens: modelFor('planning', process.env).maxTokens,
      system: [{ type: 'text', text: TITLE_SYSTEM, cache_control: { type: 'ephemeral' } }],
      tools: [titleTool(missing.length) as any],
      tool_choice: { type: 'tool', name: 'record_task_titles' },
      messages: [{ role: 'user', content: titlePrompt(missing, ev, inUse) }],
    });
    const call = res.content.find((b: any) => b.type === 'tool_use') as any;
    const names = readTitles(missing.length, call?.input);
    const streams = readWorkstreams(missing.length, call?.input);
    // Only where still empty: a value already saved is never replaced.
    await Promise.all(missing.flatMap((t, k) => [
      !t.title && names.get(k) ? supabaseAdmin.from('event_tasks').update({ title: names.get(k) }).eq('id', t.id!).is('title', null) : null,
      !t.workstream && streams.get(k) ? supabaseAdmin.from('event_tasks').update({ workstream: streams.get(k) }).eq('id', t.id!).is('workstream', null) : null,
    ]));
    // row-cap: the tasks of one event.
    let read = await supabaseAdmin.from('event_tasks').select('id, title, workstream').in('id', missing.map(t => t.id!));
    if (read.error && /workstream/.test(read.error.message)) {
      read = await supabaseAdmin.from('event_tasks').select('id, title').in('id', missing.map(t => t.id!)) as any;
    }
    if (read.error) throw new Error(read.error.message);
    const stored = new Map((read.data ?? []).map((r: any) => [r.id, r as { title: string | null; workstream?: string | null }]));
    return tasks.map(t => {
      const r = t.id ? stored.get(t.id) : undefined;
      if (!r) return t;
      return { ...t, title: t.title || r.title || null, workstream: t.workstream || r.workstream || null };
    });
  } catch (e: any) {
    console.error(`[plan/monday] task names and workstreams not written, full names and kinds used: ${e?.message ?? e}`);
    return tasks;
  }
}

/** The boards a planner may send to: the TDC Marketing & PR workspace only. */
app.get('/api/monday/boards', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  try {
    return c.json({ boards: await listPlanningBoards() });
  } catch (e: any) {
    console.error(`[monday/boards] ${e?.message ?? e}`);
    return c.json({ error: `Could not list the Monday boards: ${e?.message ?? e}` }, 502);
  }
});

/**
 * What would be written, per venue. WRITES NOTHING.
 *
 * The template is read live from the chosen board, so the team's own edits to
 * their checklist arrive without a deploy. Deadlines for those steps are set
 * by a forced-tool pass that fits them to the plan's own schedule, with the
 * board's past events beside each step as a reference only; anything past,
 * out of order or missing is flagged, never moved.
 */
app.post('/api/plan/monday/preview', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const body = await c.req.json<{ event_id?: string; boards?: Record<string, string>; brief?: string; has_pnl?: boolean; remembered?: Record<string, unknown> }>().catch(() => null);
  // Earlier picks from this browser: lower-cased name -> Monday user id. Only
  // short names and whole-number ids survive; anything else is ignored.
  const remembered: Record<string, string> = {};
  for (const [k, v] of Object.entries(body?.remembered ?? {}).slice(0, 200)) {
    if (k.length <= 80 && /^\d+$/.test(String(v))) remembered[k.toLowerCase()] = String(v);
  }
  if (!body?.event_id) return c.json({ error: 'Issue the brief first -- Monday gets the event as it was recorded.' }, 400);

  try {
    const issued = await issuedEvent(user, body.event_id);
    if (!issued) return c.json({ error: 'That event was not found, or none of its venues are yours.' }, 404);
    const { ev, venues } = issued;
    const tasks = await withTaskNames(issued.tasks, ev);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const { users, me, account } = await readPeople();
    const sender = users.find(u => u.email && user.email && u.email.toLowerCase() === user.email.toLowerCase()) ?? null;
    const title = groupTitle(ev.name, ev.start_date, ev.end_date);

    const out = await Promise.all(venues.map(async v => {
      const boardId = body.boards?.[v.slug];
      if (!boardId) return { slug: v.slug, venue: v.name, error: 'Choose a board.' };
      // A board refused or unreadable is that venue's problem, not the preview's.
      let board;
      try { board = await readBoardForPlan(String(boardId)); }
      catch (e: any) { return { slug: v.slug, venue: v.name, error: String(e?.message ?? e) }; }

      /**
       * THE BRIEF DECIDES WHAT IS ON THE BOARD (Khai, 22 Oct 2026: "starts from
       * nothing and the brief completion dictates what is to be done, so each
       * event has a different look"). No Event Template: each task goes under
       * its workstream, named for this event, and the items are those
       * workstreams plus the Event brief and Financial forecast the files go on.
       */
      const subitems = !!(board.subBoardId && board.subColumns);
      const grouped: PlannerTask[] = tasks.map(t => ({ ...t, parent: subitems ? workstreamOf(t) : null }));

      const boardUsers = users.filter(u => board.subscribers.includes(u.id));
      const items = [
        ...briefItems(sender, !!body.has_pnl),
        ...buildItems({ steps: [], deadlines: [], tasks: grouped, users, boardUsers, remembered, sender, today, start: ev.start_date, end: ev.end_date }),
      ];
      const there = board.groups.find(g => g.title.trim().toLowerCase() === title.toLowerCase());
      const exists = !!there;
      const key = (n: string) => n.trim().toLowerCase();
      const inGroup = there ? board.groupItems.get(there.id)?.items ?? [] : [];
      const topByName = new Map(inGroup.map(i => [key(i.name), i]));
      // A task is already there as a sub-item of its parent, or -- top-level
      // item -- by its own name.
      // Under its own name or the long one an earlier send used.
      const namesOf = (it: { name: string; aliases?: string[] }) => [it.name, ...(it.aliases ?? [])].map(key);
      const isThere = (it: { name: string; parent?: string | null; aliases?: string[] }) => it.parent
        ? (topByName.get(key(it.parent))?.subitems ?? []).some(x => namesOf(it).includes(key(x.name)))
        : topByName.has(key(it.name));
      const already = items.filter(isThere).length;
      // An earlier send put these in as separate items; they now go as sub-items,
      // and the separate ones are left for the team to delete (Khai: "you tidy").
      const flat = items.filter(it => it.parent && namesOf(it).some(n => topByName.has(n))).map(it => it.aliases?.[0] ?? it.name);
      // The plan moved on since the first send: what would change on the items
      // already there. Shown with ticks; nothing here is written by a preview.
      const nameOf = new Map(users.map(u => [Number(u.id), u.name]));
      const changes = there
        ? planChanges(items, inGroup, board.columns, id => nameOf.get(id) ?? `#${id}`, board.subColumns)
        : [];
      const warnings: string[] = [];
      if (!board.columns.deadline) warnings.push('This board has no "Deadline" date column; items will go without dates.');
      if (!board.columns.assigned) warnings.push('This board has no "Assigned To" column; nobody will be assigned.');
      if (!subitems && tasks.length) warnings.push('This board has no sub-items, so the plan\'s tasks go in as separate items.');
      if (!sender && tasks.length) warnings.push(`No Monday user has your email (${user.email}), so the planner's tasks will have no Owner.`);
      const targets = attachTargets(items.map(i => i.name));
      return {
        slug: v.slug, venue: v.name,
        attach: {
          brief: targets.brief === null ? null : items[targets.brief].name,
          pnl: targets.pnl === null ? null : items[targets.pnl].name,
        },
        board: { id: board.id, name: board.name, url: account ? `https://${account}.monday.com/boards/${board.id}` : null },
        group_title: title, exists, already, changes,
        subitems, flat,
        // The event's own workstreams first, then the plain fallbacks to move a task to.
        parents: subitems ? [...new Set([...workstreams(tasks), ...EXTRA_PARENTS])] : [],
        member: board.permissions === 'everyone' || board.subscribers.includes(me.id),
        items, warnings,
      };
    }));

    return c.json({ writes_as: me.name, venues: out });
  } catch (e: any) {
    console.error(`[plan/monday/preview] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: humanApiError(e) }, 500);
  }
});

/**
 * Write the previewed groups. THE ONLY MONDAY WRITE, and a person pressed it.
 *
 * What the preview showed comes back and is written as shown -- re-running the
 * deadline pass here could give different dates from the ones that were
 * approved. It is checked rather than trusted: the event and venue against
 * this user, the board against the planning workspace, and the group name
 * against the board, so pressing twice cannot make two groups.
 */
type SendBody = {
  event_id?: string;
  venues?: Array<{ slug: string; board_id: string; group_title: string; items: unknown; updates?: unknown }>;
  attach?: { brief?: boolean; pnl?: boolean; kv?: boolean };
  draft?: any;
};

/**
 * What a send says while it works (Khai, 13 Oct 2026: a spinning wheel "that
 * doesn't tell whether it stalled or not"). Per venue: the stage, and for the
 * items how many of how many, with the one just written.
 */
type SendProgress = { venue: string; stage: string; done?: number; total?: number; name?: string };

async function sendPlanToMonday(
  user: SessionUser, body: SendBody, progress: (p: SendProgress) => void = () => {},
): Promise<{ status: number; json: any }> {
  const issued = await issuedEvent(user, body.event_id!);
  if (!issued) return { status: 404, json: { error: 'That event was not found, or none of its venues are yours.' } };
  const expected = groupTitle(issued.ev.name, issued.ev.start_date, issued.ev.end_date);
  const { account, users: people } = await readPeople();
  const personName = new Map(people.map(u => [Number(u.id), u.name]));

  /**
   * A task moved to another workstream on the preview is SAVED there, so the
   * next send looks for it under the same parent instead of adding it again.
   * Only this event's own tasks, and only where the parent really changed.
   */
  const ownTasks = new Map(issued.tasks.filter(t => t.id).map(t => [t.id!, t]));
  const moved = new Map<string, string>();
  for (const v of body.venues ?? []) {
    for (const it of sanitiseItems(v.items) ?? []) {
      const t = it.task_id ? ownTasks.get(it.task_id) : undefined;
      if (t && it.parent && it.parent !== workstreamOf(t)) moved.set(t.id!, it.parent.slice(0, 40));
    }
  }
  await Promise.all([...moved].map(([id, w]) => supabaseAdmin.from('event_tasks').update({ workstream: w }).eq('id', id).eq('event_id', issued.ev.id)
    .then(({ error }) => { if (error) console.warn(`[plan/monday/send] workstream not saved for task ${id}: ${error.message}`); })));

  const results = await Promise.all(body.venues!.map(async v => {
    const venue = issued.venues.find(x => x.slug === v.slug);
    if (!venue) return { slug: v.slug, error: 'Not a venue of this event that you can see.' };
    const items = sanitiseItems(v.items);
    if (!items) return { slug: v.slug, venue: venue.name, error: 'The items did not come back intact. Preview again.' };
    const title = typeof v.group_title === 'string' && v.group_title.trim() ? v.group_title.trim().slice(0, 255) : expected;
    const say = (p: Omit<SendProgress, 'venue'>) => progress({ venue: venue.name, ...p });
    say({ stage: 'Reading the board' });
    let board;
    try { board = await readBoardForPlan(String(v.board_id)); }
    catch (e: any) { return { slug: v.slug, venue: venue.name, error: String(e?.message ?? e) }; }
    // A group with this name already there is FINISHED, not duplicated:
    // items already in it are skipped and the rest added after them.
    const there = board.groups.find(g => g.title.trim().toLowerCase() === title.toLowerCase());
    const existing = there
      ? { groupId: there.id, names: board.groupItems.get(there.id)?.names ?? [], lastId: board.groupItems.get(there.id)?.lastId ?? null, items: board.groupItems.get(there.id)?.items ?? [] }
      : undefined;
    const r = await createGroupWithItems(board, title, items, existing, id => personName.get(id) ?? `#${id}`,
      (done, total, name) => say({ stage: 'Items', done, total, name }));

    /**
     * The ticked changes to items already there. Checked against the board
     * as it is NOW, not as the preview saw it: an item must be in this
     * group, and one marked finished since the preview is still left alone.
     */
    const onBoard = existing ? board.groupItems.get(existing.groupId)?.items ?? [] : [];
    const finishedIn = (cols: typeof board.columns | null) => new Set((cols?.doneLabels ?? []).map(l => l.trim().toLowerCase()));
    const finished = finishedIn(board.columns);
    const finishedSub = finishedIn(board.subColumns);
    const asked = sanitiseUpdates(v.updates);
    const allowed = asked.flatMap(u => {
      const it = u.sub
        ? onBoard.flatMap(i => i.subitems ?? []).find(i => i.id === u.item_id)
        : onBoard.find(i => i.id === u.item_id);
      const done = u.sub ? finishedSub : finished;
      return it && !(it.status && done.has(it.status.trim().toLowerCase())) ? [{ ...u, name: it.name }] : [];
    });
    const changed = allowed.length && !r.error
      ? await updateItems(board, allowed, (done, total, name) => say({ stage: 'Changes', done, total, name }))
      : { updated: 0, notes: [] as string[], error: undefined };
    if (asked.length > allowed.length) changed.notes.push(`${asked.length - allowed.length} change${asked.length - allowed.length === 1 ? ' was' : 's were'} not made: the item is no longer in this group, or was marked finished since the preview.`);

    /**
     * The brief to Concept & Mechanics and the P&L to Financial Forecast,
     * each only if it was ticked. An attachment that fails is reported
     * beside the group, never undoes it: the tasks are the point, and a
     * missing file is put right by downloading it and dropping it in.
     */
    const attached: { brief?: string; pnl?: string; kv?: string } = {};
    const targets = attachTargets(items.map(i => i.name));
    const d = body.draft ?? {};
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    /**
     * The item to post on: the one made in this run, or -- on a re-send --
     * the one already in the group. A re-send posts the brief or P&L as a
     * NEW update marked revised, so the earlier version stays below it as
     * history; one whose text is already on the item is not posted twice.
     */
    const targetId = (idx: number | null) => {
      if (idx === null) return { id: undefined, revised: false };
      const made = r.item_ids[idx];
      if (made) return { id: made, revised: false };
      const same = (i: { name: string }) => i.name.trim().toLowerCase() === items[idx].name.trim().toLowerCase();
      // A sub-item too: the KV brief goes on a task, which is one.
      const there = onBoard.find(same) ?? onBoard.flatMap(i => i.subitems ?? []).find(same);
      return { id: there?.id, revised: !!there };
    };
    const post = async (id: string, revised: boolean, html: string, file: { name: string; type: string; data: Buffer | ArrayBuffer }) => {
      if (revised && alreadyPosted(html, await itemUpdateTexts(id))) return 'unchanged';
      const head = revised ? `<p><strong>Revised ${today}</strong> -- this replaces the earlier version below.</p>` : '';
      await postUpdateWithFile(id, head + html, file);
      return revised ? 'revised' : 'ok';
    };
    if (body.attach?.brief) {
      const t = targetId(targets.brief);
      if (typeof d.brief !== 'string' || !d.brief.trim()) attached.brief = 'Not attached: the brief had no text.';
      else if (!t.id) attached.brief = 'Not attached: there is no "Concept & Mechanics" item in this group.';
      else {
        say({ stage: 'Attaching the brief' });
        try {
          const doc = await briefDocx(d.brief.slice(0, 100_000), { title: issued.ev.name, generatedOn: today });
          attached.brief = await post(t.id, t.revised, briefMondayHtml(d.brief, issued.ev.name), { name: `${safeFileName(issued.ev.name, 'Event')}_Brief.docx`, type: DOCX_TYPE, data: doc });
        } catch (e: any) { attached.brief = `Not attached: ${e?.message ?? e}`; }
      }
    }
    if (body.attach?.pnl) {
      const t = targetId(targets.pnl);
      if (!hasPnl(d)) attached.pnl = 'Not attached: the brief has no revenue lines for a P&L.';
      else if (!t.id) attached.pnl = 'Not attached: there is no "Financial Forecast" item in this group.';
      else {
        say({ stage: 'Attaching the P&L' });
        try {
          const p = await eventPnlFile({ ...d, name: issued.ev.name }, venue, [venue.name], today);
          attached.pnl = await post(t.id, t.revised, pnlUpdateHtml(issued.ev.name, p.figures, p.rates as any), { name: p.file, type: XLSX_TYPE, data: p.buf });
        } catch (e: any) { attached.pnl = `Not attached: ${e?.message ?? e}`; }
      }
    }
    /**
     * The designer's KV brief onto the task that requests the key visual
     * (Khai, 23 Nov 2026), with its Word file, so whoever owns that task hands
     * the designer the brief from where they already work. No such task: the
     * Event brief item, and the result says where it went.
     */
    if (body.attach?.kv) {
      const kvIdx = kvTarget(items.map(i => i.name));
      const t = targetId(kvIdx ?? targets.brief);
      const where = kvIdx === null ? ' (on Event brief: no key visual task in this group)' : '';
      if (typeof d.kv_brief !== 'string' || !d.kv_brief.trim()) attached.kv = 'Not attached: the draft had no key visual brief.';
      else if (!t.id) attached.kv = 'Not attached: there is no key visual task or Event brief item in this group.';
      else {
        say({ stage: 'Attaching the KV brief' });
        try {
          const kvText = d.kv_brief.slice(0, 100_000).replace(/^# [^\n]*\n+/, '');
          const doc = await briefDocx(kvText, { title: `Key visual brief: ${issued.ev.name}`, generatedOn: today, kind: 'Creative brief for the designer' });
          const res = await post(t.id, t.revised, briefMondayHtml(kvText, `Key visual brief: ${issued.ev.name}`),
            { name: `${safeFileName(issued.ev.name, 'Event')}_KV_Brief.docx`, type: DOCX_TYPE, data: doc });
          attached.kv = res + where;
        } catch (e: any) { attached.kv = `Not attached: ${e?.message ?? e}`; }
      }
    }
    say({ stage: 'Done' });

    console.log(`[plan/monday] ${user.email ?? user.id} ${existing ? 'finished' : 'sent'} "${title}" on ${board.name} (${board.id}): ${r.created} made, ${r.skipped} already there, of ${items.length}, ${changed.updated} changed${r.notes.length ? `; ${r.notes.length} without people` : ''}${r.error ? ` -- ${r.error}` : ''}${changed.error ? ` -- ${changed.error}` : ''}; brief ${attached.brief ?? 'not asked'}; P&L ${attached.pnl ?? 'not asked'}; KV brief ${attached.kv ?? 'not asked'}`);
    return {
      slug: v.slug, venue: venue.name, board: board.name, group_title: title,
      url: account ? `https://${account}.monday.com/boards/${board.id}` : null,
      created: r.created, skipped: r.skipped, finished_existing: !!existing, notes: [...r.notes, ...changed.notes],
      updated: changed.updated, total: items.length, error: r.error ?? changed.error, attached,
    };
  }));
  return { status: 200, json: { results } };
}

async function readSendBody(c: any): Promise<SendBody | null> {
  const body = await c.req.json().catch(() => null) as SendBody | null;
  return body?.event_id && Array.isArray(body.venues) && body.venues.length > 0 ? body : null;
}

app.post('/api/plan/monday/send', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const body = await readSendBody(c);
  if (!body) return c.json({ error: 'Nothing to send.' }, 400);
  try {
    const r = await sendPlanToMonday(user, body);
    return c.json(r.json, r.status as any);
  } catch (e: any) {
    console.error(`[plan/monday/send] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: humanApiError(e) }, 500);
  }
});

/**
 * The same send, saying how far it has got as it goes -- the same stream and
 * heartbeat as the brief's draft. Progress events are `{kind: 'progress'}`,
 * then one `{kind: 'done', results}` or `{kind: 'error'}`.
 */
app.post('/api/plan/monday/send-stream', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  const body = await readSendBody(c);
  if (!body) return c.json({ error: 'Nothing to send.' }, 400);

  return streamSSE(c, async (stream) => {
    let chain: Promise<void> = Promise.resolve();
    const push = (event: Record<string, unknown>) => {
      chain = chain.then(() => stream.writeSSE({ data: JSON.stringify(event) })).catch(() => {});
    };
    const heartbeat = setInterval(() => {
      chain = chain.then(async () => { await stream.write(': ping\n\n'); }).catch(() => {});
    }, 15_000);
    try {
      push({ kind: 'progress', venue: '', stage: 'Starting' });
      const r = await sendPlanToMonday(user, body, p => push({ kind: 'progress', ...p }));
      push(r.status === 200 ? { kind: 'done', ...r.json } : { kind: 'error', error: r.json.error });
    } catch (e: any) {
      console.error(`[plan/monday/send-stream] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
      push({ kind: 'error', error: humanApiError(e) });
    } finally {
      clearInterval(heartbeat);
      await chain;
    }
  });
});

// --- Report this issue (Khai, 13 Oct 2026) ---

/**
 * Anyone signed in may report. No terms gate: a report is most needed exactly
 * when something has gone wrong, and it carries nothing back to the reporter.
 *
 * The conversation is SNAPSHOT here -- its messages and each answer's tool
 * trace, as they stand now -- so the report still shows what was seen after
 * the chat is renamed, continued or deleted. Only the reporter's OWN
 * conversation can be attached: an id that is not theirs is ignored, never
 * an error that would confirm it exists.
 */
app.post('/api/report', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const input = cleanReportInput(await c.req.json().catch(() => null));
  if (!input) return c.json({ error: 'That report did not come through intact. Please try again.' }, 400);
  if ((input.comment ?? '').length < MIN_DESCRIPTION) {
    return c.json({ error: 'Please describe the problem in a few words, so the admins know what to look for.' }, 400);
  }

  let transcript: TranscriptEntry[] = [];
  let conversationId: string | null = null;
  if (input.conversation_id) {
    // row-cap: one conversation by id, checked against its owner.
    const { data: convo } = await supabaseAdmin.from('conversations')
      .select('id').eq('id', input.conversation_id).eq('user_id', user.id).maybeSingle();
    if (convo) {
      conversationId = convo.id;
      let rows = await selectAll(() => supabaseAdmin.from('conversation_messages')
        .select('role, content, created_at, tool_trace').eq('conversation_id', convo.id).order('created_at', { ascending: true }));
      if (rows.error && /tool_trace/.test(rows.error.message)) {
        rows = await selectAll(() => supabaseAdmin.from('conversation_messages')
          .select('role, content, created_at').eq('conversation_id', convo.id).order('created_at', { ascending: true }));
      }
      transcript = inTurnOrder((rows.data ?? []) as any[]).map((m: any) => {
        // tool_trace is { tools, run } -- what the data tools returned, and how the answer ran.
        const t = m.tool_trace;
        return {
          role: m.role, content: m.content, at: m.created_at,
          tool_trace: Array.isArray(t) ? t : t?.tools ?? null,
          run: Array.isArray(t) ? null : t?.run ?? null,
        };
      });
    }
  }

  /**
   * What the server knows that the page does not, for whoever debugs it: the
   * reporter's access (the tools filter by it), which build answered, and for a
   * plan the progress board as it stood.
   */
  const serverContext: Record<string, unknown> = {
    role: user.isOwner ? 'owner' : [...new Set(user.venues.map(v => v.role))].join(', ') || 'none',
    venues: user.isOwner ? 'all' : user.venues.map(v => `${v.slug} (${v.role})`).join(', '),
    commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? 'unknown',
    region: process.env.RAILWAY_REPLICA_REGION ?? 'unknown',
  };
  if (input.page === 'plan' && conversationId) {
    const progress = await getPlanProgress(user.id, conversationId).catch(() => null);
    if (progress) serverContext.plan_progress = progress;
  }
  // An exchange that failed was never saved: carry it from the page.
  if (input.error && input.question && !transcript.some(m => m.role === 'user' && m.content === input.question)) {
    transcript.push({ role: 'user', content: input.question, at: null });
  }

  const { data, error } = await supabaseAdmin.from('issue_reports').insert({
    user_id: user.id,
    reporter_email: user.email ?? null,
    reporter_name: user.fullName || null,
    kind: input.kind,
    comment: input.comment,
    page: input.page,
    conversation_id: conversationId,
    question: input.question,
    answer: input.answer,
    error: input.error,
    transcript,
    // The screen goes in context (jsonb) rather than a new column: no migration.
    context: { ...input.context, ...serverContext, ...(input.screen.length ? { screen: input.screen } : {}) },
  }).select('id').single();
  if (error) {
    console.error(`[report] could not save a report from ${user.email ?? user.id}: ${error.message}`);
    return c.json({ error: /issue_reports/.test(error.message)
      ? 'Reports are not switched on yet (migration 061 has not been run). Please tell an admin.'
      : 'Could not send the report. Please try again.' }, 500);
  }
  console.log(`[report] ${user.email ?? user.id} reported ${input.kind} on ${input.page}${conversationId ? ` (conversation ${conversationId})` : ''}: ${data.id}`);
  return c.json({ ok: true, id: data.id });
});

/**
 * The reporter's own resolved reports they have not yet dismissed (migration
 * 068, Khai, 13 Nov 2026): shown in Query and Plan as "fixed -- try it
 * again". Only the reporter's own rows, only what is meant for them: the
 * question, the status and the admin's REPLY, never admin_notes. Fails soft to
 * an empty list before the migration, so the pages never break over it.
 */
app.get('/api/my-reports/updates', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  // row-cap: one person's unseen resolved reports; a handful at most.
  const { data, error } = await supabaseAdmin.from('issue_reports')
    .select('id, created_at, page, kind, comment, question, status, reporter_reply, resolved_at')
    .eq('user_id', user.id)
    .in('status', ['fixed', 'wont_fix'])
    .is('reporter_seen_at', null)
    .order('resolved_at', { ascending: false })
    .limit(20);
  if (error) {
    if (!/reporter_seen_at|reporter_reply/.test(error.message)) console.error(`[report] updates for ${user.email ?? user.id}: ${error.message}`);
    return c.json({ updates: [] });
  }
  return c.json({ updates: data ?? [] });
});

app.post('/api/my-reports/:id/seen', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const { error } = await supabaseAdmin.from('issue_reports')
    .update({ reporter_seen_at: new Date().toISOString() })
    .eq('id', c.req.param('id'))
    .eq('user_id', user.id);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

app.get('/admin/api/reports', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const { data, error } = await selectAll(() => supabaseAdmin.from('issue_reports')
    .select('id, created_at, reporter_name, reporter_email, kind, page, comment, question, error, status')
    .order('created_at', { ascending: false }));
  if (error) return c.json({ error: /issue_reports/.test(error.message) ? 'Run migration 061 to switch reports on.' : error.message }, 500);
  return c.json({ reports: data ?? [] });
});

app.get('/admin/api/reports/:id', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  // row-cap: one report by id.
  const { data, error } = await supabaseAdmin.from('issue_reports').select('*').eq('id', c.req.param('id')).maybeSingle();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Report not found.' }, 404);
  return c.json({ report: data, markdown: reportMarkdown(data as StoredReport) });
});

const RESOLVED_STATUSES: unknown[] = ['fixed', 'wont_fix'];

app.patch('/admin/api/reports/:id', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const patch: Record<string, unknown> = {};
  if ((REPORT_STATUSES as readonly string[]).includes(body?.status)) {
    patch.status = body.status;
    patch.resolved_at = body.status === 'fixed' || body.status === 'wont_fix' ? new Date().toISOString() : null;
  }
  if (typeof body?.admin_notes === 'string') patch.admin_notes = body.admin_notes.slice(0, 8000);
  // What the REPORTER reads (068). The notice comes back only when something
  // changed for them -- newly resolved, or a different reply -- never because
  // an admin re-saved their own notes on a report already resolved.
  if (typeof body?.reporter_reply === 'string') {
    patch.reporter_reply = body.reporter_reply.trim().slice(0, 2000) || null;
    // row-cap: one report by id.
    const { data: before } = await supabaseAdmin.from('issue_reports')
      .select('status, reporter_reply').eq('id', c.req.param('id')).maybeSingle();
    const resolvedNow = patch.status ? RESOLVED_STATUSES.includes(patch.status as string) : RESOLVED_STATUSES.includes(before?.status);
    const wasResolved = RESOLVED_STATUSES.includes(before?.status);
    if (resolvedNow && (!wasResolved || (before?.reporter_reply ?? null) !== patch.reporter_reply)) patch.reporter_seen_at = null;
    // Re-saving an unchanged resolution keeps the date it was resolved.
    if (wasResolved && patch.status === before?.status) delete patch.resolved_at;
  }
  if (Object.keys(patch).length === 0) return c.json({ error: 'Nothing to change.' }, 400);
  const { error } = await supabaseAdmin.from('issue_reports').update(patch).eq('id', c.req.param('id'));
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

// --- Admin API (owner only) ---

/**
 * AI usage and cost per person for one month (Khai, 22 Oct 2026). Grouped in
 * Postgres (ai_usage_summary, migration 065), so this reads a few dozen rows
 * whatever the month held. Its own request: a failure costs the usage figures
 * on the People tab, never the list of people.
 */
app.get('/admin/api/usage', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  const month = monthWindow(c.req.query('month'), today);
  // row-cap: grouped by person x feature x model -- a few dozen rows a month.
  const { data, error } = await supabaseAdmin.rpc('ai_usage_summary', { p_from: month.from, p_to: month.to });
  if (error) {
    return c.json({ error: /ai_usage/.test(error.message)
      ? 'Usage is not recorded yet: run migration 065_ai_usage.sql in Supabase.'
      : `Could not read usage: ${error.message}` }, 500);
  }
  return c.json(summariseUsage((data ?? []) as SummaryRow[], month));
});

app.get('/admin/api/users', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const users = await listUsers();
  return c.json({ users });
});

/**
 * What each role grants, so an access decision is not made from a word.
 *
 * COMPUTED, not stored. describeRole() reads ROLE_DOMAINS and mayRead() -- the
 * same functions the tool layer enforces with -- and the tool list comes from
 * queryTools, so a tool added tomorrow appears against every role allowed to
 * call it without anybody remembering to update a page. A hand-written table
 * here would drift and then state the opposite of the truth confidently, which
 * is worse than saying nothing.
 */
app.get('/admin/api/roles', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  return c.json({ roles: describeAllRoles(queryTools.map(t => t.name)) });
});

app.post('/admin/api/users/invite', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  // No password. Supabase emails a one-time link and they set their own, so
  // nobody -- including whoever is on this screen -- ever knows it.
  const { email, full_name } = await c.req.json();
  if (!email) return c.json({ error: 'Email required' }, 400);

  try {
    const invited = await inviteUser(email, full_name ?? '');
    return c.json({ user: { id: invited?.id, email: invited?.email }, invited: true });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

// --- the confidentiality terms ----------------------------------------------

/**
 * The text in force. Served rather than duplicated into the page, so there is
 * exactly one copy and it is the one in src/auth/terms.ts that acceptances are
 * recorded against.
 */
app.get('/api/terms', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated' }, 401);
  return c.json({
    version: TERMS_VERSION,
    title: TERMS_TITLE,
    body: TERMS_BODY,
    accepted: user.acceptedTerms,
  });
});

app.post('/api/terms/accept', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated' }, 401);

  try {
    await acceptTerms(user.id, {
      // Best effort and never relied on. Behind Railway's proxy the header is
      // what there is; a missing one is stored as null rather than guessed at.
      ip: c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
      userAgent: c.req.header('user-agent') ?? null,
    });
    console.log(`[terms] ${user.email} accepted ${TERMS_VERSION}`);
    return c.json({ accepted: true, version: TERMS_VERSION });
  } catch (e: any) {
    console.error(`[terms] could not record acceptance for ${user.email}: ${e.message}`);
    return c.json({ error: e.message }, 500);
  }
});

/**
 * The gate, on the server side of it.
 *
 * The blocking screen in the browser is the experience; this is the control.
 * Same split as the AI tool list against enforceDomainScope() -- what we offer
 * is a hint, what we refuse is a boundary -- and it matters here because the
 * whole point of the terms is to be able to say somebody agreed before they
 * saw anything. A gate that a page reload defeats cannot support that claim.
 */
function requireTerms(c: any, user: SessionUser) {
  if (user.acceptedTerms) return null;
  return c.json({
    error: 'You need to read and accept the confidentiality terms before Sauron will answer.',
    terms_required: true,
    version: TERMS_VERSION,
  }, 403);
}

app.post('/admin/api/users/:userId/roles', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const userId = c.req.param('userId');
  const { venue_id, role } = await c.req.json();
  if (!venue_id || !role) return c.json({ error: 'venue_id and role required' }, 400);

  try {
    const result = await assignRole(userId, venue_id, role);
    return c.json({ role: result });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

app.delete('/admin/api/roles/:roleId', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  try {
    await removeRole(c.req.param('roleId'));
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

app.patch('/admin/api/users/:userId', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const body = await c.req.json().catch(() => ({}));
  try {
    const name = await renameUser(c.req.param('userId'), body?.full_name);
    console.log(`[admin] ${user.email ?? user.id} renamed ${c.req.param('userId')} to "${name}"`);
    return c.json({ ok: true, full_name: name });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

app.delete('/admin/api/users/:userId', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const userId = c.req.param('userId');
  if (userId === user.id) return c.json({ error: 'Cannot delete yourself' }, 400);

  try {
    await deleteUser(userId);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

app.post('/admin/api/users/:userId/reset-password', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { password } = await c.req.json();
  if (!password) return c.json({ error: 'Password required' }, 400);

  try {
    await resetUserPassword(c.req.param('userId'), password);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

// --- Venue notes (AI context) ---

// --- Knowledge layer ---
//
// Notes are accumulated operator judgment. Anyone may propose one; only an
// owner may approve it into the knowledge base. That review step is the point:
// the system must never write its own lessons, because a confident wrong
// answer then becomes a permanent stored fact. BUILD_LOG 1.1 is the example --
// a paging bug was reported as a finding about the business, and would have
// been saved as one.

const NOTE_FIELDS =
  'id, venue_id, note, category, confidence, portability, status, source, review_by, author_id, created_at, venues(name)';

app.get('/admin/api/notes', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const status = c.req.query('status');
  // row-cap: paged by selectAll below.
  const notesQuery = () => {
    const q = supabaseAdmin.from('venue_notes').select(NOTE_FIELDS);
    return (status ? q.eq('status', status) : q).order('created_at', { ascending: false });
  };
  const { data } = await selectAll(notesQuery);

  // Flag notes past their re-confirmation date so the admin screen can show a
  // review list without duplicating the staleness rule in the front end.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  const notes = (data ?? []).map((n: any) => ({
    ...n,
    needs_review: n.review_by !== null && n.review_by < today,
  }));

  return c.json({ notes });
});

app.post('/admin/api/notes', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { venue_id, note, category, confidence, portability, review_by } = await c.req.json();
  if (!note) return c.json({ error: 'Note text required' }, 400);

  const { data, error } = await supabaseAdmin
    .from('venue_notes')
    .insert({
      venue_id: venue_id || null,
      note,
      category: category || 'general',
      confidence: confidence || 'observed',
      // Defaults to the safe direction: a note does not travel to another
      // customer unless someone says it is general F&B truth.
      portability: portability || 'dandy_specific',
      review_by: review_by || null,
      author_id: user.id,
      source: 'manual',
      status: 'approved', // entered by an owner, which is itself the approval
    })
    .select(NOTE_FIELDS)
    .single();

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ note: data });
});

/**
 * Teach Sauron — capture a lesson from anyone, for review.
 *
 * Deliberately open to any authenticated user: the expertise worth capturing
 * is spoken by people who are not owners, and proposing costs nothing because
 * nothing reaches a prompt before approval.
 */
app.post('/api/notes/capture', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const { venue_id, note, category, confidence, source_question } = await c.req.json();
  if (!note || typeof note !== 'string' || !note.trim()) {
    return c.json({ error: 'Note text required' }, 400);
  }

  const venueId = venue_id || null;
  if (!noteVenueAllowed(user, venueId)) {
    return c.json({ error: 'You do not have access to that venue.' }, 403);
  }

  const { data, error } = await supabaseAdmin
    .from('venue_notes')
    .insert({
      venue_id: venueId,
      note: note.trim(),
      category: category || 'general',
      confidence: confidence || 'observed',
      portability: 'dandy_specific',
      author_id: user.id,
      source: 'captured',
      // Kept because a note is much harder to judge later without the
      // question that produced it.
      source_question: typeof source_question === 'string' ? source_question.slice(0, 2000) : null,
      status: 'pending', // never reaches a prompt until an owner approves it
    })
    .select(NOTE_FIELDS)
    .single();

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ note: data, message: 'Captured — an owner will review it before Sauron uses it.' });
});

/**
 * This week's advice, for the venues the caller can see.
 *
 * SCOPED HERE AND NOT ONLY BY RLS. The route reads through the service role,
 * which bypasses row-level security -- the same hole enforceVenueScope() had to
 * plug for the query tools. The filter below is the control; the policy on the
 * table is what protects anything reading with a user token.
 */
/**
 * The venues a signed-in user may see, for the endpoints that read with the
 * service role and so cannot lean on RLS.
 *
 * The venue list is cached by the hour: three rows that change when a venue
 * opens, and a full round trip in front of everything else on every load. A
 * failed read is not cached, and degrades to NO venues -- which every caller
 * refuses -- never to all of them.
 */
async function venuesInScope(user: { isOwner: boolean; venues: Array<{ venue_id: string }> }) {
  const allVenues = await venuesCache.get('all', new Date().toISOString().slice(0, 13), async () => {
    // row-cap: one row per venue.
    const { data, error } = await supabaseAdmin.from('venues').select('id, name, slug');
    if (error) throw new Error(error.message);
    return (data ?? []) as Array<{ id: string; name: string; slug: string }>;
  }).value.catch(() => [] as Array<{ id: string; name: string; slug: string }>);
  return user.isOwner
    ? (allVenues ?? [])
    : (allVenues ?? []).filter(v => user.venues.some(uv => uv.venue_id === v.id));
}

/**
 * Everything the dashboard draws, in one request.
 *
 * ONE CALL, DELIBERATELY. The front-end rules say never to serialise requests
 * that do not depend on each other, and the strongest form of that is not to
 * make the second request at all. This is the page people open most, on a phone
 * between services, so figures, the daily line, the forward book and the week's
 * advice all come back together.
 *
 * THE VENUE LIST IS THE CONTROL. This runs with the service role, which
 * bypasses RLS entirely. An owner gets every venue; anybody else gets exactly
 * the venues on their roles and nothing else. An EMPTY list is refused rather
 * than widened -- "no venues" must never be read as "no restriction", which is
 * BUILD_LOG 4.3 word for word.
 */
/**
 * The period a dashboard request asks for: one of the named periods, or
 * `period=custom&from=&to=&compare=` (Khai, 13 Nov 2026). User input, so it is
 * VALIDATED and refused with a reason, never defaulted -- one period drawn
 * under another's label is what this page has had to be fixed for twice.
 */
function dashboardPeriod(c: any): { period: PeriodKind | CustomRange | undefined } | { error: string } {
  const requested = c.req.query('period');
  if (requested === undefined) return { period: undefined };
  if (isPeriodKind(requested)) return { period: requested };
  if (requested !== 'custom') return { error: `Unknown period "${requested}".` };
  const from = c.req.query('from');
  const to = c.req.query('to');
  const compare = c.req.query('compare') ?? 'previous';
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const why = customRangeError(from, to, compare, today);
  if (why) return { error: why };
  return { period: { start: from, end: to, compare: compare as CustomCompare } };
}

app.get('/api/dashboard', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  // Same gate as the briefing: this is trading data, margins and advice.
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const scoped = await venuesInScope(user);
  if (scoped.length === 0) {
    // Not an error the page should retry. Somebody with no venue grant has an
    // account and no data, and saying so beats an empty dashboard that looks
    // like a venue which stopped trading.
    return c.json({ error: 'no_venues', message: 'Your account is not assigned to a venue yet. Ask an owner to add you.' }, 403);
  }

  /**
   * The period arrives from a query parameter, so it is user input and is
   * VALIDATED rather than defaulted. Falling back silently would render one
   * period under another one's label, which is the single thing this page has
   * had to be fixed for twice.
   */
  const asked = dashboardPeriod(c);
  if ('error' in asked) return c.json({ error: 'bad_period', message: asked.error }, 400);
  const requested = asked.period;

  try {
    const timings: DashboardTimings = {};
    const payload = await buildDashboard(scoped, undefined, requested, timings);
    /**
     * Server-Timing: where the load went, readable in the browser's network
     * panel without access to the server logs. Names and milliseconds only --
     * nothing in it is a business figure.
     */
    c.header('Server-Timing', Object.entries(timings)
      .map(([name, t]) => `${name};dur=${t.ms}` + (t.cache ? `;desc="${t.cache}"` : ''))
      .join(', '));
    return c.json(payload);
  } catch (e: any) {
    console.error(`[dashboard] ${e?.message ?? e}`);
    return c.json({ error: e?.message ?? 'Could not build the dashboard' }, 500);
  }
});

/**
 * The morning report, as it would be sent -- previewed in the web app before
 * it goes to anybody's phone. Same scope and terms gate as the dashboard: it is
 * the same trading figures, one venue per message.
 */
app.get('/api/daily-report', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;
  /**
   * OWNERS ONLY, for now (Khai, 13 Oct 2026: "that's for WhatsApp"). The page
   * previews a message nobody receives yet, so it is an owner's check, not a
   * manager's tool. Refused here, not just hidden from the menu: a hidden
   * link is a hint, the server is the control.
   */
  if (!user.isOwner) {
    return c.json({ error: 'owner_only', message: 'The daily report is for owners for now.' }, 403);
  }

  const scoped = await venuesInScope(user);
  if (scoped.length === 0) {
    return c.json({ error: 'no_venues', message: 'Your account is not assigned to a venue yet. Ask an owner to add you.' }, 403);
  }
  try {
    return c.json({ generated_at: new Date().toISOString(), reports: await buildDailyReport(scoped) });
  } catch (e: any) {
    console.error(`[daily-report] ${e?.message ?? e}`);
    return c.json({ error: e?.message ?? 'Could not build the daily report' }, 500);
  }
});

/**
 * The dashboard as Excel, for the period the reader chose (Khai, 12 Oct 2026:
 * "make it choosable"). Built from the very payload /api/dashboard returns, so
 * the workbook cannot disagree with the screen. Same scope, same terms gate,
 * same refusal of an unknown period.
 */
app.get('/api/dashboard/export', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  const scoped = await venuesInScope(user);
  if (scoped.length === 0) {
    return c.json({ error: 'no_venues', message: 'Your account is not assigned to a venue yet. Ask an owner to add you.' }, 403);
  }
  const asked = dashboardPeriod(c);
  if ('error' in asked) return c.json({ error: 'bad_period', message: asked.error }, 400);
  try {
    const payload = await buildDashboard(scoped, undefined, asked.period);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const wb = await buildDashboardWorkbook(payload, today);
    const buf = await wb.xlsx.writeBuffer();
    const file = `Sauron_dashboard_${payload.window.kind}_${payload.window.current.start}_to_${payload.window.current.end}.xlsx`;
    return new Response(buf as ArrayBuffer, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${file}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e: any) {
    console.error(`[dashboard/export] ${e?.message ?? e}`);
    return c.json({ error: 'Could not build the export.' }, 500);
  }
});

/**
 * A Query answer's tables as Excel (issue report 68ccfe2d, 23 Oct 2026: told
 * three times a file was attached when Query could make none). The page sends
 * the tables it RENDERED, and this lays them out -- see answer-export.ts.
 *
 * NO WAREHOUSE READ, so no venue or domain check: the workbook holds exactly
 * what this person's browser already showed them. Signed in and past the terms
 * gate like every page, and bounded in size because the body is a browser's.
 */
app.post('/api/export/answer', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const gated = requireTerms(c, user);
  if (gated) return gated;

  if (Number(c.req.header('content-length') ?? 0) > 2_000_000) {
    return c.json({ error: 'That answer is too large to export.' }, 413);
  }
  const body = await c.req.json<any>().catch(() => null);
  const invalid = invalidExport(body);
  if (invalid) return c.json({ error: invalid }, 400);

  try {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const wb = await buildAnswerWorkbook(body, today);
    const buf = await wb.xlsx.writeBuffer();
    return new Response(buf as ArrayBuffer, {
      headers: {
        'Content-Type': XLSX_TYPE,
        'Content-Disposition': `attachment; filename="${exportFileName(body.question ?? '', today)}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e: any) {
    console.error(`[export/answer] failed for ${user.email ?? user.id}: ${e?.stack ?? e?.message ?? e}`);
    return c.json({ error: 'Could not build the Excel file.' }, 500);
  }
});

/**
 * The recommendations this reader may see: their venues, then their role's
 * sensitivity filter. ONE function for the brief page and the menu badge, so
 * the badge can never count an item the page would withhold. Throws on a
 * failed read.
 */
async function visibleRecommendations(user: SessionUser): Promise<{ permitted: any[]; withheld: number }> {
  const venueIds = user.isOwner ? null : user.venues.map(v => v.venue_id);
  // An empty list must mean NO venues, never "no restriction" — the same
  // trap the system prompt's venue paragraph had to be written around.
  if (venueIds && venueIds.length === 0) return { permitted: [], withheld: 0 };

  /**
   * CACHED IN TEN-MINUTE STEPS, keyed by WHICH VENUES -- never by person.
   *
   * After the dashboard's own speed fixes this became the slowest request on
   * the page (470-660 ms in the 5 Oct 2026 production log), for a briefing that
   * changes once a week. The rows are cached per venue scope, exactly the query
   * that ran before including its 60-row limit, so a manager's list is the same
   * list; the ROLE filter below still runs on every request, because two people
   * with the same venues may be allowed different rows.
   *
   * Two writers. A rating or status change comes through this server and
   * clears the cache, so "done" shows the moment it is pressed. The weekly run
   * is a separate script that cannot reach this process's memory, which is why
   * the step is ten minutes and not an hour: a new briefing appears within
   * about ten minutes of being written.
   */
  const data: any[] = await recommendationsCache.get(
      venueIds ? [...venueIds].sort().join(',') : 'all',
      new Date().toISOString().slice(0, 15),          // YYYY-MM-DDTHH:M -- a ten-minute step
      async () => {
        let query = supabaseAdmin
          .from('recommendations')
          .select('id, venue_id, period_start, period_end, headline, body, domain, confidence, charts, evidence, generated_at, model, status, rating, feedback, venues(name)')
          .order('generated_at', { ascending: false })
          .order('confidence', { ascending: false })
          .limit(60);
        if (venueIds) query = query.in('venue_id', venueIds);
        const { data: rows, error } = await query;
        if (error) throw new Error(error.message);
        return rows ?? [];
      },
    ).value;

  /**
   * The WHAT dimension applied to advice.
   *
   * The engine runs as the system and sees everything -- it must, or it cannot
   * say anything about margin. So the guard is on the way OUT, exactly like
   * namesOtherVenues() for the venue dimension: a recommendation quoting
   * payroll AMOUNTS is withheld from a reader whose role may not see them.
   * The percentage version is what a manager is meant to work with and passes.
   */
  const role = effectiveRole(user);
  const permitted = data.filter((r: any) => mayRead(role, sensitivityOf(r)));
  const withheld = data.length - permitted.length;
  return { permitted, withheld };
}

/**
 * The number on the "Weekly brief" menu link: items in the latest week this
 * person may see and has not opened since they were written (Khai, 13 Oct
 * 2026: "no one actually knows it's there"). Same filter as the brief page.
 *
 * A badge is a nicety, so every failure here answers 0 rather than an error:
 * a broken count must never put a red message in every page's menu. A
 * missing brief_seen_at column (migration 063 not run) counts as never
 * opened, and says so in the log.
 */
app.get('/api/brief/unseen', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ count: 0 });
  if (requireTerms(c, user)) return c.json({ count: 0 });
  try {
    const { permitted } = await visibleRecommendations(user);
    // row-cap: one profile, by id.
    const { data: prof, error } = await supabaseAdmin.from('profiles').select('brief_seen_at').eq('id', user.id).maybeSingle();
    if (error) console.warn(`[brief] cannot read brief_seen_at (migration 063?): ${error.message}`);
    return c.json({ count: unseenCount(permitted, error ? null : prof?.brief_seen_at ?? null) });
  } catch (e: any) {
    console.warn(`[brief] unseen count failed: ${e?.message ?? e}`);
    return c.json({ count: 0 });
  }
});

/** Opening the brief page clears the badge, on every device this person uses. */
app.post('/api/brief/seen', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);
  const { error } = await supabaseAdmin.from('profiles').update({ brief_seen_at: new Date().toISOString() }).eq('id', user.id);
  if (error) {
    console.warn(`[brief] cannot stamp brief_seen_at (migration 063?): ${error.message}`);
    return c.json({ ok: false });
  }
  return c.json({ ok: true });
});

app.get('/api/recommendations', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  // A briefing is the densest commercial document this app produces — margins,
  // wage lines, supplier names. If anything is behind the terms, this is.
  const gated = requireTerms(c, user);
  if (gated) return gated;

  let permitted: any[], withheld: number;
  try {
    ({ permitted, withheld } = await visibleRecommendations(user));
  } catch (e: any) {
    return c.json({ error: e?.message ?? 'Could not read recommendations' }, 400);
  }

  return c.json({
    withheld_for_role: withheld > 0 ? withheld : undefined,
    recommendations: permitted.map((r: any) => ({
      ...r,
      // Stored as SVG, so a chart drawn before the light look is repainted here.
      charts: relightCharts(r.charts),
      venue: r.venues?.name ?? 'Unknown venue',
      /**
       * The QUERIES behind the claim, not the rows they returned. Re-runnable
       * rather than reproduced — say which, so a reader knows what they are
       * looking at.
       */
      evidence_note: 'The queries this rests on. Re-run them to check the figures.',
    })),
  });
});

/**
 * What happened to a recommendation, and whether it was any good.
 *
 * TWO INDEPENDENT FIELDS. "I did it" and "this was worth reading" are different
 * facts: advice can be acted on and turn out wrong, and good advice can be
 * right and impractical this month. Collapsing them would make the only measure
 * of whether this feature works unreadable.
 */
app.post('/api/recommendations/:id/rate', async (c) => {
  const user = await requireAuth(c);
  if (!user) return c.json({ error: 'Not authenticated. Please log in.' }, 401);

  const { status, rating, feedback } = await c.req.json().catch(() => ({}));

  if (status !== undefined && !['new', 'acted_on', 'dismissed'].includes(status)) {
    return c.json({ error: 'status must be new, acted_on or dismissed' }, 400);
  }
  if (rating !== undefined && rating !== null && !['useful', 'not_useful', 'wrong'].includes(rating)) {
    return c.json({ error: 'rating must be useful, not_useful or wrong' }, 400);
  }

  // Which venue is this, and may they touch it. Checked before the write
  // rather than trusted to the id in the URL.
  const { data: row } = await supabaseAdmin
    .from('recommendations')
    .select('venue_id')
    .eq('id', c.req.param('id'))
    .maybeSingle();

  if (!row) return c.json({ error: 'No such recommendation.' }, 404);
  if (!user.isOwner && !user.venues.some(v => v.venue_id === (row as any).venue_id)) {
    return c.json({ error: 'You do not have access to that venue.' }, 403);
  }

  const patch: Record<string, any> = { rated_by: user.id, rated_at: new Date().toISOString() };
  if (status !== undefined) patch.status = status;
  if (rating !== undefined) patch.rating = rating;
  if (typeof feedback === 'string') patch.feedback = feedback.slice(0, 2000);

  const { error } = await supabaseAdmin
    .from('recommendations')
    .update(patch)
    .eq('id', c.req.param('id'));

  if (error) return c.json({ error: error.message }, 400);
  // The list is cached; a "done" that did not show until the next refresh
  // would read as the button not working.
  recommendationsCache.clear();
  return c.json({ ok: true });
});

/** Approve, reject, or retire a note. Owner only. */
app.post('/admin/api/notes/:noteId/review', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { status, confidence, portability, review_by, note } = await c.req.json();
  if (!['approved', 'rejected', 'retired'].includes(status)) {
    return c.json({ error: 'status must be approved, rejected or retired' }, 400);
  }

  // A reviewer may correct the note as they approve it -- that edit is the
  // senior's judgment being applied, which is the whole point of the queue.
  const update: Record<string, unknown> = { status };
  if (typeof note === 'string' && note.trim()) update.note = note.trim();
  if (confidence) update.confidence = confidence;
  if (portability) update.portability = portability;
  if (review_by !== undefined) update.review_by = review_by || null;

  const { data, error } = await supabaseAdmin
    .from('venue_notes')
    .update(update)
    .eq('id', c.req.param('noteId'))
    .select(NOTE_FIELDS)
    .single();

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ note: data });
});

app.delete('/admin/api/notes/:noteId', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { error } = await supabaseAdmin
    .from('venue_notes')
    .delete()
    .eq('id', c.req.param('noteId'));

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ ok: true });
});

app.get('/admin/api/venues', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  // row-cap: one row per venue.
  const { data } = await supabaseAdmin.from('venues').select('id, name, slug');
  return c.json({ venues: data ?? [] });
});

/**
 * One-off closures (migration 067, Khai, 10 Nov 2026): days a venue was or will
 * be shut beyond its regular closed weekday, with the reason. Owners only, like
 * the rest of Settings. A date already listed for that venue is updated rather
 * than duplicated. Read by the tools, the dashboard, the daily report and the
 * ingest watchdog -- see src/lib/venue-closures.ts.
 */
app.get('/admin/api/closures', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const { data, error } = await selectAll(() => supabaseAdmin
    .from('venue_closures')
    .select('id, venue_id, closed_on, reason, created_at')
    .order('closed_on', { ascending: false }));
  if (error) {
    return c.json({ error: /venue_closures/.test(error.message)
      ? 'Closures are not set up yet: run migration 067_venue_closures.sql in Supabase.'
      : error.message }, 500);
  }
  return c.json({ closures: data });
});

app.post('/admin/api/closures', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const b = await c.req.json<any>().catch(() => ({}));
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (typeof b.venue_id !== 'string' || !b.venue_id) return c.json({ error: 'Choose a venue.' }, 400);
  if (typeof b.closed_on !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.closed_on)) return c.json({ error: 'Choose a date.' }, 400);
  if (!reason) return c.json({ error: 'Say why it was closed, e.g. "Deepavali".' }, 400);
  if (reason.length > 200) return c.json({ error: 'Keep the reason under 200 characters.' }, 400);
  const { error } = await supabaseAdmin.from('venue_closures').upsert(
    { venue_id: b.venue_id, closed_on: b.closed_on, reason, created_by: user.id },
    { onConflict: 'venue_id,closed_on' },
  );
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

app.delete('/admin/api/closures/:id', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const { error } = await supabaseAdmin.from('venue_closures').delete().eq('id', c.req.param('id'));
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

/**
 * The account map: what each venue's ledger name means everywhere else.
 *
 * Returns the mapping AND the accounts that have no row in it. The second list
 * is the point -- an unmapped account resolves to its own name, which merges
 * nothing and moves no figure, but it also will not match the equivalent
 * account at another venue. That is invisible in an answer, so it has to be
 * visible here.
 */
/**
 * Fee months somebody has explained, and the act of explaining one.
 *
 * OWNER ONLY to write, because this silences a control. Who decided a month was
 * fine, and why, is the entire value of the row -- an anonymous acknowledgement
 * would be indistinguishable from the check having been quietly disabled.
 */
app.get('/admin/api/fee-acknowledgements', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { data, error } = await selectAll(() => supabaseAdmin
    .from('fee_acknowledgements')
    .select('id, venue_id, period_start, account_name, reason, created_at, venues(name)')
    .order('period_start', { ascending: false }));

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ acknowledgements: data ?? [] });
});

app.post('/admin/api/fee-acknowledgements', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { venue_id, period_start, account_name, reason } = await c.req.json();
  if (!venue_id || !period_start) return c.json({ error: 'venue_id and period_start are required' }, 400);
  // The reason is the point. An acknowledgement with no explanation tells a
  // future reader only that somebody wanted the warning gone.
  if (!reason || !String(reason).trim()) return c.json({ error: 'A reason is required — the briefing states it instead of going silent' }, 400);

  const { data, error } = await supabaseAdmin
    .from('fee_acknowledgements')
    .upsert({
      venue_id,
      period_start,
      account_name: account_name || null,
      reason: String(reason).trim(),
      acknowledged_by: user.id,
    }, { onConflict: 'venue_id,period_start,account_name' })
    .select()
    .single();

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ acknowledgement: data });
});

app.delete('/admin/api/fee-acknowledgements/:id', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { error } = await supabaseAdmin
    .from('fee_acknowledgements')
    .delete()
    .eq('id', c.req.param('id'));

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ ok: true });
});

app.get('/admin/api/account-map', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const [{ data: mappings }, { data: venues }] = await Promise.all([
    selectAll(() => supabaseAdmin
      .from('account_map')
      .select('id, venue_id, account_name, canonical_account, business_line, notes, confirmed_at')
      .order('account_name', { ascending: true })),
    // row-cap: one row per venue.
    supabaseAdmin.from('venues').select('id, name, slug'),
  ]);

  /**
   * Every account the ledger actually holds, so "missing from the map" can be
   * computed rather than assumed.
   *
   * READ FROM A VIEW THAT DOES THE DISTINCT (migration 049), because the
   * obvious version of this was silently wrong. It selected from
   * profit_and_loss directly with no paging, and PostgREST caps a response at
   * 1,000 rows — three venues over two years is several thousand, so any
   * account appearing only outside that first page was reported as MAPPED when
   * nobody had mapped it. A list whose whole job is to say what still needs
   * attention was quietly short, and nothing said so.
   *
   * Same cap as BUILD_LOG 1.x, and as the comment on fetchAccountMap() that
   * says it has cost this project data four times.
   */
  // A view with no id column, so paged on its own unique pair instead.
  let { data: ledger, error: ledgerError } = await readAllPages<any>((from, to) => supabaseAdmin
    .from('profit_and_loss_accounts')
    .select('venue_id, account_name')
    .order('venue_id').order('account_name')
    .range(from, to))
    .then(data => ({ data, error: null as { message: string } | null }),
          (e: any) => ({ data: null as any[] | null, error: { message: String(e?.message ?? e) } }));

  /**
   * FALLS BACK IF THE VIEW IS NOT THERE YET, loudly.
   *
   * A deploy reaches Railway the moment the branch is pushed; a migration is
   * run by a person, afterwards. Between the two this view does not exist, and
   * without this the account map would show an empty "unmapped" list — which
   * reads as "everything is mapped" and is the most misleading possible answer.
   * Same rule as warnSchema() and the terms gate: a degraded feature beats a
   * wrong one presented as fine.
   *
   * The fallback is the OLD query, truncation and all, so the page keeps
   * working until migration 049 is run. It says so every time, because an
   * unapplied migration that nothing reports is how this project has been
   * caught before.
   */
  if (ledgerError) {
    console.error(
      `[account-map] profit_and_loss_accounts is unavailable (${ledgerError.message}). ` +
      'Run migration 049. Falling back to a direct read, which PostgREST caps at ' +
      '1,000 rows — the unmapped list below may be INCOMPLETE until then.',
    );
    const fallback = await selectAll(() => supabaseAdmin
      .from('profit_and_loss')
      .select('venue_id, account_name')
      .eq('is_summary', false));
    ledger = fallback.data;
  }

  /**
   * Say so if either read came back at the cap.
   *
   * The view removes the truncation we know about; it does not make the cap go
   * away. Both of these answers are small today — about sixty accounts a venue
   * — and both grow with customers, and a truncated read here does not look
   * like an error: it produces a SHORTER list of unmapped accounts, which reads
   * as good news. This is the cheapest possible way to make that visible, and
   * when it fires the fix is a paging loop like fetchAccountMap's.
   */
  for (const [name, rows] of [['account_map', mappings], ['ledger accounts', ledger]] as const) {
    if ((rows?.length ?? 0) >= 1000) {
      console.warn(
        `[account-map] ${name} came back with ${rows!.length} rows — at or over PostgREST's ` +
        '1,000-row cap. The unmapped list below is incomplete. Add a paging loop.',
      );
    }
  }

  const mapped = new Set((mappings ?? []).map(m => `${m.venue_id}|${m.account_name}`));
  const unmapped: Array<{ venue_id: string; account_name: string }> = [];
  const seen = new Set<string>();
  for (const row of ledger ?? []) {
    const key = `${row.venue_id}|${row.account_name}`;
    if (mapped.has(key) || seen.has(key) || !row.account_name) continue;
    seen.add(key);
    unmapped.push({ venue_id: row.venue_id, account_name: row.account_name });
  }

  return c.json({ mappings: mappings ?? [], venues: venues ?? [], unmapped });
});

app.put('/admin/api/account-map', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const body = await c.req.json<{
    venue_id: string;
    account_name: string;
    canonical_account: string;
    business_line?: string;
    notes?: string;
  }>();

  if (!body.venue_id || !body.account_name || !body.canonical_account) {
    return c.json({ error: 'venue_id, account_name and canonical_account are required' }, 400);
  }

  // Stamped with who decided. Every mapping table in this system carries its
  // provenance, because a mapping nobody can trace is one nobody can question.
  const { error } = await supabaseAdmin
    .from('account_map')
    .upsert({
      venue_id: body.venue_id,
      account_name: body.account_name,
      canonical_account: body.canonical_account,
      business_line: body.business_line?.trim() || 'main',
      notes: body.notes ?? null,
      confirmed_by: user.id,
      confirmed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'venue_id,account_name' });

  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

app.get('/admin/api/system', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const days = Number(c.req.query('days') ?? 3);

  /**
   * Four independent checks, run TOGETHER and each allowed to fail ALONE.
   *
   * They ran one after another with no error handling, so the panel waited for
   * the sum of four Tokyo round trips, and any one throwing turned the whole
   * response into an error page the admin page could not read -- leaving the
   * top of the Attention tab blank with no reason given (Khai, 8 Oct 2026: "it
   * doesn't load it all, just the bottom part"). A failed check is now named
   * in `failures`, and the rest still arrive.
   *
   * Why each check exists is unchanged: social freshness and table protection
   * are here because this is the one page an owner reliably looks at (see
   * socialFreshness() and rlsAudit()).
   */
  const failures: string[] = [];
  const settle = async <T>(label: string, work: () => Promise<T>): Promise<T | null> => {
    try { return await work(); } catch (e: any) {
      const message = `${label}: ${e?.message ?? e}`;
      console.error(`[admin/system] ${message}`);
      failures.push(message);
      return null;
    }
  };
  const [report, recentLogs, social, rls] = await Promise.all([
    settle('data gaps', () => checkDataGaps(days)),
    settle('recent ingestions', async () => {
      // row-cap: the twenty most recent, by design.
      const { data, error } = await supabaseAdmin
        .from('ingestion_log')
        .select('filename, report_type, status, row_count, created_at, business_date')
        .order('created_at', { ascending: false })
        .limit(20);
      if (error) throw new Error(error.message);
      return data ?? [];
    }),
    settle('social ingest', () => socialFreshness()),
    settle('table protection', () => rlsAudit()),
  ]);

  return c.json({
    ...(report ?? {}),
    // Unknown, not "no gaps": a failed check must never read as a clean one.
    gaps_checked: report !== null,
    recent_ingestions: recentLogs ?? [],
    social,
    rls,
    failures,
  });
});

// --- Watchdog (public for monitoring) ---

// --- Xero OAuth ---
//
// Owner-only to start, and the callback is protected by a signed state value
// rather than a session, because Xero redirects the browser back with no
// Authorization header. That is normal for OAuth; the state is what stops
// someone handing an operator a crafted callback URL and attaching their own
// Xero organisation to this installation.

function xeroRedirectUri(): string {
  return process.env.XERO_REDIRECT_URI
    ?? 'https://eyeofsauron-production.up.railway.app/xero/callback';
}

/**
 * Returns the URL to send the operator to, rather than redirecting.
 *
 * The admin page holds a bearer token and cannot attach it to a browser
 * navigation, so it fetches this and sets window.location itself. Passing the
 * session token in a query string instead would put it in every proxy and
 * access log between here and Xero.
 */
app.get('/xero/connect', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const clientId = process.env.XERO_CLIENT_ID;
  if (!clientId) return c.json({ error: 'XERO_CLIENT_ID is not set' }, 500);

  try {
    const state = newState(loadKey(process.env.XERO_TOKEN_KEY), Date.now());
    // Xero rejects the whole consent request with `invalid_scope` and never
    // says which scope it disliked, so the list has to be visible somewhere.
    console.log(`Xero authorize requested with scopes: ${XERO_SCOPES}`);
    return c.json({ url: buildAuthorizeUrl(clientId, xeroRedirectUri(), state) });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

app.get('/xero/callback', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const denied = c.req.query('error');

  // The operator can decline on Xero's consent screen. That is a normal
  // outcome, not a failure to debug.
  if (denied) return c.html(`<p>Xero connection cancelled (${denied}). You can close this tab.</p>`, 400);
  if (!code || !state) return c.html('<p>Missing code or state from Xero.</p>', 400);

  try {
    const key = loadKey(process.env.XERO_TOKEN_KEY);
    if (!verifyState(key, state, Date.now())) {
      return c.html('<p>This authorization link is invalid or has expired. Start again from the admin page.</p>', 400);
    }

    const tokens = await exchangeCode(code, xeroRedirectUri());
    const tenants = await fetchTenants(tokens.access_token);
    if (tenants.length === 0) {
      return c.html('<p>Xero reported no organisations for this login. Check the account has access to at least one organisation.</p>', 400);
    }

    await storeConnection(tenants, tokens);

    // Named, not counted: the operator has to recognise these to map them, and
    // the names are legal entities that will not match venue names.
    const list = tenants.map(t => `<li>${t.tenantName}</li>`).join('');
    return c.html(
      `<h3>Xero connected</h3><p>Organisations now available:</p><ul>${list}</ul>` +
      `<p>Each still needs mapping to a venue before anything is ingested — nothing is assumed from the name.</p>`,
    );
  } catch (e: any) {
    return c.html(`<h3>Xero connection failed</h3><pre>${e.message}</pre>`, 500);
  }
});

/** Connected organisations and their venue mapping. Owner only. */
/**
 * What Meta accounts can this token actually reach?
 *
 * Not run on page load: it is several Graph calls and a probe per Instagram
 * account. Triggered from the admin page when someone is actually setting this
 * up, which is the only time the answer changes.
 */
app.get('/admin/api/meta/discover', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  try {
    const result = await discoverAccounts({ probe: c.req.query('probe') !== '0' });
    return c.json(result);
  } catch (e: any) {
    // A missing token throws rather than returning an empty list, and the
    // message says what to do about it -- surface it as-is.
    return c.json({ accounts: [], errors: [String(e?.message ?? e)] });
  }
});

/**
 * What does StaffAny give us today?
 *
 * A button rather than a terminal command, and that is the whole reason it
 * exists here. Everything else in this system ships through GitHub and runs on
 * Railway; this was the one diagnostic that needed a local clone, a CLI login
 * and a key on somebody's laptop. Railway has no clean way to run a one-off --
 * a service with no cron restarts on exit and crash-loops, and repointing a
 * scheduled service's start command is what left Ingest-Meta running the
 * classifier for eleven days while showing green.
 *
 * Not on page load: it is nine calls to a third party. It is run when setting
 * up, and each time StaffAny changes something -- which they have said they
 * will, since the v2 experimental endpoints are untested on their side and they
 * are planning that testing now.
 */
app.get('/admin/api/staffany/probe', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const key = process.env.STAFFANY_API_KEY;
  // Named plainly. A missing variable and a refused token produce the same
  // empty page otherwise, and only one of them is fixed on Railway.
  if (!key) {
    return c.json({ error: 'STAFFANY_API_KEY is not set on this service. Add it as a sealed variable on the web service, not only on the job that first used it.' }, 400);
  }

  try {
    return c.json(await probeStaffAny({
      key,
      start: c.req.query('start'),
      end: c.req.query('end'),
    }));
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 500);
  }
});

/**
 * The StaffAny section mapping: which venue, and kitchen or floor.
 *
 * The same shape as the Xero tenant mapping and `revel_venue_keys`, and here
 * for the same reason. Two of the three legal entities behind these venues are
 * called "Potus" and "Craig Place 20", so nothing in this system resolves a
 * source key to a venue by matching on a name -- and a section guessed into the
 * wrong venue would put another venue's labour cost onto this venue's margin
 * comparison, which is a wrong number that looks entirely reasonable.
 */
app.get('/admin/api/staffany/sections', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  // row-cap: a few dozen roster sections across the group.
  const { data, error } = await supabaseAdmin
    .from('staffany_sections')
    .select('staffany_section_id, section_name, section_tag, venue_id, area, confirmed_at')
    .order('section_name');

  if (error) return c.json({ error: error.message }, 500);
  return c.json({ sections: data ?? [] });
});

/**
 * Pull the section list from StaffAny so it can be mapped.
 *
 * A BUTTON rather than a side effect of loading the page, and rather than
 * something only the ingest does. The ingest records sections too, but that
 * created a circle: nothing can be mapped until the sections exist, the ingest
 * is what creates them, and the ingest refuses to run with nothing mapped. The
 * way out should not be "run the job and ignore the error it prints".
 *
 * Not folded into the probe either, which says on its own face that it writes
 * nothing. A diagnostic that quietly wrote would make its own claim false.
 *
 * It updates the NAME and TAG only. venue_id and area are never touched here,
 * so a rename in StaffAny cannot silently unmap a section somebody confirmed.
 */
app.post('/admin/api/staffany/sections/refresh', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const key = process.env.STAFFANY_API_KEY;
  if (!key) return c.json({ error: 'STAFFANY_API_KEY is not set on this service.' }, 400);

  try {
    const sections = await fetchSections(key);
    for (const s of sections) {
      const { error } = await supabaseAdmin
        .from('staffany_sections')
        .upsert(
          { staffany_section_id: s.id, section_name: s.name, section_tag: s.tag },
          { onConflict: 'staffany_section_id' },
        );
      if (error) return c.json({ error: error.message }, 500);
    }
    return c.json({ ok: true, recorded: sections.length });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 500);
  }
});

app.put('/admin/api/staffany/sections', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { staffany_section_id, venue_id, area } = await c.req.json();
  if (!staffany_section_id) return c.json({ error: 'staffany_section_id is required' }, 400);

  // GROUP is a real answer, not a fallback. The Dandy Collection section
  // carries group staff, and folding it into either half of a venue would
  // corrupt the very split it exists to measure.
  if (area !== null && !['BOH', 'FOH', 'GROUP'].includes(area)) {
    return c.json({ error: 'area must be BOH, FOH or GROUP' }, 400);
  }

  /**
   * GROUP carries no venue and is still confirmed.
   *
   * A section is decided when somebody has said what it IS, which for the group
   * section means area GROUP and deliberately no venue -- those hours are
   * worked across every venue and are never allocated to one. Requiring a venue
   * to count as confirmed would leave the one section we have decided about
   * looking exactly like the one nobody had touched, and an unmapped section is
   * never ingested.
   */
  const isGroup = area === 'GROUP';
  const confirmed = isGroup || Boolean(venue_id && area);

  const { error } = await supabaseAdmin
    .from('staffany_sections')
    .update({
      venue_id: isGroup ? null : (venue_id || null),
      area: area || null,
      // Who confirmed it and when, because this is a judgement rather than a
      // fact and somebody may need to ask them about it later.
      confirmed_at: confirmed ? new Date().toISOString() : null,
      confirmed_by: confirmed ? user.id : null,
    })
    .eq('staffany_section_id', staffany_section_id);

  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

/**
 * Ask Meta which metric names it will accept, per mapped account.
 *
 * One call per candidate per form, so it is slow and deliberately manual. It is
 * run when setting up or when a metric starts failing, not on a schedule.
 */
app.post('/admin/api/meta/probe-metrics', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  // row-cap: a handful of social accounts per venue.
  const { data: accounts } = await supabaseAdmin
    .from('social_accounts')
    .select('platform, account_id, account_name')
    .not('venue_id', 'is', null)
    .eq('is_active', true);

  if (!accounts || accounts.length === 0) {
    return c.json({ results: [], error: 'No Meta accounts are mapped to a venue yet.' });
  }

  // One account per platform is enough: the vocabulary is a property of the
  // platform, not of the account. Probing all six would be six times the calls
  // for the same answer.
  const seen = new Set<string>();
  const results = [];
  for (const a of accounts) {
    if (seen.has(a.platform)) continue;
    seen.add(a.platform);
    try {
      const probes = await probeMetrics(a.platform, a.account_id);
      // When nothing we guessed was accepted, stop guessing and ask. Meta's
      // rejection of a nonsense name lists the names it does accept.
      const hint = probes.some(p => p.ok) ? null : await askMetaForValidMetrics(a.account_id);
      results.push({ platform: a.platform, account_name: a.account_name, probes, hint });
    } catch (e: any) {
      results.push({ platform: a.platform, account_name: a.account_name, probes: [], error: redactTokens(String(e?.message ?? e)) });
    }
  }

  return c.json({ results });
});

/**
 * Return Graph's raw response for one metric, unparsed.
 *
 * The probe answers "will Meta accept this name". It does not answer "what
 * shape comes back", and total_value metrics return an aggregate for the whole
 * window rather than a daily series. Storing one of those against a single
 * business_date would file a month's total as a day's figure -- a wrong number
 * that looks entirely reasonable.
 *
 * So: look at the actual JSON before writing the parser for it.
 */
app.get('/admin/api/meta/sample', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const platform = c.req.query('platform') ?? 'instagram';
  const metric = c.req.query('metric') ?? 'views';
  const form = c.req.query('form') ?? 'total_value';
  const days = Math.min(Math.max(Number(c.req.query('days')) || 3, 1), 10);

  const { data: account } = await supabaseAdmin
    .from('social_accounts')
    .select('account_id, account_name')
    .eq('platform', platform)
    .not('venue_id', 'is', null)
    .limit(1)
    .maybeSingle();

  if (!account) return c.json({ error: `No mapped ${platform} account to sample.` });

  const until = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

  try {
    const raw = await fetchInsights(
      account.account_id, [metric], since, until,
      form === 'total_value' ? 'total_value' : undefined,
    );
    // Graph echoes the access token back inside paging.next / paging.previous.
    // Never return a Graph response unfiltered.
    return c.json({ account: account.account_name, metric, form, since, until, raw: redactTokens(raw) });
  } catch (e: any) {
    return c.json({ account: account.account_name, metric, form, since, until, error: redactTokens(String(e?.message ?? e)) });
  }
});

/**
 * Measure which day a total_value figure belongs to, rather than assuming it.
 * See calibrateDayAlignment -- an off-by-one here reconciles perfectly and is
 * still wrong on every single day.
 */
app.get('/admin/api/meta/calibrate', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { data: account } = await supabaseAdmin
    .from('social_accounts')
    .select('account_id, account_name')
    .eq('platform', 'instagram')
    .not('venue_id', 'is', null)
    .limit(1)
    .maybeSingle();

  if (!account) return c.json({ error: 'No mapped Instagram account to calibrate against.' });

  try {
    return c.json({ account: account.account_name, ...(await calibrateDayAlignment(account.account_id)) });
  } catch (e: any) {
    return c.json({ account: account.account_name, error: redactTokens(String(e?.message ?? e)) });
  }
});

/**
 * Attach a Meta account to a venue. Confirmed by a human, never inferred.
 *
 * "superfirangi" is Firangi Superstar and "fatprincesg" is Fat Prince, which
 * looks obvious enough to automate -- and that is exactly the reasoning that
 * produced BUILD_LOG 2.2. A handle is not a venue name, and the one time it is
 * not obvious is the time the figures land against the wrong business.
 */
app.post('/admin/api/meta/map', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const body = await c.req.json().catch(() => ({}));
  const { platform, account_id, account_name, venue_id } = body ?? {};

  if (typeof platform !== 'string' || typeof account_id !== 'string' || !account_id) {
    return c.json({ error: 'platform and account_id are required' }, 400);
  }
  if (typeof venue_id !== 'string' || !venue_id) {
    return c.json({ error: 'venue_id is required' }, 400);
  }

  const { error } = await supabaseAdmin
    .from('social_accounts')
    .upsert(
      { platform, account_id, account_name: account_name ?? null, venue_id, is_active: true },
      { onConflict: 'platform,account_id' },
    );

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ mapped: { platform, account_id, venue_id } });
});

/**
 * Pull social metrics for every mapped account over a date range.
 *
 * One account failing does not stop the others, and each result carries its own
 * error, because "the run failed" tells nobody which venue lost a week.
 */
app.post('/admin/api/meta/ingest', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const body = await c.req.json().catch(() => ({}));
  const days = Math.min(Math.max(Number(body?.days) || 30, 1), 90);
  const until = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

  // row-cap: a handful of social accounts per venue.
  const { data: accounts } = await supabaseAdmin
    .from('social_accounts')
    .select('platform, account_id, account_name, venue_id')
    .not('venue_id', 'is', null)
    .eq('is_active', true);

  if (!accounts || accounts.length === 0) {
    return c.json({ results: [], error: 'No Meta accounts are mapped to a venue yet.' });
  }

  const results = [];
  for (const a of accounts) {
    try {
      results.push({ account_name: a.account_name, ...(await ingestMetaInsights(a.platform, a.account_id, since, until)) });
    } catch (e: any) {
      results.push({
        account_name: a.account_name,
        platform: a.platform,
        account_id: a.account_id,
        stored: false,
        error: String(e?.message ?? e),
      });
    }
  }

  return c.json({ since, until, results });
});

app.get('/admin/api/xero/connections', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  // row-cap: one Xero organisation per venue.
  const { data } = await supabaseAdmin
    .from('xero_connections')
    .select('id, tenant_id, tenant_name, venue_id, status, last_error, connected_at, last_refreshed_at, venues(name, slug)')
    .order('connected_at', { ascending: false });

  return c.json({ connections: data ?? [] });
});

/** Map a Xero organisation to a venue. Confirmed by a human, never inferred. */
app.post('/admin/api/xero/connections/:id/venue', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { venue_id } = await c.req.json();
  if (!venue_id) return c.json({ error: 'venue_id required' }, 400);

  const { data, error } = await supabaseAdmin
    .from('xero_connections')
    .update({ venue_id, status: 'active', updated_at: new Date().toISOString() })
    .eq('id', c.req.param('id'))
    .select('id, tenant_id, tenant_name, venue_id, status')
    .single();

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ connection: data });
});

/**
 * Pull a P&L period for one connected organisation.
 *
 * Returns the reconciliation result whether or not it stored anything: a
 * period that failed the check is the single most important thing to surface,
 * because the alternative is a plausible wrong P&L nobody questions.
 */
app.post('/admin/api/xero/ingest', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { tenant_id, from_date, to_date } = await c.req.json();
  if (!tenant_id || !from_date || !to_date) {
    return c.json({ error: 'tenant_id, from_date and to_date are required' }, 400);
  }

  try {
    const result = await ingestProfitAndLoss(tenant_id, from_date, to_date);
    return c.json(result, result.stored ? 200 : 422);
  } catch (e: any) {
    return c.json({ error: e.message }, 400);
  }
});

/** Unresolved reconciliation alerts, newest first. Owner only. */
/**
 * The counts behind the admin tabs' badges.
 *
 * WHY THIS EXISTS. The admin console now loads a tab's data only when that tab
 * is opened, which makes the page fast and creates one problem: if nothing
 * loads until you click, nothing can TELL you a tab needs attention. A review
 * queue nobody can see is one that grows, and an alert that has to be hunted
 * for is one nobody hunts for. Lazy tabs without this are faster and worse.
 *
 * COUNTS, NEVER ROWS. This runs on every page load, so it must stay cheap
 * enough to be worth keeping — `head: true` sends no body at all and Postgres
 * answers from a count rather than a scan. The tab the number belongs to
 * fetches the actual rows when somebody opens it.
 *
 * A FAILING COUNT RETURNS ZERO RATHER THAN FAILING THE REQUEST. These are
 * hints on a tab; one unavailable table should cost its own badge, not the
 * page. Each is logged, because a badge silently stuck at zero is the same
 * class of defect as the gaps this codebase keeps finding — it looks exactly
 * like good news.
 */
app.get('/admin/api/summary', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const count = async (
    label: string,
    build: () => PromiseLike<{ count: number | null; error: { message: string } | null }>,
  ): Promise<number> => {
    try {
      const { count: n, error } = await build();
      if (error) {
        console.warn(`[summary] could not count ${label}: ${error.message}`);
        return 0;
      }
      return n ?? 0;
    } catch (e: any) {
      console.warn(`[summary] could not count ${label}: ${e?.message ?? e}`);
      return 0;
    }
  };

  // The window the System Health panel itself uses, so the badge and the panel
  // cannot disagree about what counts as recent.
  const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

  /**
   * Bounded deliberately: this runs on every admin page load, so it reads the
   * same short window the panel does and nothing more. A failure to read it is
   * zero, like every other count here — a missing badge beats a dead page.
   */
  const unresolvedIngestionErrors = async (sinceISO: string): Promise<number> => {
    try {
      const [{ data: failures }, { data: successes }] = await Promise.all([
        selectAll(() => supabaseAdmin
          .from('ingestion_log')
          .select('venue_id, venue_key, report_type, business_date, filename, created_at')
          .not('status', 'in', '(success,closed)')
          .gte('created_at', sinceISO)),
        // Every hourly sync writes a success row, so this passes 1,000 within days.
        selectAll(() => supabaseAdmin
          .from('ingestion_log')
          .select('venue_id, venue_key, report_type, business_date, filename, created_at')
          .eq('status', 'success')
          .gte('created_at', sinceISO)),
      ]);
      return countUnresolved(failures ?? [], successes ?? []);
    } catch (e: any) {
      console.warn(`[summary] could not count unresolved ingestion errors: ${e?.message ?? e}`);
      return 0;
    }
  };

  const [alerts, pendingNotes, ingestionErrors, newReports] = await Promise.all([
    // `.eq('resolved', false)` is what /admin/api/alerts uses. Matched exactly,
    // because a badge that counts differently from the panel it points at is
    // worse than no badge.
    count('open alerts', () =>
      supabaseAdmin
        .from('reconciliation_alerts')
        .select('id', { count: 'exact', head: true })
        .eq('resolved', false)),
    count('pending notes', () =>
      supabaseAdmin
        .from('venue_notes')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending')),
    /**
     * UNRESOLVED failures only, which is why this one is not a count query.
     *
     * A failure a later run has already repaired must not sit on the badge:
     * the SevenRooms auth error of 29 Sep was still being shown as something to
     * do on 3 Oct, four days after the missed data had been re-read. The panel
     * now marks those resolved, and a badge that counted them anyway would
     * disagree with the panel it points at — the exact fault this file already
     * guards against for the alert count.
     *
     * Not `status = 'error'` either: checkDataGaps() counts anything that is
     * neither `success` nor `closed`, because 'closed' is a normal outcome for
     * a venue that does not trade that day and the failure statuses are not all
     * spelled 'error'.
     */
    unresolvedIngestionErrors(since),
    // Reports nobody has looked at yet: the badge on the Reports tab.
    count('new reports', () =>
      supabaseAdmin
        .from('issue_reports')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'new')),
  ]);

  return c.json({ alerts, pending_notes: pendingNotes, ingestion_errors: ingestionErrors, new_reports: newReports });
});

app.get('/admin/api/alerts', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const [{ data }, { data: recentOps }] = await Promise.all([
    selectAll(() => supabaseAdmin
      .from('reconciliation_alerts')
      .select('id, venue_id, business_date, alert_type, monday_gross, revel_gross, difference, old_meal_periods, new_meal_periods, created_at, venues(name)')
      .eq('resolved', false)
      .order('business_date', { ascending: false })),
    // The key each venue's Revel files currently carry, from the latest loads,
    // so a card can name the exact file to re-upload.
    supabaseAdmin
      .from('ingestion_log')
      .select('venue_id, venue_key')
      .eq('report_type', 'operations')
      .eq('status', 'success')
      .not('venue_key', 'is', null)
      .order('created_at', { ascending: false })
      .limit(60),
  ]);
  const keyByVenue = new Map<string, string>();
  for (const r of (recentOps ?? []) as any[]) {
    if (r.venue_id && r.venue_key && !keyByVenue.has(r.venue_id)) keyByVenue.set(r.venue_id, r.venue_key);
  }
  const revelFileFor = (venueId: string, date: string): string | null => {
    const key = keyByVenue.get(venueId);
    if (!key) return null;
    const next = new Date(`${date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return `Operations_Report_${key}_${date}_${next.toISOString().slice(0, 10)}.csv`;
  };

  // One card per finding, not per row.
  //
  // De-duplication at write time only stops NEW duplicates. Alerts raised
  // before it existed sit in the table several deep for a single issue -- Neon
  // Pigeon, 30 July was four identical cards -- which buries the real findings
  // under repeats of one of them and makes the list something nobody reads.
  //
  // Say what actually moved, too. "Something changed on 30 July" leaves someone
  // diffing two boards by eye; the gap between a $2 service-charge correction
  // and a $4,000 revenue edit is what decides whether to investigate.
  const grouped = new Map<string, any>();
  for (const a of (data ?? []) as any[]) {
    const key = `${a.venue_id}|${a.business_date}|${a.alert_type}`;
    const seen = grouped.get(key);
    if (seen) { seen.duplicates++; continue; }
    grouped.set(key, {
      id: a.id,
      duplicates: 1,
      venue: a.venues?.name ?? 'Unknown venue',
      business_date: a.business_date,
      alert_type: a.alert_type,
      monday_gross: a.monday_gross,
      revel_gross: a.revel_gross,
      difference: a.difference,
      created_at: a.created_at,
      changes: a.alert_type === 'post_lock_change'
        ? summarisePostLockChange(a.old_meal_periods, a.new_meal_periods)
        : [],
      revel_file: a.alert_type === 'reconciliation_failed' ? revelFileFor(a.venue_id, a.business_date) : null,
    });
  }

  // For a "changed after close" card: does the corrected board now agree with
  // Revel? That is what decides whether applying it needs a second look.
  const postLock = [...grouped.values()].filter(g => g.alert_type === 'post_lock_change');
  if (postLock.length > 0) {
    const latestNew = new Map<string, { at: string; mp: unknown }>();
    for (const a of (data ?? []) as any[]) {
      if (a.alert_type !== 'post_lock_change') continue;
      const key = `${a.venue_id}|${a.business_date}`;
      const seen = latestNew.get(key);
      if (!seen || a.created_at > seen.at) latestNew.set(key, { at: a.created_at, mp: a.new_meal_periods });
    }
    const venueIds = [...new Set((data ?? []).map((a: any) => a.venue_id))];
    const dates = [...new Set(postLock.map(g => g.business_date))];
    const { data: days } = await selectAll(() => supabaseAdmin
      .from('daily_operations')
      .select('venue_id, business_date, data_source, gross_sales')
      .in('venue_id', venueIds)
      .in('business_date', dates));
    const dayOf = new Map((days ?? []).map((d: any) => [`${d.venue_id}|${d.business_date}`, d]));
    for (const a of (data ?? []) as any[]) {
      if (a.alert_type !== 'post_lock_change') continue;
      const g = grouped.get(`${a.venue_id}|${a.business_date}|${a.alert_type}`);
      if (!g || g.board_matches_revel !== undefined) continue;
      const key = `${a.venue_id}|${a.business_date}`;
      const mp = latestNew.get(key)?.mp;
      const day = dayOf.get(key) as any;
      g.board_matches_revel = boardMatchesRevel(mp, day);
      g.board_food_bev = boardFoodBev(mp);
      g.revel_food_bev = day?.data_source === 'both' ? Number(day.gross_sales) : null;
    }
  }

  return c.json({ alerts: [...grouped.values()], total_rows: (data ?? []).length });
});

/**
 * Take a closed day's board edit into Sauron (see applyPostLockChange).
 *
 * "Resolve" alone keeps Sauron's figures, and now stays resolved; this is the
 * other answer -- the board was right, use it.
 */
app.post('/admin/api/alerts/:id/apply', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);
  const body = await c.req.json().catch(() => ({}));
  try {
    const r = await applyPostLockChange(c.req.param('id'), user.id, typeof body.notes === 'string' ? body.notes : null);
    return c.json(r);
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
});

/**
 * Apply every "changed after close" edit that now agrees with Revel to the cent.
 *
 * Decided HERE, from the database, never from the list the page sent: a button
 * that writes figures must not trust a client's idea of which ones qualify.
 * Built 6 Oct 2026 for a backlog of 39 such days left by the hash bug
 * (BUILD_LOG 1.12) -- the board catching up with Revel, which nobody needs to
 * judge one at a time.
 */
app.post('/admin/api/alerts/apply-matching', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const { data: open, error } = await selectAll(() => supabaseAdmin
    .from('reconciliation_alerts')
    .select('id, venue_id, business_date, new_meal_periods, created_at')
    .eq('alert_type', 'post_lock_change')
    .eq('resolved', false));
  if (error) return c.json({ error: error.message }, 400);

  const latest = new Map<string, any>();
  for (const a of open as any[]) {
    const key = `${a.venue_id}|${a.business_date}`;
    const seen = latest.get(key);
    if (!seen || a.created_at > seen.created_at) latest.set(key, a);
  }
  if (latest.size === 0) return c.json({ applied: 0, resolved: 0, skipped: 0 });

  const { data: days, error: dayError } = await selectAll(() => supabaseAdmin
    .from('daily_operations')
    .select('venue_id, business_date, data_source, gross_sales')
    .in('venue_id', [...new Set([...latest.values()].map(a => a.venue_id))])
    .in('business_date', [...new Set([...latest.values()].map(a => a.business_date))]));
  if (dayError) return c.json({ error: dayError.message }, 400);
  const dayOf = new Map((days ?? []).map((d: any) => [`${d.venue_id}|${d.business_date}`, d]));

  let applied = 0, resolved = 0, skipped = 0;
  const failures: string[] = [];
  for (const [key, a] of latest) {
    if (!boardMatchesRevel(a.new_meal_periods, dayOf.get(key) as any)) { skipped++; continue; }
    try {
      const r = await applyPostLockChange(a.id, user.id, 'Bulk: the board matched Revel to the cent.');
      applied++;
      resolved += r.resolved;
    } catch (e: any) {
      failures.push(`${a.business_date}: ${e?.message ?? e}`);
    }
  }
  return c.json({ applied, resolved, skipped, failures });
});

/**
 * Mark an alert dealt with.
 *
 * Resolution is what makes the alert list mean something. Without it every
 * finding accumulates forever, the watchdog is permanently red, and a red that
 * is always on is one nobody reads -- which is how the Monday cron went four
 * days without anyone noticing.
 */
app.post('/admin/api/alerts/:id/resolve', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const body = await c.req.json().catch(() => ({}));

  // Resolve the finding, not the row. The list groups duplicates into one card,
  // so resolving that card has to clear every row behind it -- otherwise three
  // of the four reappear on reload and the alert looks unresolvable.
  const { data: target, error: findError } = await supabaseAdmin
    .from('reconciliation_alerts')
    .select('venue_id, business_date, alert_type')
    .eq('id', c.req.param('id'))
    .single();

  if (findError || !target) return c.json({ error: 'Alert not found' }, 404);

  const { data, error } = await supabaseAdmin
    .from('reconciliation_alerts')
    .update({
      resolved: true,
      resolved_by: user.id,
      resolved_at: new Date().toISOString(),
      notes: typeof body.notes === 'string' ? body.notes : null,
    })
    .eq('venue_id', target.venue_id)
    .eq('business_date', target.business_date)
    .eq('alert_type', target.alert_type)
    .eq('resolved', false)
    .select('id');

  if (error) return c.json({ error: error.message }, 400);
  return c.json({ resolved: data?.length ?? 0, ...target });
});

/**
 * PUBLIC HEALTH SIGNAL. Counts and a boolean, never the figures.
 *
 * THE LEAK THIS CLOSES, found in the pre-alpha audit on 23 Sep 2026. This route
 * has no authentication -- deliberately, so an external uptime monitor can read
 * it -- and it returned the full report, including `open_alerts`, whose detail
 * string is built as:
 *
 *     Monday $12,345 vs Revel $12,300 (out by $45)
 *
 * beside the venue NAME and the date. So anyone who knew the URL could read
 * daily gross revenue per named venue for up to fifty unresolved alerts,
 * without logging in. RLS was never the problem: the handler queries with the
 * service role, which bypasses it, and the route asked for no session at all.
 *
 * That is BUILD_LOG 4.4 arriving through a different door. There the tables had
 * no RLS; here the table is fine and the route in front of it is not. Both are
 * the same lesson -- a barrier is only where you put it.
 *
 * A monitor needs to know WHETHER something is wrong, never what. The counts
 * make the signal actionable ("three gaps") without naming a venue or a figure,
 * and the full report moved to /admin/api/system, which already requires an
 * owner and is what the admin console actually reads.
 */
app.get('/watchdog', async (c) => {
  const days = Number(c.req.query('days') ?? 3);
  const report = await checkDataGaps(days);
  const knowledgeState = await knowledgeHealth();
  const socialState = await socialFreshness();

  const ok =
    report.missing.length === 0 &&
    report.recent_errors.length === 0 &&
    report.open_alerts.length === 0 &&
    knowledgeState.ok &&
    socialState.ok;

  return c.json({
    healthy: ok,
    checked_at: new Date().toISOString(),
    // Counts only. Naming the venue would say which outlet is in trouble, and
    // the detail strings carry revenue.
    missing: report.missing.length,
    recent_errors: report.recent_errors.length,
    open_alerts: report.open_alerts.length,
    knowledge_ok: knowledgeState.ok,
    social_ok: socialState.ok,
    detail: 'Counts only. The full report is at /admin/api/system and requires an owner session.',
  });
});

/** The full report, for an owner. Unchanged in content; moved behind a session. */
app.get('/admin/api/watchdog', async (c) => {
  const user = await requireOwner(c);
  if (!user) return c.json({ error: 'Admin access required' }, 403);

  const days = Number(c.req.query('days') ?? 3);
  const report = await checkDataGaps(days);
  // A knowledge layer that has silently stopped being readable looks exactly
  // like one nobody has written to yet, so it is checked here rather than
  // left to a log line.
  const knowledge = await knowledgeHealth();
  /**
   * Has the Meta ingest been running at all?
   *
   * Checked here rather than inside the job because the failure that made this
   * necessary was the job never starting -- Ingest-Meta crashed on a missing
   * module for hours on 20 Aug 2026 and nothing said so. Stories expire in ~24h
   * and followers_count has no history at Meta, so an outage here destroys data
   * rather than delaying it. This is the only check on this page watching for
   * ABSENCE of work rather than a fault in work that happened.
   */
  const social = await socialFreshness();
  // Open reconciliation alerts count against health -- they are real problems
  // with the numbers. They are resolvable by a human, which is what keeps this
  // from becoming a permanently-red signal nobody reads.
  const healthy =
    report.missing.length === 0 &&
    report.recent_errors.length === 0 &&
    report.open_alerts.length === 0 &&
    knowledge.ok &&
    social.ok;
  return c.json({ healthy, knowledge, social, ...report });
});

// --- Static frontend ---

/**
 * Make the browser re-check the HTML on every load.
 *
 * We were sending no Cache-Control at all, so browsers fell back to heuristic
 * caching off Last-Modified and held the admin page for hours. The effect is
 * nasty because it is partial: the SERVER updates immediately, so someone runs
 * last week's page against this week's API and sees new error messages from
 * buttons that are missing. It cost two rounds of "where is this button?"
 * before anyone suspected the cache.
 *
 * The HTML shell and the page's own CSS and JS revalidate (see below);
 * /vendor/ and /brand/ are cached for a day.
 */
app.use('/*', async (c, next) => {
  await next();
  const last = c.req.path.split('/').pop() ?? '';
  const isShell = last === '' || last.endsWith('.html') || !last.includes('.');

  /**
   * The vendored auth client is the one asset worth caching hard.
   *
   * It is 222 KB (60 KB compressed) and it changes only when supabase-js is
   * upgraded, which has happened less than once a quarter.
   *
   * A DAY rather than a year, because the filename carries no content hash: a
   * year would mean a returning user running an auth client we replaced months
   * ago, including if we replaced it for a security fix. A day bounds that, and
   * within the day every repeat visit costs nothing.
   *
   * MEASURED, because the obvious assumption is wrong: @hono/node-server's
   * serveStatic sends Last-Modified but does NOT answer a conditional request
   * with a 304 -- an If-Modified-Since request for this file comes back 200 with
   * all 227 KB of it. So after the day expires the browser re-downloads rather
   * than revalidating cheaply. That is a bounded cost on one request a day and
   * is not worth either a hashed filename or hand-rolled 304 handling here; it
   * is written down so nobody reasons from the 304 that does not arrive.
   */
  // /brand/ (the eye, its tower loop, the icons) changes as rarely, and for the
  // same reason has no hash in its names, so it gets the same day.
  if (c.req.path.startsWith('/vendor/') || c.req.path.startsWith('/brand/')) {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set('Cache-Control', 'public, max-age=86400');
    return;
  }

  /**
   * THE PAGE'S OWN STYLES AND SCRIPTS REVALIDATE TOO (13 Oct 2026). Only the
   * HTML did, and theme.css and the page scripts went out with no
   * Cache-Control -- so a phone kept yesterday's stylesheet under today's page
   * by the same heuristic as above: Khai's dashboard drew the new menu and the
   * home-screen offer with no styles at all, and it looked like the deploy had
   * not happened. They are small (the largest 17 KB) and every one changes with
   * the pages, so they are checked on every load like the pages themselves.
   */
  const isPageAsset = /\.(css|js|webmanifest)$/.test(last);
  if (!isShell && !isPageAsset) return;

  // Rebuilt rather than mutated: a Response's headers are immutable once it
  // has been constructed, so setting on c.res directly silently does nothing.
  c.res = new Response(c.res.body, c.res);
  c.res.headers.set('Cache-Control', 'no-cache, must-revalidate');
});

app.use('/*', async (c, next) => {
  await next();

  const type = c.res.headers.get('Content-Type') ?? '';
  if (!type.includes('text/html')) return;

  const html = await c.res.text();
  const injected = injectConfig(html, {
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
  });

  // Rebuilt rather than mutated: headers on a constructed Response are
  // immutable, and the length has changed.
  const headers = new Headers(c.res.headers);
  headers.delete('Content-Length');
  c.res = new Response(injected, { status: c.res.status, headers });
});

app.use('/*', serveStatic({ root: './public' }));

const port = Number(process.env.PORT) || 3000;
serve({ fetch: app.fetch, port }, async () => {
  console.log(`EyeofSauron API listening on :${port}`);

  // Warn, do not exit. A job that cannot write should stop; a web server that
  // refuses to boot over one missing column takes down every feature that does
  // not touch it, and a degraded app beats a dead one. The point is that the
  // deploy log says so at 15:12 rather than a user finding out at 15:59.
  await warnSchema();

  // Uploaded documents expire after 30 days (069). Expiry is also enforced on
  // read, so this only keeps the table from holding what is no longer used.
  void purgeExpiredFiles();
  setInterval(() => { void purgeExpiredFiles(); }, 6 * 3600_000).unref();
});
