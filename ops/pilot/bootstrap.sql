-- Reproduction snapshot of the pilot's three remote migrations.
-- Run together in one transaction on a new Supabase project only.
-- Keep out of the upgrade migration path. Existing installations use incremental migrations.
begin;
-- BattleBuddy pilot. Fresh Supabase project only. GitHub ac8766fa07c20dedfd35cd1284e49a3784fd06e4.
do $pilot$
begin
  if exists (select from pg_tables where schemaname='public') or exists (select from auth.users) then
    raise exception 'Expected an empty pilot database';
  end if;
end $pilot$;
set local search_path = public, extensions, pg_catalog;
create schema buddy_private;
revoke all on schema buddy_private from public, anon, authenticated;

create extension if not exists "uuid-ossp";
create table if not exists public.users (
  id             uuid primary key references auth.users(id) on delete cascade,
  created_at     timestamptz not null default now(),
  display_name   text,
  habit_target   text not null default 'smoking',  
  onboarding_profile jsonb not null default '{}',  
  consent_flags  jsonb not null default '{}'
);
alter table public.users enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'users' and policyname = 'users: own row only'
  ) then
    create policy "users: own row only"
      on public.users for all
      using ((select auth.uid()) = id)
      with check ((select auth.uid()) = id);
  end if;
end $$;
create or replace function buddy_private.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.users (id)
  values (new.id)
  on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function buddy_private.handle_new_user();
create table if not exists public.craving_events (
  id              uuid primary key default uuid_generate_v4(),
  user_id         uuid not null references public.users(id) on delete cascade,
  started_at      timestamptz not null default now(),
  ended_at        timestamptz,
  trigger_context jsonb not null default '{}',  
  mode            text not null default 'text' check (mode in ('text', 'voice')),
  outcome         text check (outcome in ('resisted', 'submitted', 'unsure')),
  helped          boolean,
  intensity_start smallint check (intensity_start between 0 and 10),
  intensity_end   smallint check (intensity_end between 0 and 10)
);
alter table public.craving_events enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'craving_events' and policyname = 'craving_events: own rows only'
  ) then
    create policy "craving_events: own rows only"
      on public.craving_events for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create index if not exists craving_events_user_id_started_at_idx
  on public.craving_events (user_id, started_at desc);
create table if not exists public.messages (
  id               uuid primary key default uuid_generate_v4(),
  craving_event_id uuid not null references public.craving_events(id) on delete cascade,
  user_id          uuid not null references public.users(id) on delete cascade,
  role             text not null check (role in ('user', 'assistant', 'system')),
  content          text not null,
  created_at       timestamptz not null default now(),
  media_id         uuid,  
  modality         text not null default 'text' check (modality in ('text', 'voice'))
);
alter table public.messages enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'messages' and policyname = 'messages: own rows only'
  ) then
    create policy "messages: own rows only"
      on public.messages for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create index if not exists messages_craving_event_id_created_at_idx
  on public.messages (craving_event_id, created_at asc);
create table if not exists public.media_library (
  id       uuid primary key default uuid_generate_v4(),
  type     text not null check (type in ('song', 'video', 'image', 'exercise')),
  title    text not null,
  url      text not null,  
  tags     text[] not null default '{}',
  framing  text not null check (framing in ('encouragement', 'consequences', 'distraction', 'education'))
);
alter table public.media_library enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'media_library' and policyname = 'media_library: authenticated read'
  ) then
    create policy "media_library: authenticated read"
      on public.media_library for select
      to authenticated using (true);
  end if;
end $$;
create table if not exists public.user_media_stats (
  user_id          uuid not null references public.users(id) on delete cascade,
  media_id         uuid not null references public.media_library(id) on delete cascade,
  shown_count      int not null default 0,
  engaged_seconds  int not null default 0,
  resisted_after   int not null default 0,
  submitted_after  int not null default 0,
  primary key (user_id, media_id)
);
alter table public.user_media_stats enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_media_stats' and policyname = 'user_media_stats: own rows only'
  ) then
    create policy "user_media_stats: own rows only"
      on public.user_media_stats for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create table if not exists public.user_framing_stats (
  user_id       uuid not null references public.users(id) on delete cascade,
  framing       text not null check (framing in ('encouragement', 'consequences', 'distraction', 'education')),
  shown_count   int not null default 0,
  resisted_after int not null default 0,
  primary key (user_id, framing)
);
alter table public.user_framing_stats enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_framing_stats' and policyname = 'user_framing_stats: own rows only'
  ) then
    create policy "user_framing_stats: own rows only"
      on public.user_framing_stats for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create table if not exists public.risk_windows (
  user_id     uuid not null references public.users(id) on delete cascade,
  day_of_week smallint not null check (day_of_week between 0 and 6),  
  hour        smallint not null check (hour between 0 and 23),
  weight      real not null default 1.0,
  primary key (user_id, day_of_week, hour)
);
alter table public.risk_windows enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'risk_windows' and policyname = 'risk_windows: own rows only'
  ) then
    create policy "risk_windows: own rows only"
      on public.risk_windows for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;


