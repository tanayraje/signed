-- Logbook stamps get their own table. 20261118000300 tried to create `stamps`, but that name already
-- belongs to cut postage stamps, so the logbook table was never made and its notifications stayed off.
create table if not exists public.log_stamps (
  user_id uuid not null references public.profiles(id) on delete cascade,
  achievement text not null,
  earned_at timestamptz not null default now(),
  seen_at timestamptz,
  notified boolean not null default false,
  primary key (user_id, achievement)
);
alter table public.log_stamps enable row level security;
drop policy if exists "see your stamps and friends'" on public.log_stamps;
create policy "see your stamps and friends'" on public.log_stamps for select to authenticated
  using (user_id = auth.uid() or are_friends(auth.uid(), user_id));

create or replace function public.stamps_seen(ids text[]) returns void
language sql security definer set search_path = public as $$
  update log_stamps set seen_at = now() where user_id = auth.uid() and achievement = any(ids) and seen_at is null;
$$;
revoke all on function public.stamps_seen(text[]) from public, anon;
grant execute on function public.stamps_seen(text[]) to authenticated;

-- Stamps people already earned are filed quietly once (no pile of notifications), tracked separately
-- from patina and rank, which have been running all along.
alter table public.stamp_state add column if not exists log_ready boolean not null default false;
