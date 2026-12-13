import { startPilotGateway } from './pilotGateway.js';
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] Unhandled rejection:', err);
});

import { serviceHeaders } from './serviceHeaders.js';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { AccessToken } from 'livekit-server-sdk';
import { activeModule, moduleGuidance, publicModule, feedbackContext } from './companionModules.js';
import { sendPush, isQuietHours, pickNudgeMessage } from './notifications.js';
import { analyzeAndUpdate, buildProfileSummary, buildLifeArchitectureSummary, buildCurrentGoal, lookupProfileField, loadProfile, seedProfile, mergeProfiles, resolveUserId, saveRawTranscript, appendTranscriptMessages, replaceProfile, persistProfile, findActiveRiskWindow, computeJourneyPhase, buildAdminInjections, buildInsightsFeedback } from './contextAgent.js';
import { handleInnovation } from './innovation.js';
import { handleAdminConsole } from './admin-api.js';
import { runDesignLoop } from './agentDesignLoop.js';
import { embedAndStore, retrieveRelevant, getPromotedMemories, recordRecalls, isConfigured as isVectorConfigured } from './vectorStore.js';
import { getActiveFacts, getFactsByStatus, insertFact, activateFact, rejectFact, listKeys as listFactKeys, warmFactCache, getActiveFactsCached, lookupFact } from './factStore.js';
import { renderMemoryDoc } from './memoryDoc.js';
import { deriveFactsFromProfile, buildSonnetBackfillPrompt, groundSonnetProposals } from './factBackfill.js';
import { runGateCycle, readGateLog } from './factGate.js';
import { FACT_TOOLS, FACT_TOOL_NAMES, executeFactTool } from './factTools.js';
import { PIPELINE_TOOLS, PIPELINE_TOOL_NAMES, executePipelineTool } from './pipelineTools.js';
import { TIMELINE_TOOLS, TIMELINE_TOOL_NAMES, executeTimelineTool } from './activityTools.js';
import { proposalsFromExtraction } from './factExtraction.js';
import { runFactConsolidation, readConsolidationReport } from './factConsolidation.js';
import { runPromotionSweep } from './promotionJob.js';
import { buildVoiceGreeting, sessionGapPhrase } from './greeting.js';
import { storeVoiceAgentConfig, takeVoiceAgentConfig } from './voiceAgentConfig.js';
import {
  noteVoiceRoom, clearVoiceRoomForUser, clearVoiceRoomByName, speakInVoiceRoom,
} from './voiceBridge.js';
import {
  insertCommitments, getOpenCommitmentKeys, getDueCommitment, markCommitmentDelivered,
} from './vectorStore.js';
import {
  validateCommitmentCandidates, formatCommitmentContext,
  COMMITMENT_EXTRACTION_PROMPT, AUTO_DELIVER_MIN_CONFIDENCE,
} from './commitments.js';
import { toCachedSystemBlocks } from './promptCache.js';
import { DEFAULT_TZ, tzOffsetString, formatLocalTime, buildSessionContext as buildSessionContextLine, normalizeOccurredAt, localDateInTz, dayRangeInTz, formatEventTimeLocal } from './timeContext.js';
import { HABIT_EVENT_TYPES, deriveUsageFacts, renderUsageFactsLine, deriveDashboardPayload } from './usageFacts.js';
import { summarize, digestLine } from './pipelineSummary.js';
import { checkDevModeToolResult, devModeStatusBlock } from './devMode.js';
import { handleDevPipeline, runDevBuildWorker, runWorkerWatchdog, handleDevItems } from './devPipeline.js';
import { runReconcileTick } from './devReconcile.js';
import { recordTextTurn, recordVoiceSessionStart, recordVoiceTranscript, sweepIdleSegments, registerShutdownFlush } from './devCapture.js';
import { jsonrepair } from 'jsonrepair';
import { broadcastToUser, registerSseClient } from './broadcast.js';
import { broadcastDashboard } from './broadcastDashboard.js';
import { findDuplicate, findActivityDuplicate } from './middleware/deduplicate.js';
import { listSessions } from './controllers/sessionsController.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env manually (no dotenv dependency)
const envPath = resolve(__dirname, '.env');
try {
  const envFile = readFileSync(envPath, 'utf-8');
  for (const line of envFile.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      process.env[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
  }
} catch {}

// ─── Commitments config (Phase 4) ───────────────────────────────────────────
// Read after the .env load above so a local .env is honored too (on Railway
// these come from the platform env). Master switch off unless enabled; when on,
// inference runs and high-confidence non-care commitments auto-deliver.
const COMMITMENTS_ENABLED = process.env.COMMITMENTS_ENABLED === 'true';
// Only commitments at/above this confidence auto-deliver without review;
// everything else queues. Set above 1.0 to observe-only. Default 0.85.
const COMMITMENTS_AUTO_DELIVER_MIN = Number.isFinite(Number(process.env.COMMITMENTS_AUTO_DELIVER_MIN))
  && process.env.COMMITMENTS_AUTO_DELIVER_MIN !== undefined && process.env.COMMITMENTS_AUTO_DELIVER_MIN !== ''
  ? Number(process.env.COMMITMENTS_AUTO_DELIVER_MIN)
  : AUTO_DELIVER_MIN_CONFIDENCE;
// care_check_in stays on the manual-review path unless explicitly opted in —
// the highest-risk category to auto-fire in a recovery context.
const COMMITMENTS_AUTO_DELIVER_CARE = process.env.COMMITMENTS_AUTO_DELIVER_CARE === 'true';

const client = new Anthropic();

// ─── Canonical-fact shadow writes (Phase 1, docs/12 PR 2) ───────────────────
// Extraction output additionally flows through the merge gate into
// user_facts. OFF by default — flipped on deliberately (FACTS_SHADOW_WRITE=
// true) once the Phase-0 backfill audit has landed, so the shadow period
// starts against an audited baseline rather than an empty store.
const FACTS_SHADOW_WRITE = process.env.FACTS_SHADOW_WRITE === 'true';

// ─── Phase 2 read cutover (docs/12 PR 3) ────────────────────────────────────
// When ON, the canonical memory document fills {{profile}} (and replaces the
// promoted-memories tier) on both the text and voice paths. OFF by default —
// gated on Mike approving his Phase-0 audit document. Rollback = unset flag.
const MEMORY_FACTS_ENABLED = process.env.MEMORY_FACTS_ENABLED === 'true';

/**
 * The memory document for injection, or null to fall back to the profile
 * blob (flag off, or no active facts yet — a new user's empty doc must not
 * shadow a legit client-provided profile while both systems dual-run).
 * Sync read off the warmed cache: same latency shape as the blob render.
 */
function buildFactsProfile(rawUserId, name) {
  if (!MEMORY_FACTS_ENABLED) return null;
  const facts = getActiveFactsCached(rawUserId);
  if (!facts.length) return null;
  return renderMemoryDoc(facts, { name: name || 'this person' });
}

function maybeShadowWriteFacts(rawUserId, updates, messages, sessionId = null) {
  if (!FACTS_SHADOW_WRITE || !updates) return;
  try {
    const proposals = proposalsFromExtraction(updates);
    if (!proposals.length) return;
    runGateCycle(resolveUserId(rawUserId), proposals, messages, { client, sessionId })
      .then(s => console.log(
        `[FactGate] ${resolveUserId(rawUserId)}: ${s.proposed} proposed → ` +
        `${JSON.stringify(s.applied)} | ${s.ungrounded} ungrounded, ${s.rejected} rejected`
      ))
      .catch(e => console.error('[FactGate] Shadow cycle failed:', e.message));
  } catch (e) {
    console.error('[FactGate] Shadow cycle failed:', e.message);
  }
}

// Shared Supabase client for the bb_events store (service-role — bypasses RLS,
// used only from this trusted server process). Node 20 has no native
// WebSocket global, which supabase-js's realtime client requires even though
// we only use REST (.from()) calls — pass the `ws` package explicitly so
// client construction doesn't throw on startup.
const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    realtime: { transport: WebSocket },
  })
  : null;

// Path to the system prompt (read fresh on every call so agentDesignLoop
// updates go live without a redeploy)
const systemPromptPath = resolve(__dirname, 'prompts', 'system.battlebuddy.md');

// ─── Timezone helpers ────────────────────────────────────────────────────────
// bb_events stores UTC instants; "today" must be computed in the *user's* day,
// not the server's (Railway runs in UTC — a 7 PM Central cigarette is
// tomorrow's date in UTC). DEFAULT_TZ / tzOffsetString / formatLocalTime /
// normalizeOccurredAt / localDateInTz / dayRangeInTz / formatEventTimeLocal all
// live in timeContext.js so they are testable under TZ=UTC — and so modules
// that need them (activityTools.js) can import them without importing this
// server entrypoint, which would boot the whole process.

/** Convert a profile-style local time ("3:30 PM" on "2026-07-02") to an ISO instant. */
function localTimeToIso(dateStr, timeStr, timezone = DEFAULT_TZ) {
  const m = (timeStr || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m || !dateStr) return null;
  let hour = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ampm = (m[3] || '').toUpperCase();
  if (ampm === 'PM' && hour !== 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;
  const offset = tzOffsetString(timezone, new Date(`${dateStr}T12:00:00Z`));
  const d = new Date(`${dateStr}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00${offset}`);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Build the session context string for the {{session_context}} placeholder.
 * Tells the agent how long since last session and whether to skip greeting.
 * Lives in timeContext.js (testable under TZ=UTC); the gap phrasing is shared
 * with the voice greeting so the two never drift. The timezone matters: the
 * old inline formatter omitted it and rendered the server's UTC clock, which
 * the model repeated to the user as a remembered local time.
 */
function buildSessionContext(profile, timezone) {
  return buildSessionContextLine(profile, timezone, Date.now(), sessionGapPhrase);
}

/**
 * Assemble the system prompt.
 *
 * Named fields rather than positional arguments: there are ten of them now,
 * several optional, and the voice path deliberately omits some. Positionally
 * that call reads `(…, currentGoal, undefined, undefined, promoted)` — one
 * misplaced argument and a live prompt renders another section's data with no
 * error to catch it. Same class of failure as the `[object Promise]` near-miss
 * in DECISIONS.md 2026-07-09, so it's worth the named form.
 */
function buildSystemPrompt({
  profile,
  triggerContext,
  recentHistory,
  timezone,
  lifeArchitecture,
  sessionContext,
  currentGoal,
  relevantMemories,
  promotedMemories,
  sessionMemory,
  devMode = false,
}) {
  const localTime = formatLocalTime(timezone);
  const timeContext = `Current local time for the user: ${localTime} (timezone: ${timezone || DEFAULT_TZ}). ` +
    'This is the ONLY source of the current time. It is already the user\'s local clock — never convert it, never apply a UTC offset, and never reuse a time stated earlier in this conversation or a past session.' +
    (triggerContext ? ` ${triggerContext}` : '');
  const systemPromptTemplate = readFileSync(systemPromptPath, 'utf-8');
  let prompt = systemPromptTemplate
    .replace('{{module_guidance}}', () => moduleGuidance(activeModule))
    .replace('{{current_goal}}', currentGoal || 'Build a living map of this person through observation, not interrogation.')
    .replace('{{profile}}', profile || 'New user — no history yet.')
    .replace('{{trigger_context}}', timeContext)
    .replace('{{recent_history}}', recentHistory || 'First message in this session.')
    .replace('{{life_architecture}}', lifeArchitecture || 'Not yet discovered — learn through conversation.')
    .replace('{{session_context}}', sessionContext || 'No prior session data.')
    .replace('{{relevant_memories}}', relevantMemories || 'None retrieved for this turn.')
    .replace('{{promoted_memories}}', promotedMemories || 'Nothing promoted yet — you are still building a picture of this person.')
    .replace('{{session_memory}}', sessionMemory || 'Nothing summarized yet — the session hasn\'t run long enough.');

  if (devMode) {
    prompt = prompt + '\n\n## Developer Session\nYou are currently speaking with the BattleBuddy developer. This is not a live user coaching session. When the developer shares product feedback, feature ideas, or bug observations, acknowledge them naturally and conversationally (e.g. "Good callout, I\'ll note that.") rather than treating them as personal habit-coaching topics. This conversation is being captured into the dev pipeline as product requests. If asked whether dev mode is on, confirm with the check_dev_mode tool rather than from memory. All safety protocols and hard limits remain fully in effect.';
  }
  // Stated in BOTH states — OFF-by-absence let stale conversation history keep
  // the model believing dev mode was on after the toggle flipped off. Appended
  // below "## Runtime context", so it lives in the uncached half (promptCache).
  prompt = prompt + devModeStatusBlock(devMode);

  // Admin-console injections (read fresh per turn, same hot-reload contract
  // as the prompt file): directives above the persona, resources at the end.
  const { directivesSection, resourcesSection } = buildAdminInjections();
  if (directivesSection) prompt = `${directivesSection}\n\n${prompt}`;
  if (resourcesSection) prompt = `${prompt}\n\n${resourcesSection}`;
  return prompt;
}

/**
 * Fetch memories relevant to the current message, capped so a slow Supabase
 * round-trip can never hold up the first token (latency is the product).
 */
async function fetchRelevantMemories(userId, queryText, timezone, timeoutMs = 800) {
  if (!queryText || !isVectorConfigured()) return null;
  try {
    const memories = await Promise.race([
      retrieveRelevant(userId, queryText, 5),
      new Promise(res => setTimeout(() => res(null), timeoutMs)),
    ]);
    if (!memories || memories.length === 0) return null;

    // Fire-and-forget. Surfacing into a prompt is what counts as a recall —
    // this is the evidence the nightly promotion sweep scores on. A failure
    // here costs one promotion signal and must never cost a turn.
    recordRecalls(memories, queryText, timezone).catch(() => {});

    return memories
      .map(m => `- [${m.type}, ${new Date(m.created_at).toISOString().slice(0, 10)}] ${m.content}`)
      .join('\n');
  } catch {
    return null;
  }
}

/**
 * Fetch the promoted memory tier — the memories injected on every turn whether
 * or not anything in the conversation asked for them.
 *
 * Same latency budget as fetchRelevantMemories, and callers should run the two
 * concurrently so the turn pays 800ms once rather than twice. This one has no
 * embedding step (see getPromotedMemories), so it should land well inside it;
 * the race is there to keep a slow Supabase round-trip from ever holding the
 * first token, per CLAUDE.md rule 5.
 */
async function fetchPromotedMemories(userId, timeoutMs = 800) {
  if (!isVectorConfigured()) return null;
  try {
    const memories = await Promise.race([
      getPromotedMemories(userId),
      new Promise(res => setTimeout(() => res(null), timeoutMs)),
    ]);
    if (!memories || memories.length === 0) return null;
    return memories.map(m => `- [${m.type}] ${m.content}`).join('\n');
  } catch {
    return null;
  }
}

/**
 * Infer forward-looking follow-ups from a finished session and queue them.
 *
 * Off unless COMMITMENTS_ENABLED. Runs on session end only, in the background —
 * a separate hidden Sonnet pass, not the reply path. Everything risky is
 * delegated to the pure gate in commitments.js: two-tier confidence, dedup
 * against open commitments, a per-session cap, and a due time clamped so nothing
 * can fire the same session.
 */
async function maybeInferCommitments(rawUserId, messages, timezone) {
  if (!COMMITMENTS_ENABLED || !isVectorConfigured()) return;
  if (!Array.isArray(messages) || messages.length < 4) return;

  const userId = resolveUserId(rawUserId);
  try {
    const transcript = messages
      .slice(-30)
      .map(m => `${m.role === 'user' ? 'User' : 'BB'}: ${(m.content || '').slice(0, 500)}`)
      .join('\n');

    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 512,
      system: COMMITMENT_EXTRACTION_PROMPT,
      messages: [{ role: 'user', content: transcript }],
    });

    const text = response.content[0]?.text || '{}';
    let parsed;
    try { parsed = JSON.parse(text); }
    catch {
      try { parsed = JSON.parse(jsonrepair(text)); }
      catch { const m = text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(jsonrepair(m[0])) : {}; }
    }

    const existingKeys = await getOpenCommitmentKeys(userId);
    const valid = validateCommitmentCandidates(parsed?.candidates, { existingKeys });
    if (!valid.length) return;

    const n = await insertCommitments(userId, valid);
    if (n > 0) console.log(`[Commitments] Queued ${n} for ${userId}: ${valid.map(c => c.dedupe_key).join(', ')}`);
  } catch (e) {
    console.log(`[Commitments] Inference failed for ${userId}: ${e.message}`);
  }
}

// ─── Mid-session summarization ──────────────────────────────────────────────
// Text turns are stateless server-side — the client resends the full
// `messages` array every turn. Once that array crosses this many messages,
// the model's own context window starts losing the earliest turns, so we
// summarize the older portion once (in the background) and inject it as
// {{session_memory}} on every subsequent turn. Keyed by the client's
// sessionId, which resets cleanly on every new session (see sessionStore.ts
// startSession), so a summary never bleeds into an unrelated conversation.
const MID_SESSION_SUMMARY_THRESHOLD = 80;

// sessionId -> { summary: string|null } — summary stays null while the
// background Haiku call is in flight; injection is skipped until it resolves.
const midSessionSummaries = new Map();

function maybeSummarizeMidSession(sessionId, messages) {
  if (!sessionId || !messages || messages.length < MID_SESSION_SUMMARY_THRESHOLD) return;
  if (midSessionSummaries.has(sessionId)) return; // already running or done for this session

  midSessionSummaries.set(sessionId, { summary: null });

  const olderMessages = messages.slice(0, messages.length - 20);
  const transcript = olderMessages.map(m => `${m.role}: ${m.content}`).join('\n');

  client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 700,
    system: 'Summarize the key facts, decisions, emotional moments, and topics from this conversation so far. Be specific and concrete. Write it as notes to yourself about this person and what happened, not as a narrative. Under 500 words.',
    messages: [{ role: 'user', content: transcript }],
  }).then(response => {
    const text = response.content.find(b => b.type === 'text')?.text || null;
    midSessionSummaries.set(sessionId, { summary: text });
  }).catch(err => {
    console.error('Mid-session summary error:', err.message);
    midSessionSummaries.delete(sessionId); // allow a retry on a later turn
  });
}

// ─── bb_events tool ─────────────────────────────────────────────────────────
// Gives the agent a deterministic answer to "when was my last cigarette" /
// "how many today" instead of guessing from conversational memory.