create table if not exists public.push_tokens (
  id         uuid primary key default uuid_generate_v4(),
  user_id    uuid not null references public.users(id) on delete cascade,
  token      text not null,
  platform   text not null check (platform in ('ios', 'android')),
  created_at timestamptz not null default now(),
  unique(user_id, token)
);
alter table public.push_tokens enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'push_tokens' and policyname = 'push_tokens: own rows only'
  ) then
    create policy "push_tokens: own rows only"
      on public.push_tokens for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create table if not exists public.notification_preferences (
  user_id           uuid primary key references public.users(id) on delete cascade,
  check_in_enabled  boolean not null default true,
  streak_enabled    boolean not null default true,
  re_engage_enabled boolean not null default true,
  check_in_time_1   time default '13:00',  
  check_in_time_2   time default '19:00',  
  quiet_start        time not null default '22:00',
  quiet_end          time not null default '08:00',
  timezone           text not null default 'America/New_York',
  updated_at         timestamptz not null default now()
);
alter table public.notification_preferences enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'notification_preferences' and policyname = 'notification_preferences: own row only'
  ) then
    create policy "notification_preferences: own row only"
      on public.notification_preferences for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create or replace function buddy_private.handle_new_user_preferences()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.notification_preferences (user_id)
  values (new.id)
  on conflict (user_id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_user_created_prefs on public.users;
create trigger on_user_created_prefs
  after insert on public.users
  for each row execute function buddy_private.handle_new_user_preferences();


create or replace function public.increment_framing_stat(
  p_user_id uuid,
  p_framing text,
  p_resisted boolean
) returns void language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  insert into public.user_framing_stats (user_id, framing, shown_count, resisted_after)
  values (p_user_id, p_framing, 1, case when p_resisted then 1 else 0 end)
  on conflict (user_id, framing) do update set
    shown_count = user_framing_stats.shown_count + 1,
    resisted_after = user_framing_stats.resisted_after + case when p_resisted then 1 else 0 end;
end;
$$;


create table if not exists public.session_reports (
  id                uuid primary key default uuid_generate_v4(),
  craving_event_id  uuid not null references public.craving_events(id) on delete cascade,
  user_id           uuid not null references public.users(id) on delete cascade,
  created_at        timestamptz not null default now(),
  trigger_type      text,                    
  trigger_intensity smallint,                
  outcome           text,                    
  emotional_arc     jsonb not null default '{}',  
  what_helped       text[],                  
  what_didnt_help   text[],                  
  preferences       jsonb not null default '{}',  
  next_session_hint text,                    
  summary           text not null            
);
alter table public.session_reports enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'session_reports' and policyname = 'session_reports: own rows only'
  ) then
    create policy "session_reports: own rows only"
      on public.session_reports for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create index if not exists session_reports_user_id_created_at_idx
  on public.session_reports (user_id, created_at desc);
create unique index if not exists session_reports_craving_event_id_idx
  on public.session_reports (craving_event_id);


create table if not exists public.journey_phases (
  id            uuid primary key default uuid_generate_v4(),
  user_id       uuid not null references public.users(id) on delete cascade,
  phase_type    text not null check (phase_type in (
    'active_resistance',  
    'relapse',            
    'tapering',           
    'dormant',            
    'stable'              
  )),
  started_at    timestamptz not null,
  ended_at      timestamptz,  
  event_count   int not null default 0,
  resist_count  int not null default 0,
  submit_count  int not null default 0,
  avg_intensity real,
  notes         text  
);
alter table public.journey_phases enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'journey_phases' and policyname = 'journey_phases: own rows only'
  ) then
    create policy "journey_phases: own rows only"
      on public.journey_phases for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create index if not exists journey_phases_user_id_started_at_idx
  on public.journey_phases (user_id, started_at desc);
create table if not exists public.user_context_profiles (
  user_id         uuid primary key references public.users(id) on delete cascade,
  updated_at      timestamptz not null default now(),
  profile_text    text not null default 'New user — no history yet.',
  journey_position text,               
  current_phase_id uuid references public.journey_phases(id),
  risk_fingerprint jsonb default '{}', 
  what_works       jsonb default '{}', 
  trajectory       text,               
  baseline         jsonb default '{}', 
  batch_version    int not null default 0,
  events_processed int not null default 0
);
alter table public.user_context_profiles enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_context_profiles' and policyname = 'user_context_profiles: own row only'
  ) then
    create policy "user_context_profiles: own row only"
      on public.user_context_profiles for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create table if not exists public.biometric_anomalies (
  id            uuid primary key default uuid_generate_v4(),
  user_id       uuid not null references public.users(id) on delete cascade,
  signal_type   text not null,    
  anomaly_level text not null,    
  value         real,
  baseline      real,
  timestamp     timestamptz not null,
  engagement_result text          
);
alter table public.biometric_anomalies enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'biometric_anomalies' and policyname = 'biometric_anomalies: own rows only'
  ) then
    create policy "biometric_anomalies: own rows only"
      on public.biometric_anomalies for all
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end $$;
create index if not exists biometric_anomalies_user_id_timestamp_idx
  on public.biometric_anomalies (user_id, timestamp desc);


