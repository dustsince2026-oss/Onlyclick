-- OnlyClick: cronometraje QR privado (2026-12-10, Orlan).
-- Corre esto en Supabase (SQL Editor) ANTES de desplegar el código.
-- Todo es tolerante (IF NOT EXISTS): se puede correr dos veces.
-- NO ejecutar contra Supabase desde el agente: lo aplica el coordinador.
--
-- - EVENTO PRIVADO de prueba: no es una carrera de inscripción, no
--   sale en el calendario público, no tiene página de inscripción ni
--   pagos. Solo el dueño (Orlan) lo crea y lo administra desde
--   Gestión → Cronometraje QR.
-- - CORREDORES: el dueño genera los dorsales 1..N de un clic o los
--   agrega a mano / por carga masiva ("dorsal, nombre"). El nombre es
--   opcional: un dorsal sin nombre igual se puede escanear.
-- - ESCANEOS: un solo registro por dorsal (unique index). El tiempo
--   de llegada es hora de escaneo menos hora de inicio del evento
--   (timing_events.start_at, timestamptz; null = sin hora de inicio:
--   el escaneo guarda la hora y el tiempo queda en null). La posición
--   se calcula en el servidor ordenando por tiempo: no se guarda.
-- - RLS activado en las 3 tablas nuevas (lección 2026-11-24). El
--   servidor usa la llave service_role, que pasa por encima de RLS;
--   no se crean policies de acceso público: todo acceso va por el
--   servidor.
-- - GRANTs a service_role (lección TallerYa 2026-11-19: las tablas
--   creadas por SQL NO dan permisos DML a service_role por defecto;
--   sin esto la API devuelve "permission denied for table").

-- 1) Tabla nueva: eventos privados de cronometraje.
-- Evento de la prueba: Carrera CICE 6km (Colegio de Ingenieros
-- Civiles de Ensenada, A.C.), 6 km, domingo 20 dic 2026. Los datos
-- se llenan a mano en el panel; categories es la lista editable de
-- categorías del evento (precargada con las del formato en papel).
create table if not exists timing_events (
  id bigint generated always as identity primary key,
  owner_id bigint not null,
  name text not null,
  event_date date, -- fecha de la carrera (ej. 2026-12-20), solo referencia
  start_at timestamptz, -- hora de inicio real (null = sin hora de inicio)
  location text not null default '',
  distance text not null default '', -- ej. "6 km"
  organizer text not null default '', -- ej. "Colegio de Ingenieros Civiles de Ensenada, A.C."
  categories jsonb not null default '[]'::jsonb, -- lista editable: ["Discapacidad","15-19",...]
  finished_at timestamptz, -- null = en curso; con fecha = terminada (escaneo cerrado)
  created_at timestamptz not null default now()
);
create index if not exists timing_events_owner_idx on timing_events (owner_id, created_at desc);

-- 2) Tabla nueva: corredores del evento (dorsal + nombre + sexo +
-- edad + categoría + teléfono opcional). Mismos campos que el formato
-- en papel (INSCRIPCIONES_CICE_2026_10_msqe.pdf), menos la firma.
-- NO hay talla de playera: no hay playera, solo dorsales y categorías.
create table if not exists timing_runners (
  id bigint generated always as identity primary key,
  event_id bigint not null,
  bib int not null,
  name text not null default '',
  gender text not null default '', -- 'F' o 'V' (sexo del formato)
  age int, -- edad (null = sin edad)
  category text not null default '', -- categoría del corredor
  phone text not null default '', -- teléfono (opcional)
  created_at timestamptz not null default now()
);
create unique index if not exists timing_runners_event_bib_idx on timing_runners (event_id, bib);
create index if not exists timing_runners_event_idx on timing_runners (event_id, bib);

-- 3) Tabla nueva: escaneos de llegada (UN solo registro por dorsal).
create table if not exists timing_scans (
  id bigint generated always as identity primary key,
  event_id bigint not null,
  runner_id bigint,
  bib int not null,
  finish_time_ms bigint, -- null = sin hora de inicio en el evento
  scanned_at timestamptz not null default now(),
  scanned_by bigint,
  created_at timestamptz not null default now()
);
create unique index if not exists timing_scans_event_bib_idx on timing_scans (event_id, bib);
create index if not exists timing_scans_event_idx on timing_scans (event_id, finish_time_ms);

-- 4) RLS activado en las 3 tablas nuevas.
alter table timing_events enable row level security;
alter table timing_runners enable row level security;
alter table timing_scans enable row level security;

-- 5) Grants a service_role (tablas + secuencias de los identity).
grant select, insert, update, delete on timing_events to service_role;
grant select, insert, update, delete on timing_runners to service_role;
grant select, insert, update, delete on timing_scans to service_role;
grant usage, select on sequence timing_events_id_seq to service_role;
grant usage, select on sequence timing_runners_id_seq to service_role;
grant usage, select on sequence timing_scans_id_seq to service_role;
