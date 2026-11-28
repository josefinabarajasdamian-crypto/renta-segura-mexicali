-- Stub mínimo del entorno Supabase para probar la migración en Postgres local.
create extension if not exists pgcrypto;
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
end $$;
create schema if not exists auth;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create or replace function public.admin_emails() returns text[] language sql stable as $$ select array['admin@example.com'] $$;
create table if not exists public.import_requests (id uuid primary key default gen_random_uuid(), from_date date, to_date date, created_at timestamptz not null default now());