create table if not exists bb_events (
  id           uuid default gen_random_uuid() primary key,
  user_id      text not null,
  event_type   text not null,
  occurred_at  timestamptz not null default now(),
  metadata     jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists idx_bb_events_user_date on bb_events(user_id, occurred_at desc);
create index if not exists idx_bb_events_user_type on bb_events(user_id, event_type, occurred_at desc);
alter table bb_events enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'bb_events' and policyname = 'bb_events: own rows only'
  ) then
    create policy "bb_events: own rows only"
      on bb_events for all
      using ((select auth.uid())::text = user_id)
      with check ((select auth.uid())::text = user_id);
  end if;
end $$;


drop policy if exists "push_tokens: own rows only" on public.push_tokens;
alter table public.push_tokens drop constraint if exists push_tokens_user_id_fkey;
alter table public.push_tokens alter column user_id type text using user_id::text;
create policy "push_tokens: own rows only"
  on public.push_tokens for all
  using ((select auth.uid())::text = user_id)
  with check ((select auth.uid())::text = user_id);


CREATE TABLE IF NOT EXISTS user_memories (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id text NOT NULL,
  content text NOT NULL,
  type text NOT NULL,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_memories_search_idx ON user_memories USING gin(search_vector);
CREATE INDEX IF NOT EXISTS user_memories_user_idx ON user_memories(user_id);
CREATE OR REPLACE FUNCTION match_user_memories(
  match_user_id text,
  query_text text,
  match_count int DEFAULT 10
)
RETURNS TABLE (
  id uuid,
  content text,
  type text,
  similarity float,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    um.id,
    um.content,
    um.type,
    ts_rank(um.search_vector, plainto_tsquery('english', query_text))::float AS similarity,
    um.created_at
  FROM user_memories um
  WHERE um.user_id = match_user_id
    AND um.search_vector @@ plainto_tsquery('english', query_text)
  ORDER BY similarity DESC, um.created_at DESC
  LIMIT match_count;
END;
$$;


create table if not exists content_videos (
  id uuid default gen_random_uuid() primary key,
  r2_url text not null,              
  r2_key text not null unique,       
  theme text not null,               
  tags text[] default '{}',          
  prompt text not null,              
  duration_seconds int,              
  video_api text not null,           
  generation_id text,                
  status text not null default 'active',  
  created_at timestamptz default now()
);
create index if not exists content_videos_theme_idx on content_videos (theme);
create index if not exists content_videos_status_idx on content_videos (status);


alter table content_videos
  add column if not exists r2_thumbnail_url text;


create table if not exists user_profiles (
  user_id text primary key,
  profile jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
create table if not exists user_aliases (
  alias_id text primary key,
  canonical_id text not null
);


create extension if not exists vector with schema extensions;
alter table user_memories add column if not exists embedding vector(384);
drop function if exists match_user_memories(text, text, int);
create or replace function match_user_memories(
  match_user_id text,
  query_embedding vector(384),
  match_count int default 10
)
returns table (
  id uuid,
  content text,
  type text,
  similarity float,
  created_at timestamptz
)
language plpgsql
as $$
begin
  return query
  select
    um.id,
    um.content,
    um.type,
    (1 - (um.embedding <=> query_embedding))::float as similarity,
    um.created_at
  from user_memories um
  where um.user_id = match_user_id
    and um.embedding is not null
  order by um.embedding <=> query_embedding
  limit match_count;
end;
$$;


alter table user_memories add column if not exists promoted boolean not null default false;
alter table user_memories add column if not exists promoted_at timestamptz;
create index if not exists user_memories_promoted_idx
  on user_memories (user_id, promoted_at desc)
  where promoted;
comment on column user_memories.promoted is
  'Injected into every turn rather than retrieved by similarity. Set by the nightly promotion job; see server/promotionJob.js for the scoring and thresholds.';


alter table user_memories add column if not exists recall_count int not null default 0;
alter table user_memories add column if not exists total_score real not null default 0;
alter table user_memories add column if not exists concept_tags text[] not null default '{}';
alter table user_memories add column if not exists last_recalled_at timestamptz;
alter table user_memories add column if not exists recall_keys text[] not null default '{}';
comment on column user_memories.recall_keys is
  'YYYY-MM-DD:<query-hash> per counted recall, oldest first, capped at 128. Days measure spacing, hashes measure context diversity, the pair deduplicates.';
create index if not exists user_memories_recall_idx
  on user_memories (user_id, recall_count desc)
  where recall_count > 0;
create or replace function record_memory_recalls(
  memory_ids uuid[],
  similarities real[],
  recall_key text
)
returns integer
language plpgsql
as $$
declare
  updated integer;
begin
  with scored as (
    select id, ord, similarities[ord] as sim
    from unnest(memory_ids) with ordinality as t(id, ord)
  )
  update user_memories um
  set recall_count     = um.recall_count + 1,
      total_score      = um.total_score + coalesce(scored.sim, 0),
      recall_keys      = (um.recall_keys || recall_key)[
                           greatest(1, cardinality(um.recall_keys) + 2 - 128) :
                         ],
      last_recalled_at = now()
  from scored
  where um.id = scored.id
    and not (recall_key = any(um.recall_keys));
  get diagnostics updated = row_count;
  return updated;
end;
$$;


create table if not exists user_commitments (
  id uuid default gen_random_uuid() primary key,
  user_id text not null,
  kind text not null check (kind in ('event_check_in', 'deadline_check', 'open_loop', 'care_check_in')),
  summary text not null,
  dedupe_key text not null,
  confidence real not null,
  due_after timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'dismissed', 'expired')),
  source_session text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz
);
create index if not exists user_commitments_due_idx
  on user_commitments (user_id, due_after)
  where status = 'pending';
create unique index if not exists user_commitments_open_key_idx
  on user_commitments (user_id, dedupe_key)
  where status = 'pending';
alter table user_commitments enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'user_commitments' and policyname = 'own_commitments'
  ) then
    create policy own_commitments on user_commitments
      using ((select auth.uid())::text = user_id)
      with check ((select auth.uid())::text = user_id);
  end if;
