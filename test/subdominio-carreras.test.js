// Pruebas del subdominio de carreras + enlace bonito por evento
// (2026-12-11, Orlan): carreras.onlyclick.com.mx abre directo en el
// Calendario de carreras y cada carrera tiene su página con enlace
// /<slug> (estilo OLIC), mismo servidor/cuentas.
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const serverJs = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

// Extrae las funciones puras de slug del app.js real y las ejecuta con
// un location de prueba.
function loadSlugFns(hostname, origin) {
  const start = appJs.indexOf('function isCarrerasHost()');
  const end = appJs.indexOf('function shareRace(raceId)');
  assert.ok(start > 0 && end > start, 'helpers de slug presentes en app.js');
  const code = appJs.slice(start, end);
  const location = { hostname, origin: origin || ('https://' + hostname) };
  const factory = new Function('location', code + '\nreturn { isCarrerasHost, carrerasInitialView, raceSlug, raceSlugFor, raceShareUrl, fotosUrl, carrerasUrl };');
  return factory(location);
}

test('raceSlug: minúsculas, sin acentos, guiones', () => {
  const { raceSlug } = loadSlugFns('onlyclick.com.mx');
  assert.strictEqual(raceSlug('Posada Atlética 5K 2026'), 'posada-atletica-5k-2026');
  assert.strictEqual(raceSlug('12va. Carrera Atlética 6K CICE 2026'), '12va-carrera-atletica-6k-cice-2026');
  assert.strictEqual(raceSlug('  ¡Trail Ñandú!  '), 'trail-nandu');
  assert.strictEqual(raceSlug(''), 'carrera');
  assert.strictEqual(raceSlug(null), 'carrera');
});

test('raceSlugFor: desempata con -<id> si dos carreras comparten slug', () => {
  const { raceSlugFor } = loadSlugFns('onlyclick.com.mx');
  const races = [
    { id: 3, name: 'Carrera del Puerto 5K' },
    { id: 7, name: 'Carrera del Puerto 5K' },
    { id: 9, name: 'Otra Carrera' },
  ];
  assert.strictEqual(raceSlugFor(races[0], races), 'carrera-del-puerto-5k-3');
  assert.strictEqual(raceSlugFor(races[1], races), 'carrera-del-puerto-5k-7');
  assert.strictEqual(raceSlugFor(races[2], races), 'otra-carrera');
  // Sin lista (o lista de uno) no desempata.
  assert.strictEqual(raceSlugFor(races[0], [races[0]]), 'carrera-del-puerto-5k');
});

test('raceShareUrl: producción va al subdominio, local se queda en el origen', () => {
  const race = { id: 5, name: 'Posada Atlética 5K 2026' };
  assert.strictEqual(
    loadSlugFns('onlyclick.com.mx').raceShareUrl(race, [race]),
    'https://carreras.onlyclick.com.mx/posada-atletica-5k-2026');
  assert.strictEqual(
    loadSlugFns('www.onlyclick.com.mx').raceShareUrl(race, [race]),
    'https://carreras.onlyclick.com.mx/posada-atletica-5k-2026');
  assert.strictEqual(
    loadSlugFns('carreras.onlyclick.com.mx').raceShareUrl(race, [race]),
    'https://carreras.onlyclick.com.mx/posada-atletica-5k-2026');
  assert.strictEqual(
    loadSlugFns('localhost', 'http://localhost:3000').raceShareUrl(race, [race]),
    'http://localhost:3000/posada-atletica-5k-2026');
});

test('isCarrerasHost: solo el subdominio carreras.', () => {
  assert.strictEqual(loadSlugFns('carreras.onlyclick.com.mx').isCarrerasHost(), true);
  assert.strictEqual(loadSlugFns('onlyclick.com.mx').isCarrerasHost(), false);
  assert.strictEqual(loadSlugFns('www.onlyclick.com.mx').isCarrerasHost(), false);
  assert.strictEqual(loadSlugFns('localhost').isCarrerasHost(), false);
});

