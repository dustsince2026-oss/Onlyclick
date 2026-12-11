-- OnlyClick: cronometraje QR — columna started_at (2026-12-10, Orlan).
-- Corre esto en Supabase (SQL Editor) ANTES de desplegar el código.
-- Idempotente (IF NOT EXISTS): se puede correr dos veces.
--
-- El evento ya no nace "en curso": queda Programada hasta que el
-- dueño pica "Iniciar carrera", que fija started_at (hora real del
-- disparo de salida, o la hora programada si así se elige). El
-- escaneo solo acepta llegadas cuando started_at está puesta y la
-- carrera no ha terminado. La hora programada (start_at) se queda
-- como referencia; el reloj oficial corre desde started_at.
-- No hacen falta GRANTs nuevos: la columna es de timing_events,
-- tabla que ya tiene los GRANTs a service_role.

alter table timing_events add column if not exists started_at timestamptz;
