-- OnlyClick: carreras informativas sin inscripción en línea (2026-12-12, Orlan).
-- Corre esto en Supabase (SQL Editor) ANTES de desplegar el código.
-- Todo es tolerante (IF NOT EXISTS): se puede correr dos veces.
--
-- Caso: 12va. Carrera Atlética 6K CICE 2026 (domingo 20 dic 2026):
-- aparece en el calendario de carreras.onlyclick.com.mx pero la
-- inscripción es presencial con donativo "Kilo, Lata o Litro" en
-- oficinas CICE y Calicopy; no hay pago en línea.
--
-- info_only: true = solo informativa (sin botón ni pago en línea).
-- info_text: texto público de dónde inscribirse / información.

alter table races add column if not exists info_only boolean not null default false;
alter table races add column if not exists info_text text not null default '';

-- Nota: races ya tiene RLS activado y grants a service_role de
-- migraciones anteriores; las columnas nuevas no necesitan nada más.