test('frontend: modo carreras abre en calendario sin pisar links profundos', () => {
  assert.ok(appJs.includes("showView(carrerasInitialView(location.pathname, location.search))"),
    'vista inicial se fija de inmediato, antes de resolver la sesión');
  assert.ok(appJs.includes("if (!isCarrerasHost()) loadHome();"),
    'el inicio de fotos ni se carga en el subdominio');
  assert.ok(!appJs.includes("const deep = [...q.keys()].some(k => k !== 'ref');"),
    'ya no: cualquier parámetro se tomaba como link profundo (bug fbclid)');
});

test('carrerasInitialView: fbclid y rastreo de redes abren en calendario', () => {
  const { carrerasInitialView } = loadSlugFns('carreras.onlyclick.com.mx');
  // El caso de Orlan: link editado en Facebook, el navegador interno
  // agrega ?fbclid=… y la página se veía revuelta (hero de fotos).
  assert.strictEqual(carrerasInitialView('/', '?fbclid=IwAR0abc123'), 'calendar');
  assert.strictEqual(carrerasInitialView('/', '?utm_source=facebook&utm_medium=social'), 'calendar');
  assert.strictEqual(carrerasInitialView('/', '?gclid=xyz&fbclid=abc'), 'calendar');
  assert.strictEqual(carrerasInitialView('/', ''), 'calendar');
  assert.strictEqual(carrerasInitialView('/', '?ref=ABC123'), 'calendar');
  // Links de fotos no secuestran el subdominio.
  assert.strictEqual(carrerasInitialView('/', '?event=8&photo=12'), 'calendar');
  assert.strictEqual(carrerasInitialView('/', '?carrito=1,2'), 'calendar');
  assert.strictEqual(carrerasInitialView('/', '?unirme=1'), 'calendar');
  // Rutas reales de carreras sí abren lo suyo.
  assert.strictEqual(carrerasInitialView('/', '?tiempos=1'), 'tiempos');
  assert.strictEqual(carrerasInitialView('/', '?tiempos=1&fbclid=abc'), 'tiempos');
  assert.strictEqual(carrerasInitialView('/', '?reset=token123'), 'account');
  // Slug con fbclid: arranca en calendario y handleDeepLinks abre la
  // carrera encima (el slug sale del pathname, no del query).
  assert.strictEqual(carrerasInitialView('/12va-carrera-atletica-6k-cice-2026', '?fbclid=abc'), 'calendar');
  assert.ok(appJs.includes("const slugMatch = legalPath.match(/^\\/([a-z0-9][a-z0-9-]*)$/);"),
    'slug se resuelve del pathname, inmune a ?fbclid=');
});

test('hero de fotos nunca se renderiza en carreras', () => {
  assert.ok(appJs.includes("if (isCarrerasHost() && ['home', 'events', 'myphotos', 'cart'].includes(v)) v = 'calendar';"),
    'showView mapea vistas de fotos al calendario en el subdominio');
  assert.ok(indexHtml.includes('body.carreras-mode #view-home, body.carreras-mode #view-events,'),
    'CSS: vistas de fotos ocultas siempre en carreras');
  assert.ok(appJs.includes("const carrito = isCarrerasHost() ? null : q.get('carrito');"),
    'carrito compartido no abre en carreras');
  assert.ok(appJs.includes('if (eventId && !payReturnHandled && !isCarrerasHost())'),
    'álbum de fotos no abre en carreras');
  assert.ok(appJs.includes("if (!isCarrerasHost() && new URLSearchParams(location.search).get('unirme'))"),
    'formulario de fotógrafo no abre en carreras');
});