end $$;
comment on table user_commitments is
  'Inferred forward-looking follow-ups, delivered via runNudgeSweep. Off unless COMMITMENTS_ENABLED=true. Logic in server/commitments.js.';


create table if not exists dev_build_requests (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  source        text not null check (source in ('transcript', 'directive')),
  user_id       text,
  session_id    text,
  title         text not null,
  target        text not null check (target in ('backend', 'agent', 'ui', 'prompt')),
  description   text,
  spec          jsonb not null default '{}'::jsonb,
  confidence    real,
  status        text not null default 'pending'
                check (status in ('pending','building','in_review','merging',
                                  'deploying','deployed','failed','needs_attention')),
  branch        text,
  github_run_id text,
  pr_number     integer,
  pr_url        text,
  checks_status text,
  deploy_status text,
  error         text,
  dedupe_key    text,               
  history       jsonb not null default '[]'::jsonb   
);
create index if not exists dev_build_requests_status_idx  on dev_build_requests (status);
create index if not exists dev_build_requests_created_idx on dev_build_requests (created_at desc);
create index if not exists dev_build_requests_dedupe_idx  on dev_build_requests (dedupe_key);
alter table dev_build_requests enable row level security;


create table if not exists user_facts (
  id            uuid primary key default gen_random_uuid(),
  user_id       text not null,
  category      text not null check (category in
                  ('identity','quit','trigger','window','routine','coping',
                   'motivation','person','preference','watch')),
  key           text not null,
  value         text not null,
  detail        jsonb,
  status        text not null default 'proposed'
                  check (status in ('active','superseded','retired','proposed','rejected')),
  confidence    text not null default 'tentative'
                  check (confidence in ('confirmed','observed','tentative')),
  source        text not null
                  check (source in ('user_edited','user_stated','agent_tool',
                                    'extraction','consolidation','backfill')),
  evidence      jsonb not null default '[]'::jsonb,
  conflict_with uuid,
  superseded_by uuid references user_facts(id),
  review_after  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index if not exists user_facts_active_key
  on user_facts (user_id, key) where status = 'active';
create index if not exists user_facts_user_active
  on user_facts (user_id) where status = 'active';
create index if not exists user_facts_user_status
  on user_facts (user_id, status);
alter table user_facts enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'user_facts' and policyname = 'own_facts'
  ) then
    create policy own_facts on user_facts
      using ((select auth.uid())::text = user_id)
      with check ((select auth.uid())::text = user_id);
  end if;
end $$;
comment on table user_facts is
  'Canonical per-user facts: one active row per key, superseded in place, injected into every prompt, user-visible/editable. Write discipline in server/factGate.js; rendering in server/memoryDoc.js. Design: docs/11-MEMORY-ARCHITECTURE.md.';
alter table user_memories add column if not exists superseded boolean not null default false;
alter table user_memories add column if not exists superseding_fact uuid;
comment on column user_memories.superseded is
  'Tombstone: this episode is contradicted by a newer canonical fact (superseding_fact) or was covered by a user forget request. Excluded from retrieval; the row is kept for provenance.';
