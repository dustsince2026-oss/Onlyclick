-- OnlyClick: deslinde digital en inscripciones a carreras (2026-12-08).
-- Corre esto en Supabase (SQL Editor) ANTES de desplegar el código.
-- Todo es tolerante (IF NOT EXISTS): se puede correr dos veces.
-- NO ejecutar contra Supabase desde el agente: lo aplica el coordinador.
--
-- Reglas del negocio (decidido por Orlan 2026-12-08):
-- - El corredor acepta la carta responsiva / deslinde ANTES de
--   completar el pago: casilla de aceptación + nombre completo de
--   quien firma + fecha/hora guardada en la inscripción.
-- - El organizador ve en su tabla de inscritos quién firmó el
--   deslinde y quién falta (columna "Deslinde").
-- - Las inscripciones creadas antes de este cambio no tienen deslinde:
--   el atleta lo puede firmar después desde la página de la carrera
--   mientras su inscripción siga pendiente (POST
--   /api/registration-waiver); una vez confirmada ya no se puede
--   firmar. El organizador las ve como "Falta".
-- - Sin el deslinde, la inscripción NO se puede crear (el servidor
--   exige waiver_accepted y waiver_name en registration-checkout-create).
-- - Si el SQL no se ha corrido, el servidor guarda la inscripción SIN
--   el deslinde para no perder la venta (reintento en store.js), pero
--   el deslinde queda pendiente: correr el SQL es obligatorio.

-- 1) Columnas nuevas en registrations (tolerante: IF NOT EXISTS).
alter table registrations add column if not exists waiver_accepted boolean not null default false;
alter table registrations add column if not exists waiver_name text not null default '';
alter table registrations add column if not exists waiver_accepted_at timestamptz;

-- 2) Índice para ver rápido quién falta por firmar en una carrera.
create index if not exists registrations_waiver_idx on registrations (race_id, waiver_accepted);

-- 3) RLS ya está activado en registrations (migración 2026-11-29) y
-- service_role ya tiene grants: no se toca nada de permisos.
