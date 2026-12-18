-- Mater League power rankings: close (and reveal) at the next gameweek's deadline, just before the first
-- kick-off, instead of a day earlier. Paste into the Supabase SQL editor and run once.
create or replace function public.pr_round_state(p_week int)
returns jsonb
language plpgsql security definer stable
set search_path = public, extensions
as $$
declare
  voters    int := (select count(*) from public.pr_voters);
  ballots   int := (select count(*) from public.pr_ballots where week = p_week);
  next_dl   timestamptz := (select deadline from public.pr_schedule where week = p_week + 1);
  this_dl   timestamptz := (select deadline from public.pr_schedule where week = p_week);
  reveal_at timestamptz := coalesce(next_dl, this_dl + interval '8 days');
  revealed  boolean;
begin
  revealed := ballots >= voters or (reveal_at is not null and now() >= reveal_at and ballots >= 1);
  return jsonb_build_object(
    'ballots', ballots, 'voters', voters,
    'reveal_at', reveal_at, 'next_deadline', next_dl,
    'revealed', revealed,
    'closed', revealed or (reveal_at is not null and now() >= reveal_at)
  );
end $$;
revoke execute on function public.pr_round_state(int) from public, anon, authenticated;