const AGENT_TOOLS = [
  {
    name: 'recall_episodes',
    description: "Search past conversations with this user — full transcript history plus distilled memory entries, all dated. Use whenever the user references something discussed before ('remember when…', 'what did we talk about', 'you said…'), when a memory probe arrives, or when past context would make the response materially better. Returns dated excerpts; cite dates conservatively from what it returns. For durable FACTS about the person, read your memory document or lookup_fact instead — this tool is for episodes and moments.",
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: "Keywords to search for (topics, names, phrases the user used). E.g. 'morning break', 'after lunch', 'evening walk'.",
        },
        date: {
          type: 'string',
          description: 'Optional YYYY-MM-DD to limit results to conversations from that day.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_usage_stats',
    description: "Query the user's smoking and urge event history from the database. Use this for ANY question about cigarette counts, timestamps, last cigarette time, gaps between cigarettes, urges (live or resisted or given in), decisions, or milestones. Returns authoritative data — never guess or recall from memory when you can call this tool. When telling the user a clock time, ALWAYS use the `local_time` and `last_cigarette_local` fields (already in the user's local timezone); never read back the raw `occurred_at` / `last_cigarette_at` values — those are UTC.",
    input_schema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: "Date to query in YYYY-MM-DD format, or 'today'. Omit to get most recent events across all dates.",
        },
        event_types: {
          type: 'array',
          items: { type: 'string' },
          description: "Filter by event types: 'cigarette', 'urge', 'urge_resisted', 'urge_gave_in', 'decision', 'milestone'. Omit for all types.",
        },
        limit: {
          type: 'integer',
          description: 'Max events to return (default 20, max 100)',
        },
      },
      required: [],
    },
  },
  {
    name: 'log_activity',
    description: "Record an activity the user just reported starting or finishing (e.g. 'gym', 'lunch', 'drive home') or a location transition. Call immediately when the user reports finishing an activity or arriving somewhere — do NOT ask for confirmation first. Leave start_time empty for an activity happening now — the server stamps the authoritative current time; pass it only when back-dating, as the user's LOCAL wall-clock time exactly as stated, e.g. '2026-08-01T14:30:00' — never convert to UTC. Confirm in one sentence naming the activity and time(s) logged. Activities and location transitions only; cigarette events still use log_event.",
    input_schema: {
      type: 'object',
      properties: {
        activity_name: {
          type: 'string',
          description: "Short label for the activity, e.g. 'gym', 'lunch', 'drive home'.",
        },
        start_time: {
          type: 'string',
          description: "Optional. Omit entirely for an activity happening now — the server stamps the current time. Pass it only when back-dating, as the user's LOCAL wall-clock time exactly as stated, e.g. '2026-08-01T14:30:00'. Never convert to UTC. If a back-dated time is genuinely ambiguous, ask once, then call.",
        },
        end_time: {
          type: 'string',
          description: "Optional LOCAL wall-clock end time, same format. Omit when only a start is known.",
        },
        location: {
          type: 'string',
          description: "Optional location label, e.g. 'home', 'office'.",
        },
      },
      required: ['activity_name'],
    },
  },
  {
    name: 'log_event',
    description: "Log a new smoking, urge, decision, or milestone event to the database on behalf of the user — and it hasn't been logged yet via the app's quick-log. 'urge' is a craving that may still be unresolved. 'decision' is a conscious, non-slip choice to smoke — distinct from urge_gave_in. Supports back-dating: pass the true occurred_at even if the user is telling you about it well after the fact ('I had one last night' → ask casually what time, log it at that time, set source to 'retroactive'). Always confirm what you logged back to the user.",
    input_schema: {
      type: 'object',
      properties: {
        event_type: {
          type: 'string',
          enum: ['cigarette', 'urge', 'urge_resisted', 'urge_gave_in', 'decision', 'milestone'],
          description: 'The type of event to log',
        },
        occurred_at: {
          type: 'string',
          description: "OMIT THIS ENTIRELY for events happening right now — the server stamps the authoritative current time; never compute 'now' yourself. Only pass it for back-dated events ('an hour ago', 'last night'), as the user's LOCAL wall-clock time, e.g. '2026-07-29T16:43:00' — no timezone conversion, no UTC offset; the server interprets it in the user's timezone.",
        },
        notes: {
          type: 'string',
          description: "Optional context notes (e.g. 'post-gym', 'in the car', 'with coffee')",
        },
        milestone_label: {
          type: 'string',
          description: "For milestone events only: human-readable label like '24 hours smoke-free'",
        },
        trigger: {
          type: 'object',
          description: 'Structured trigger metadata, when known from the conversation. Never ask the user to fill this in directly — infer it from what they told you.',
          properties: {
            category: {
              type: 'string',
              enum: ['location', 'activity', 'emotion', 'oral', 'social', 'time'],
              description: 'What kind of thing triggered this',
            },
            label: { type: 'string', description: "Short specific label, e.g. 'garage', 'after coffee', 'stress'" },
            confidence: { type: 'number', description: '0.0-1.0 — how sure you are this is the actual trigger' },
            source: {
              type: 'string',
              enum: ['conversation', 'quick_log', 'extraction', 'retroactive'],
              description: 'Where this trigger tag came from',
            },
          },
        },
        source: {
          type: 'string',
          enum: ['conversation', 'quick_log', 'extraction', 'retroactive'],
          description: "How this event is being logged. Default 'conversation' for a normal live exchange; use 'retroactive' when the user is describing something from well in the past (back-dating).",
        },
      },
      required: ['event_type'],
    },
  },
  {
    name: 'update_event',
    description: 'Correct or delete an existing event in the database. Use this when the user says an event was logged incorrectly — wrong type, wrong time, wrong trigger, or it shouldn\'t have been logged at all. First call get_usage_stats to find the event ID, then call this to fix it. Tell the user what you changed.',
    input_schema: {
      type: 'object',
      properties: {
        event_id: {
          type: 'string',
          description: 'UUID of the event to update. Get this from get_usage_stats.',
        },
        action: {
          type: 'string',
          enum: ['update', 'delete'],
          description: "Whether to update the event's fields or delete it entirely",
        },
        event_type: {
          type: 'string',
          enum: ['cigarette', 'urge', 'urge_resisted', 'urge_gave_in', 'decision', 'milestone'],
          description: 'New event type (for update only)',
        },
        occurred_at: {
          type: 'string',
          description: "Corrected timestamp (for update only), as the user's LOCAL wall-clock time, e.g. '2026-07-29T16:43:00' — no timezone conversion, no UTC offset; the server interprets it in the user's timezone.",
        },
        notes: {
          type: 'string',
          description: 'Updated notes (for update only)',
        },
        trigger: {
          type: 'object',
          description: 'Corrected trigger metadata (for update only) — same shape as in log_event.',
          properties: {
            category: { type: 'string', enum: ['location', 'activity', 'emotion', 'oral', 'social', 'time'] },
            label: { type: 'string' },
            confidence: { type: 'number' },
            source: { type: 'string', enum: ['conversation', 'quick_log', 'extraction', 'retroactive'] },
          },
        },
      },
      required: ['event_id', 'action'],
    },
  },
  // Canonical-memory write/read tools (Phase 3) — shared schemas with the
  // voice agent via factTools.js; the prompt's Tools section documents them.
  ...FACT_TOOLS,
  {
    name: 'check_dev_mode',
    description: "Check whether this conversation is currently in developer mode (the DEV toggle on the chat screen). Call this whenever the user mentions being in dev mode / developer mode, or wants to create a PR, file a build request, report a bug for the pipeline, or ship a product change — verify the actual state before responding; never assume it from conversation memory. Returns { dev_mode, meaning }.",
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  // Dev-pipeline CRUD (create / list / get / act). Every one routes through the
  // governed functions in devPipeline.js — same durable-first intake, dedupe and
  // control paths the Dev tab uses. Gated on the live devMode flag inside
  // executePipelineTool, so a normal coaching turn cannot reach them.
  ...PIPELINE_TOOLS,
  // Timeline CRUD over `activities` — the log the mission calendar renders.
  // log_activity above is the CREATE; these are read / correct / delete.
  ...TIMELINE_TOOLS,
];

async function queryEvents(userId, { date, eventTypes, limit = 20, timezone = DEFAULT_TZ } = {}) {
  if (!supabase) return [];

  let query = supabase
    .from('bb_events')
    .select('id, event_type, occurred_at, metadata')
    .eq('user_id', userId)
    .order('occurred_at', { ascending: false })
    .limit(Math.min(parseInt(limit, 10) || 20, 100));

  if (date) {
    const { start, end } = dayRangeInTz(date, timezone);
    query = query.gte('occurred_at', start.toISOString()).lte('occurred_at', end.toISOString());
  }

  if (eventTypes && eventTypes.length > 0) {
    query = query.in('event_type', eventTypes);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);
  // Attach a localized time string so any consumer that hands these rows to the
  // model reports the user's local time, never the raw UTC `occurred_at`.
  return (data || []).map((e) => ({ ...e, local_time: formatEventTimeLocal(e.occurred_at, timezone) }));
}

/**
 * Fetch the rows that ground-truth usage facts derive from: today's habit
 * events (bucketed by the USER's calendar day) plus the most recent cigarette
 * overall, so "last cigarette" is honest right after midnight. Two small
 * indexed queries, run in parallel — this sits on the per-turn hot path.
 */
async function fetchUsageFactRows(userId, timezone = DEFAULT_TZ) {
  const today = localDateInTz(timezone);
  const [todayEvents, lastCig] = await Promise.all([
    queryEvents(userId, { date: today, eventTypes: HABIT_EVENT_TYPES, limit: 100, timezone }),
    queryEvents(userId, { eventTypes: ['cigarette'], limit: 1, timezone }),
  ]);
  // Dedupe: the last cigarette may already be in today's rows.
  const seen = new Set(todayEvents.map(e => e.id));
  return todayEvents.concat(lastCig.filter(e => !seen.has(e.id)));
}

/** Strip an event row to what the model needs — id (for update_event), type,
 * local time, and short human context. Raw metadata blobs stay server-side:
 * a session_report-sized payload in a tool result is exactly how the real
 * numbers got drowned out (2026-07-29). */
function slimEventForModel(e) {
  return {
    id: e.id,
    event_type: e.event_type,
    local_time: e.local_time,
    occurred_at: e.occurred_at,
    notes: e.metadata?.notes || null,
    trigger: e.metadata?.trigger?.label || null,
    source: e.metadata?.source || null,
  };
}

/**
 * One merged usage view served to BOTH modes (text tool + voice /context/stats)
 * so they can never disagree. `ground_truth` comes first deliberately — it is
 * the answer; `events` exist for follow-ups (which one, what trigger) and
 * update_event ids. The old shape led with stale profile-blob stats and BB
 * repeated them to the user over the real log.
 */
async function buildUsageSummary(userId, timezone = DEFAULT_TZ) {
  const result = { ground_truth: null, event_log: null };
  try {
    const rows = await fetchUsageFactRows(userId, timezone);
    result.ground_truth = deriveUsageFacts(rows, timezone);
  } catch (e) {
    result.ground_truth = { unavailable: true, error: e.message };
  }
  try {
    const today = localDateInTz(timezone);
    const events = await queryEvents(userId, { date: today, eventTypes: HABIT_EVENT_TYPES, limit: 50, timezone });
    result.event_log = { date: today, events: events.map(slimEventForModel), summary: summarizeEvents(events, timezone) };
  } catch (e) {
    result.event_log = { unavailable: true, error: e.message };
  }
  return result;
}

/**
 * Compute the ground-truth usage line injected into trigger_context every
 * turn: today's cigarette count, last-cigarette time and gap (user's
 * timezone), today's log entries, plus whether the current moment falls
 * inside a documented risk window. Deterministic, no LLM call — this must
 * stay on the fast path ahead of every generation.
 */
async function buildLastEventAwareness(rawUserId, timezone = DEFAULT_TZ) {
  const userId = resolveUserId(rawUserId);
  const parts = [];

  try {
    // Full ground-truth facts, not just "time since last event". The old
    // version queried the single most recent row with NO type filter, so the
    // "last event" was nearly always a session_report — and BB was left to
    // improvise counts and gaps from conversation memory.
    const [facts, feedback] = await Promise.allSettled([
      fetchUsageFactRows(userId, timezone),
      Promise.race([
        queryEvents(userId, { eventTypes: ['routine_feedback'], limit: 100, timezone }),
        new Promise(resolve => setTimeout(() => resolve([]), 350)),
      ]),
    ]);
    if (facts.status === 'fulfilled') {
      const line = renderUsageFactsLine(deriveUsageFacts(facts.value, timezone));
      if (line) parts.push(line);
    }
    if (feedback.status === 'fulfilled') {
      const summary = feedbackContext(activeModule, feedback.value);
      if (summary) parts.push(summary);
    }
  } catch {}

  try {
    const window = findActiveRiskWindow(userId, timezone);
    if (window) {
      const clock = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true,
      }).format(new Date()).toLowerCase().replace(/\s/g, '');
      const pct = Math.round((window.weight || 0.5) * 100);
      const reason = window.source ? ` — reason: '${window.source}'` : '';
      parts.push(`Current time (${clock}) is inside a documented risk window (${pct}% confidence)${reason}.`);
    }
  } catch {}

  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * Mirror conversation-extracted smoke/resist activity into bb_events so the
 * transactional log stays the single source of truth even when the user tells
 * BB about a cigarette instead of quick-logging it. Dedupes against anything
 * already logged within ±10 minutes of the same type.
 */
async function mirrorActivityToEvents(rawUserId, updates, timezone = DEFAULT_TZ) {
  if (!supabase || !updates || !Array.isArray(updates.activity_log)) return;
  const userId = resolveUserId(rawUserId);
  const TYPE_MAP = { smoke: 'cigarette', resist: 'urge_resisted', craving: 'urge', decision: 'decision' };

  for (const ev of updates.activity_log) {
    const eventType = TYPE_MAP[ev?.type];
    if (!eventType) continue;
    const occurredAt = localTimeToIso(ev.date, ev.time, timezone);
    if (!occurredAt) continue;

    try {
      const windowStart = new Date(new Date(occurredAt).getTime() - 10 * 60000).toISOString();
      const windowEnd = new Date(new Date(occurredAt).getTime() + 10 * 60000).toISOString();
      const { data: nearby } = await supabase
        .from('bb_events')
        .select('id')
        .eq('user_id', userId)
        .eq('event_type', eventType)
        .gte('occurred_at', windowStart)
        .lte('occurred_at', windowEnd)
        .limit(1);
      if (nearby && nearby.length > 0) continue;

      await supabase.from('bb_events').insert({
        user_id: userId,
        event_type: eventType,
        occurred_at: occurredAt,
        metadata: {
          source: 'extraction',
          verified: !!ev.verified,
          event: ev.event || null,
        },
      });
    } catch (e) {
      console.log(`[EventMirror] Skipped (${e.message})`);
    }
  }
}

function summarizeEvents(events, timezone = DEFAULT_TZ) {
  const cigarettes = events.filter(e => e.event_type === 'cigarette');
  const lastCigarette = cigarettes[0] || null;
  const gapMinutes = lastCigarette
    ? Math.round((Date.now() - new Date(lastCigarette.occurred_at).getTime()) / 60000)
    : null;

  return {
    total_events: events.length,
    cigarette_count: cigarettes.length,
    // Raw UTC kept for machine use; *_local is what the model should report.
    last_cigarette_at: lastCigarette?.occurred_at || null,
    last_cigarette_local: formatEventTimeLocal(lastCigarette?.occurred_at, timezone),
    minutes_since_last_cigarette: gapMinutes,
    urges_live: events.filter(e => e.event_type === 'urge').length,
    urges_resisted: events.filter(e => e.event_type === 'urge_resisted').length,
    urges_gave_in: events.filter(e => e.event_type === 'urge_gave_in').length,
    decisions: events.filter(e => e.event_type === 'decision').length,
    milestones: events.filter(e => e.event_type === 'milestone').length,
  };
}

/**
 * Conversation recall — the JIT memory the user expects BB to have.
 * Merges two sources, both dated:
 *  1. user_memories (distilled entries + insights, FTS-ranked)
 *  2. raw transcript scan (most recent ~40 sessions, keyword match with
 *     surrounding turn for context)
 */
async function recallConversation(rawUserId, query, date, timezone = DEFAULT_TZ) {
  const userId = resolveUserId(rawUserId);
  const results = { memory_entries: [], transcript_excerpts: [] };

  try {
    const memories = await retrieveRelevant(userId, query, 8);
    // A memory the model deliberately reached for is the strongest signal that
    // it matters — stronger than the automatic per-turn retrieval. Feed it to
    // the promotion loop, fire-and-forget, same as fetchRelevantMemories.
    recordRecalls(memories, query, timezone).catch(() => {});
    results.memory_entries = (memories || []).map(m => ({
      date: (m.created_at || '').slice(0, 10),
      type: m.type,
      content: m.content,
    })).filter(m => !date || m.content.includes(date) || m.date === date);
  } catch {}

  try {
    const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
    const dir = resolve(storeDir, 'session-transcripts', userId);
    const terms = query.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    if (terms.length) {
      const files = readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
        try {
          const d = JSON.parse(readFileSync(resolve(dir, f), 'utf-8'));
          return d;
        } catch { return null; }
      }).filter(Boolean)
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
        .slice(0, 40);

      for (const s of files) {
        if (results.transcript_excerpts.length >= 6) break;
        const sessionDate = (s.updatedAt || '').slice(0, 10);
        if (date && sessionDate !== date) continue;
        const msgs = s.messages || [];
        for (let i = 0; i < msgs.length; i++) {
          const content = (msgs[i].content || '').toLowerCase();
          if (terms.some(t => content.includes(t))) {
            const excerpt = msgs.slice(Math.max(0, i - 1), i + 2)
              .map(m => `${m.role === 'user' ? 'User' : 'BB'}: ${(m.content || '').slice(0, 200)}`)
              .join(' | ');
            results.transcript_excerpts.push({ date: sessionDate, session: s.sessionId, excerpt });
            break; // one excerpt per session keeps results diverse
          }
        }
      }
    }
  } catch {}

  return results;
}

/** Shared correct/delete logic for the text tool and the voice /events/update endpoint. */
async function updateEvent(userId, { event_id, action, event_type, occurred_at, notes, trigger, source, timezone } = {}) {
  if (!supabase) return { error: 'Event store unavailable' };
  if (!event_id || !action) return { error: 'event_id and action required' };

  if (action === 'delete') {
    const { error } = await supabase.from('bb_events').delete().eq('id', event_id).eq('user_id', userId);
    return error ? { error: error.message } : { ok: true, deleted: event_id };
  }

  const updates = {};
  if (event_type) updates.event_type = event_type;
  // Model-authored corrections arrive as local wall-clock strings; normalize
  // in the user's timezone so the stored instant matches what they meant.
  if (occurred_at) updates.occurred_at = normalizeOccurredAt(occurred_at, timezone);

  // Metadata fields are merged, not replaced — overwriting the whole object
  // here would silently wipe a previously-set trigger/source whenever the
  // user just corrects the notes.
  if (notes !== undefined || trigger !== undefined || source !== undefined) {
    const { data: existing } = await supabase
      .from('bb_events')
      .select('metadata')
      .eq('id', event_id)
      .eq('user_id', userId)
      .single();
    const metadata = { ...(existing?.metadata || {}) };
    if (notes !== undefined && notes !== '') metadata.notes = notes;
    if (trigger !== undefined) metadata.trigger = trigger;
    if (source !== undefined) metadata.source = source;
    updates.metadata = metadata;
  }

  const { error } = await supabase.from('bb_events').update(updates).eq('id', event_id).eq('user_id', userId);
  return error ? { error: error.message } : { ok: true, updated: event_id, changes: updates };
}