test('frontend: /<slug> abre la carrera y ?race=<id> sigue igual', () => {
  assert.ok(appJs.includes("const slugMatch = legalPath.match(/^\\/([a-z0-9][a-z0-9-]*)$/);"),
    'ruta /<slug> reconocida');
  assert.ok(appJs.includes('raceSlugFor(x, races) === slugMatch[1]'),
    'slug se resuelve contra la lista de carreras');
  assert.ok(appJs.includes("const raceId = Number(q.get('race') || 0);"),
    '?race=<id> intacto');
  assert.ok(appJs.includes("if (legalPath === '/privacidad')"), 'ruta legal intacta');
  assert.ok(appJs.includes("if (legalPath === '/terminos')"), 'ruta legal intacta');
});

test('frontend: compartir carrera usa el enlace bonito', () => {
  assert.ok(appJs.includes('const url = raceShareUrl(r, orgRaces);'),
    'shareRace genera carreras.onlyclick.com.mx/<slug>');
  assert.ok(!appJs.includes("const url = location.origin + '/?race=' + r.id;"),
    'ya no comparte ?race=<id>');
});

test('server.js: fallback SPA sirve index.html en /<slug> (no 404)', () => {
  assert.ok(serverJs.includes("if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');"),
    'ruta desconocida cae a index.html');
  assert.ok(serverJs.includes("if (url.pathname.startsWith('/api/'))"),
    '/api/* se atiende antes que el fallback');
});

test('index.html carga la versión nueva de app.js', () => {
  assert.ok(indexHtml.includes('/app.js?v=20261212f'));
});

test('fotosUrl: el botón de fotos lleva al dominio principal', () => {
  assert.strictEqual(loadSlugFns('carreras.onlyclick.com.mx').fotosUrl(), 'https://onlyclick.com.mx');
  assert.strictEqual(loadSlugFns('carreras.localhost', 'http://carreras.localhost:3000').fotosUrl(),
    'http://carreras.localhost:3000/');
});

test('identidad carreras: marca, título y botón de fotos solo en subdominio', () => {
  assert.ok(appJs.includes('function applyCarrerasIdentity() {'), 'función de identidad presente');
  assert.ok(appJs.includes("if (!isCarrerasHost()) return;"),
    'en el dominio principal no toca nada');
  assert.ok(appJs.includes("document.body.classList.add('carreras-mode');"), 'clase carreras-mode');
  assert.ok(appJs.includes("document.title = 'OnlyClick Carreras — Inscripciones a carreras';"),
    'título de pestaña propio');
  assert.ok(appJs.includes('ONLY <b>CLICK</b> <span class="brand-carreras">CARRERAS</span>'),
    'marca OnlyClick CARRERAS');
  assert.ok(appJs.includes("a.textContent = 'Busca tus fotos en OnlyClick';"),
    'etiqueta orilla con el texto exacto de Orlan');
  assert.ok(appJs.includes('a.href = fotosUrl();'), 'etiqueta enlaza a la página de fotos');
  assert.ok(appJs.includes('applyCarrerasIdentity();'),
    'identidad se aplica al arrancar');
  assert.ok(appJs.includes("$('#brandHome').onclick = () => showView(isCarrerasHost() ? 'calendar' : 'home');"),
    'logo lleva a Carreras en el subdominio');
});

test('identidad carreras: CSS verde y navegación de fotos oculta', () => {
  assert.ok(indexHtml.includes('body.carreras-mode { background: #07120c; }'), 'fondo propio');
  assert.ok(indexHtml.includes('body.carreras-mode button.primary'), 'botones principales verdes');
  for (const v of ['home', 'events', 'myphotos']) {
    assert.ok(indexHtml.includes('body.carreras-mode #bottomNav button[data-view="' + v + '"]'),
      'nav inferior sin ' + v);
    assert.ok(indexHtml.includes('body.carreras-mode #topNav button[data-view="' + v + '"]'),
      'nav superior sin ' + v);
  }
  assert.ok(indexHtml.includes('body.carreras-mode #cartTopBtn { display: none !important; }'),
    'sin carrito de fotos');
  assert.ok(indexHtml.includes('.nav-carreras-only { display: none !important; }'),
    'Mis inscripciones oculta en dominio principal');
  assert.strictEqual((indexHtml.match(/nav-myregs/g) || []).length, 2,
    'Mis inscripciones en nav superior e inferior');
  assert.ok(indexHtml.includes('.cross-tab {'), 'estilo de la etiqueta en la orilla');
});