create or replace function match_user_memories(
  match_user_id text,
  query_embedding vector(384),
  match_count int default 10
)
returns table (
  id uuid,
  content text,
  type text,
  similarity float,
  created_at timestamptz
)
language plpgsql
as $$
begin
  return query
  select
    um.id,
    um.content,
    um.type,
    (1 - (um.embedding <=> query_embedding))::float as similarity,
    um.created_at
  from user_memories um
  where um.user_id = match_user_id
    and um.embedding is not null
    and not um.superseded
  order by um.embedding <=> query_embedding
  limit match_count;
end;
$$;


create table if not exists client_events (
  id          uuid        primary key default gen_random_uuid(),
  user_id     text        not null,
  session_id  text        not null,
  event_type  text        not null,
  payload     jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists client_events_user_type
  on client_events (user_id, event_type);
create index if not exists client_events_created
  on client_events (created_at desc);
alter table client_events enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'client_events' and policyname = 'own_client_events'
  ) then
    create policy own_client_events on client_events
      using ((select auth.uid())::text = user_id)
      with check ((select auth.uid())::text = user_id);
  end if;
end $$;
comment on table client_events is
  'Device-reported diagnostic events (voice failures, etc.). Inserted by the server on behalf of the authenticated user; never contains conversation content. Design: server/index.js POST /events/voice-failure.';


create table if not exists voice_failure_logs (
  id          uuid        primary key default gen_random_uuid(),
  session_id  text        not null,
  user_id     text        not null,
  occurred_at timestamptz not null,
  reason      text,
  created_at  timestamptz not null default now()
);
create index if not exists voice_failure_logs_user
  on voice_failure_logs (user_id);
create index if not exists voice_failure_logs_created
  on voice_failure_logs (created_at desc);


alter table dev_build_requests
  add column if not exists archived boolean not null default false;
create index if not exists dev_build_requests_archived_idx on dev_build_requests (archived);


create table if not exists activities (
  id            uuid        primary key default gen_random_uuid(),
  user_id       text        not null,
  activity_name text        not null,
  start_time    timestamptz not null,
  end_time      timestamptz,
  location      text,
  created_at    timestamptz not null default now()
);
create index if not exists activities_user_start
  on activities (user_id, start_time desc);
alter table activities enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'activities' and policyname = 'own_activities'
  ) then
    create policy own_activities on activities
      using  ((select auth.uid())::text = user_id)
      with check ((select auth.uid())::text = user_id);
  end if;
end $$;
comment on table activities is
  'User activity/routine log: named events with start/end times, stored alongside bb_events (cigarette). Written by POST /logs/activity; read by GET /logs.';


create table if not exists submissions (
  id          uuid        primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  source      text        not null check (source in ('voice','text','dev_mode','refine','exception_reply')),
  raw_text    text        not null,
  session_id  text
);
create index if not exists submissions_created
  on submissions (created_at desc);
alter table submissions enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'submissions' and policyname = 'submissions_service_only'
  ) then
    create policy submissions_service_only on submissions
      using (false)
      with check (false);
  end if;
end $$;
comment on table submissions is
  'Raw user input captured by the pipeline. Server-owned (service-role writes); no direct client access. Design: server/migrations/018_pipeline_management.sql.';
create table if not exists work_items (
  id                   uuid        primary key default gen_random_uuid(),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  title                text        not null,
  interpretation       text,
  subsystem            text        not null default 'other'
                       check (subsystem in ('voice','calendar','logging','dashboard','pipeline','other')),
  stage                text        not null default 'received'
                       check (stage in ('received','understood','planned','building','verifying',
                                        'canary','live','rolled_back','archived')),
  parent_work_item_id  uuid        references work_items (id),
  exception            jsonb
);
create index if not exists work_items_stage
  on work_items (stage);
create index if not exists work_items_created
  on work_items (created_at desc);
alter table work_items enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'work_items' and policyname = 'work_items_service_only'
  ) then
    create policy work_items_service_only on work_items
      using (false)
      with check (false);
  end if;
end $$;
comment on table work_items is
  'Normalised unit of work derived from one or more submissions. Tracks the item through the full pipeline lifecycle. Design: server/migrations/018_pipeline_management.sql.';
create table if not exists work_item_submissions (
  work_item_id  uuid  not null references work_items  (id),
  submission_id uuid  not null references submissions  (id),
  role          text  not null check (role in ('origin','evidence','refinement')),
  primary key (work_item_id, submission_id)
);
create index if not exists wis_submission
  on work_item_submissions (submission_id);
alter table work_item_submissions enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'work_item_submissions' and policyname = 'wis_service_only'
  ) then
    create policy wis_service_only on work_item_submissions
      using (false)
      with check (false);
  end if;