async function executeToolUse(toolUse, userId, timezone = DEFAULT_TZ, requestContext = {}) {
  if (toolUse.name === 'check_dev_mode') {
    // Reports the devMode flag the client sent with THIS request — the state
    // of the chat screen's DEV toggle, not anything persisted server-side.
    return checkDevModeToolResult(toolUse.id, requestContext);
  }

  // Both names accepted: 'recall_episodes' is current; 'recall_conversation'
  // tolerated so a voice agent one deploy behind can't strand a tool call.
  if (toolUse.name === 'recall_episodes' || toolUse.name === 'recall_conversation') {
    try {
      const { query, date } = toolUse.input || {};
      const recall = await recallConversation(userId, query || '', date, timezone);
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(recall) };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: err.message }), is_error: true };
    }
  }

  if (PIPELINE_TOOL_NAMES.has(toolUse.name)) {
    try {
      const { content, is_error } = await executePipelineTool(toolUse.name, toolUse.input || {}, {
        supabase,
        anthropic: client,
        userId,
        sessionId: requestContext.sessionId || null,
        // The live DEV-toggle value the client sent with THIS request — the
        // same flag check_dev_mode reports. Never a remembered value.
        devMode: requestContext.devMode === true,
      });
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(content), is_error: !!is_error };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: err.message }), is_error: true };
    }
  }

  if (TIMELINE_TOOL_NAMES.has(toolUse.name)) {
    try {
      const { content, is_error } = await executeTimelineTool(toolUse.name, toolUse.input || {}, {
        supabase,
        userId,
        timezone,
      });
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(content), is_error: !!is_error };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: err.message }), is_error: true };
    }
  }

  if (FACT_TOOL_NAMES.has(toolUse.name)) {
    try {
      const { content, is_error } = await executeFactTool(toolUse.name, toolUse.input || {}, {
        userId,
        client,
        sessionId: requestContext.sessionId || null,
      });
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(content), is_error: !!is_error };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: err.message }), is_error: true };
    }
  }

  if (toolUse.name === 'get_usage_stats') {
    try {
      const { date, event_types, limit } = toolUse.input || {};
      const queryDate = date === 'today' ? localDateInTz(timezone) : date;
      // Habit events only unless the model asked for specific types — bare
      // queries used to return session_report/transcript_audit machinery
      // rows, burying the real log under ~100 KB of JSON.
      const effectiveTypes = (event_types && event_types.length) ? event_types : HABIT_EVENT_TYPES;
      const events = await queryEvents(userId, { date: queryDate, eventTypes: effectiveTypes, limit, timezone });
      // ground_truth first: it is derived from the full log (today + last
      // cigarette overall) and is the only thing BB should quote for counts,
      // times, and gaps — the same numbers /context/stats hands voice mode.
      let groundTruth = null;
      try { groundTruth = deriveUsageFacts(await fetchUsageFactRows(userId, timezone), timezone); } catch {}
      return {
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: JSON.stringify({ ground_truth: groundTruth, summary: summarizeEvents(events, timezone), events: events.map(slimEventForModel) }),
      };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: err.message }), is_error: true };
    }
  }

  if (toolUse.name === 'log_activity') {
    if (!supabase) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: 'Event store unavailable' }), is_error: true };
    }
    const { activity_name, start_time, end_time, location } = toolUse.input || {};
    if (!activity_name) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: 'activity_name is required' }), is_error: true };
    }
    // Same storage contract as POST /logs/activity and the cigarette path:
    // model-authored times arrive as offset-less LOCAL wall clock and must be
    // re-anchored in the user's timezone before they reach `activities`, whose
    // start_time/end_time are timestamptz — stored raw, Postgres reads them as
    // UTC and every activity shifts by the user's whole offset. An absent
    // start_time means "right now": normalizeOccurredAt returns the server
    // clock, so the model never has to author the current time.
    const startAt = normalizeOccurredAt(start_time, timezone);
    const row = { user_id: userId, activity_name, start_time: startAt };
    if (end_time !== undefined && end_time !== null && end_time !== '') row.end_time = normalizeOccurredAt(end_time, timezone);
    if (location !== undefined && location !== null && location !== '') row.location = location;
    const { data, error } = await supabase
      .from('activities')
      .insert(row)
      .select('id, created_at')
      .single();
    if (error) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: error.message }), is_error: true };
    }
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      // local_time is what the model may read back to the user; start_time
      // stays raw UTC for reference only (same contract as log_event).
      content: JSON.stringify({
        ok: true,
        id: data.id,
        activity_name,
        start_time: startAt,
        local_time: formatEventTimeLocal(startAt, timezone),
        end_time: row.end_time || null,
        end_local_time: row.end_time ? formatEventTimeLocal(row.end_time, timezone) : null,
      }),
    };
  }

  if (toolUse.name === 'log_event') {
    if (!supabase) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: 'Event store unavailable' }), is_error: true };
    }
    const { event_type, occurred_at, notes, milestone_label, trigger, source } = toolUse.input || {};

    const metadata = {};
    if (notes) metadata.notes = notes;
    if (milestone_label) metadata.label = milestone_label;
    if (trigger) metadata.trigger = trigger;
    metadata.source = source || 'conversation';

    const { data, error } = await supabase
      .from('bb_events')
      .insert({
        user_id: userId,
        event_type,
        // Live events get the server's clock; back-dated ones arrive as local
        // wall-clock strings and are normalized in the user's timezone. The
        // model never authors "now" — that's the fabrication vector.
        occurred_at: normalizeOccurredAt(occurred_at, timezone),
        metadata,
      })
      .select('id, occurred_at')
      .single();

    if (error) {
      return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ success: false, error: error.message }), is_error: true };
    }

    let count_today = null;
    try {
      const today = localDateInTz(timezone);
      const { start, end } = dayRangeInTz(today, timezone);
      const { count, error: countErr } = await supabase
        .from('bb_events')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('event_type', event_type)
        .gte('occurred_at', start.toISOString())
        .lte('occurred_at', end.toISOString());
      if (!countErr) count_today = count;
    } catch (_) {
      // non-fatal — omit count_today rather than fail the insert response
    }

    try {
      const broadcastRows = await supabase
        .from('bb_events')
        .select('id, event_type, occurred_at, metadata')
        .eq('user_id', userId)
        .order('occurred_at', { ascending: false })
        .limit(200);
      const bPayload = deriveDashboardPayload(broadcastRows.data || [], timezone);
      broadcastDashboard(userId, bPayload);
    } catch (bErr) {
      console.error('[broadcastDashboard] log_event fetch error:', bErr.message);
    }
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: JSON.stringify({
        success: true,
        entry: {
          id: data.id,
          created_at: data.occurred_at,
          type: event_type,
          count_today,
        },
        // local_time is what the model may read back to the user; occurred_at
        // stays raw UTC for reference only (same contract as get_usage_stats).
        local_time: formatEventTimeLocal(data.occurred_at, timezone),
      }),
    };
  }

  if (toolUse.name === 'update_event') {
    const { event_id, action, event_type, occurred_at, notes, trigger } = toolUse.input || {};
    const result = await updateEvent(userId, { event_id, action, event_type, occurred_at, notes, trigger, timezone });
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: JSON.stringify(result),
      is_error: !!result.error,
    };
  }

  return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }), is_error: true };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization, x-bb-admin-secret',
};