test('carrerasUrl: la etiqueta de la principal lleva al subdominio', () => {
  assert.strictEqual(loadSlugFns('onlyclick.com.mx').carrerasUrl(), 'https://carreras.onlyclick.com.mx');
  assert.strictEqual(loadSlugFns('www.onlyclick.com.mx').carrerasUrl(), 'https://carreras.onlyclick.com.mx');
  assert.strictEqual(loadSlugFns('localhost', 'http://localhost:3000').carrerasUrl(), 'http://localhost:3000/');
});

test('etiquetas cruzadas flotantes arriba a la derecha, ambas páginas', () => {
  assert.ok(appJs.includes('function applyCrossLinkTab() {'), 'función de etiqueta presente');
  assert.ok(appJs.includes("a.className = 'cross-tab cross-tab-fotos';"), 'dorada en carreras');
  assert.ok(appJs.includes("a.className = 'cross-tab cross-tab-carreras';"), 'verde en principal');
  assert.ok(appJs.includes("a.textContent = 'Inscríbete a carreras';"), 'texto en principal');
  assert.ok(appJs.includes('a.href = carrerasUrl();'), 'enlaza a carreras');
  assert.ok(appJs.includes('if (!isCarrerasHost()) applyCrossLinkTab();'), 'principal también la pone');
  assert.ok(indexHtml.includes('.cross-tab-fotos {'), 'CSS dorada');
  assert.ok(indexHtml.includes('.cross-tab-carreras {'), 'CSS verde');
  assert.ok(!indexHtml.includes('writing-mode: vertical-rl'), 'ya no vertical en medio (estorba)');
  assert.ok(indexHtml.includes('.cross-tab-wrap { position: sticky; top: var(--header-h, 78px); z-index: 39; display: flex; justify-content: flex-end; pointer-events: none; }'),
    'flotante: sticky bajo la barra, no se esconde al bajar');
  assert.ok(indexHtml.includes('.cross-tab { pointer-events: auto;'),
    'la etiqueta sí recibe clics aunque el renglón no bloquee');
  assert.ok(appJs.includes("header.parentNode.insertBefore(wrap, header.nextSibling)"),
    'se inserta justo debajo del encabezado');
  assert.ok(appJs.includes("document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px')"),
    'top medido de la altura real del header');
  assert.ok(appJs.includes("window.addEventListener('resize', syncHeaderH)"),
    'se reajusta si cambia el tamaño');
  assert.ok(!appJs.includes("a.id = 'photosBtn';"), 'ya no botón en el encabezado');
});

test('hero de carreras con foto de fondo', () => {
  assert.ok(appJs.includes("hero.className = 'carreras-hero';"), 'hero creado en identidad');
  assert.ok(appJs.includes('Inscríbete a tu próxima carrera'), 'título del hero');
  assert.ok(!appJs.includes('Inscripciones en línea y tus tiempos.'), 'subtítulo viejo fuera');
  assert.ok(appJs.includes('class="carreras-hero-list"'), 'lista de beneficios en hero');
  for (const punto of ['Inscripciones en línea', 'Boleto con QR para recoger tu kit',
    'Avisos del organizador al momento', 'Resultados después del evento',
    'Link para comprar tus fotos']) {
    assert.ok(appJs.includes(punto), 'punto del hero: ' + punto);
  }
  assert.ok(indexHtml.includes('.carreras-hero-list li span'), 'íconos del hero con estilo');
  assert.ok(!appJs.includes('tu dorsal y tu tiempo'), 'hero sin mención de dorsal');
  assert.ok(indexHtml.includes("url('/fondo-carreras.jpg')"), 'fondo corredores');
  const fs2 = require('fs'); const path2 = require('path');
  assert.ok(fs2.existsSync(path2.join(ROOT, 'public/fondo-carreras.jpg')), 'imagen existe en public/');
});