end $$;
comment on table work_item_submissions is
  'Join table attaching submissions to work items. Multiple reports of the same symptom can reference one work item with role=evidence.';
create table if not exists releases (
  id         uuid    primary key default gen_random_uuid(),
  version    integer not null unique,
  created_at timestamptz not null default now(),
  status     text    not null default 'assembling'
             check (status in ('assembling','canary','live','partially_rolled_back')),
  notes      text
);
create index if not exists releases_version
  on releases (version desc);
alter table releases enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'releases' and policyname = 'releases_service_only'
  ) then
    create policy releases_service_only on releases
      using (false)
      with check (false);
  end if;
end $$;
comment on table releases is
  'Versioned batch container grouping one or more changes into a deployable release.';
create table if not exists changes (
  id            uuid    primary key default gen_random_uuid(),
  work_item_id  uuid    not null references work_items (id),
  created_at    timestamptz not null default now(),
  branch        text,
  pr_number     integer,
  flag_key      text,
  status        text    not null default 'building'
                check (status in ('building','pr_open','merged','flag_off','canary',
                                  'flag_on','rolled_back','superseded')),
  release_id    uuid    references releases (id)
);
create index if not exists changes_work_item
  on changes (work_item_id);
create index if not exists changes_release
  on changes (release_id);
create index if not exists changes_status
  on changes (status);
alter table changes enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'changes' and policyname = 'changes_service_only'
  ) then
    create policy changes_service_only on changes
      using (false)
      with check (false);
  end if;
end $$;
comment on table changes is
  'Concrete implementation unit for a work item: branch, PR, feature flag, and deployment status.';
create table if not exists pipeline_events (
  id            uuid    primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  kind          text    not null
                check (kind in ('submitted','understood','planned','build_started','pr_opened',
                                'merged','canary_started','went_live','rolled_back','refined',
                                'exception_raised','exception_resolved')),
  work_item_id  uuid    not null references work_items (id),
  change_id     uuid    references changes (id),
  release_id    uuid    references releases (id),
  detail        jsonb   not null default '{}'::jsonb
);
create index if not exists pipeline_events_work_item
  on pipeline_events (work_item_id, created_at desc);
create index if not exists pipeline_events_created
  on pipeline_events (created_at desc);
alter table pipeline_events enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'pipeline_events' and policyname = 'pipeline_events_service_only'
  ) then
    create policy pipeline_events_service_only on pipeline_events
      using (false)
      with check (false);
  end if;
end $$;
comment on table pipeline_events is
  'Append-only event feed powering the pipeline card timeline. Inserted by POST /api/pipeline/events (server-internal). Design: server/migrations/018_pipeline_management.sql.';


alter table dev_build_requests
  add column if not exists change_summary text;


alter table dev_build_requests
  add column if not exists attempts integer not null default 0;
alter table dev_build_requests
  add column if not exists next_retry_at timestamptz;
alter table dev_build_requests
  add column if not exists failure_class text;
alter table dev_build_requests
  add column if not exists failure_signature text;
create index if not exists dev_build_requests_retry_idx
  on dev_build_requests (status, next_retry_at);
create index if not exists dev_build_requests_failure_sig_idx
  on dev_build_requests (failure_signature, created_at desc);
create table if not exists pipeline_alerts (
  id           uuid        primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  kind         text        not null,
  signature    text        not null,
  detail       jsonb       not null default '{}'::jsonb,
  resolved_at  timestamptz
);
create unique index if not exists pipeline_alerts_open_signature_key
  on pipeline_alerts (signature)
  where resolved_at is null;
create index if not exists pipeline_alerts_created_idx
  on pipeline_alerts (created_at desc);
alter table pipeline_alerts enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where tablename = 'pipeline_alerts'
      and policyname = 'pipeline_alerts_service_only'
  ) then
    create policy pipeline_alerts_service_only on pipeline_alerts
      using (false)
      with check (false);
  end if;
end $$;
comment on table pipeline_alerts is
  'Circuit-breaker alerts: one open row per failure signature. Raised by devPipeline.js runDevBuildWorker when consecutive requests fail the same way; resolved_at set when the signature next succeeds.';


do $$
begin
  null;
end $$;


alter table releases add column if not exists run_id       text;
alter table releases add column if not exists run_number   integer;
alter table releases add column if not exists commit_sha   text;
alter table releases add column if not exists changelog    text;
alter table releases add column if not exists started_at   timestamptz;
alter table releases add column if not exists completed_at timestamptz;
alter table releases add column if not exists platform     text not null default 'ios';
alter table releases add column if not exists expedite_request_id uuid;
create unique index if not exists releases_run_id_key on releases (run_id) where run_id is not null;
create index if not exists releases_status_idx on releases (status);
alter table releases drop constraint if exists releases_status_check;
alter table releases add constraint releases_status_check
  check (status in ('assembling','building','canary','live','failed','partially_rolled_back'));
