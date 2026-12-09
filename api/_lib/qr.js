'use strict';
// Generador de códigos QR mínimo, puro JS, SIN dependencias.
// (2026-12-09, boleto QR de inscripciones: el deploy no tiene
// package.json, así que no se puede instalar una librería de QR; esta
// se vende en el código, como permite el proyecto.)
//
// Alcance a propósito pequeño: modo byte, nivel de corrección M (15%),
// versiones 1-3 (un solo bloque de datos, sin entrelazado). El texto
// del boleto es corto ("OC-<id>-<8 hex>", ~18 caracteres) y cabe en la
// versión 2; la versión 3 aguanta hasta 42 bytes. Si el texto no cabe,
// se lanza error en vez de generar un QR inválido.
//
// Algoritmo estándar QR (ISO/IEC 18004): Reed-Solomon en GF(256),
// patrones buscadores / timing / alineación, bits de formato con BCH
// (15,5) y las 8 máscaras con su puntaje de penalización. Verificado
// decodificando con OpenCV (QRCodeDetector) en las pruebas.

const DATA_CODEWORDS = [0, 16, 28, 44]; // ECL M, versiones 1-3
const ECC_CODEWORDS_PER_BLOCK = [0, 10, 16, 26]; // ECL M, versiones 1-3
const ALIGNMENT_CENTERS = [[], [], [6, 18], [6, 22]];
const PENALTY_N1 = 3, PENALTY_N2 = 3, PENALTY_N3 = 40, PENALTY_N4 = 10;

// ---- Aritmética GF(256) (polinomio 0x11D) ----
const EXP = new Array(512);
const LOG = new Array(256);
(function initGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11D;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
function gfMul(x, y) {
  if (x === 0 || y === 0) return 0;
  return EXP[LOG[x] + LOG[y]];
}
function reedSolomonDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}
function reedSolomonRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= gfMul(coef, factor); });
  }
  return result;
}

// ---- Bits ----
function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