test('sin panel de fotógrafo en carreras; roles claros', () => {
  assert.ok(appJs.includes("$('#view-photographer').style.display = (!isCarrerasHost() && me.role === 'photographer') ? '' : 'none';"),
    'panel fotógrafo oculto en subdominio');
  assert.ok(appJs.includes("if (v === 'account' && me && me.role === 'photographer' && !isCarrerasHost()) loadPhotographer();"),
    'no se carga el panel fotógrafo en carreras');
  assert.ok(appJs.includes("${!carreras && me.role === 'photographer' ? '<button id=\"umPanel\">Panel fotógrafo</button>' : ''}"),
    'menú sin Panel fotógrafo en carreras');
  assert.ok(appJs.includes("opt.remove()"), 'sin crear cuenta de fotógrafo en carreras');
  assert.ok(appJs.includes('function loadOwnerCarreras() {'), 'panel del dueño solo carreras');
  assert.ok(appJs.includes("box.innerHTML = '<div id=\"ownerRacePanel\"></div>' + organizersHtml(organizers, orgPayouts, onsiteFees) + timingRequestsHtml(timingReqs);"),
    'dueño: sus carreras + organizadores/pagos/cuotas + cronometraje QR, nada de fotos');
  assert.ok(appJs.includes("b.textContent = (me.role === 'organizer' || me.isOwner) ? 'Mis carreras' : 'Mis inscripciones';"),
    'etiqueta según rol');
  assert.ok(appJs.includes('>Mis carreras</button>'), 'pestaña organizador renombrada');
  assert.ok(!appJs.includes('>Mis eventos</button>'), 'sin Mis eventos ambiguo en organizador');
  assert.ok(indexHtml.includes('<h2>Mis carreras</h2>'), 'título Mis carreras');
});

test('pestaña Calendario solo en carreras, no en la principal', () => {
  const cal = indexHtml.match(/<button data-view="calendar"[^>]*>Calendario<\/button>/g) || [];
  assert.strictEqual(cal.length, 2, 'botón calendario en nav superior e inferior');
  assert.ok(cal.every(b => b.includes('class="nav-carreras-only"')),
    'oculto en principal, visible en subdominio (CSS nav-carreras-only)');
  assert.ok(!indexHtml.includes('<button data-view="calendar">Calendario</button>'),
    'sin acceso de navegación al calendario en la principal');
  assert.ok(indexHtml.includes('id="view-calendar"'), 'la vista calendario no se borra');
  assert.ok(appJs.includes('b.textContent = \'Carreras\';'), 'en el subdominio se llama Carreras');
});

test('Mis inscripciones y Mi cuenta son secciones separadas en carreras', () => {
  // Botones de navegación con su sección (superior e inferior).
  assert.strictEqual((indexHtml.match(/data-account-section="panel"/g) || []).length, 2,
    'Mis inscripciones/Mis carreras = sección panel');
  assert.strictEqual((indexHtml.match(/data-account-section="cuenta"/g) || []).length, 2,
    'Cuenta = sección cuenta');
  assert.ok(indexHtml.includes('id="profileCard"'), 'tarjeta de cuenta identificable');
  assert.ok(indexHtml.includes('id="legalSec"') && indexHtml.includes('id="legalList"'),
    'legal identificable para mostrarlo solo en Mi cuenta');
  assert.ok(indexHtml.includes('Términos y condiciones') && indexHtml.includes('Aviso de privacidad'),
    'apartados legales presentes');
  assert.ok(indexHtml.includes('id="profileLogout"'), 'cerrar sesión en la tarjeta de cuenta');
  // Ya no es la misma vista con scroll hasta la tarjeta.
  assert.ok(!appJs.includes("const c = document.getElementById(org ? 'view-organizer' : 'myRegsCard');"),
    'sin scroll a la tarjeta como pseudo-separación');
  assert.ok(appJs.includes("showView(b.dataset.view, b.dataset.accountSection)"),
    'la navegación lleva su sección');
  assert.ok(appJs.includes("pushNav({ view: v, section: v === 'account' ? accountSection : undefined })"),
    'historial recuerda la sección');
  assert.ok(appJs.includes('showView(st.view, st.section);'), 'atrás restaura la sección');
});

