-- Periodo de prueba del planificador: queda registrado cuándo empieza y cuál es su último
-- día, y al terminar la extracción se pausa sola. Sin fechas, no cambia nada.
--
-- Requiere 20261231120000. Idempotente. No enciende el planificador.
alter table public.apify_extraction_config add column if not exists pilot_from date;
alter table public.apify_extraction_config add column if not exists pilot_until date;
alter table public.apify_extraction_config add column if not exists pilot_ended_at timestamptz;
comment on column public.apify_extraction_config.pilot_until is 'Último día con extracción (hora local). Al terminar se pausa y se anota pilot_ended_at; reanudar después es decisión del operador';

create or replace function public.end_extraction_pilot() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.apify_extraction_config c set planner_enabled = false, pilot_ended_at = now(), updated_by = 'fin del piloto'
  where c.pilot_ended_at is null and c.pilot_until < (now() at time zone c.timezone)::date;
  return found;
end $$;
revoke all on function public.end_extraction_pilot() from public, anon, authenticated, service_role;

-- Dos minutos antes de cada llamada del planificador.
do $$ begin
  if to_regclass('cron.job') is not null then
    perform cron.schedule('renta-segura-fin-piloto', '5 * * * *', 'select public.end_extraction_pilot()');
  end if;
end $$;