// ---- Matriz ----
function makeMatrix(version) {
  const size = version * 4 + 17;
  const modules = [];
  const isFunction = [];
  for (let y = 0; y < size; y++) {
    modules.push(new Array(size).fill(false));
    isFunction.push(new Array(size).fill(false));
  }
  return { size, modules, isFunction };
}
function setFunction(m, x, y, isDark) {
  m.modules[y][x] = !!isDark;
  m.isFunction[y][x] = true;
}
function drawFinder(m, cx, cy) {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const xx = cx + dx, yy = cy + dy;
      if (0 <= xx && xx < m.size && 0 <= yy && yy < m.size) setFunction(m, xx, yy, dist !== 2 && dist !== 4);
    }
  }
}
function drawAlignment(m, cx, cy) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) setFunction(m, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
}
function drawFunctionPatterns(m, version) {
  // Timing: fila y columna 6.
  for (let i = 0; i < m.size; i++) {
    setFunction(m, 6, i, i % 2 === 0);
    setFunction(m, i, 6, i % 2 === 0);
  }
  // Buscadores en las 3 esquinas.
  drawFinder(m, 3, 3);
  drawFinder(m, m.size - 4, 3);
  drawFinder(m, 3, m.size - 4);
  // Alineación (versiones 2 y 3).
  const centers = ALIGNMENT_CENTERS[version];
  const num = centers.length;
  for (let i = 0; i < num; i++) {
    for (let j = 0; j < num; j++) {
      // Se saltan los que se traslapan con los buscadores.
      if (!((i === 0 && j === 0) || (i === 0 && j === num - 1) || (i === num - 1 && j === 0))) {
        drawAlignment(m, centers[i], centers[j]);
      }
    }
  }
  // Se reservan las zonas de los bits de formato (se rellenan después).
  // OJO: (8,6) y (6,8) son timing y NO se tocan: limpiar la fila/columna
  // 8 entera rompería el patrón de sincronización.
  for (let i = 0; i <= 5; i++) setFunction(m, 8, i, false);
  setFunction(m, 8, 7, false);
  setFunction(m, 8, 8, false);
  setFunction(m, 7, 8, false);
  for (let i = 0; i <= 5; i++) setFunction(m, i, 8, false);
  for (let i = 0; i < 8; i++) setFunction(m, m.size - 1 - i, 8, false);
  for (let i = 0; i < 7; i++) setFunction(m, 8, m.size - 1 - i, false);
}
function drawFormatBits(m, mask) {
  // ECL M = 00. BCH (15,5) con generador 0x537, máscara 0x5412.
  const data = mask; // (0b00 << 3) | mask
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  // Primera copia.
  for (let i = 0; i <= 5; i++) setFunction(m, 8, i, getBit(bits, i));
  setFunction(m, 8, 7, getBit(bits, 6));
  setFunction(m, 8, 8, getBit(bits, 7));
  setFunction(m, 7, 8, getBit(bits, 8));
  for (let i = 9; i < 15; i++) setFunction(m, 14 - i, 8, getBit(bits, i));
  // Segunda copia.
  for (let i = 0; i < 8; i++) setFunction(m, m.size - 1 - i, 8, getBit(bits, i));
  for (let i = 8; i < 15; i++) setFunction(m, 8, m.size - 15 + i, getBit(bits, i));
  // Módulo oscuro fijo.
  setFunction(m, 8, m.size - 8, true);
}
function drawCodewords(m, data) {
  let i = 0;
  for (let right = m.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < m.size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? m.size - 1 - vert : vert;
        if (!m.isFunction[y][x] && i < data.length * 8) {
          m.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
          i++;
        }
      }
    }
  }
  if (i !== data.length * 8) throw new Error('No se colocaron todos los datos del QR.');
}
function applyMask(m, mask) {
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      let invert;
      switch (mask) {
        case 0: invert = (x + y) % 2 === 0; break;
        case 1: invert = y % 2 === 0; break;
        case 2: invert = x % 3 === 0; break;
        case 3: invert = (x + y) % 3 === 0; break;
        case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: invert = (x * y) % 2 + (x * y) % 3 === 0; break;
        case 6: invert = ((x * y) % 2 + (x * y) % 3) % 2 === 0; break;
        case 7: invert = ((x + y) % 2 + (x * y) % 3) % 2 === 0; break;
        default: throw new Error('Máscara no válida: ' + mask);
      }
      if (!m.isFunction[y][x] && invert) m.modules[y][x] = !m.modules[y][x];
    }
  }
}
// Puntaje de penalización (mientras más bajo, mejor máscara).
function penaltyScore(m) {
  let result = 0;
  // N1: corridas de 5+ módulos del mismo color en filas y columnas.
  for (let y = 0; y < m.size; y++) {
    let runColor = false, runLen = 0;
    for (let x = 0; x < m.size; x++) {
      if (x === 0 || m.modules[y][x] !== runColor) { runColor = m.modules[y][x]; runLen = 1; }
      else { runLen++; if (runLen === 5) result += PENALTY_N1; else if (runLen > 5) result += 1; }
    }
  }
  for (let x = 0; x < m.size; x++) {
    let runColor = false, runLen = 0;
    for (let y = 0; y < m.size; y++) {
      if (y === 0 || m.modules[y][x] !== runColor) { runColor = m.modules[y][x]; runLen = 1; }
      else { runLen++; if (runLen === 5) result += PENALTY_N1; else if (runLen > 5) result += 1; }
    }
  }
  // N2: bloques 2x2 del mismo color.
  for (let y = 0; y < m.size - 1; y++) {
    for (let x = 0; x < m.size - 1; x++) {
      const c = m.modules[y][x];
      if (c === m.modules[y][x + 1] && c === m.modules[y + 1][x] && c === m.modules[y + 1][x + 1]) result += PENALTY_N2;
    }
  }
  // N3: patrones 10111010000 / 00001011101 en filas y columnas.
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size - 10; x++) {
      if (m.modules[y][x] && !m.modules[y][x + 1] && m.modules[y][x + 2] && m.modules[y][x + 3] && m.modules[y][x + 4] && !m.modules[y][x + 5] && m.modules[y][x + 6] && !m.modules[y][x + 7] && !m.modules[y][x + 8] && !m.modules[y][x + 9] && !m.modules[y][x + 10]) result += PENALTY_N3;
      if (!m.modules[y][x] && !m.modules[y][x + 1] && !m.modules[y][x + 2] && !m.modules[y][x + 3] && m.modules[y][x + 4] && !m.modules[y][x + 5] && m.modules[y][x + 6] && m.modules[y][x + 7] && m.modules[y][x + 8] && m.modules[y][x + 9] && m.modules[y][x + 10]) result += PENALTY_N3;
    }
  }
  for (let x = 0; x < m.size; x++) {
    for (let y = 0; y < m.size - 10; y++) {
      if (m.modules[y][x] && !m.modules[y + 1][x] && m.modules[y + 2][x] && m.modules[y + 3][x] && m.modules[y + 4][x] && !m.modules[y + 5][x] && m.modules[y + 6][x] && !m.modules[y + 7][x] && !m.modules[y + 8][x] && !m.modules[y + 9][x] && !m.modules[y + 10][x]) result += PENALTY_N3;
      if (!m.modules[y][x] && !m.modules[y + 1][x] && !m.modules[y + 2][x] && !m.modules[y + 3][x] && m.modules[y + 4][x] && !m.modules[y + 5][x] && m.modules[y + 6][x] && m.modules[y + 7][x] && m.modules[y + 8][x] && m.modules[y + 9][x] && m.modules[y + 10][x]) result += PENALTY_N3;
    }
  }
  // N4: proporción de módulos oscuros (ideal 50%, pasos de 5%).
  let dark = 0;
  for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) if (m.modules[y][x]) dark++;
  const total = m.size * m.size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  result += k * PENALTY_N4;
  return result;
}