// ─── Auth guards ─────────────────────────────────────────────────────────────
// Two credential types protect sensitive routes:
//  - x-bb-admin-secret: a shared server secret for internal/admin tooling
//    (admin.html, migration scripts) — full trust, no per-user ownership check.
//  - Authorization: Bearer <supabase JWT>: a real end-user session — verified
//    against Supabase's auth server, then matched to the userId in the path.
function checkAdminSecret(req) {
  const provided = req.headers['x-bb-admin-secret'];
  const expected = process.env.BB_ADMIN_SECRET;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Shared app-identity secret embedded in the mobile build (BB_CLIENT_TOKEN) —
// proves "this is our app", not "this is a specific user". Gates routes that
// have no per-user ownership check of their own (userId comes from the body,
// unverified). Routes that already authorize per-user via Supabase JWT
// (authorizeProfileAccess) don't need this on top — a shared token would only
// let any app install act as any userId, which is a weaker guarantee than the
// JWT check they already have.
function checkClientToken(req) {
  const authHeader = req.headers['authorization'] || '';
  const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const expected = process.env.BB_CLIENT_TOKEN;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function send401Unauthorized(res) {
  res.writeHead(401, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

function send401(res, status, error) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

/** Authorizes access to a per-user route. Admin secret grants full trust;
 * otherwise a valid Supabase JWT must belong to the same user as pathUserId. */
async function authorizeProfileAccess(req, pathUserId) {
  if (checkAdminSecret(req)) return { ok: true, mode: 'admin' };

  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, error: 'Missing credentials' };

  if (!supabase) return { ok: false, status: 401, error: 'Auth not configured' };
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return { ok: false, status: 401, error: 'Invalid token' };

  if (resolveUserId(data.user.id) !== resolveUserId(pathUserId)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return { ok: true, mode: 'user', userId: data.user.id };
}

// Streams one agent turn to the client over SSE. When the model calls a tool
// (e.g. get_usage_stats), the loop executes it, feeds the result back, and
// keeps streaming — the client only ever sees text deltas and [DONE].
const TOOL_USE_MAX_ROUNDS = 3;

async function streamTextTurn(res, systemPrompt, conversationMessages, effectiveUserId, timezone = DEFAULT_TZ, requestContext = {}) {
  const FIRST_TOKEN_TIMEOUT_MS = 25000;
  let headersSent = false;

  // Runs one model turn, forwarding text deltas as they arrive. Returns the
  // accumulated final message, or null if the request already ended (timeout).
  const runStream = async (msgs) => {
    const streamAbort = new AbortController();
    const stream = client.messages.stream({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      system: toCachedSystemBlocks(systemPrompt),
      tools: AGENT_TOOLS,
      messages: msgs,
    }, { signal: streamAbort.signal });

    // Watchdog: abort if the model goes silent for too long. Reset on
    // every delta so a slow-but-steady stream isn't killed mid-response.
    let timedOut = false;
    const armWatchdog = () => setTimeout(() => {
      timedOut = true;
      streamAbort.abort();
    }, FIRST_TOKEN_TIMEOUT_MS);
    let watchdog = armWatchdog();

    // Wait for the first event before committing to SSE —
    // this lets pre-stream errors (billing, auth) return a proper HTTP status
    try {
      for await (const event of stream) {
        clearTimeout(watchdog);
        watchdog = armWatchdog();

        if (!headersSent) {
          res.writeHead(200, {
            ...CORS,
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          headersSent = true;
        }
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
        }
      }
      clearTimeout(watchdog);
    } catch (streamErr) {
      clearTimeout(watchdog);
      if (timedOut) {
        if (!headersSent) {
          res.writeHead(200, {
            ...CORS,
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
        }
        res.write('data: {"type":"error","error":"Response timed out — please try again"}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return null;
      }
      throw streamErr;
    }

    const finalMessage = await stream.finalMessage();
    // Cache verification. If `read` stays 0 across consecutive turns, a silent
    // invalidator has crept into the static half — something per-turn is being
    // interpolated above "## Runtime context". Check there before anything else.
    const u = finalMessage.usage || {};
    console.log(
      `[Cache] read=${u.cache_read_input_tokens ?? 0} ` +
      `write=${u.cache_creation_input_tokens ?? 0} ` +
      `uncached=${u.input_tokens ?? 0}`
    );
    return finalMessage;
  };

  let currentMessages = conversationMessages;
  let finalMessage = await runStream(currentMessages);
  if (!finalMessage) return; // timed out — response already ended

  let rounds = 0;
  while (finalMessage.stop_reason === 'tool_use' && rounds < TOOL_USE_MAX_ROUNDS) {
    rounds++;
    const toolUseBlocks = finalMessage.content.filter(b => b.type === 'tool_use');
    const toolResults = [];
    for (const toolUse of toolUseBlocks) {
      toolResults.push(await executeToolUse(toolUse, effectiveUserId, timezone, requestContext));
    }

    currentMessages = [
      ...currentMessages,
      { role: 'assistant', content: finalMessage.content },
      { role: 'user', content: toolResults },
    ];

    finalMessage = await runStream(currentMessages);
    if (!finalMessage) return;
  }

  // Voice bridge: hand the finished reply to the room so BB speaks the exact
  // text the user is reading. Fire-and-forget — it can never delay or break
  // the SSE turn. Keyed on the user, not the session: the client only sends a
  // sessionId once one exists, so a fresh voice session (speaker tapped before
  // anything was typed) has none at connect time and would never be mapped.
  try {
    const spoken = (finalMessage.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim();
    if (spoken) {
      speakInVoiceRoom(effectiveUserId, spoken)
        .catch(err => console.error('[Speak] bridge error:', err.message));
    }
  } catch (e) {
    console.error('[Speak] Could not extract reply text:', e.message);
  }

  res.write('data: [DONE]\n\n');
  res.end();
}

// ── Journey stats (One Conversation head / Journey dashboard) ────────────────
// Waking-hours gap semantics: gap metrics exclude the user's sleep window —
// overnight abstinence isn't resistance and never pads a record. The window
// comes from the profile's schedule model when known, else the documented
// default (bedtime ~21:15, up ~06:00).
function getSleepWindow(userId) {
  try {
    const prof = loadProfile(userId);
    const w = prof?.schedule_model?.sleep_window;
    if (w?.start && w?.end) return w;
  } catch (e) {}
  return { start: '21:15', end: '06:00' };
}

function minutesOfDay(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function localMinutes(d, timezone) {
  const s = d.toLocaleTimeString('en-GB', { hour12: false, timeZone: timezone });
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

// Waking milliseconds between two instants, excluding the nightly sleep
// window, walking day boundaries so multi-day gaps stay correct.
function wakingMsBetween(a, b, sleep, timezone) {
  if (b <= a) return 0;
  const sleepStart = minutesOfDay(sleep.start);
  const sleepEnd = minutesOfDay(sleep.end);
  const awakeMins = (from, to) => {
    let mins = to - from;
    mins -= Math.max(0, Math.min(to, 24 * 60) - Math.max(from, sleepStart)); // evening sleep
    mins -= Math.max(0, Math.min(to, sleepEnd) - from);                      // morning sleep
    return Math.max(0, mins);
  };
  let total = 0;
  const cur = new Date(a);
  while (cur < b) {
    // end of this local day: advance from cur's local time to local midnight
    const remainingToday = (24 * 60) - localMinutes(cur, timezone);
    const dayEnd = new Date(cur.getTime() + remainingToday * 60000);
    const sliceEnd = b < dayEnd ? b : dayEnd;
    const from = localMinutes(cur, timezone);
    let to = from + Math.round((sliceEnd - cur) / 60000);
    if (to > 24 * 60) to = 24 * 60;
    total += awakeMins(from, to) * 60000;
    cur.setTime(dayEnd.getTime());
  }
  return total;
}

async function buildJourneyStats(userId, timezone) {
  const events = await queryEvents(userId, { limit: 2000, timezone });
  const sleep = getSleepWindow(userId);
  const now = new Date();
  const cigs = events.filter(e => e.event_type === 'cigarette')
    .map(e => new Date(e.occurred_at)).sort((x, y) => x - y);
  const resists = events.filter(e => e.event_type === 'urge_resisted');
  const urgeLike = events.filter(e => ['urge', 'urge_resisted', 'urge_gave_in'].includes(e.event_type));

  // journey: daily counts, last 30 days
  const daily = {};
  for (const d of cigs) {
    const k = d.toLocaleDateString('en-CA', { timeZone: timezone });
    daily[k] = (daily[k] || 0) + 1;
  }
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now); d.setDate(d.getDate() - i);
    const k = d.toLocaleDateString('en-CA', { timeZone: timezone });
    days.push({ date: k, count: daily[k] || 0 });
  }

  // heatmap: urge-like events by local day-of-week × 4h block
  const heat = Array.from({ length: 7 }, () => [0, 0, 0, 0, 0, 0]);
  const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  for (const e of urgeLike) {
    const d = new Date(e.occurred_at);
    const dow = DOW.indexOf(d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: timezone }));
    const hour = Number(d.toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', timeZone: timezone }));
    if (dow >= 0) heat[dow][Math.floor(hour / 4)]++;
  }

  // records: longest waking gap between cigarettes; current waking gap
  let longestGapMs = 0, longestGapAt = null;
  for (let i = 1; i < cigs.length; i++) {
    const g = wakingMsBetween(cigs[i - 1], cigs[i], sleep, timezone);
    if (g > longestGapMs) { longestGapMs = g; longestGapAt = cigs[i].toISOString(); }
  }
  const currentGapMs = cigs.length ? wakingMsBetween(cigs[cigs.length - 1], now, sleep, timezone) : 0;

  // most resists in any rolling 7-day window
  const resistTimes = resists.map(e => new Date(e.occurred_at).getTime()).sort((x, y) => x - y);
  let bestWeekResists = 0;
  for (let i = 0; i < resistTimes.length; i++) {
    let j = i;
    while (j < resistTimes.length && resistTimes[j] - resistTimes[i] <= 7 * 86400e3) j++;
    bestWeekResists = Math.max(bestWeekResists, j - i);
  }

  return {
    sleep_window: sleep,
    journey: { days, baseline: Math.max(...days.map(d => d.count), 1) },
    heatmap: { rows: DOW, cols: ['12a', '4a', '8a', '12p', '4p', '8p'], data: heat },
    records: {
      longest_waking_gap_ms: longestGapMs,
      longest_waking_gap_at: longestGapAt,
      current_waking_gap_ms: currentGapMs,
      best_week_resists: bestWeekResists,
      note: 'gap metrics exclude the sleep window — sleep is not a struggle',
    },
  };
}

const server = createServer(async (req, res) => {
  // Never serve a tunnel pointed directly at the private voice/admin port.
  if (process.env.BB_PILOT_HOST && (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] ||
      req.headers.host?.split(':')[0] === process.env.BB_PILOT_HOST)) {
    res.writeHead(403);
    return res.end();
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  // ─── Usage stats tool endpoint — merged view (profile timeline + event log)
  // so voice mode answers from the same data as text mode's get_usage_stats.
  if (req.method === 'GET' && req.url.match(/^\/context\/stats\//)) {
    const parts = req.url.split('/context/stats/');
    const userId = decodeURIComponent((parts[1] || '').split('?')[0]);
    // Honor the caller's timezone (voice agent passes ?timezone=) so "today"
    // windows and reported times match the user's clock, not the server's.
    const tz = new URL(req.url, 'http://x').searchParams.get('timezone') || DEFAULT_TZ;
    try {
      const stats = await buildUsageSummary(resolveUserId(userId), tz);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(stats));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Per-turn usage facts line for the voice agent ─────────────────────────
  // Compact, deterministic, fast (two indexed queries): the voice agent
  // injects `line` as a system message before every response, the same way
  // the text path injects it via trigger_context. Same posture as
  // /context/stats: server-to-server within the private deploy.
  if (req.method === 'GET' && req.url.match(/^\/context\/factsline\//)) {
    const parts = req.url.split('/context/factsline/');
    const userId = decodeURIComponent((parts[1] || '').split('?')[0]);
    const tz = new URL(req.url, 'http://x').searchParams.get('timezone') || DEFAULT_TZ;
    try {
      const facts = deriveUsageFacts(await fetchUsageFactRows(resolveUserId(userId), tz), tz);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ line: renderUsageFactsLine(facts), facts }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Profile field lookup tool endpoint (Bug C) ────────────────────────────
  if (req.method === 'GET' && req.url.match(/^\/context\/field\//)) {
    const urlParts = req.url.split('/context/field/');
    const remainder = decodeURIComponent(urlParts[1] || '');
    const slashIdx = remainder.indexOf('/');
    if (slashIdx === -1) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing field name. Use /context/field/{userId}/{field}' }));
    }
    const userId = remainder.slice(0, slashIdx);
    const field = remainder.slice(slashIdx + 1);
    try {
      // Canonical facts answer first (key, category, or slug fragment) once
      // the read flag is on; the profile blob remains the fallback while the
      // two systems dual-run.
      const factHit = MEMORY_FACTS_ENABLED ? lookupFact(userId, field) : null;
      if (factHit) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ field, value: factHit.facts, source: 'facts', match: factHit.match }));
      }
      const value = lookupProfileField(userId, field);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ field, value }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.url === '/companion/feedback' || req.url.split('?')[0] === '/admin/console/innovation') {
    return handleInnovation(req, res, { CORS, supabase, checkAdminSecret, authorizeProfileAccess });
  }

  // Public, versioned content only. Feedback uses the authenticated events API.
  if (req.method === 'GET' && req.url === '/companion/module') {
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(publicModule(activeModule)));
  }

  if (req.method === 'POST' && req.url === '/session/turn') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { messages, profile, trigger_context, recent_history, userId, timezone, sessionId, devMode } = JSON.parse(body);

      // An identified request may load private history and write events.
      // Check the signed-in owner before any profile or memory access.
      if (userId) {
        const auth = await authorizeProfileAccess(req, userId);
        if (!auth.ok) return send401(res, auth.status, auth.error);
      }
      // Use the context agent's profile if available, fall back to client-provided.
      // Anonymous fallback must NOT be 'default' — that aliases to the founder's
      // profile (resolveUserId), which would hand his history to any client
      // that omits userId (e.g. a fresh install before auth hydration).
      const effectiveUserId = userId || `anon-${Date.now()}`;

      // The client sends its IANA timezone with every turn; fall back to the
      // last one persisted on the profile, then Central — never the server's
      // own zone (Railway runs UTC, and a UTC clock stated as local is the
      // fabricated-timestamp bug).
      const effectiveTimezone = timezone || loadProfile(effectiveUserId)?.timezone || DEFAULT_TZ;

      // Server-side dev-mode capture: accumulate dev turns / flush on the
      // toggle's ON→OFF transition. Fire-and-forget, never delays the turn.
      recordTextTurn({ anthropic: client, supabase, resolveUserId }, {
        userId: effectiveUserId, sessionId, messages, devMode: devMode === true,
      });

      const contextProfile = buildProfileSummary(effectiveUserId);
      const finalProfile = (contextProfile && !contextProfile.includes('New user'))
        ? contextProfile
        : profile;

      const lifeArchitecture = buildLifeArchitectureSummary(effectiveUserId);
      const currentGoal = buildCurrentGoal(effectiveUserId);
      const agentProfile = loadProfile(effectiveUserId);
      const sessionContext = buildSessionContext(agentProfile, effectiveTimezone);

      // Phase 2 read cutover: the canonical memory document replaces both the
      // blob-rendered profile AND the promoted tier when the flag is on.
      const factsProfile = buildFactsProfile(effectiveUserId, agentProfile?.name);

      // Pull memories relevant to what the user just said (bounded at 800ms
      // so retrieval can never delay the first token past budget).
      const lastUserMessage = [...(messages || [])].reverse().find(m => m.role === 'user')?.content || '';
      // Concurrent, not sequential — both are bounded at 800ms and they are
      // independent, so running them in series would double the worst case.
      const [relevantMemories, promotedMemories] = await Promise.all([
        fetchRelevantMemories(resolveUserId(effectiveUserId), lastUserMessage, effectiveTimezone),
        factsProfile ? Promise.resolve(null) : fetchPromotedMemories(effectiveUserId),
      ]);
      const lastEventAwareness = await buildLastEventAwareness(effectiveUserId, effectiveTimezone);

      // Fire-and-forget — never let summarization delay this turn's first token.
      const summaryKey = sessionId ? JSON.stringify([effectiveUserId, sessionId]) : null;
      if (summaryKey) maybeSummarizeMidSession(summaryKey, messages);
      const sessionMemory = summaryKey ? midSessionSummaries.get(summaryKey)?.summary : null;

      const systemPrompt = buildSystemPrompt({
        profile: factsProfile || finalProfile,
        triggerContext: [trigger_context ? JSON.stringify(trigger_context) : null, lastEventAwareness].filter(Boolean).join(' ') || undefined,
        recentHistory: recent_history || messages?.slice(-6).map(m => `${m.role}: ${m.content}`).join('\n'),
        timezone: effectiveTimezone,
        lifeArchitecture,
        sessionContext,
        currentGoal,
        relevantMemories,
        promotedMemories,
        sessionMemory,
        devMode: devMode === true,
      });

      // Background fact extraction (non-blocking). Throttled to roughly every
      // third user turn — session end runs a full extraction anyway, so a
      // Sonnet call per turn was pure cost. The client sends the full history
      // with the new user message appended (odd lengths: 1, 3, 5, 7…), so
      // % 6 === 1 fires at 7, 13, 19… slice(-20) inside analyzeAndUpdate
      // still covers everything between throttle points.
      if (messages?.length >= 7 && messages.length % 6 === 1) {
        analyzeAndUpdate(effectiveUserId, messages, false, effectiveTimezone)
          .then(updates => {
            maybeShadowWriteFacts(effectiveUserId, updates, messages, sessionId);
            return mirrorActivityToEvents(effectiveUserId, updates, effectiveTimezone);
          })
          .catch(() => {});
      }

      await streamTextTurn(res, systemPrompt, messages.map(m => ({
        role: m.role,
        content: m.content,
      })), resolveUserId(effectiveUserId), effectiveTimezone, { devMode: devMode === true, sessionId });
    } catch (err) {
      console.error('Error:', err.message);
      if (!res.headersSent) {
        const status = err.message?.includes('credit balance') ? 503 : 500;
        res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else {
        res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/livekit/token') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { room, identity, context, sessionCount, profile, recentHistory, triggerContext, priorMessages, timezone, devMode, sessionId: clientSessionId } = JSON.parse(body);
      if (identity) {
        const auth = await authorizeProfileAccess(req, identity);
        if (!auth.ok) return send401(res, auth.status, auth.error);
      }
      const apiKey = process.env.LIVEKIT_API_KEY;
      const apiSecret = process.env.LIVEKIT_API_SECRET;

      if (!apiKey || !apiSecret) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'LiveKit not configured' }));
      }

      const roomName = room || 'battlebuddy';
      const at = new AccessToken(apiKey, apiSecret, {
        identity: identity || `user-${Date.now()}`,
        metadata: JSON.stringify({
          context: context || 'fresh_session',
          sessionCount: sessionCount || 0,
          profile: profile || undefined,
          recentHistory: recentHistory || undefined,
          triggerContext: triggerContext || undefined,
          priorMessages: priorMessages || undefined,
        }),
      });
      at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
      const token = await at.toJwt();

      // Anonymous fallback must not inherit the founder's profile via the
      // 'default' alias (see /session/turn note).
      const effectiveUserId = identity || `anon-${Date.now()}`;

      // Server-side dev-mode capture: a dev-mode voice session opens a segment
      // here; the agent's /context/analyze posts fill it (see devCapture.js).
      recordVoiceSessionStart({ anthropic: client, supabase, resolveUserId }, {
        userId: effectiveUserId, devMode: devMode === true,
      });

      // Same fallback chain as /session/turn: client-sent zone, then the
      // profile's persisted zone, then Central — never the server's UTC zone.
      const effectiveTimezone = timezone || loadProfile(effectiveUserId)?.timezone || DEFAULT_TZ;

      const contextProfile = buildProfileSummary(effectiveUserId);
      const finalProfile = (contextProfile && !contextProfile.includes('New user'))
        ? contextProfile
        : profile;

      console.log(`[Voice] User: ${effectiveUserId}`);
      console.log(`[Voice] Profile (${(finalProfile || '').length} chars): ${(finalProfile || '').substring(0, 200)}`);

      const lifeArchitecture = buildLifeArchitectureSummary(effectiveUserId);
      const currentGoal = buildCurrentGoal(effectiveUserId);
      const agentProfile = loadProfile(effectiveUserId);
      const sessionContext = buildSessionContext(agentProfile, effectiveTimezone);
      const lastEventAwareness = await buildLastEventAwareness(effectiveUserId, effectiveTimezone);

      // Phase 2: with the flag on, voice finally gets full canonical memory
      // at greeting time — the document needs no query, which is exactly what
      // the greeting lacked. Falls back to the promoted tier otherwise.
      const factsProfile = buildFactsProfile(effectiveUserId, agentProfile?.name);

      // The promoted tier is the only memory this path has. Voice is where the
      // greeting happens, and a greeting has no user message to retrieve
      // against — which is exactly why it read as though BB had never met the
      // person. relevantMemories and sessionMemory stay omitted here on
      // purpose: both need a conversation that hasn't started yet.
      const promotedMemories = factsProfile ? null : await fetchPromotedMemories(effectiveUserId);

      const voiceSystemPrompt = buildSystemPrompt({
        profile: factsProfile || finalProfile,
        triggerContext: [triggerContext ? JSON.stringify(triggerContext) : null, lastEventAwareness].filter(Boolean).join(' ') || undefined,
        recentHistory: priorMessages || recentHistory || undefined,
        timezone: effectiveTimezone,
        lifeArchitecture,
        sessionContext,
        currentGoal,
        promotedMemories,
        devMode: devMode === true,
      });

      try {
        console.log(`[Voice] System prompt: ${voiceSystemPrompt.length} chars`);
      } catch(e) { console.log('[Voice] Log error:', e.message); }

      // Extract name — check context agent first, then client profile
      let userName = agentProfile?.name || 'there';
      if (userName === 'there' && finalProfile) {
        const nameMatch = finalProfile.match(/Name:\s*([^.]+)/);
        if (nameMatch) userName = nameMatch[1].trim();
      }

      // Build the greeting instruction. Grounded in a real time-gap and a
      // durable promoted fact (see greeting.js) rather than asking the model to
      // invent something to reference — invention is what read as generic.
      // promotedMemories is a bullet list; take the first line as the one fact
      // to anchor on, stripped of its "- [type] " prefix.
      const promotedFact = promotedMemories
        ? promotedMemories.split('\n')[0].replace(/^-\s*(\[[^\]]*\]\s*)?/, '').trim() || null
        // Facts mode: anchor the greeting on a durable motivation fact — the
        // user's own why is the strongest thing to walk in carrying.
        : (factsProfile
          ? (getActiveFactsCached(effectiveUserId).find(f => f.category === 'motivation')?.value || null)
          : null);
      const hints = agentProfile?.next_session_hints || [];

      // A due inferred commitment (Phase 4, off unless COMMITMENTS_ENABLED)
      // becomes the reason to open the conversation — delivered in-session, not
      // as a push, so BB phrases it warmly and it never lands on a lock screen.
      // Only on a fresh greeting, never mid-thread. Marked delivered once it's
      // handed to the agent, so it can't fire twice.
      let checkIn = null;
      const isFreshGreeting = !(context === 'switched_from_text' || priorMessages);
      if (COMMITMENTS_ENABLED && isFreshGreeting) {
        try {
          // Only high-confidence, non-care commitments auto-deliver; the rest
          // stay queued for review. Filtering is in the query so a below-bar one
          // at the front of the queue can't mask a qualifying one behind it.
          const due = await getDueCommitment(effectiveUserId, {
            minConfidence: COMMITMENTS_AUTO_DELIVER_MIN,
            allowCare: COMMITMENTS_AUTO_DELIVER_CARE,
          });
          if (due) {
            checkIn = due.summary;
            markCommitmentDelivered(due.id).catch(() => {});
            console.log(`[Commitments] Auto-delivering to ${effectiveUserId}: ${due.kind} (conf ${due.confidence})`);
          }
        } catch {}
      }

      const greeting = buildVoiceGreeting({
        userName,
        isContinuation: context === 'switched_from_text' || !!priorMessages,
        sessionCount: agentProfile?.session_count || 0,
        gapPhrase: sessionGapPhrase(agentProfile?.last_session_at),
        promotedFact,
        hint: hints.length > 0 ? hints[0] : null,
        checkIn,
      });

      // Dispatch the agent. The prompt does NOT ride in the dispatch metadata:
      // LiveKit caps metadata at 64 KiB and the rendered system prompt is
      // ~150 KB — oversized metadata makes createDispatch fail, no agent ever
      // joins, and the session sits in silence (the exact "connected but BB
      // never speaks" failure). The full config waits in voiceAgentConfig.js
      // behind a one-time nonce; the agent fetches it via /livekit/agent-config.
      const { RoomServiceClient, AgentDispatchClient } = await import('livekit-server-sdk');
      const lkUrl = process.env.LIVEKIT_URL;
      const configToken = randomUUID();
      storeVoiceAgentConfig(roomName, configToken, {
        systemPrompt: voiceSystemPrompt,
        greeting,
        userId: effectiveUserId,
        timezone: effectiveTimezone,
        last_session_at: agentProfile?.last_session_at || null,
        devMode: devMode === true,
      });
      try {
        const agentDispatch = new AgentDispatchClient(lkUrl, apiKey, apiSecret);
        const dispatchMetadata = JSON.stringify({
          configToken,
          room: roomName,
          userId: effectiveUserId,
          timezone: effectiveTimezone,
          last_session_at: agentProfile?.last_session_at || null,
          devMode: devMode === true,
          ...(clientSessionId ? { sessionId: clientSessionId } : {}),
        });
        await agentDispatch.createDispatch(roomName, process.env.BB_AGENT_NAME || 'battlebuddy', {
          metadata: dispatchMetadata,
        });
        console.log(`Dispatched agent to room: ${roomName} (user: ${userName}, metadata ${dispatchMetadata.length} bytes)`);
        // Only after a successful dispatch — a failed dispatch means no agent
        // is in the room, so there is nothing that could speak. Keyed on the
        // RESOLVED user id, the same value /session/turn hands the bridge.
        noteVoiceRoom(resolveUserId(effectiveUserId), roomName);
      } catch (dispatchErr) {
        // A failed dispatch means NO agent joins this room — the user hears
        // nothing. Never bury this as info-level "may already exist".
        console.error(`[Voice] Agent dispatch FAILED for ${roomName} — no agent will join:`, dispatchErr.message);
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        token,
        url: process.env.LIVEKIT_URL,
        last_session_at: agentProfile?.last_session_at || null,
      }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ─── Voice-agent config pickup ──────────────────────────────────────────────
  // The LiveKit agent trades its dispatch nonce for the full session config
  // (system prompt + greeting) that no longer fits in dispatch metadata.
  // Auth: possession of the single-dispatch nonce minted by /livekit/token —
  // same server-to-server posture as /context/facts/tool.
  if (req.method === 'POST' && req.url === '/livekit/agent-config') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { room, token } = JSON.parse(body || '{}');
      const config = takeVoiceAgentConfig(room, token);
      if (!config) {
        res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no config for room' }));
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(config));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Voice greeting: the opening line, already spoken-ready ────────────────
  // buildVoiceGreeting composes an INSTRUCTION ("greet Mike by name, you last
  // spoke 3 days ago, reference this fact…"). The voice agent used to hand that
  // to its own LLM and speak the result — the one path that never produced
  // audio, so every voice session opened in silence. The agent has no LLM any
  // more (agent/agent.py), so the instruction is rendered to a literal line
  // here and the agent speaks it verbatim. Auth is the same single-dispatch
  // nonce as /livekit/agent-config, which stays readable for its TTL.
  if (req.method === 'POST' && req.url === '/voice/greeting') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { room, token } = JSON.parse(body || '{}');
      const config = takeVoiceAgentConfig(room, token);
      if (!config) {
        res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no config for room' }));
      }

      // The greeting instruction rides as its own trailing system block. The
      // static half above it is the cached prefix shared with every text turn;
      // appending inside it would invalidate that cache for the whole app.
      const cached = toCachedSystemBlocks(config.systemPrompt);
      const systemBlocks = (Array.isArray(cached) ? cached : [{ type: 'text', text: cached }]).concat({
        type: 'text',
        text: `## Opening this voice session\n${config.greeting}\n\nReply with ONLY the words to say out loud — no stage directions, no quotation marks, no markdown. It is spoken aloud exactly as written.`,
      });

      const msg = await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 200,
        system: systemBlocks,
        messages: [{ role: 'user', content: '[The user just connected on voice. Speak first.]' }],
      });
      // Models like to wrap a requested line in quotes; TTS reads those as a
      // pause and a change of register, so drop a matched outer pair.
      const text = (msg.content || [])
        .filter(b => b.type === 'text').map(b => b.text).join('').trim()
        .replace(/^["“'](.*)["”']$/s, '$1').trim();

      if (!text) {
        // The agent falls back to a literal opener — a plain greeting beats a
        // silent connect, which is the failure this endpoint exists to end.
        console.warn('[Voice] greeting render produced no text — agent will use its fallback');
        res.writeHead(502, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'empty greeting' }));
      }
      console.log(`[Voice] Greeting rendered for ${config.userId} (${text.length} chars): ${text.slice(0, 120)}`);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text }));
    } catch (err) {
      console.error('[Voice] greeting render failed:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Push token registration ────────────────────────────────────────────────
  if (req.method === 'POST' && req.url === '/push/register') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { token, platform, userId } = JSON.parse(body);
      if (!token || !platform || !userId) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing token, platform, or userId' }));
      }

      // Store in Supabase (upsert — ignore duplicates)
      const supabaseUrl = process.env.SUPABASE_URL;
      const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

      if (supabaseUrl && supabaseKey) {
        await fetch(`${supabaseUrl}/rest/v1/push_tokens`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...serviceHeaders(supabaseKey),
            'Prefer': 'resolution=ignore-duplicates',
          },
          body: JSON.stringify({ user_id: userId, token, platform }),
        });
      }

      console.log(`Push token registered for user ${userId} (${platform})`);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      console.error('Push registration error:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ─── Send nudge (called by cron or manually) ───────────────────────────────
  if (req.method === 'POST' && req.url === '/nudge/send') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const parsed = JSON.parse(body);
      const userId = parsed.userId;
      const nudgeType = parsed.nudgeType || parsed.type || 'check_in';
      const context = parsed.context || { anomalyContext: parsed.anomalyContext };
      const supabaseUrl = process.env.SUPABASE_URL;
      const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

      if (!supabaseUrl || !supabaseKey) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Supabase not configured' }));
      }

      // Fetch user's notification preferences
      const prefsRes = await fetch(
        `${supabaseUrl}/rest/v1/notification_preferences?user_id=eq.${userId}&select=*`,
        {
          headers: {
            ...serviceHeaders(supabaseKey),
          },
        },
      );
      const [prefs] = await prefsRes.json();

      // Check if this nudge type is enabled
      const enabledMap = {
        check_in: prefs?.check_in_enabled ?? true,
        streak: prefs?.streak_enabled ?? true,
        re_engage: prefs?.re_engage_enabled ?? true,
      };
      if (!enabledMap[nudgeType]) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ skipped: true, reason: 'disabled' }));
      }

      // Check quiet hours
      const timezone = prefs?.timezone || 'America/New_York';
      const quietStart = prefs?.quiet_start || '22:00:00';
      const quietEnd = prefs?.quiet_end || '08:00:00';

      if (isQuietHours(quietStart, quietEnd, timezone)) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ skipped: true, reason: 'quiet_hours' }));
      }

      // Get user's push tokens
      const tokensRes = await fetch(
        `${supabaseUrl}/rest/v1/push_tokens?user_id=eq.${userId}&select=token`,
        {
          headers: {
            ...serviceHeaders(supabaseKey),
          },
        },
      );
      const tokens = await tokensRes.json();

      if (!tokens.length) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ skipped: true, reason: 'no_tokens' }));
      }

      // Build and send the nudge
      const message = pickNudgeMessage(nudgeType, context);
      const results = [];
      for (const { token } of tokens) {
        const result = await sendPush(token, message);
        results.push(result);
      }

      console.log(`Nudge sent to user ${userId}: ${nudgeType}`);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sent: true, count: tokens.length }));
    } catch (err) {
      console.error('Nudge send error:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ─── Offline sync: messages → durable transcript store ─────────────────────
  // The old path wrote to public.messages with a column (urge_event_id) that
  // doesn't exist and a NOT NULL user_id it never sent — every batch failed
  // silently and the client re-sent the growing backlog forever. Transcripts
  // now land next to the voice transcripts on the volume, merged by session.
  if (req.method === 'POST' && req.url === '/sync/messages') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { messages, userId } = JSON.parse(body);
      const syncedIds = [];

      if (messages?.length) {
        const bySession = {};
        for (const m of messages) {
          const sid = m.session_id || 'unknown-session';
          if (!bySession[sid]) bySession[sid] = [];
          bySession[sid].push({
            id: m.id,
            role: m.role,
            content: m.content,
            mode: m.mode,
            timestamp: m.timestamp,
          });
        }
        for (const [sessionId, msgs] of Object.entries(bySession)) {
          appendTranscriptMessages(userId || 'default', sessionId, msgs);
          syncedIds.push(...msgs.map(m => m.id));
        }
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ synced_ids: syncedIds }));
    } catch (err) {
      console.error('Sync messages error:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message, synced_ids: [] }));
    }
    return;
  }

  // ─── Offline sync: session events → bb_events ──────────────────────────────
  // craving_events has a uuid FK the app's local text ids can never satisfy
  // (RLS/type mismatch — the table stayed at 0 rows). Sessions now land in
  // bb_events as event_type 'session', deduped by the client-side id so
  // retries are idempotent.
  if (req.method === 'POST' && req.url === '/sync/events') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { events, userId } = JSON.parse(body);
      const syncedIds = [];

      if (supabase && events?.length) {
        const localIds = events.map(e => String(e.id));
        const { data: existing } = await supabase
          .from('bb_events')
          .select('metadata')
          .eq('event_type', 'session')
          .in('metadata->>local_id', localIds);
        const alreadySynced = new Set((existing || []).map(r => r.metadata?.local_id));

        for (const e of events) {
          if (alreadySynced.has(String(e.id))) {
            syncedIds.push(e.id);
            continue;
          }
          // Ghost session guard: opened and abandoned in <10s with no outcome
          // — ack it (so the client stops retrying) but don't store it.
          const durMs = e.ended_at ? new Date(e.ended_at).getTime() - new Date(e.started_at).getTime() : null;
          if (!e.outcome && durMs !== null && durMs >= 0 && durMs < 10000) {
            syncedIds.push(e.id);
            continue;
          }
          let triggerContext = null;
          try { triggerContext = e.trigger_context ? JSON.parse(e.trigger_context) : null; } catch {}

          const { error } = await supabase.from('bb_events').insert({
            user_id: resolveUserId(e.user_id === 'local' ? (userId || 'default') : (e.user_id || userId || 'default')),
            event_type: 'session',
            occurred_at: new Date(e.started_at).toISOString(),
            metadata: {
              source: 'app_session',
              local_id: String(e.id),
              mode: e.mode,
              outcome: e.outcome,
              helped: e.helped != null ? Boolean(e.helped) : null,
              intensity_start: e.intensity_start,
              intensity_end: e.intensity_end,
              ended_at: e.ended_at ? new Date(e.ended_at).toISOString() : null,
              trigger_context: triggerContext,
            },
          });
          if (!error) syncedIds.push(e.id);
          else console.error('Sync events insert error:', error.message);
        }
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ synced_ids: syncedIds }));
    } catch (err) {
      console.error('Sync events error:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message, synced_ids: [] }));
    }
    return;
  }

  // ─── Session report generation ──────────────────────────────────────────────
  if (req.method === 'POST' && req.url === '/session/report') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { messages, outcome, triggerContext, cravingEventId, sessionId, userId } = JSON.parse(body);

      if (!messages?.length) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'No messages provided' }));
      }

      const transcript = messages
        .map(m => `${m.role === 'user' ? 'User' : 'BattleBuddy'}: ${m.content}`)
        .join('\n');

      const analysisPrompt = `Analyze this BattleBuddy session transcript. Extract everything that would help the next conversation start smarter — not reinventing the wheel.

Return a JSON object with exactly these fields:

{
  "trigger_type": "stress" | "boredom" | "social" | "routine" | "craving" | "unknown",
  "trigger_intensity": 1-5 integer,
  "trigger_texture": "The user's own words for what the urge felt like — physical, emotional, habitual. Quote them.",
  "trigger_context_detail": "Was it social or alone? Post-meal? Driving? Time of day? What was happening around them?",
  "outcome": "${outcome || 'unsure'}",
  "resist_duration_note": "How long did they resist before the session ended? Any indication?",
  "emotional_arc": { "start": "one-word emotion", "end": "one-word emotion" },
  "what_helped": ["Specific things that worked — quote BB's exact phrases that landed, not just categories"],
  "what_didnt_help": ["Things that got ignored, pushed back on, or fell flat"],
  "mode_switches": "Did the user switch between voice and text? Note any pattern.",
  "preferences": {
    "coping_style": "talk-through" | "distraction" | "exercise" | "movement" | "mixed",
    "response_preference": "brief" | "detailed" | "questions",
    "user_metaphors": ["Metaphors or language the user used that felt authentic to them"],
    "user_motivations": ["What drives them — health, family, building something, freedom, etc."],
    "post_slip_behavior": "shame-spiral" | "curious" | "dismissive" | "resilient" | "unknown"
  },
  "same_or_new_trigger": "Was this the same trigger as recent sessions or a new one?",
  "spiral_or_shift": "Is the user spiraling (repeated, escalating) or shifting (trying new approaches, stabilizing)?",
  "key_facts_learned": {
    "name": "User's name if mentioned, null otherwise",
    "preferred_name": "What they want to be called if different from name, null otherwise",
    "age": "User's age if mentioned, null otherwise",
    "location": "Where they live if mentioned, null otherwise",
    "occupation": "Their job/work if mentioned, null otherwise",
    "family": "Family details if mentioned (spouse, kids, etc), null otherwise",
    "cigarettes_per_day": "Number if mentioned, null otherwise",
    "vapes_per_day": "Number if mentioned, null otherwise",
    "urges_per_day": "Number if mentioned, null otherwise",
    "longest_quit": "Duration if mentioned, null otherwise",
    "quit_reason": "Why they want to quit if mentioned, null otherwise",
    "addiction_type": "smoking, vaping, dipping, or other — if mentioned, null otherwise",
    "smoking_history": "How long they've been using nicotine if mentioned, null otherwise",
    "life_events": ["ANY personal facts shared — age, job, family, health, hobbies, stress sources, everything"],
    "health_concerns": "Any health issues mentioned, null otherwise",
    "previous_quit_attempts": "Details of past attempts if mentioned, null otherwise"
  },
  "trackable_metrics": {
    "cigarettes_today": "Number if they said how many they smoked today, null otherwise",
    "urges_today": "Number of urges mentioned, null otherwise",
    "resists_today": "Number of resists mentioned, null otherwise",
    "days_smoke_free": "If they mentioned a streak, null otherwise"
  },
  "next_session_hint": "One concrete sentence: what to try, keep doing, or avoid next time with THIS specific user",
  "summary": "2-3 sentence summary capturing what happened, what was learned about this user, and what changed"
}

Trigger context provided: ${triggerContext ? JSON.stringify(triggerContext) : 'none'}
Outcome reported by user: ${outcome || 'not reported'}

Transcript:
${transcript}

Return ONLY the JSON object, no markdown, no explanation.`;

      const response = await client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        messages: [{ role: 'user', content: analysisPrompt }],
      });

      const reportText = response.content[0]?.text || '{}';
      let report;
      try {
        // Use jsonrepair for session reports too
        const { jsonrepair: jr } = await import('jsonrepair');
        try {
          report = JSON.parse(reportText);
        } catch {
          try { report = JSON.parse(jr(reportText)); } catch {
            const jsonMatch = reportText.match(/\{[\s\S]*\}/);
            report = jsonMatch ? JSON.parse(jr(jsonMatch[0])) : {};
          }
        }
      } catch {
        const jsonMatch = reportText.match(/\{[\s\S]*\}/);
        report = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
      }

      // Persist the report as a bb_events row. The old session_reports table
      // required a craving_events uuid FK the app can never produce, so every
      // report was generated (a paid Sonnet call) and then discarded.
      const effectiveReportUser = resolveUserId(userId || 'default');
      if (supabase) {
        const { error } = await supabase.from('bb_events').insert({
          user_id: effectiveReportUser,
          event_type: 'session_report',
          occurred_at: new Date().toISOString(),
          metadata: {
            source: 'session_report',
            session_id: sessionId || cravingEventId || null,
            report,
            outcome: report.outcome || outcome || null,
          },
        });
        if (error) console.error('Session report store error:', error.message);
      }

      // Embed the session summary into the memory store
      if (report.summary) {
        embedAndStore(effectiveReportUser, report.summary, 'session_summary', sessionId || cravingEventId).catch(() => {});
      }

      console.log(`Session report generated for session ${sessionId || cravingEventId || 'unknown'} (user ${effectiveReportUser})`);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, report }));
    } catch (err) {
      console.error('Session report error:', err.message);
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ─── Context Agent API ──────────────────────────────────────────────────────

  // Conversation recall for the voice agent's recall_episodes tool
  if (req.method === 'GET' && req.url.startsWith('/context/recall')) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const recall = await recallConversation(
        url.searchParams.get('userId') || 'default',
        url.searchParams.get('query') || '',
        url.searchParams.get('date') || undefined,
      );
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(recall));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // List / read raw session transcripts (admin + design-loop tool).
  // GET /context/transcripts/{userId}            → index of sessions
  // GET /context/transcripts/{userId}/{sessionId} → full transcript
  if (req.method === 'GET' && req.url.startsWith('/context/transcripts/')) {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    try {
      const parts = req.url.split('/context/transcripts/')[1].split('/').map(decodeURIComponent);
      const userId = resolveUserId(parts[0] || 'default');
      const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
      const dir = resolve(storeDir, 'session-transcripts', userId);

      if (parts.length > 1 && parts[1]) {
        const safe = parts[1].replace(/[^a-zA-Z0-9._-]/g, '_');
        const data = JSON.parse(readFileSync(resolve(dir, `${safe}.json`), 'utf-8'));
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(data));
      }

      let sessions = [];
      try {
        sessions = readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
          try {
            const d = JSON.parse(readFileSync(resolve(dir, f), 'utf-8'));
            return { sessionId: d.sessionId || f.replace('.json', ''), updatedAt: d.updatedAt || null, messageCount: d.messageCount || (d.messages || []).length };
          } catch { return { sessionId: f.replace('.json', ''), updatedAt: null, messageCount: null }; }
        }).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      } catch {}
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ userId, sessions }));
    } catch (err) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Get the context agent's profile for a user
  if (req.method === 'GET' && req.url.startsWith('/context/profile/') && !req.url.includes('/voice')) {
    const userId = req.url.split('/context/profile/')[1];
    const auth = await authorizeProfileAccess(req, userId);
    if (!auth.ok) return send401(res, auth.status, auth.error);
    const summary = buildProfileSummary(userId);
    const profile = loadProfile(userId);
    const lifeArchitecture = buildLifeArchitectureSummary(userId);
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ summary, profile, lifeArchitecture }));
  }

  // Full audit dump: everything /context/profile, /context/stats, and /events
  // would otherwise take three separate calls to assemble — one shot at
  // exactly what BB knows about a user, including the rendered strings that
  // actually get injected into the system prompt (not just the raw JSON).
  // Same per-user auth gate as /context/profile.
  if (req.method === 'GET' && req.url.startsWith('/context/dump/')) {
    const userId = decodeURIComponent(req.url.split('/context/dump/')[1]);
    const auth = await authorizeProfileAccess(req, userId);
    if (!auth.ok) return send401(res, auth.status, auth.error);
    try {
      const profile = loadProfile(userId);
      const timezone = profile.timezone || DEFAULT_TZ;
      const resolvedUserId = resolveUserId(userId);

      const [usageStats, recentEvents] = await Promise.all([
        buildUsageSummary(resolvedUserId, timezone),
        queryEvents(resolvedUserId, { limit: 100, timezone }),
      ]);

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        userId: resolvedUserId,
        profile,
        rendered: {
          summary: buildProfileSummary(userId),
          lifeArchitecture: buildLifeArchitectureSummary(userId),
          currentGoal: buildCurrentGoal(userId),
        },
        journey_phase: computeJourneyPhase(userId),
        active_risk_window: findActiveRiskWindow(userId, timezone),
        usage_stats: usageStats,
        recent_events: recentEvents,
      }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Set the user's TTS voice preference (mobile-facing narrow write — mirrors
  // the read-modify-write shape of /context/session-outcome rather than the
  // full-object replace of PUT /context/profile/:userId).
  if (req.method === 'POST' && req.url.match(/^\/context\/profile\/[^/]+\/voice$/)) {
    const userId = decodeURIComponent(req.url.split('/context/profile/')[1].split('/voice')[0]);
    const auth = await authorizeProfileAccess(req, userId);
    if (!auth.ok) return send401(res, auth.status, auth.error);
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { voice } = JSON.parse(body);
      const profile = loadProfile(userId);
      profile.voice_preference = voice;
      persistProfile(userId);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, voice }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Trigger a context analysis (called by the app on session end or mid-session)
  if (req.method === 'POST' && req.url === '/context/analyze') {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, sessionId, messages, isSessionEnd, timezone, devMode } = JSON.parse(body);

      // Always persist the raw transcript first, independent of extraction —
      // this must survive even if Sonnet analysis below fails.
      try { saveRawTranscript(userId || 'default', sessionId, messages, isSessionEnd, timezone || 'America/Chicago'); }
      catch (e) { console.error('Save raw transcript error:', e.message); }

      // Server-side dev-mode capture (voice): the LiveKit agent posts full
      // transcripts here; users with an open voice dev segment — or whose
      // agent says devMode (rebuilds a segment lost to a redeploy) — are
      // captured. The agent's close-time post (isSessionEnd) flushes it.
      recordVoiceTranscript({ anthropic: client, supabase, resolveUserId }, {
        userId: userId || 'default', sessionId, messages, isSessionEnd: isSessionEnd === true,
        devMode: devMode === true,
      });

      // Infer follow-up commitments from a finished session (no-op unless
      // COMMITMENTS_ENABLED). Independent of the analysis below and its own
      // background pass, so a failure in either can't affect the other.
      if (isSessionEnd) {
        clearVoiceRoomForUser(resolveUserId(userId || 'default'));
        maybeInferCommitments(userId || 'default', messages, timezone || 'America/Chicago').catch(() => {});
      }

      // Run async — respond immediately
      analyzeAndUpdate(userId || 'default', messages, isSessionEnd, timezone || 'America/Chicago')
        .then(updates => {
          // Mirror extracted smokes/resists into the transactional event log
          mirrorActivityToEvents(userId || 'default', updates, timezone || 'America/Chicago').catch(() => {});
          // Shadow-write the same extraction through the fact gate (Phase 1)
          maybeShadowWriteFacts(userId || 'default', updates, messages, sessionId);
          // After analysis, embed observations into vector store. Under the
          // write cutover, trigger/insight rows stop being written as
          // episodic memories — they are facts now and flow via the gate
          // (spec §3.7); session summaries/conversation rows are unaffected.
          if (updates && isVectorConfigured() && process.env.FACTS_WRITE_CUTOVER !== 'true') {
            const effectiveUserId = resolveUserId(userId || 'default');
            if (updates.recent_insights) {
              const insights = Array.isArray(updates.recent_insights) ? updates.recent_insights : [updates.recent_insights];
              for (const insight of insights) {
                const val = typeof insight === 'string' ? insight : insight?.value || '';
                if (val) embedAndStore(effectiveUserId, val, 'insight').catch(() => {});
              }
            }
            if (updates.triggers) {
              const triggers = Array.isArray(updates.triggers) ? updates.triggers : [updates.triggers];
              for (const trigger of triggers) {
                const val = typeof trigger === 'string' ? trigger : trigger?.value || '';
                if (val) embedAndStore(effectiveUserId, val, 'trigger').catch(() => {});
              }
            }
          }
        })
        .catch(() => {});
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, queued: true }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Voice-agent fact tools (Phase 3) ──────────────────────────────────────
  // One endpoint delegating to the shared executor so text and voice can
  // never drift. Same auth posture as the other voice endpoints
  // (/context/recall, /events): server-to-server within the private deploy.
  if (req.method === 'POST' && req.url === '/context/facts/tool') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, name, input, sessionId } = JSON.parse(body || '{}');
      if (!FACT_TOOL_NAMES.has(name)) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `unknown fact tool: ${name}` }));
      }
      const { content, is_error } = await executeFactTool(name, input || {}, {
        userId: resolveUserId(userId || 'default'),
        client,
        sessionId: sessionId || null,
      });
      res.writeHead(is_error ? 422 : 200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(content));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Seed a user profile (called on account creation)
  if (req.method === 'POST' && req.url === '/context/seed') {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, name } = JSON.parse(body);
      seedProfile(userId || 'default', name);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Record a session outcome (resisted / gave_in) into the user's profile
  if (req.method === 'POST' && req.url === '/context/session-outcome') {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, outcome, timestamp } = JSON.parse(body);
      const effectiveUserId = resolveUserId(userId || 'default');
      const profile = loadProfile(effectiveUserId);

      if (!Array.isArray(profile.session_outcomes)) profile.session_outcomes = [];
      profile.session_outcomes.push({
        outcome,
        timestamp: timestamp || new Date().toISOString(),
      });
      // Keep last 100 outcomes
      if (profile.session_outcomes.length > 100) {
        profile.session_outcomes = profile.session_outcomes.slice(-100);
      }

      // Also log as an activity_log entry
      if (!Array.isArray(profile.activity_log)) profile.activity_log = [];
      const tz = 'America/Chicago';
      let localTime, localDate;
      try {
        localTime = new Intl.DateTimeFormat('en-US', {
          timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true,
        }).format(new Date());
        localDate = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(new Date());
      } catch {
        localTime = new Date().toLocaleTimeString();
        localDate = new Date().toISOString().slice(0, 10);
      }
      profile.activity_log.push({
        time: localTime,
        date: localDate,
        event: outcome === 'resisted' ? 'resisted the urge after session' : 'gave in after session',
        type: outcome === 'resisted' ? 'resist' : 'smoke',
        verified: false,
        logged_at: new Date().toISOString(),
      });
      if (profile.activity_log.length > 60) {
        profile.activity_log = profile.activity_log.slice(-60);
      }

      persistProfile(effectiveUserId);

      console.log(`[SessionOutcome] ${effectiveUserId}: ${outcome}`);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Event store (bb_events) ────────────────────────────────────────────────
  if (req.method === 'POST' && req.url === '/events') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, eventType, occurredAt, metadata, timezone } = JSON.parse(body);
      if (!userId || !eventType) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'userId and eventType required' }));
      }
      if (!checkClientToken(req)) {
        const auth = await authorizeProfileAccess(req, userId);
        if (!auth.ok) return send401Unauthorized(res);
      }
      if (!supabase) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Event store not configured' }));
      }

      // Mobile quick-log sends full ISO instants (passes through unchanged);
      // the voice agent's model-authored back-dates arrive as local wall-clock
      // strings and are normalized in the user's timezone.
      const eventTz = timezone || loadProfile(resolveUserId(userId))?.timezone || DEFAULT_TZ;
      const { data, error } = await supabase
        .from('bb_events')
        .insert({
          user_id: resolveUserId(userId),
          event_type: eventType,
          occurred_at: normalizeOccurredAt(occurredAt, eventTz),
          metadata: metadata || {},
        })
        .select('id, occurred_at')
        .single();

      if (error) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: error.message }));
      }

      const resolvedUserId = resolveUserId(userId);

      let count_today = null;
      try {
        const today = localDateInTz(eventTz);
        const { start, end } = dayRangeInTz(today, eventTz);
        const { count, error: countErr } = await supabase
          .from('bb_events')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', resolvedUserId)
          .eq('event_type', eventType)
          .gte('occurred_at', start.toISOString())
          .lte('occurred_at', end.toISOString());
        if (!countErr) count_today = count;
      } catch (_) {
        // non-fatal
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        entry: {
          id: data.id,
          created_at: data.occurred_at,
          type: eventType,
          count_today,
        },
      }));

      // Fire-and-forget dashboard push — must never reject the main request.
      try {
        const { data: bRows, error: bError } = await supabase
          .from('bb_events')
          .select('id, event_type, occurred_at, metadata')
          .eq('user_id', resolvedUserId)
          .order('occurred_at', { ascending: false })
          .limit(200);
        if (!bError) {
          const bPayload = deriveDashboardPayload(bRows || [], eventTz);
          broadcastDashboard(resolvedUserId, bPayload);
        }
      } catch (broadcastErr) {
        console.error('[broadcast] dashboard:update failed:', broadcastErr.message);
      }
      return;
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Dashboard today — mobile mission dashboard data path ───────────────────
  // Serves today's bb_events (cigarette) entries plus recent history through
  // resolveUserId so aliasing is consistent with POST /events.
  if (req.method === 'GET' && req.url.startsWith('/dashboard/today')) {
    if (!supabase) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Event store not configured' }));
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const rawUserId = url.searchParams.get('userId');
      const timezone = url.searchParams.get('timezone') || DEFAULT_TZ;
      if (!rawUserId) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'userId required' }));
      }
      const auth = await authorizeProfileAccess(req, rawUserId);
      if (!auth.ok) return send401(res, auth.status, auth.error);
      const resolvedId = resolveUserId(rawUserId);

      const fourteenDaysAgoISO = (() => {
        const tz = timezone || DEFAULT_TZ;
        const now = new Date();
        const cutoff = new Date(now.getTime() - 14 * 24 * 3600 * 1000);
        const dateStr = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(cutoff);
        const offset = tzOffsetString(tz, new Date(`${dateStr}T12:00:00Z`));
        return new Date(`${dateStr}T00:00:00${offset}`).toISOString();
      })();

      const { data: rows, error } = await supabase
        .from('bb_events')
        .select('id, event_type, occurred_at, metadata')
        .eq('user_id', resolvedId)
        .in('event_type', ['cigarette'])
        .gte('occurred_at', fourteenDaysAgoISO)
        .order('occurred_at', { ascending: false })
        .limit(2000);

      if (error) throw new Error(error.message);
      const payload = deriveDashboardPayload(rows || [], timezone);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Content feed — the curated video library for the Support Scroll ───────
  // Served through the server because content_videos has RLS enabled with no
  // anon-read policy: the app's direct Supabase query silently returned [] and
  // the feed showed its empty state forever.
  if (req.method === 'GET' && req.url.startsWith('/content/feed')) {
    if (!supabase) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Content store not configured' }));
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 20, 50);
      const offset = parseInt(url.searchParams.get('offset'), 10) || 0;

      const { data, error } = await supabase
        .from('content_videos')
        .select('*')
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (error) throw new Error(error.message);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ videos: data || [] }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Correct/delete an event — used by the voice agent's update_event tool
  if (req.method === 'POST' && req.url === '/events/update') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, eventId, action, eventType, occurredAt, notes, timezone } = JSON.parse(body);
      if (!checkClientToken(req)) {
        const auth = await authorizeProfileAccess(req, userId || 'default');
        if (!auth.ok) return send401Unauthorized(res);
      }
      const resolvedId = resolveUserId(userId || 'default');
      const result = await updateEvent(resolvedId, {
        event_id: eventId, action, event_type: eventType, occurred_at: occurredAt, notes,
        timezone: timezone || loadProfile(resolvedId)?.timezone || DEFAULT_TZ,
      });
      res.writeHead(result.error ? 500 : 200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ── Journey dashboard stats — /stats/all|journey|heatmap|records ────────────
  if (req.method === 'GET' && req.url.startsWith('/stats/')) {
    const url = new URL(req.url, 'http://localhost');
    const userId = url.searchParams.get('userId');
    if (!userId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'userId required' }));
    }
    try {
      const timezone = url.searchParams.get('timezone') || DEFAULT_TZ;
      const stats = await buildJourneyStats(resolveUserId(userId), timezone);
      const view = req.url.split('?')[0].split('/stats/')[1];
      const body = view === 'journey' ? { journey: stats.journey }
        : view === 'heatmap' ? { heatmap: stats.heatmap }
        : view === 'records' ? { records: stats.records }
        : stats;
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(body));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'GET' && req.url.startsWith('/events')) {
    const url = new URL(req.url, 'http://localhost');
    const userId = url.searchParams.get('userId');
    const date = url.searchParams.get('date');
    const eventTypesParam = url.searchParams.get('eventTypes');
    const limit = url.searchParams.get('limit') || '50';

    if (!userId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'userId required' }));
    }

    try {
      const auth = await authorizeProfileAccess(req, userId);
      if (!auth.ok) return send401(res, auth.status, auth.error);
      const eventTypes = eventTypesParam ? eventTypesParam.split(',') : undefined;
      const timezone = url.searchParams.get('timezone') || DEFAULT_TZ;
      const events = await queryEvents(resolveUserId(userId), { date, eventTypes, limit, timezone });
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ events, count: events.length }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Activity log — POST /logs/activity ────────────────────────────────────
  if (req.method === 'POST' && req.url === '/logs/activity') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, activity_name, start_time, end_time, location, timezone } = JSON.parse(body);
      if (!userId || !activity_name) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'userId and activity_name are required' }));
      }
      if (!checkClientToken(req)) {
        const auth = await authorizeProfileAccess(req, userId);
        if (!auth.ok) return send401(res, auth.status, auth.error);
      }
      if (!supabase) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Event store not configured' }));
      }
      const existing = await findActivityDuplicate(supabase, resolveUserId(userId), activity_name);
      if (existing) {
        res.writeHead(409, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ duplicate: true, existingEventId: existing.id }));
      }
      // Same normalization the cigarette route applies to occurred_at: the
      // mobile quick-log sends full ISO instants (pass through unchanged), the
      // voice agent's model-authored times arrive as offset-less local wall
      // clock and are re-anchored in the user's timezone. `activities`.
      // start_time is timestamptz — an offset-less string stored raw is read
      // as UTC and shifts the whole activity by the user's offset. An absent
      // start_time means "right now" and gets the server clock.
      const activityTz = timezone || loadProfile(resolveUserId(userId))?.timezone || DEFAULT_TZ;
      const row = {
        user_id: resolveUserId(userId),
        activity_name,
        start_time: normalizeOccurredAt(start_time, activityTz),
      };
      if (end_time !== undefined && end_time !== null && end_time !== '') {
        row.end_time = normalizeOccurredAt(end_time, activityTz);
      }
      if (location !== undefined && location !== null) row.location = location;
      const { data, error } = await supabase
        .from('activities')
        .insert(row)
        .select('id, created_at')
        .single();
      if (error) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: error.message }));
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        id: data.id,
        created_at: data.created_at,
        start_time: row.start_time,
        local_time: formatEventTimeLocal(row.start_time, activityTz),
      }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Combined log feed — GET /logs ──────────────────────────────────────────
  // Returns cigarette events (from bb_events) and activity entries (from
  // activities), each tagged with a `type` field, ordered by time descending.
  // Supports `before=<ISO date>` for paginated backward scrolling and
  // `limit=<n>` (max 200). When `before` is provided only entries strictly
  // before that ISO timestamp are returned, enabling infinite-scroll history.
  if (req.method === 'GET' && req.url.startsWith('/logs')) {
    const url = new URL(req.url, 'http://localhost');
    const userId = url.searchParams.get('userId');
    const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 50, 200);
    const before = url.searchParams.get('before') || null;
    if (!userId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'userId required' }));
    }
    try {
      const auth = await authorizeProfileAccess(req, userId);
      if (!auth.ok) return send401(res, auth.status, auth.error);
      if (!supabase) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Event store not configured' }));
      }
      const resolvedId = resolveUserId(userId);
      let cigQuery = supabase
        .from('bb_events')
        .select('id, event_type, occurred_at, metadata')
        .eq('user_id', resolvedId)
        .eq('event_type', 'cigarette')
        .order('occurred_at', { ascending: false })
        .limit(limit);
      let actQuery = supabase
        .from('activities')
        .select('id, activity_name, start_time, end_time, location, created_at')
        .eq('user_id', resolvedId)
        .order('start_time', { ascending: false })
        .limit(limit);
      if (before) {
        cigQuery = cigQuery.lt('occurred_at', before);
        actQuery = actQuery.lt('start_time', before);
      }
      const [cigResult, actResult] = await Promise.all([cigQuery, actQuery]);
      if (cigResult.error) throw new Error(cigResult.error.message);
      if (actResult.error) throw new Error(actResult.error.message);
      const cigarettes = (cigResult.data || []).map(r => ({
        type: 'cigarette',
        id: r.id,
        occurred_at: r.occurred_at,
        metadata: r.metadata,
      }));
      const activities = (actResult.data || []).map(r => ({
        type: 'activity',
        id: r.id,
        activity_name: r.activity_name,
        start_time: r.start_time,
        end_time: r.end_time ?? null,
        location: r.location ?? null,
        created_at: r.created_at,
      }));
      const merged = [...cigarettes, ...activities].sort((a, b) => {
        const ta = a.occurred_at || a.start_time;
        const tb = b.occurred_at || b.start_time;
        return new Date(tb) - new Date(ta);
      }).slice(0, limit);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ logs: merged, count: merged.length }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ── SSE subscription — real-time push channel for a user ───────────────────
  // Clients connect with GET /subscribe?userId=<id> and receive named SSE
  // events (e.g. dashboard:update) whenever the server persists new data for
  // that user.  The connection is kept open; the server pushes when needed.
  if (req.method === 'GET' && req.url.startsWith('/subscribe')) {
    const url = new URL(req.url, 'http://localhost');
    const userId = url.searchParams.get('userId');
    if (!userId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'userId required' }));
    }
    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const unregister = registerSseClient(resolveUserId(userId), res);
    req.on('close', unregister);
    return;
  }

  // One-shot hygiene sweep: deletes ghost transcript files (sessions that
  // captured <2 real messages — failed initializations) and ghost session
  // rows in bb_events (opened and abandoned within 10s, no outcome). The
  // nightly audit flagged 80+ of these polluting the record.
  if (req.method === 'POST' && req.url === '/admin/cleanup') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    try {
      const result = { transcripts_deleted: 0, ghost_sessions_deleted: 0 };
      const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
      const transcriptsRoot = resolve(storeDir, 'session-transcripts');

      let userDirs = [];
      try { userDirs = readdirSync(transcriptsRoot); } catch {}
      for (const userId of userDirs) {
        const dir = resolve(transcriptsRoot, userId);
        let files = [];
        try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { continue; }
        for (const f of files) {
          try {
            const d = JSON.parse(readFileSync(resolve(dir, f), 'utf-8'));
            const real = (d.messages || []).filter(m => (m.content || '').trim().length > 0);
            if (real.length < 2) {
              unlinkSync(resolve(dir, f));
              result.transcripts_deleted++;
            }
          } catch {}
        }
      }

      if (supabase) {
        const { data } = await supabase
          .from('bb_events')
          .select('id, occurred_at, metadata')
          .eq('event_type', 'session')
          .limit(1000);
        const ghosts = (data || []).filter(r => {
          const m = r.metadata || {};
          if (m.outcome) return false;
          if (!m.ended_at) return false;
          const dur = new Date(m.ended_at).getTime() - new Date(r.occurred_at).getTime();
          return dur >= 0 && dur < 10000;
        }).map(r => r.id);
        if (ghosts.length) {
          const { error } = await supabase.from('bb_events').delete().in('id', ghosts);
          if (!error) result.ghost_sessions_deleted = ghosts.length;
        }
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Memory consolidation on demand. {"userId": "...", "all": true} backfills
  // the user's full transcript history in batches of 10 sessions.
  if (req.method === 'POST' && req.url === '/admin/consolidate') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, all } = JSON.parse(body || '{}');
      const targetUser = resolveUserId(userId || 'default');
      const sessions = loadRecentSessions(targetUser, {
        cutoffMs: all ? undefined : Date.now() - 26 * 3600 * 1000,
        limit: all ? 200 : 12,
      });
      let total = 0;
      const chronological = [...sessions].reverse();
      for (let i = 0; i < chronological.length; i += 10) {
        total += await consolidateMemories(targetUser, chronological.slice(i, i + 10));
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, sessions: sessions.length, memories_stored: total }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Canonical fact store — Phase 0 backfill + review (docs/12 PR 1) ───────
  // Everything lands status='proposed'; nothing is injected into any prompt
  // until reviewed and activated (stop-point b in docs/12-MEMORY-IMPL-PLAN.md).

  // Backfill one user's profile blob into fact proposals. {userId, sonnet?}
  // Idempotent: proposals whose key already exists in user_facts are skipped.
  if (req.method === 'POST' && req.url === '/admin/facts/backfill') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, sonnet } = JSON.parse(body || '{}');
      const targetUser = resolveUserId(userId || 'default');
      const profile = loadProfile(targetUser);

      const existingKeys = await listFactKeys(targetUser);
      const derived = deriveFactsFromProfile(profile);
      const result = { deterministic: { proposed: 0, skipped_existing: 0 }, sonnet: null };

      for (const p of derived) {
        if (existingKeys.has(p.key)) {
          result.deterministic.skipped_existing++;
          continue;
        }
        const inserted = await insertFact(targetUser, { ...p, status: 'proposed', source: 'backfill' });
        if (inserted) {
          result.deterministic.proposed++;
          existingKeys.add(p.key);
        }
      }

      if (sonnet) {
        let memories = [];
        if (supabase) {
          const { data } = await supabase
            .from('user_memories')
            .select('content, type, created_at')
            .eq('user_id', targetUser)
            .order('created_at', { ascending: false })
            .limit(300);
          memories = data || [];
        }
        const prompt = buildSonnetBackfillPrompt({ profile, memories, existingProposals: derived });
        const response = await client.messages.create({
          model: 'claude-sonnet-4-6',
          max_tokens: 3000,
          messages: [{ role: 'user', content: prompt }],
        });
        const text = response.content[0]?.text || '[]';
        let entries = [];
        try { entries = JSON.parse(text); } catch {
          try { entries = JSON.parse(jsonrepair(text)); } catch {
            const m = text.match(/\[[\s\S]*\]/);
            entries = m ? JSON.parse(jsonrepair(m[0])) : [];
          }
        }
        const { grounded, dropped } = groundSonnetProposals(entries, existingKeys);
        result.sonnet = { proposed: 0, dropped_ungrounded: dropped, skipped_existing: 0 };
        for (const p of grounded) {
          if (existingKeys.has(p.key)) {
            result.sonnet.skipped_existing++;
            continue;
          }
          const inserted = await insertFact(targetUser, { ...p, status: 'proposed', source: 'backfill' });
          if (inserted) {
            result.sonnet.proposed++;
            existingKeys.add(p.key);
          }
        }
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, userId: targetUser, ...result }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Gate-verdict log — the shadow period's review surface: what the merge
  // gate decided each cycle (NEW/DUPLICATE/SUPERSEDES/CONFLICTS/REJECT).
  if (req.method === 'GET' && req.url.startsWith('/admin/facts/gate-log')) {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    const limit = parseInt(new URL(req.url, 'http://x').searchParams.get('limit'), 10) || 50;
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ entries: readGateLog(limit) }));
  }

  // Latest consolidation report (report-only in Phase 1) + on-demand run.
  if (req.method === 'GET' && req.url === '/admin/facts/consolidation-report') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ report: readConsolidationReport() }));
  }
  if (req.method === 'POST' && req.url === '/admin/facts/consolidate') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    try {
      const report = await runFactConsolidation({ mode: 'report' });
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, report }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Review surface: rows by status + the rendered document (active-only, and
  // an audit preview that renders proposed rows as if active — this preview is
  // what Mike reads for the Phase-0 accuracy audit).
  if (req.method === 'GET' && req.url.startsWith('/admin/facts/')) {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    try {
      const userId = resolveUserId(decodeURIComponent(req.url.split('/admin/facts/')[1].split('?')[0]));
      const profile = loadProfile(userId);
      const [active, proposed] = await Promise.all([
        getActiveFacts(userId),
        getFactsByStatus(userId, 'proposed'),
      ]);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        userId,
        counts: { active: active.length, proposed: proposed.length },
        active,
        proposed,
        rendered: {
          active_doc: renderMemoryDoc(active, { name: profile.name || 'this person' }),
          // Unbudgeted on purpose: an accuracy audit must show every fact.
          // Only the prompt injection path pays the 12K budget.
          audit_preview: renderMemoryDoc(
            [...active, ...proposed.map(f => ({ ...f, status: 'active' }))],
            { name: profile.name || 'this person', budget: Infinity }
          ),
        },
      }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Resolve proposed rows: {userId, ids: [], action: 'activate' | 'reject'}
  if (req.method === 'POST' && req.url === '/admin/facts/resolve') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { userId, ids, action } = JSON.parse(body || '{}');
      if (!Array.isArray(ids) || !['activate', 'reject'].includes(action)) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: "ids[] and action ('activate'|'reject') required" }));
      }
      const targetUser = resolveUserId(userId || 'default');
      const results = [];
      for (const id of ids) {
        const r = action === 'activate'
          ? await activateFact(targetUser, id)
          : await rejectFact(targetUser, id);
        results.push({ id, ...r });
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, action, results }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Trigger a transcript audit on demand
  if (req.method === 'POST' && req.url === '/admin/audit/run') {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    try {
      const result = await runTranscriptAudit();
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Admin console (prompt / resources / directives / insights) ────────────
  // Full route handling lives in admin-api.js; every data route inside is
  // guarded by checkAdminSecret (the HTML shell is open, same as /admin below).
  if (req.url === '/admin/console' || req.url.startsWith('/admin/console/')) {
    return handleAdminConsole(req, res, { checkAdminSecret, CORS, send401, runTranscriptAudit, fetchAuditReports, fetchDashboardEvents });
  }

  // ─── Developer-mode build pipeline (control plane) ─────────────────────────
  // /dev/* routes: capture transcripts / directives → product requests, serve
  // the app's Dev tab, receive status callbacks from the GitHub workflows.
  if (req.url === '/dev' || req.url.startsWith('/dev/')) {
    return handleDevPipeline(req, res, {
      CORS, checkClientToken, checkAdminSecret, anthropic: client, supabase, resolveUserId,
    });
  }

  // POST /api/dev-items — agent create_dev_item tool endpoint (dev mode only).
  if (req.url === '/api/dev-items' || req.url.startsWith('/api/dev-items?')) {
    return handleDevItems(req, res, { CORS, checkClientToken, supabase });
  }

  // The shell itself carries no data — a plain browser navigation can't attach
  // custom headers, so gating this route would make the page unloadable before
  // its JS ever runs to prompt for the secret. Every route the page actually
  // calls (cleanup/consolidate/audit/profile/voice) is independently guarded.
  if (req.method === 'GET' && req.url === '/admin') {
    const html = readFileSync(resolve(__dirname, 'admin.html'), 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(html);
  }

  // ─── Profile upload endpoint (admin tool) ──────────────────────────────────
  if (req.method === 'PUT' && req.url.startsWith('/context/profile/')) {
    if (!checkAdminSecret(req)) return send401(res, 401, 'Unauthorized');
    const userId = req.url.split('/context/profile/')[1];
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const profile = JSON.parse(body);
      // Full replacement of both the file and the in-memory cache — the old
      // Object.assign merge left deleted fields alive in memory until restart.
      replaceProfile(userId, profile);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, name: profile.name, session_count: profile.session_count }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Profile merge endpoint (one-time admin tool) ─────────────────────────
  if (req.method === 'POST' && req.url === '/context/merge') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { sourceId, targetId } = JSON.parse(body);
      const merged = mergeProfiles(sourceId, targetId);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, session_count: merged.session_count }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Risk windows endpoint ──────────────────────────────────────────────────
  if (req.method === 'GET' && req.url.startsWith('/risk-windows/')) {
    const userId = req.url.split('/risk-windows/')[1];
    try {
      const profile = loadProfile(userId);
      const windows = (profile.risk_windows || []).map(rw => ({
        hour: rw.hour,
        day_of_week: rw.day_of_week,
        weight: rw.weight,
        source: rw.source,
      }));
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ windows }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── LiveKit Webhook — safety net for transcript capture ───────────────────
  if (req.method === 'POST' && req.url === '/livekit/webhook') {
    let body = '';
    for await (const chunk of req) body += chunk;

    try {
      const { WebhookReceiver } = await import('livekit-server-sdk');
      const receiver = new WebhookReceiver(
        process.env.LIVEKIT_API_KEY,
        process.env.LIVEKIT_API_SECRET,
      );
      const event = await receiver.receive(body, req.headers.authorization);

      if (event.event === 'room_finished' && event.room) {
        const roomName = event.room.name;
        const metadata = event.room.metadata || '{}';
        let userId = 'default';
        try {
          const meta = JSON.parse(metadata);
          userId = meta.userId || 'default';
        } catch {}

        // Extract userId from room name as fallback (format: bb-{userId})
        if (userId === 'default' && roomName.startsWith('bb-')) {
          userId = roomName.replace('bb-', '');
        }

        // The room is gone — stop routing spoken replies to it. A backstop for
        // the /context/analyze session-end clear above: a voice session that
        // ends by the user closing the app never posts one.
        clearVoiceRoomByName(roomName);

        // Observability only. This webhook used to increment session_count as
        // a "safety net", but the voice agent's final transcript (3 retries)
        // already increments it via analyzeAndUpdate — the net effect was
        // double-counting every voice session.
        console.log(`[Webhook] Room finished: ${roomName} (user: ${userId})`);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      console.log(`[Webhook] Error: ${e.message}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
  }

  // ── One Conversation web head — the backend serves its own frontend ────────
  // Single self-contained file at web/index.html; read fresh per request so a
  // deploy updates it with no restart (same pattern as the prompt file).
  if (req.method === 'GET' && (req.url === '/app' || req.url === '/app/')) {
    try {
      const html = readFileSync(resolve(__dirname, 'web', 'index.html'), 'utf-8');
      res.writeHead(200, { ...CORS, 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch (err) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'web head not present in this deploy' }));
    }
  }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, vector_store: isVectorConfigured() }));
  }

  // ─── Client diagnostic event: voice output failure ──────────────────────────
  // Authenticated endpoint — requires a valid Supabase user JWT. Logs a row
  // into client_events so server-side tooling has visibility into voice-mode
  // failures without any conversation content leaving the device.
  if (req.method === 'POST' && req.url === '/events/voice-failure') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const parsed = JSON.parse(body);
      const { platform, appVersion, errorMessage } = parsed;
      // Accept both camelCase (legacy) and snake_case field names.
      const sessionId = parsed.sessionId || parsed.session_id;
      const timestamp = parsed.timestamp;
      const clientUserId = parsed.user_id;
      const reason = parsed.reason;
      if (!sessionId || !timestamp) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'missing required fields: session_id, timestamp' }));
      }

      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      if (!token) {
        return send401(res, 401, 'Missing credentials');
      }
      if (!supabase) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Event store not configured' }));
      }
      const { data: userData, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !userData?.user) {
        return send401(res, 401, 'Invalid token');
      }
      const userId = userData.user.id;

      const payload = { sessionId, timestamp };
      if (platform !== undefined) payload.platform = platform;
      if (appVersion !== undefined) payload.appVersion = appVersion;
      if (errorMessage !== undefined) payload.errorMessage = errorMessage;

      const existing = await findDuplicate(supabase, userId, 'voice_output_failure');
      if (existing) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, deduplicated: true, id: existing.id }));
      }

      const { error: insertErr } = await supabase
        .from('client_events')
        .insert({
          user_id: userId,
          session_id: sessionId,
          event_type: 'voice_output_failure',
          payload,
        });

      if (insertErr) {
        console.error('[voice-failure] insert error:', insertErr.message);
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Internal server error' }));
      }

      const { error: logErr } = await supabase
        .from('voice_failure_logs')
        .insert({
          session_id: sessionId,
          user_id: clientUserId || userId,
          occurred_at: timestamp,
          reason: reason || errorMessage || null,
        });

      if (logErr) {
        console.error('[voice-failure] voice_failure_logs insert error:', logErr.message);
      }

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ─── Pipeline management API ────────────────────────────────────────────────
  // Server-internal routes for the pipeline data layer (migration 018).
  // GET routes are guarded by the client token (same as /dev/*); the POST
  // is also client-token guarded and is expected to be called only from server
  // processes, never from the mobile app directly.

  // GET /api/pipeline/work-items
  // Returns work items with current stage, linked submission count, and the
  // latest pipeline event for each item.
  if (req.method === 'GET' && req.url.startsWith('/api/pipeline/work-items')) {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    if (!supabase) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ work_items: [] }));
    }
    try {
      const url = new URL(req.url, 'http://x');
      const stage = url.searchParams.get('stage');
      let query = supabase
        .from('work_items')
        .select('id, title, interpretation, subsystem, stage, created_at, updated_at, exception, parent_work_item_id')
        .order('created_at', { ascending: false })
        .limit(100);
      if (stage) query = query.eq('stage', stage);
      const { data: items, error: itemsErr } = await query;
      if (itemsErr) throw new Error(itemsErr.message);

      const ids = (items || []).map((i) => i.id);
      let submissionCounts = {};
      let latestEvents = {};

      if (ids.length > 0) {
        const [{ data: wis }, { data: evts }] = await Promise.all([
          supabase
            .from('work_item_submissions')
            .select('work_item_id')
            .in('work_item_id', ids),
          supabase
            .from('pipeline_events')
            .select('work_item_id, id, kind, created_at, detail')
            .in('work_item_id', ids)
            .order('created_at', { ascending: false }),
        ]);

        for (const row of wis || []) {
          submissionCounts[row.work_item_id] = (submissionCounts[row.work_item_id] || 0) + 1;
        }
        for (const evt of evts || []) {
          if (!latestEvents[evt.work_item_id]) latestEvents[evt.work_item_id] = evt;
        }
      }

      const result = (items || []).map((item) => ({
        ...item,
        submission_count: submissionCounts[item.id] || 0,
        latest_event: latestEvents[item.id] || null,
      }));

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ work_items: result }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // GET /api/pipeline/releases
  // Returns releases with their contained changes.
  if (req.method === 'GET' && req.url.startsWith('/api/pipeline/releases')) {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    if (!supabase) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ releases: [] }));
    }
    try {
      const { data: rels, error: relsErr } = await supabase
        .from('releases')
        .select('id, version, status, notes, created_at')
        .order('version', { ascending: false })
        .limit(50);
      if (relsErr) throw new Error(relsErr.message);

      const relIds = (rels || []).map((r) => r.id);
      let changesByRelease = {};

      if (relIds.length > 0) {
        const { data: chgs } = await supabase
          .from('changes')
          .select('id, work_item_id, branch, pr_number, flag_key, status, release_id, created_at')
          .in('release_id', relIds)
          .order('created_at', { ascending: true });
        for (const chg of chgs || []) {
          if (!changesByRelease[chg.release_id]) changesByRelease[chg.release_id] = [];
          changesByRelease[chg.release_id].push(chg);
        }
      }

      const result = (rels || []).map((rel) => ({
        ...rel,
        changes: changesByRelease[rel.id] || [],
      }));

      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ releases: result }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // POST /api/pipeline/events
  // Insert a pipeline_events row and broadcast a dashboard:pipeline-update event.
  // Server-internal only — guarded by the client token.
  if (req.method === 'POST' && req.url === '/api/pipeline/events') {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    if (!supabase) {
      res.writeHead(503, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'database not configured' }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { kind, work_item_id, change_id, release_id, detail } = JSON.parse(body || '{}');
      if (!kind || !work_item_id) {
        res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'kind and work_item_id are required' }));
      }
      const row = {
        kind,
        work_item_id,
        detail: detail || {},
        ...(change_id ? { change_id } : {}),
        ...(release_id ? { release_id } : {}),
      };
      const { data: inserted, error: insErr } = await supabase
        .from('pipeline_events')
        .insert(row)
        .select('id, kind, work_item_id, change_id, release_id, detail, created_at')
        .single();
      if (insErr) throw new Error(insErr.message);

      // Broadcast so any subscribed dashboard client can update without polling.
      try {
        broadcastToUser('pipeline', 'dashboard:pipeline-update', { event: inserted });
      } catch (bErr) {
        console.error('[pipeline/events] broadcast error:', bErr.message);
      }

      res.writeHead(201, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, event: inserted }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // GET /api/pipeline/digest — the one-line summary the Dev tab renders above
  // the cards.
  //
  // PR #143 deleted this route because the line it produced was wrong: it was
  // computed from the newest 20 `work_items` rows regardless of stage, so it
  // reported a constant "20 work items in flight" (counting shipped and
  // archived items) against a pipeline whose real in-flight count was two.
  // Deleting it was the right call for that implementation.
  //
  // It comes back on the same path deliberately, because the path is the point:
  // the build already on Mike's phone calls it, so a correct answer here fixes
  // the number he sees on next load with no app update. The line is now derived
  // from `dev_build_requests` via pipelineSummary — the table the GitHub-truth
  // reconciler repairs and the one the cards below it are drawn from — so the
  // summary cannot contradict the cards, and it goes to zero when the pipeline
  // does.
  if (req.method === 'GET' && req.url === '/api/pipeline/digest') {
    if (!checkClientToken(req)) return send401Unauthorized(res);
    if (!supabase) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ digest: 'No pipeline activity yet.' }));
    }
    try {
      const { data: rows } = await supabase
        .from('dev_build_requests')
        .select('id, title, status, source, archived, pr_number, work_item_id, branch, error, created_at, updated_at')
        .eq('archived', false)
        .order('created_at', { ascending: false })
        .limit(500);

      const summary = summarize(rows || []);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ digest: digestLine(summary), summary }));
    } catch (err) {
      console.error('[pipeline/digest]', err.message);
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ digest: '' }));
    }
  }

  if (req.method === 'GET' && req.url.startsWith('/api/logs/recent')) {
    if (!supabase) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Event store not configured' }));
    }
    try {
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      if (!token) return send401(res, 401, 'Missing credentials');
      const { data: userData, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !userData?.user) return send401(res, 401, 'Invalid token');
      const userId = resolveUserId(userData.user.id);
      const url = new URL(req.url, 'http://localhost');
      const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 10, 50);
      const { data, error } = await supabase
        .from('bb_events')
        .select('id, event_type, occurred_at, metadata')
        .eq('user_id', userId)
        .order('occurred_at', { ascending: false })
        .limit(limit);
      if (error) {
        res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: error.message }));
      }
      const entries = (data || []).map(r => ({
        id: r.id,
        event_type: r.event_type,
        logged_at: r.occurred_at,
        metadata: r.metadata,
      }));
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(entries));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }
  if (req.method === 'GET' && req.url.startsWith('/api/sessions')) {
    if (!supabase) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Session store not configured' }));
    }
    try {
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      if (!token) return send401(res, 401, 'Missing credentials');
      const { data: userData, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !userData?.user) return send401(res, 401, 'Invalid token');
      const userId = userData.user.id;

      const url = new URL(req.url, 'http://localhost');
      const before = url.searchParams.get('before') || new Date().toISOString();
      const limit = url.searchParams.get('limit') || '20';

      const result = await listSessions(supabase, userId, { before, limit });
      if (result.error) {
        res.writeHead(result.status, { ...CORS, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: result.error }));
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ sessions: result.sessions, nextCursor: result.nextCursor }));
    } catch (err) {
      res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  res.writeHead(404, CORS);
  res.end('Not found');
});

// ─── Nightly transcript audit ─────────────────────────────────────────────────
// Reads the last day's raw conversation transcripts and has Sonnet audit them
// for agent-behavior wins/failures (with verbatim quotes) and app/product
// issues the user mentioned. Report-only: results land in bb_events as
// 'transcript_audit' rows (GET /events?eventTypes=transcript_audit) for review —
// nothing is auto-applied to the prompt. Runs from the continuous sweep
// (delta-gated, at most hourly); POST /admin/audit/run triggers it on demand.

/**
 * Memory consolidation — distills raw transcripts into dated, searchable
 * memory entries in user_memories, so JIT recall has dense material beyond
 * the sparse insights/triggers the extraction pipeline stores. Runs nightly
 * over the last day's sessions; POST /admin/consolidate {all: true} backfills
 * the full history in batches.
 */
async function consolidateMemories(userId, sessions) {
  if (!sessions.length || !isVectorConfigured()) return 0;

  let corpus = '';
  for (const s of sessions) {
    corpus += `\n\n=== SESSION ${s.sessionId} (${s.updatedAt}) ===\n`;
    for (const m of s.messages || []) {
      const line = `${m.role === 'user' ? 'USER' : 'BB'}: ${m.content}\n`;
      if (corpus.length + line.length > 80000) break;
      corpus += line;
    }
  }

  const response = await client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: `Distill these conversation transcripts between a user and their quit-smoking companion into durable memory entries.

Rules:
- Each entry: ONE dense sentence, past tense, concrete details, the user's own words where they matter.
- Capture: events (cigarettes, resists, activities with times), commitments and plans, corrections the user made, emotional moments, personal facts, product feedback, breakthroughs.
- Skip: small talk, the agent's own filler, anything already implied by another entry.
- 5-15 entries total. Start each with the session's date in [YYYY-MM-DD] form (from the session headers).

Return a JSON array of strings only. Example: ["[2026-07-02] Mike had a cigarette at 3:30 PM on the drive home from the car wash and called it a 'reward for resistance'."]

Transcripts:${corpus}`,
    }],
  });

  const text = response.content[0]?.text || '[]';
  let entries = [];
  try {
    const { jsonrepair: jr } = await import('jsonrepair');
    try { entries = JSON.parse(text); } catch {
      const m = text.match(/\[[\s\S]*\]/);
      entries = JSON.parse(jr(m ? m[0] : text));
    }
  } catch { return 0; }

  let stored = 0;
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.length < 20) continue;
    await embedAndStore(userId, entry, 'conversation');
    stored++;
  }
  return stored;
}

function loadRecentSessions(userId, { cutoffMs, limit = 12, minMessages = 4 } = {}) {
  const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
  const dir = resolve(storeDir, 'session-transcripts', userId);
  let files = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return []; }
  return files.map(f => {
    try { return JSON.parse(readFileSync(resolve(dir, f), 'utf-8')); } catch { return null; }
  })
    .filter(s => s && s.updatedAt && (!cutoffMs || new Date(s.updatedAt).getTime() > cutoffMs) && (s.messages || []).length >= minMessages)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .slice(0, limit);
}

/** Raw events for the admin console's Overview dashboard — everything in the
 * window, bucketed client-side by the user's calendar day. */
async function fetchDashboardEvents(days = 14) {
  if (!supabase) return { error: 'event store not configured', events: [] };
  const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const { data, error } = await supabase
    .from('bb_events')
    .select('event_type, occurred_at, user_id')
    .gte('occurred_at', cutoff)
    .order('occurred_at', { ascending: true })
    .limit(5000);
  if (error) return { error: error.message, events: [] };
  return { events: data || [] };
}

/** Recent transcript-audit reports from bb_events, newest first — the admin
 * console's Insights tab reads improvement recommendations from these. */
async function fetchAuditReports(limit = 15) {
  if (!supabase) return { error: 'event store not configured', reports: [] };
  const { data, error } = await supabase
    .from('bb_events')
    .select('id, user_id, occurred_at, metadata')
    .eq('event_type', 'transcript_audit')
    .order('occurred_at', { ascending: false })
    .limit(limit);
  if (error) return { error: error.message, reports: [] };
  return {
    reports: (data || []).map(row => ({
      id: row.id,
      userId: row.user_id,
      occurredAt: row.occurred_at,
      source: row.metadata?.source || 'nightly_audit',
      sessionsAudited: row.metadata?.sessions_audited || [],
      report: row.metadata?.report || null,
    })),
  };
}

async function runTranscriptAudit(sinceMs = Date.now() - 26 * 3600 * 1000, source = 'nightly_audit') {
  if (!supabase) return { error: 'event store not configured' };
  const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
  const transcriptsRoot = resolve(storeDir, 'session-transcripts');

  let userDirs = [];
  try { userDirs = readdirSync(transcriptsRoot); } catch { return { error: 'no transcripts' }; }

  // The admin's verdicts on past recommendations (applied / reworded /
  // dismissed in the console) steer what gets proposed next.
  const adminFeedback = buildInsightsFeedback();

  const results = [];
  for (const userId of userDirs) {
    try {
      // Bulk offline syncs can touch every historical file at once — audit
      // only the most recent handful; older material was covered by prior runs.
      const sessions = loadRecentSessions(userId, { cutoffMs: sinceMs });
      if (!sessions.length) continue;

      let corpus = '';
      for (const s of sessions.sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || ''))) {
        corpus += `\n\n=== SESSION ${s.sessionId} (${s.updatedAt}) ===\n`;
        for (const m of s.messages) {
          const line = `${m.role === 'user' ? 'USER' : 'BB'}: ${m.content}\n`;
          if (corpus.length + line.length > 90000) break;
          corpus += line;
        }
      }

      const response = await client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 4000,
        messages: [{
          role: 'user',
          content: `You are auditing raw conversation transcripts between a user and BattleBuddy (BB), a smoking-cessation companion agent. Produce a concise, evidence-based audit for the developer.

Return JSON only:
{
  "summary": "2-3 sentences: the single most important thing the developer should act on",
  "performance_score": "0-10 overall rating of BB's performance across these sessions — weigh trustworthiness (no fabricated facts), memory accuracy, tone fit, and whether interventions actually helped; judged only on evidence above. Be consistent run to run: 5 = mixed, 8+ = reliably good, below 4 = actively eroding trust",
  "proposals": ["concrete, targeted change proposals for the agent prompt or app, each traceable to evidence above; rate each HIGH/MEDIUM/LOW confidence"],
  "agent_failures": ["specific BB behavior that failed or eroded trust — verbatim quote + why it failed"],
  "agent_wins": ["specific BB behavior that landed well — include a short verbatim quote as evidence"],
  "app_issues": ["bugs, UX problems, or missing capabilities the USER mentioned or that are evident (e.g. data loss, latency complaints, feature requests) — verbatim quote"],
  "memory_performance": {
    "probes": ["every moment the user tested or relied on BB's memory — quote it, and mark PASSED or FAILED based on whether BB's answer was accurate"],
    "chronology_errors": ["any time BB asserted a wrong date/time/sequence for a past event — quote it"],
    "score": "0-10 rating of BB's memory accuracy and chronological confidence across these sessions, judged only on evidence above"
  },
  "user_state": "one-paragraph read of where this user is in their quit journey based on these sessions"
}
${adminFeedback ? `\nThe developer reviews every proposal in an admin console. His verdicts on past proposals — calibrate to them:\n${adminFeedback}\n` : ''}
Transcripts:${corpus}`,
        }],
      });

      const text = response.content[0]?.text || '{}';
      let report;
      try {
        const { jsonrepair: jr } = await import('jsonrepair');
        try { report = JSON.parse(text); } catch {
          const m = text.match(/\{[\s\S]*\}/);
          report = JSON.parse(jr(m ? m[0] : text));
        }
      } catch { report = { raw: text.slice(0, 4000) }; }

      await supabase.from('bb_events').insert({
        user_id: userId,
        event_type: 'transcript_audit',
        occurred_at: new Date().toISOString(),
        metadata: {
          source,
          sessions_audited: sessions.map(s => s.sessionId),
          report,
        },
      });
      results.push({ userId, sessions: sessions.length, summary: report.summary || null });
      console.log(`[Audit] ${userId}: ${sessions.length} session(s) audited — ${report.summary || 'no summary'}`);
    } catch (e) {
      console.log(`[Audit] Error for ${userId}: ${e.message}`);
    }
  }
  return { ok: true, audited: results };
}

const auditStatePath = () => resolve(process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store'), 'audit-state.json');

// Continuous improvement sweep — Mike's cadence requirement: "nightly is too
// slow... we need deploys at least hourly." Every 20 minutes, consolidate any
// NEW conversation activity into recallable memory (so recall lags a session
// by minutes, not a day); at most once per hour, audit whatever accumulated.
// Both steps are delta-gated: zero new sessions = zero Sonnet calls, keeping
// the loop cost-proportional to actual usage.
const SWEEP_INTERVAL_MS = 20 * 60 * 1000;
const AUDIT_MIN_GAP_MS = 55 * 60 * 1000;

async function runContinuousSweep() {
  let state = {};
  try { state = JSON.parse(readFileSync(auditStatePath(), 'utf-8')); } catch {}
  const now = Date.now();
  const consolidateSince = state.last_consolidate_at || (now - 26 * 3600 * 1000);
  const auditSince = state.last_audit_at || (now - 26 * 3600 * 1000);

  const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
  let userDirs = [];
  try { userDirs = readdirSync(resolve(storeDir, 'session-transcripts')); } catch { return; }

  let newActivity = false;
  for (const userId of userDirs) {
    const sessions = loadRecentSessions(userId, { cutoffMs: consolidateSince });
    if (!sessions.length) continue;
    newActivity = true;
    try {
      const stored = await consolidateMemories(userId, [...sessions].reverse());
      if (stored) console.log(`[Consolidate] ${userId}: ${stored} memory entries stored (hourly sweep)`);
    } catch (e) {
      console.log(`[Consolidate] Error for ${userId}: ${e.message}`);
    }
  }
  state.last_consolidate_at = now;

  if (newActivity && now - (state.last_audit_at || 0) >= AUDIT_MIN_GAP_MS) {
    state.last_audit_at = now;
    runTranscriptAudit(auditSince).catch(e => console.log(`[Audit] Sweep failed: ${e.message}`));
  }

  writeFileSync(auditStatePath(), JSON.stringify(state));
}

setInterval(() => { runContinuousSweep().catch(() => {}); }, SWEEP_INTERVAL_MS);

// ─── Proactive nudge scheduler ────────────────────────────────────────────────
// The piece that was always missing: risk windows were learned into profiles
// but nothing ever acted on them. Every 15 minutes, check each user's learned
// risk windows against their local clock and send a history-aware nudge —
// conservatively: quiet hours respected, ≥90 min between nudges, max 3/day.

const NUDGE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const NUDGE_MIN_GAP_MS = 90 * 60 * 1000;
const NUDGE_MAX_PER_DAY = 3;
const NUDGE_MIN_WEIGHT = 0.6;

async function runNudgeSweep() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
  if (!supabaseUrl || !supabaseKey) return;

  const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
  let files = [];
  try {
    files = readdirSync(storeDir).filter(f => f.endsWith('.json') && !f.startsWith('default'));
  } catch { return; }

  for (const file of files) {
    const userId = file.replace('.json', '');
    try {
      const profile = loadProfile(userId);
      const windows = profile.risk_windows || [];
      if (!windows.length) continue;

      // The scheduler must honor the same opt-out and local quiet hours
      // as /nudge/send. A failed preference lookup is not permission.
      const prefRes = await fetch(
        `${supabaseUrl}/rest/v1/notification_preferences?user_id=eq.${encodeURIComponent(userId)}&select=check_in_enabled,quiet_start,quiet_end,timezone`,
        { headers: serviceHeaders(supabaseKey) },
      );
      if (!prefRes.ok) continue;
      const preferences = await prefRes.json();
      if (!Array.isArray(preferences) || preferences.length !== 1) continue;
      const [prefs] = preferences;
      if (prefs.check_in_enabled !== true) continue;
      const timezone = prefs.timezone || profile.timezone || DEFAULT_TZ;
      if (isQuietHours(prefs.quiet_start || '22:00', prefs.quiet_end || '08:00', timezone)) continue;

      // Rate limits
      const now = Date.now();
      const lastNudgeAt = profile.last_nudge_at ? new Date(profile.last_nudge_at).getTime() : 0;
      if (now - lastNudgeAt < NUDGE_MIN_GAP_MS) continue;
      const today = localDateInTz(timezone);
      const sentToday = (profile.nudge_log || []).filter(n => n.date === today).length;
      if (sentToday >= NUDGE_MAX_PER_DAY) continue;

      // Don't nudge someone who just talked to BB
      if (profile.last_session_at && now - new Date(profile.last_session_at).getTime() < 60 * 60 * 1000) continue;

      // Is this hour a learned risk window?
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hour: 'numeric', hourCycle: 'h23', weekday: 'short',
      }).formatToParts(new Date());
      const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '-1', 10);
      const dayIdx = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
        .indexOf(parts.find(p => p.type === 'weekday')?.value || '');
      const match = windows.find(rw =>
        rw.hour === hour &&
        (rw.day_of_week === null || rw.day_of_week === undefined || rw.day_of_week === dayIdx) &&
        (rw.weight || 0) >= NUDGE_MIN_WEIGHT,
      );
      if (!match) continue;

      // Fetch push tokens
      const tokensRes = await fetch(
        `${supabaseUrl}/rest/v1/push_tokens?user_id=eq.${encodeURIComponent(userId)}&select=token`,
        { headers: serviceHeaders(supabaseKey) },
      );
      const tokens = tokensRes.ok ? await tokensRes.json() : [];
      if (!Array.isArray(tokens) || tokens.length === 0) continue;

      // A lock screen is a shared surface. Keep private triggers inside the app.
      const message = {
        title: 'BattleBuddy',
        body: 'Have a minute together?',
        data: { type: 'risk_window', route: 'chat' },
      };
      let accepted = false;
      for (const { token } of tokens) {
        const ticket = await sendPush(token, message);
        if (ticket?.data?.status === 'ok') accepted = true;
      }
      if (!accepted) continue;

      profile.last_nudge_at = new Date().toISOString();
      if (!Array.isArray(profile.nudge_log)) profile.nudge_log = [];
      profile.nudge_log.push({ date: today, hour, sent_at: profile.last_nudge_at, source: match.source || 'risk_window' });
      if (profile.nudge_log.length > 30) profile.nudge_log = profile.nudge_log.slice(-30);
      persistProfile(userId);

      console.log(`[Nudge] Risk-window nudge sent to ${userId} (hour ${hour}, weight ${match.weight})`);
    } catch (e) {
      console.log(`[Nudge] Error for ${userId}: ${e.message}`);
    }
  }
}

setInterval(() => { runNudgeSweep().catch(() => {}); }, NUDGE_CHECK_INTERVAL_MS);

// ─── Design loop scheduler ────────────────────────────────────────────────────
// The design loop used to run only from Mike's machine (which is where its git
// commits came from) — a laptop that's asleep is a design loop that doesn't
// run. Now it runs in-process: daily, only when there are new sessions since
// the last run. First boot seeds the state file instead of running, so a
// deploy never triggers a surprise prompt rewrite; POST
// /admin/console/design-loop/run covers "I want it now".
const DESIGN_LOOP_CHECK_MS = 60 * 60 * 1000;
const DESIGN_LOOP_MIN_GAP_MS = 23 * 3600 * 1000;
const designLoopStatePath = () => resolve(process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store'), 'design-loop-state.json');

async function runScheduledDesignLoop() {
  let state = {};
  try { state = JSON.parse(readFileSync(designLoopStatePath(), 'utf-8')); } catch {}
  const now = Date.now();
  if (!state.last_run_at) {
    writeFileSync(designLoopStatePath(), JSON.stringify({ last_run_at: now }));
    return;
  }
  if (now - state.last_run_at < DESIGN_LOOP_MIN_GAP_MS) return;

  const storeDir = process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store');
  let userDirs = [];
  try { userDirs = readdirSync(resolve(storeDir, 'session-transcripts')); } catch { return; }
  const hasNewSessions = userDirs.some(u => loadRecentSessions(u, { cutoffMs: state.last_run_at, limit: 1 }).length > 0);
  if (!hasNewSessions) return;

  writeFileSync(designLoopStatePath(), JSON.stringify({ last_run_at: now }));
  console.log('[DesignLoop] Scheduled daily run starting');
  try {
    const result = await runDesignLoop({ email: true, trigger: 'schedule' });
    console.log(`[DesignLoop] Scheduled run finished: ${result.changed ? 'prompt updated' : 'no changes applied'}`);
  } catch (e) {
    console.error('[DesignLoop] Scheduled run failed:', e.message);
  }
}

setInterval(() => { runScheduledDesignLoop().catch(() => {}); }, DESIGN_LOOP_CHECK_MS);

// ─── Memory promotion sweep ─────────────────────────────────────────────────
// Scores recall evidence and moves the memories that keep proving useful into
// the always-injected tier (migrations 009 + 010, scoring in promotionJob.js).
// Same shape as the design loop above: hourly tick, daily gap, first boot seeds
// the state file instead of running so a deploy never triggers a surprise
// sweep. Off the hot path entirely — nothing here can touch a turn.
const PROMOTION_CHECK_MS = 60 * 60 * 1000;
const PROMOTION_MIN_GAP_MS = 23 * 3600 * 1000;
const promotionStatePath = () => resolve(process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store'), 'promotion-state.json');

async function runScheduledPromotion() {
  let state = {};
  try { state = JSON.parse(readFileSync(promotionStatePath(), 'utf-8')); } catch {}
  const now = Date.now();
  if (!state.last_run_at) {
    writeFileSync(promotionStatePath(), JSON.stringify({ last_run_at: now }));
    return;
  }
  if (now - state.last_run_at < PROMOTION_MIN_GAP_MS) return;

  writeFileSync(promotionStatePath(), JSON.stringify({ last_run_at: now }));
  try {
    const result = await runPromotionSweep();
    console.log(`[Promotion] Sweep finished: ${result.promoted} promoted from ${result.scanned} candidates across ${result.users} users`);
  } catch (e) {
    console.error('[Promotion] Sweep failed:', e.message);
  }
}

setInterval(() => { runScheduledPromotion().catch(() => {}); }, PROMOTION_CHECK_MS);

// ─── Fact consolidation sweep (Phase 1: report-only) ────────────────────────
// Same shape as the promotion sweep above: hourly tick, daily gap, first boot
// seeds the state file instead of running. Report-only until Phase 3 — the
// sweep writes a review report to the volume and never touches a fact.
const FACT_CONSOLIDATION_CHECK_MS = 60 * 60 * 1000;
const FACT_CONSOLIDATION_MIN_GAP_MS = 23 * 3600 * 1000;
const factConsolidationStatePath = () => resolve(process.env.CONTEXT_STORE_DIR || resolve(__dirname, 'context-store'), 'fact-consolidation-state.json');

async function runScheduledFactConsolidation() {
  let state = {};
  try { state = JSON.parse(readFileSync(factConsolidationStatePath(), 'utf-8')); } catch {}
  const now = Date.now();
  if (!state.last_run_at) {
    writeFileSync(factConsolidationStatePath(), JSON.stringify({ last_run_at: now }));
    return;
  }
  if (now - state.last_run_at < FACT_CONSOLIDATION_MIN_GAP_MS) return;

  writeFileSync(factConsolidationStatePath(), JSON.stringify({ last_run_at: now }));
  try {
    const report = await runFactConsolidation({ mode: 'report' });
    console.log(`[FactConsolidation] Sweep finished across ${Object.keys(report.users).length} user(s)`);
  } catch (e) {
    console.error('[FactConsolidation] Sweep failed:', e.message);
  }
}

setInterval(() => { runScheduledFactConsolidation().catch(() => {}); }, FACT_CONSOLIDATION_CHECK_MS);

// ─── Dev-mode build worker ─────────────────────────────────────────────────
// Picks up `pending` build requests and dispatches them to GitHub Actions.
// No-ops entirely unless DEV_PIPELINE_ENABLED is set (and not paused), so it's
// inert on every deploy until the pipeline is explicitly switched on. Frequent
// tick because these are user-initiated and should feel responsive.
const DEV_BUILD_CHECK_MS = 60 * 1000;
const runWorkerTick = () => runDevBuildWorker({ supabase })
  .catch((err) => console.error('[devPipeline] worker:', err.message));

// The handle is kept so the watchdog can re-arm the timer. A cleared or wedged
// interval is otherwise unrecoverable without a redeploy, and a redeploy is not
// a control the pipeline has over itself.
let devWorkerTimer = setInterval(runWorkerTick, DEV_BUILD_CHECK_MS);
const restartWorkerTimer = () => {
  clearInterval(devWorkerTimer);
  devWorkerTimer = setInterval(runWorkerTick, DEV_BUILD_CHECK_MS);
  console.warn('[devPipeline] worker interval re-armed by the watchdog');
};

// ─── Dev-mode build watchdog ───────────────────────────────────────────────
// Separate timer on purpose: a watchdog that shares the timer it is watching
// dies with it. Notices "no tick", "tick hung", and the one that actually
// happened — pending work, a free slot, and nothing dispatched — then restarts
// the tick and leaves a `worker_stall` row in pipeline_alerts saying it did.
setInterval(() => {
  runWorkerWatchdog({ supabase, kick: runWorkerTick, restartTimer: restartWorkerTimer })
    .catch((err) => console.error('[devPipeline] watchdog:', err.message));
}, DEV_BUILD_CHECK_MS);

// ─── Pipeline reconciler ───────────────────────────────────────────────────
// Asks GitHub what is actually true and patches the difference. Every status
// callback in the workflows is `curl ... || true`, so a dropped transition is
// permanent and a cancelled / superseded / hand-made run reports nothing at
// all — push-only delivery guarantees drift. This tick is what makes the Dev
// tab a projection of GitHub rather than a parallel ledger.
//
// Deliberately NOT gated on DEV_PIPELINE_ENABLED: repairing state is correct
// even when dispatching new builds is paused. DEV_RECONCILE_ENABLED=false is
// the kill switch.
setInterval(() => {
  runReconcileTick({
    supabase,
    // Push every derived transition down the existing SSE channel so a client
    // watching the pipeline sees a status change without asking for it. The Dev
    // screen also polls while focused — this is the low-latency path, the poll
    // is the one that cannot silently stop working.
    onTransition: (t) => {
      try {
        broadcastToUser('pipeline', 'dashboard:pipeline-update', { transition: t });
      } catch (err) {
        console.error('[devReconcile] broadcast:', err.message);
      }
    },
  }).catch((err) => console.error('[devReconcile] tick:', err.message));
}, DEV_BUILD_CHECK_MS);

// Dev-mode capture idle sweep: flushes dev-mode conversation segments that
// went quiet without a toggle-off or voice session end (see devCapture.js).
setInterval(() => {
  const p = sweepIdleSegments({ anthropic: client, supabase, resolveUserId });
  if (p) p.catch((err) => console.error('[devCapture] sweep:', err.message));
}, DEV_BUILD_CHECK_MS);

const PORT = process.env.PORT || 3333;
// A Railway redeploy SIGTERMs this container; flush any in-flight dev-mode
// capture segments before exiting so the swap can't eat a dev session.
registerShutdownFlush({ anthropic: client, supabase, resolveUserId });

server.listen(PORT, process.env.BB_BIND_ADDRESS || '0.0.0.0', () => {
  startPilotGateway(supabase, PORT);
  console.log(`BattleBuddy API running on http://0.0.0.0:${PORT}`);
  console.log(`Vector store: ${isVectorConfigured() ? 'configured' : 'not configured (set SUPABASE_URL + SUPABASE_SERVICE_KEY)'}`);
  // Canonical fact cache (docs/12 PR 1). Nothing reads it on the hot path yet
  // (that's the Phase 2 cutover) — warming now validates the table and gives
  // boot logs a fact count. Fire-and-forget: a failure degrades to empty.
  warmFactCache().catch(() => {});
});