comment on column releases.run_id is
  'GitHub Actions run id of the mobile-release.yml build. Natural key — every writer upserts on it, so a lost or duplicated callback cannot fork the row.';
alter table changes add column if not exists dev_request_id uuid references dev_build_requests (id);
alter table changes add column if not exists title          text;
alter table changes add column if not exists pr_url         text;
alter table changes add column if not exists merged_at      timestamptz;
alter table changes add column if not exists updated_at     timestamptz not null default now();
create unique index if not exists changes_dev_request_key on changes (dev_request_id) where dev_request_id is not null;
create unique index if not exists changes_pr_number_key   on changes (pr_number)      where pr_number is not null;
alter table changes alter column work_item_id drop not null;
alter table changes drop constraint if exists changes_status_check;
alter table changes add constraint changes_status_check
  check (status in ('building','pr_open','in_review','merged','deployed','failed',
                    'needs_attention','flag_off','canary','flag_on','rolled_back','superseded'));
comment on column changes.dev_request_id is
  'The dev_build_requests row this change implements. Written by the reconciler (server/devReconcile.js); this is the join that was missing while `changes` sat empty.';
alter table dev_build_requests add column if not exists work_item_id uuid references work_items (id);
alter table dev_build_requests add column if not exists release_id   uuid references releases (id);
alter table dev_build_requests add column if not exists expedite boolean not null default false;
alter table dev_build_requests add column if not exists reconciled_at timestamptz;
create index if not exists dev_build_requests_release_idx    on dev_build_requests (release_id);
create index if not exists dev_build_requests_work_item_idx  on dev_build_requests (work_item_id);
create index if not exists dev_build_requests_pr_number_idx  on dev_build_requests (pr_number);
create index if not exists dev_build_requests_reconciled_idx on dev_build_requests (reconciled_at);

alter table dev_build_requests drop constraint if exists dev_build_requests_status_check;
alter table dev_build_requests add constraint dev_build_requests_status_check
  check (status in ('pending','building','in_review','merging','deploying',
                    'deployed','failed','needs_attention','duplicate','superseded'));


alter table dev_build_requests drop constraint if exists dev_build_requests_source_check;
alter table dev_build_requests add constraint dev_build_requests_source_check
  check (source in ('transcript','directive','github','design-loop'));

comment on column dev_build_requests.expedite is
  'Bypass the mobile build train: dispatch mobile-release.yml under a unique concurrency group so this one change builds immediately and alone.';
alter table pipeline_events drop constraint if exists pipeline_events_kind_check;
alter table pipeline_events add constraint pipeline_events_kind_check
  check (kind in ('submitted','understood','planned','build_started','pr_opened',
                  'merged','canary_started','went_live','rolled_back','refined',
                  'exception_raised','exception_resolved',
                  'released','deployed','superseded','reconciled'));


alter table dev_build_requests
  add column if not exists entered_at timestamptz;
alter table dev_build_requests
  add column if not exists timed_out_at timestamptz;
update dev_build_requests
   set entered_at = coalesce(updated_at, created_at)
 where entered_at is null;
alter table dev_build_requests
  alter column entered_at set default now();
create index if not exists dev_build_requests_stage_clock_idx
  on dev_build_requests (status, entered_at);
comment on column dev_build_requests.entered_at is
  'When the row took its current status. Read by the stage-timeout sweep in server/devPipeline.js; reset by every status change (setStatus, applyPatch), never by an unrelated write.';
comment on column dev_build_requests.timed_out_at is
  'Set when a stage timeout retired this row to needs_attention and released its concurrency slot. While set, the reconciler may update the row''s PR/branch/checks and may move it to a TERMINAL state, but may not put it back in flight.';


