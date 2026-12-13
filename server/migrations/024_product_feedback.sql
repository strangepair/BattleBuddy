-- Feedback is a review inbox, independent of the automated build queue.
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
