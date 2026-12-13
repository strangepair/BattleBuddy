# BattleBuddy | Companion audit and product roadmap

13 December 2026 · Code review of main at 4da452e and the first implementation branch. No production records, devices, or deployed services were inspected. This is a technical and product review, not evidence that the interventions work.

## What we want to learn

Can Buddy notice a familiar transition, offer something the person actually wants, and learn when to stay quiet? Start with one person and one goal. A useful break, a change in urge intensity, a decision about smoking, and an actual cigarette are separate observations. The person defines progress. A day without data is unknown.

An example worth working toward is a person who likes the pause at the end of a long call. They may prefer company after a difficult one, a short walk after an ordinary one, and quiet after an absorbing one. Start by offering choices. Learn from corrections as readily as from positive feedback. Reserve “I noticed” for observations that can be traced to this account.

## Audit of the existing product

| Area | Evidence in the repository | Decision or remaining risk |
| --- | --- | --- |
| Craving exercise | BreathingCard initialized at 7 and reset to 3 or less. Session completion asserted success. | Optional ratings, an explicit ongoing or resisted response, and close without logging. A save needs a returned row ID. Leave historical records untouched. The scripted web demo is separate and still uses example outcomes. |
| Everyday routine | The onboarding trigger selection was discarded. HomeDashboard only rendered the timeline. | Keep preferences per account and module on this phone. Add Take a break on Mission. Suggestions work without pretending a craving is already happening. |
| Personalization | contextAgent.js knows schedule windows and broad preferences. These do not establish whether a specific idea helped at a given transition. | Collect direct ratings for a moment and an idea. Use the latest rating in a few relevant contexts in chat and voice. Keep ratings separate from smoking events. |
| Timing | runNudgeSweep used fixed quiet hours, while /nudge/send read account settings. The mobile layout calls usePushSetup with a null account. | Scheduler now requires enabled preferences and honors quiet hours. Limit the pilot to in-app suggestions. Reconcile account aliases, registration, token removal, tap routing, opt-in and the two schedulers before enabling more outreach. |
| Voice | The phone forwards final transcripts to text generation and the server speaks through the room. Existing PR #114 addresses a reported regression. | Preserve this architecture and keep the existing branch independent. Establish actual device behavior before declaring voice fixed. Changing Dev Mode closes live audio because a room keeps its initial capture setting. |
| Memory and ownership | The old profile migration inserted personal history when a profile lacked sessions. Hydration could retain the prior account’s live conversation. | Removed that backfill, scoped session summaries and reset mobile state on identity change. No existing data was rewritten. Review previous migrations and stored history for copied records before additional users. |
| Goal knowledge | The shared persona contained nicotine knowledge and a specific event vocabulary. | Extract smoking guidance, tool conventions and routine ideas into a versioned module. The legacy dashboard, usage statistics, extraction and some tool schemas remain smoking-specific. |
| Product input | Dev Mode processes conversation snapshots as potential build requests. Casual feedback needs a separate path. | Preserve Dev Mode. In ordinary chat, detect candidates locally and offer one editable note for explicit sharing. Do not forward a transcript or start a build. |
| Development visibility | The mobile developer view has build history. The web console already owns admin access, prompt tools and insights. | Add Innovation to the console. Use the existing request and release tables. Review suggestions and link to real work without creating a second build queue. |

## Operating the first increment

