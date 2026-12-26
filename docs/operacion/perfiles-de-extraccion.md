# Perfiles de extracción (preparados, NO activados)

> **Actualización:** el perfil A (cada 60 minutos) llegó a activarse; el estado real del Schedule se ve en el panel. Para la pausa, la frecuencia y el tope de consumo, ver `cuentas-y-consumo-apify.md`.

Nada de esto está activo: el Schedule de Apify y la recuperación automática siguen apagados. Este documento solo fija los valores acordados para aplicarlos cuando el propietario lo autorice.

## Dónde se configura cada cosa
| Parámetro | Dónde | Cómo |
|---|---|---|
| Frecuencia | Apify → Schedules | expresión cron del Schedule que ejecuta la Task |
| Ventana de extracción | Apify → Task → input | `onlyPostsNewerThan` (acepta `70 minutes`, `30 minutes`, o fecha ISO) |
| Recuperación automática y límites | Vercel → variables de entorno | `APIFY_RECOVERY_*` (ver `.env.example`) |
| Retención de datos crudos | Supabase | `select purge_fb_scraped_posts_raw(<días>)` — **no se ejecuta sola** |

## Perfil A — Prueba inicial (24 horas)
| | |
|---|---|
| Frecuencia | cada 60 minutos (`0 * * * *`) |
| Ventana | `70 minutes` (10 min de solape sobre la frecuencia; con 30 min quedarían huecos de 30 min) |
| Recuperación automática | desactivada (`APIFY_RECOVERY_ENABLED=0`, valor por defecto) |
| Duración | 24 horas; revisar el panel (historial, alertas, rezago, consumo) antes de pasar al perfil B |

## Perfil B — Definitivo
| | |
|---|---|
| Frecuencia | cada 15 minutos (`*/15 * * * *`) |
| Ventana | `30 minutes` (solape de 15 min) |
| Recuperación automática | desactivada hasta autorización expresa; al autorizarla: `APIFY_RECOVERY_ENABLED=1` |
| Máx. recuperaciones | `APIFY_RECOVERY_MAX_RUNS_PER_DAY=8` (valor por defecto) |
| Antigüedad máx. recuperable | `APIFY_RECOVERY_MAX_LOOKBACK_HOURS=48` (valor por defecto) |
| Retención de datos crudos | 90 días propuestos, **sujeto a revisión de privacidad**: `select purge_fb_scraped_posts_raw(90);` programado/manual; conserva los identificadores de deduplicación |

Los valores por defecto del código ya coinciden con 8/día y 48 h; la recuperación ya nace desactivada. No hace falta cambiar código para el perfil A/B: solo el Schedule y el input de la Task en Apify.

## Antes de activar cualquier perfil
1. Migración aplicada y verificada (`docs/RS-003.2.md`, sección "Procedimiento de migración").
2. `/api/health` en verde para el esquema (panel → Diagnóstico).
3. Preview ≠ producción (ver hallazgo en RS-003.2): hoy comparten la misma base de datos.
4. Autorización expresa del propietario.
