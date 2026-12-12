-- OnlyClick: solicitud de cronometraje QR desde carreras (2026-12-11, Orlan).
-- Corre esto en Supabase (SQL Editor) ANTES de desplegar el código.
-- Todo es tolerante (IF NOT EXISTS): se puede correr dos veces.
-- NO ejecutar contra Supabase desde el agente: lo aplica el coordinador.
--
-- Flujo: el organizador marca la casilla "Cronometraje con QR" al
-- crear/editar su carrera y la solicitud queda PENDIENTE de
-- presupuesto (a Orlan le llega notificación campanita + push).
-- Orlan cotiza por WhatsApp fuera del sistema y, si el organizador
-- acepta, Orlan la activa desde su panel de carreras: se crea el
-- evento de tiempos (timing_events) vinculado a la carrera.
--
-- timing_status: 'none' (sin solicitud), 'pendiente' (esperando
-- presupuesto), 'activo' (Orlan lo activó; timing_event_id apunta
-- al evento de cronometraje creado).

-- 1) Columnas nuevas en races (tolerante: IF NOT EXISTS).
alter table races add column if not exists timing_status text not null default 'none';
alter table races add column if not exists timing_event_id bigint;

-- 2) Restricción CHECK de valores válidos. Si ya existiera una
-- restricción sobre timing_status con otros valores, se reemplaza
-- (lección: valores nuevos de estado chocan con CHECK viejos).
alter table races drop constraint if exists races_timing_status_check;
alter table races add constraint races_timing_status_check
  check (timing_status in ('none', 'pendiente', 'activo'));

-- 3) Índice para listar solicitudes pendientes/activas del dueño.
create index if not exists races_timing_status_idx on races (timing_status)
  where timing_status <> 'none';

-- Nota: races ya tiene RLS activado y grants a service_role de
-- migraciones anteriores; las columnas nuevas no necesitan nada más.