- **Mission → Take a break.** Choose coffee, finishing a meal, switching tasks, anxiety, an empty interval or wanting company. Try another idea, talk or breathe. Closing, ignoring or asking to talk is neutral. An idea rated helpful is never counted as a cigarette avoided.
- **Personalization.** The app uses up to 100 recent ratings from the past 28 days. Within the same module version and moment it orders ideas by (helpful + 1) / (ratings + 2). That small prior keeps one rating from becoming certainty. A shortcut appears at a similar local hour after ratings on three distinct previous days. It describes feedback timing, not risk. These starting choices need evaluation. The mobile app refreshes history on mount and after local submissions.
- **Conversation.** The server includes the latest explicit rating for up to three distinct moments. Only packaged labels enter this context. The conversation can explore alternatives beyond the starter catalog. The current catalog does not automatically add ideas from chat.
- **Feedback.** Try “I wish you would wait longer before responding” or “Let’s explore how Buddy could remember breaks.” Recognition is phrase-based, including final voice transcripts. Edit the note and choose Share note or Keep in chat. This is separate from ordinary companion history and the app’s existing session processing. The inbox stores an owner ID for ownership, an idempotency key, module ID, timestamps and the approved text. The board does not display the owner ID. A separate note is never an automatic build instruction.
- **Admin → Innovation.** Open /admin/console and choose Innovation. Review New, Exploring, Planned and Parked. Link an existing request, inspect its PR and track recent releases. Refresh to see changes. Active and attention items come from unarchived development requests, limited to the most recent 100. The link picker also includes the latest 15 deployed requests. This board reflects the development database, not every arbitrary GitHub branch. The existing Dev Mode pipeline remains the deliberate route to a build.

## Architecture for other goals

The companion owns conversation, continuity, personal preferences, presenting choices, feedback and review. A module owns its goal, vocabulary, contextual prompts, examples, action catalog, interpretation of events and outcome measures. Keep sensitive history scoped to its account. Share personal preferences across goals only when the person chooses to.

The first module is server/prompts/modules/quit-smoking.json. The public projection excludes model instructions. Node and the Python voice fallback consume the same packaged guidance. The native adapter lives in mobile/src/modules/quitSmoking.ts. Each deployment currently selects one reviewed module. The app rejects an incompatible catalog ID. Selectors are release choices until enrollment exists. Changes to idea meaning require a new version. Never reinterpret old feedback silently.

| Candidate | Routine distinctions to explore | Separate product requirements |
| --- | --- | --- |
| Quit smoking | Meal endings, coffee, transitions and smoke breaks | Cigarette events, confirmed decisions and optional craving ratings |
| Quit vaping | Device availability, repeated short use, social cues | Define what a session means with the user. Avoid cigarette equivalents. |
| Quit dipping | Long sessions, oral ritual and setting | Record duration and context without guessing quantity. |
| Quit drinking | Social ritual, sleep and evening transitions | Separate withdrawal-risk and escalation design before release. No generic abrupt-stop coaching. |
| Manage eating | Regular meals, hunger, access, stress and planning | Support nourishment and user-defined regularity. Never reward skipped meals, restriction or hunger suppression. |

## Release sequence and unresolved gates

1. **Isolated pilot build.** Apply server/migrations/024_product_feedback.sql to staging, install a matching mobile build, and roll out the paired server and agent there. Previous clients omit credentials for identified text and voice. Do not independently roll out strict server checks to a fleet of older clients. Review the effective console prompt including the module placeholder. A main merge triggers deployment workflows.
2. **Trust and privacy.** Before expanding access, verify account switching, chat and voice identity, offline synchronization, aliases, stored transcripts, push preferences and the separation of developer capture. Audit the legacy default account mappings and remaining account-specific routes. Limit Dev Mode and build privileges to authorized operators server-side. Establish deletion, retention and access controls for notes and history. The pilot is not cleared for public enrollment.
3. **Routine discovery.** Match the end of activities to optional reports of what happened next. Compare similar moments with and without urges. Give each suggestion an explanation and ways to correct, mute or retire it. Learn personally chosen alternatives, time available and whether the person wanted company or quiet.
4. **Proactive companionship.** Add opt-in timing, snooze and a single rate limit across delivery paths. Introduce one routine at a time. Track interruptions, unwanted messages and user-reported usefulness by moment. Silence carries no outcome. Keep medication observations voluntary and distinct from treatment guidance.
5. **Product learning.** Review recurring requests in Innovation, link them to changes, and ask whether shipped work resolved the problem. Support redacted evidence, cohort trends and release-specific follow-up before expanding the pilot. Make the second module prove the boundary with independent enrollment, event definitions, tools, dashboard, memory, safety behavior and rollback.

**Rollback.** The work is isolated on the branch. For a staged pilot, revert the paired app and services together, keep the additive inbox table protected and preserve decision history. Do not replay feedback as dev directives or reclassify past workouts as resisted cravings.