test('applyAccountSection: atleta, organizador y dueño ven solo su sección', () => {
  const start = appJs.indexOf('function applyAccountSection() {');
  const end = appJs.indexOf('function showView(v, section) {');
  assert.ok(start > 0 && end > start, 'applyAccountSection presente');
  const code = appJs.slice(start, end);
  function run({ host, me, section }) {
    const els = {};
    for (const id of ['legalSec', 'legalList', 'profileCard', 'pushAcctCard', 'rewardsBtn',
      'myRegsCard', 'view-organizer', 'view-photographer']) els[id] = { style: {} };
    const document = { getElementById: id => els[id] || null };
    const factory = new Function('document', 'me', 'isCarrerasHost', 'section',
      'let accountSection = section;\n' + code + '\napplyAccountSection();');
    factory(document, me, () => host === 'carreras', section);
    return Object.fromEntries(Object.entries(els).map(([k, v]) => [k, v.style.display]));
  }
  const atleta = { role: 'athlete', isOwner: false };
  const org = { role: 'organizer', isOwner: false };
  const dueno = { role: 'athlete', isOwner: true };
  // Atleta en Mis inscripciones: SOLO inscripciones.
  let d = run({ host: 'carreras', me: atleta, section: 'panel' });
  assert.strictEqual(d.myRegsCard, '');
  assert.strictEqual(d.pushAcctCard, 'none', 'notificaciones NO en Mis inscripciones');
  assert.strictEqual(d.profileCard, 'none');
  assert.strictEqual(d.legalSec, 'none'); assert.strictEqual(d.legalList, 'none');
  assert.strictEqual(d['view-organizer'], 'none');
  // Atleta en Mi cuenta: nombre/cerrar sesión + legal, sin inscripciones.
  d = run({ host: 'carreras', me: atleta, section: 'cuenta' });
  assert.strictEqual(d.pushAcctCard, '', 'notificaciones SOLO en Mi cuenta');
  assert.strictEqual(d.profileCard, '');
  assert.strictEqual(d.legalSec, ''); assert.strictEqual(d.legalList, '');
  assert.strictEqual(d.myRegsCard, 'none');
  assert.strictEqual(d['view-organizer'], 'none');
  // Organizador en Mis carreras: SOLO su panel.
  d = run({ host: 'carreras', me: org, section: 'panel' });
  assert.strictEqual(d['view-organizer'], '');
  assert.strictEqual(d.pushAcctCard, 'none', 'notificaciones NO en Mis carreras');
  assert.strictEqual(d.myRegsCard, 'none');
  assert.strictEqual(d.profileCard, 'none');
  assert.strictEqual(d.legalList, 'none');
  // Dueño igual: panel de carreras, sin fotos ni cuenta mezclada.
  d = run({ host: 'carreras', me: dueno, section: 'panel' });
  assert.strictEqual(d['view-organizer'], '');
  assert.strictEqual(d['view-photographer'], 'none');
  assert.strictEqual(d.myRegsCard, 'none');
  // Organizador/dueño en Mi cuenta: cuenta + legal, sin panel.
  for (const me of [org, dueno]) {
    d = run({ host: 'carreras', me, section: 'cuenta' });
    assert.strictEqual(d.profileCard, '');
    assert.strictEqual(d.legalList, '');
    assert.strictEqual(d['view-organizer'], 'none');
  }
  // Principal: no esconde legal ni toca la cuenta de fotos.
  d = run({ host: 'principal', me: atleta, section: 'panel' });
  assert.strictEqual(d.legalSec, ''); assert.strictEqual(d.legalList, '');
  assert.strictEqual(d.profileCard, undefined);
  assert.strictEqual(d.myRegsCard, undefined);
});

