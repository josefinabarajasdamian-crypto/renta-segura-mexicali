-- Permisos mínimos sobre los perfiles. Ya aplicada en producción el 27/12/2026.
-- is_verified y role solo se cambian desde Supabase. Idempotente.
revoke all on public.profiles_public from public, anon, authenticated;
grant select on public.profiles_public to anon, authenticated;
revoke all on public.profiles from public, anon, authenticated;
grant select on public.profiles to authenticated;
grant update (full_name, phone) on public.profiles to authenticated;