// Codifica el texto y devuelve { version, size, modules }.
function encodeQr(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (!bytes.length) throw new Error('El texto del QR está vacío.');
  let version = 0;
  for (let v = 1; v <= 3; v++) {
    if (4 + 8 + bytes.length * 8 <= DATA_CODEWORDS[v] * 8) { version = v; break; }
  }
  if (!version) throw new Error('El texto es demasiado largo para el código QR (máx. 42 bytes).');
  // Bits: modo byte (0100) + conteo (8 bits) + datos + terminador + relleno.
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0x4, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const capBits = DATA_CODEWORDS[version] * 8;
  pushBits(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0xEC; bits.length < capBits; pad ^= 0xEC ^ 0x11) bits.push(...[7, 6, 5, 4, 3, 2, 1, 0].map(i => (pad >>> i) & 1));
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  // Corrección de errores Reed-Solomon y concatenación.
  const ecc = reedSolomonRemainder(data, reedSolomonDivisor(ECC_CODEWORDS_PER_BLOCK[version]));
  const all = data.concat(ecc);
  // Matriz: patrones, datos, mejor máscara, bits de formato.
  const m = makeMatrix(version);
  drawFunctionPatterns(m, version);
  drawCodewords(m, all);
  let bestMask = 0, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(m, mask);
    const score = penaltyScore(m);
    if (score < bestScore) { bestMask = mask; bestScore = score; }
    applyMask(m, mask); // se quita para probar la siguiente
  }
  applyMask(m, bestMask);
  drawFormatBits(m, bestMask);
  return { version, size: m.size, modules: m.modules };
}

// SVG listo para incrustar en la página (fondo blanco, módulos negros).
function qrSvg(text, opts) {
  const { size, modules } = encodeQr(text);
  const border = (opts && opts.border != null) ? Math.max(0, Math.floor(opts.border)) : 2;
  const n = size + border * 2;
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y][x]) d += 'M' + (x + border) + ' ' + (y + border) + 'h1v1h-1z';
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n + '" role="img" aria-label="Código QR"><rect width="' + n + '" height="' + n + '" fill="#ffffff"/><path d="' + d + '" fill="#000000"/></svg>';
}

module.exports = { encodeQr, qrSvg };