test('showView carga solo lo de la sección abierta en carreras', () => {
  assert.ok(appJs.includes("if (v === 'account') applyAccountSection();"));
  assert.ok(appJs.includes("const panel = !isCarrerasHost() || accountSection === 'panel';"));
  assert.ok(appJs.includes("if (v === 'account' && me && me.role === 'organizer' && panel) loadOrganizer(false, '#orgPanel');"),
    'panel organizador solo en Mis carreras (principal igual)');
  assert.ok(appJs.includes("await loadOrganizer(false, '#ownerRacePanel');") && appJs.includes('function ownerRaceMode'),
    'el dueño crea carreras desde su panel en carreras (2026-12-12)');
  assert.ok(appJs.includes("if (v === 'account' && me && (!isCarrerasHost() || (panel && me.role !== 'organizer' && !me.isOwner))) loadMyRegistrations();"),
    'inscripciones solo en su sección (principal igual)');
  assert.ok(appJs.includes("showView('account', isCarrerasHost() ? 'panel' : undefined)"),
    'menú del avatar abre la sección panel en carreras');
  assert.ok(appJs.includes('<button id="umAccount">Mi cuenta</button>'),
    'menú del avatar también lleva a Mi cuenta');
});


test('tarjeta de notificaciones compacta', () => {
  assert.ok(indexHtml.includes('class="card push-compact" id="pushAcctCard"'));
  assert.ok(indexHtml.includes('.push-compact { padding: 10px 12px;'));
});

test('pestañas del calendario: botones verdes en dos renglones, sin scroll lateral', () => {
  // Markup: dos renglones en Próximas/Carreras finalizadas, Calendario en uno.
  assert.ok(indexHtml.includes('data-cal-tab="list" onclick="setCalendarTab(\'list\')" aria-label="Próximas carreras"><span>Próximas</span><span>carreras</span>'));
  assert.ok(indexHtml.includes('data-cal-tab="month" onclick="setCalendarTab(\'month\')"><span>Calendario</span>'));
  assert.ok(indexHtml.includes('data-cal-tab="past" onclick="setCalendarTab(\'past\')" aria-label="Carreras finalizadas"><span>Carreras</span><span>finalizadas</span>'));
  // CSS: tres botones repartidos en el ancho, sin overflow-x.
  assert.ok(indexHtml.includes('.cal-tabs { display: flex; gap: 8px; margin: 12px 0 16px; }'));
  assert.ok(indexHtml.includes('.cal-tab { flex: 1 1 0; min-width: 0;'));
  assert.ok(indexHtml.includes('flex-direction: column; align-items: center; justify-content: center;'));
  assert.ok(!indexHtml.includes('overflow-x: auto; }\n  .cal-tab'), 'sin scroll lateral en pestañas');
  assert.ok(!indexHtml.includes('white-space: nowrap; }\n  .cal-tab.active'), 'texto ya no forzado en un renglón');
  // Botón verde con vista: borde/fondo redondeado; activo verde sólido.
  assert.ok(indexHtml.includes('background: rgba(47,191,113,.10); border: 1.5px solid rgba(47,191,113,.55); border-radius: 12px;'));
  assert.ok(indexHtml.includes('.cal-tab.active { background: linear-gradient(180deg, #3ddc84, #1f9d57); border-color: #3ddc84; color: #06130b;'));
});
