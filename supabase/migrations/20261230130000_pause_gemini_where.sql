-- Supabase rechaza por la API un UPDATE sin WHERE (extensión safeupdate), también
-- dentro de una función: sin esto, la pausa por saturación fallaba.
create or replace function public.pause_gemini(p_seconds integer default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_seconds integer;
begin
  update public.gemini_state s set streak = s.streak + 1,
    paused_until = greatest(coalesce(s.paused_until, '-infinity'), now() + make_interval(secs => case when p_seconds is null then least(120 * power(2, least(s.streak, 5)), 3600)::integer else least(greatest(p_seconds, 1), 90000) end))
  where s.id
  returning ceil(extract(epoch from s.paused_until - now()))::integer into v_seconds;
  insert into public.gemini_usage as u (day, saturated) values ((now() at time zone 'America/Los_Angeles')::date, 1)
  on conflict (day) do update set saturated = u.saturated + 1;
  return v_seconds;
end $$;