create table if not exists public.product_feedback (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_key text not null check (length(client_key) between 1 and 100),
  module_id text not null,
  note text not null check (length(trim(note)) between 1 and 1600),
  state text not null default 'new' check (state in ('new','exploring','planned','parked')),
  request_id uuid references public.dev_build_requests(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(owner_id, client_key)
);
alter table public.product_feedback enable row level security;
revoke all on public.product_feedback from anon, authenticated;
grant select, insert, update on public.product_feedback to service_role;
create index if not exists product_feedback_state_time
  on public.product_feedback (state, created_at desc);

CREATE TABLE IF NOT EXISTS resistance_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  duration_minutes NUMERIC GENERATED ALWAYS AS (EXTRACT(EPOCH FROM (ended_at - started_at))/60) STORED,
  urge_occurred BOOLEAN NOT NULL DEFAULT FALSE,
  session_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_resistance_blocks_user_date ON resistance_blocks(user_id, session_date);

CREATE TYPE rot_milestone_type AS ENUM ('3min_streak','3hr_block','3day_block','3week_block','3month_block','3year_block');
CREATE TABLE IF NOT EXISTS rule_of_three_milestones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  milestone_type rot_milestone_type NOT NULL,
  achieved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  blocks_count INTEGER NOT NULL DEFAULT 0,
  personal_best BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rot_milestones_user ON rule_of_three_milestones(user_id, milestone_type);

alter table public.users enable row level security;
alter table public.craving_events enable row level security;
alter table public.messages enable row level security;
alter table public.media_library enable row level security;
alter table public.user_media_stats enable row level security;
alter table public.user_framing_stats enable row level security;
alter table public.risk_windows enable row level security;
alter table public.push_tokens enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.session_reports enable row level security;
alter table public.journey_phases enable row level security;
alter table public.user_context_profiles enable row level security;
alter table public.biometric_anomalies enable row level security;
alter table public.bb_events enable row level security;
alter table public.user_memories enable row level security;
alter table public.content_videos enable row level security;
alter table public.user_profiles enable row level security;
alter table public.user_aliases enable row level security;
alter table public.user_commitments enable row level security;
alter table public.dev_build_requests enable row level security;
alter table public.user_facts enable row level security;
alter table public.client_events enable row level security;
alter table public.voice_failure_logs enable row level security;
alter table public.activities enable row level security;
alter table public.submissions enable row level security;
alter table public.work_items enable row level security;
alter table public.work_item_submissions enable row level security;
alter table public.releases enable row level security;
alter table public.changes enable row level security;
alter table public.pipeline_events enable row level security;
alter table public.pipeline_alerts enable row level security;
alter table public.product_feedback enable row level security;
alter table public.resistance_blocks enable row level security;
alter table public.rule_of_three_milestones enable row level security;
revoke all privileges on table
  public.users,
  public.craving_events,
  public.messages,
  public.media_library,
  public.user_media_stats,
  public.user_framing_stats,
  public.risk_windows,
  public.push_tokens,
  public.notification_preferences,
  public.session_reports,
  public.journey_phases,
  public.user_context_profiles,
  public.biometric_anomalies,
  public.bb_events,
  public.user_memories,
  public.content_videos,
  public.user_profiles,
  public.user_aliases,
  public.user_commitments,
  public.dev_build_requests,
  public.user_facts,
  public.client_events,
  public.voice_failure_logs,
  public.activities,
  public.submissions,
  public.work_items,
  public.work_item_submissions,
  public.releases,
  public.changes,
  public.pipeline_events,
  public.pipeline_alerts,
  public.product_feedback,
  public.resistance_blocks,
  public.rule_of_three_milestones
from public, anon, authenticated, service_role;
grant select,insert,update,delete on table
  public.users,
  public.craving_events,
  public.messages,
  public.media_library,
  public.user_media_stats,
  public.user_framing_stats,
  public.risk_windows,
  public.push_tokens,
  public.notification_preferences,
  public.session_reports,
  public.journey_phases,
  public.user_context_profiles,
  public.biometric_anomalies,
  public.bb_events,
  public.user_memories,
  public.content_videos,
  public.user_profiles,
  public.user_aliases,
  public.user_commitments,
  public.dev_build_requests,
  public.user_facts,
  public.client_events,
  public.voice_failure_logs,
  public.activities,
  public.submissions,
  public.work_items,
  public.work_item_submissions,
  public.releases,
  public.changes,
  public.pipeline_events,
  public.pipeline_alerts,
  public.resistance_blocks,
  public.rule_of_three_milestones
to service_role;
grant select, insert, update on public.product_feedback to service_role;
alter function public.match_user_memories(text,extensions.vector,integer) set search_path=pg_catalog,public,extensions;
alter function public.record_memory_recalls(uuid[],real[],text) set search_path=pg_catalog,public;
revoke all on function buddy_private.handle_new_user(), buddy_private.handle_new_user_preferences() from public,anon,authenticated,service_role;
revoke all on function public.match_user_memories(text,extensions.vector,integer),public.record_memory_recalls(uuid[],real[],text),public.increment_framing_stat(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.match_user_memories(text,extensions.vector,integer),public.record_memory_recalls(uuid[],real[],text),public.increment_framing_stat(uuid,text,boolean) to service_role;
notify pgrst, 'reload schema';

do $fix$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $fix$;
create index if not exists messages_owner_idx on public.messages(user_id);
create index if not exists pipeline_events_change_idx on public.pipeline_events(change_id);
create index if not exists pipeline_events_release_idx on public.pipeline_events(release_id);
create index if not exists product_feedback_request_idx on public.product_feedback(request_id);
create index if not exists context_profiles_phase_idx on public.user_context_profiles(current_phase_id);
create index if not exists facts_superseded_idx on public.user_facts(superseded_by);
create index if not exists media_stats_media_idx on public.user_media_stats(media_id);
create index if not exists work_items_parent_idx on public.work_items(parent_work_item_id);
revoke insert, update, delete on public.user_aliases from service_role;
commit;
