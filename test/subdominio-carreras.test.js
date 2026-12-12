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
  const factory = new Function('location', code + '\nreturn { isCarrerasHost, raceSlug, raceSlugFor, raceShareUrl, fotosUrl };');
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
  assert.ok(appJs.includes("if (isCarrerasHost() && currentView === 'home' && !resetToken)"),
    'vista inicial calendario solo en subdominio y sin otra vista abierta');
  assert.ok(appJs.includes("if (!deep) showView('calendar');"),
    'no pisa ?race=/?event=/?tiempos=1');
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
  assert.ok(indexHtml.includes('/app.js?v=20261211c'));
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
    'botón esquina con el texto exacto de Orlan');
  assert.ok(appJs.includes('a.href = fotosUrl();'), 'botón enlaza a la página de fotos');
  assert.ok(appJs.includes('applyCarrerasIdentity();\nrefreshAuth()'),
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
  assert.ok(indexHtml.includes('class="photos-btn"') === false, 'botón fotos lo crea app.js solo en subdominio');
  assert.ok(indexHtml.includes('.photos-btn {'), 'estilo del botón de fotos');
});
