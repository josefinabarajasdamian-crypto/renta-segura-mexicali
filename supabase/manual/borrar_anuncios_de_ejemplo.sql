-- Borra SOLO los anuncios y solicitudes de ejemplo que sembraba schema.sql.
-- Es permanente. Primero ejecuta los SELECT y confirma que son los de ejemplo.
select id, title, whatsapp, status, created_at from public.properties
where user_id is null and source is null
  and (title, whatsapp) in (
    ('Departamento 2 Recámaras a 5 min de UABC Central', '526861234567'),
    ('Casa 3 Recámaras con cochera en Prohogar', '526862345678'),
    ('Studio amueblado ideal para 1 persona en Palaco', '526863456789'));

select id, name, message, created_at from public.demands
where user_id is null and source is null
  and (message like 'Busco departamento de 4,000 a 6,000 por la Zona Industrial. Somos pareja%'
    or message like 'Estudiante de UABC busca cuarto o studio cerca del campus por menos de $3,500.%'
    or message like 'Necesitamos casa de 3 recámaras con patio en Prohogar o Nueva. Presupuesto hasta $9,000%');

-- Después, quita los comentarios y ejecuta:
-- begin;
-- delete from public.properties
-- where user_id is null and source is null
--   and (title, whatsapp) in (
--     ('Departamento 2 Recámaras a 5 min de UABC Central', '526861234567'),
--     ('Casa 3 Recámaras con cochera en Prohogar', '526862345678'),
--     ('Studio amueblado ideal para 1 persona en Palaco', '526863456789'));
-- delete from public.demands
-- where user_id is null and source is null
--   and (message like 'Busco departamento de 4,000 a 6,000 por la Zona Industrial. Somos pareja%'
--     or message like 'Estudiante de UABC busca cuarto o studio cerca del campus por menos de $3,500.%'
--     or message like 'Necesitamos casa de 3 recámaras con patio en Prohogar o Nueva. Presupuesto hasta $9,000%');
-- commit;
