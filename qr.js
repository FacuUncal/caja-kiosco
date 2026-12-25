/* Generador de códigos QR (modo bytes, corrección M). Sigue la norma ISO/IEC 18004. */
const QR = (() => {
  const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28];
  const BLOQUES = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21];

  const crudos = (v) => { let r = (16 * v + 128) * v + 64; if (v > 1) { const a = Math.floor(v / 7) + 2; r -= (25 * a - 10) * a - 55; if (v > 6) r -= 36; } return r; };
  const utiles = (v) => (crudos(v) >> 3) - ECC[v] * BLOQUES[v];
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z; };

  function divisor(g) {
    const r = Array(g - 1).fill(0); r.push(1);
    for (let i = 0, raiz = 1; i < g; i++, raiz = mul(raiz, 2)) for (let j = 0; j < g; j++) { r[j] = mul(r[j], raiz); if (j + 1 < g) r[j] ^= r[j + 1]; }
    return r;
  }
  function resto(datos, div) {
    const r = div.map(() => 0);
    for (const b of datos) { const f = b ^ r.shift(); r.push(0); div.forEach((c, i) => { r[i] ^= mul(c, f); }); }
    return r;
  }

  function codigos(bytes, v) {
    const bits = [], pon = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push((x >>> i) & 1); }, cap = utiles(v) * 8;
    pon(4, 4); pon(bytes.length, v < 10 ? 8 : 16); bytes.forEach((b) => pon(b, 8));
    pon(0, Math.min(4, cap - bits.length)); pon(0, (8 - bits.length % 8) % 8);
    for (let p = 0xEC; bits.length < cap; p ^= 0xEC ^ 0x11) pon(p, 8);
    const d = []; for (let i = 0; i < bits.length; i += 8) d.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    const n = BLOQUES[v], e = ECC[v], tot = crudos(v) >> 3, cortos = n - tot % n, largo = Math.floor(tot / n), div = divisor(e), bl = [];
    for (let i = 0, k = 0; i < n; i++) { const x = d.slice(k, k += largo - e + (i < cortos ? 0 : 1)); bl.push([x, resto(x, div)]); }
    const out = [];
    for (let i = 0; i <= largo - e; i++) bl.forEach(([x]) => { if (i < x.length) out.push(x[i]); });
    for (let i = 0; i < e; i++) bl.forEach(([, y]) => out.push(y[i]));
    return out;
  }

  /** Devuelve la matriz (true = oscuro). */
  function matriz(texto) {
    const bytes = [...new TextEncoder().encode(texto)];
    let v = 1; while (v < 26 && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > utiles(v) * 8) v++;
    if (v > 25) throw new Error('Texto demasiado largo para un QR');
    const t = v * 4 + 17, m = Array.from({ length: t }, () => Array(t).fill(false)), fijo = Array.from({ length: t }, () => Array(t).fill(false));
    const f = (x, y, o) => { m[y][x] = o; fijo[y][x] = true; };
    for (let i = 0; i < t; i++) { f(6, i, i % 2 === 0); f(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [t - 4, 3], [3, t - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy; if (x >= 0 && x < t && y >= 0 && y < t) f(x, y, d !== 2 && d !== 4);
    }
    if (v > 1) {
      const n = Math.floor(v / 7) + 2, paso = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2, pos = [6];
      for (let p = t - 7; pos.length < n; p -= paso) pos.splice(1, 0, p);
      pos.forEach((y, i) => pos.forEach((x, j) => {
        if ((!i && !j) || (!i && j === n - 1) || (i === n - 1 && !j)) return;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) f(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }));
    }
    if (v > 6) { let r = v; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25); const b = v << 12 | r; for (let i = 0; i < 18; i++) { const a = t - 11 + i % 3, c = Math.floor(i / 3), o = !!((b >>> i) & 1); f(a, c, o); f(c, a, o); } }
    const formato = (k) => { // corrección M = 00
      let r = k; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537); const b = (k << 10 | r) ^ 0x5412, z = (i) => !!((b >>> i) & 1);
      for (let i = 0; i <= 5; i++) f(8, i, z(i)); f(8, 7, z(6)); f(8, 8, z(7)); f(7, 8, z(8)); for (let i = 9; i < 15; i++) f(14 - i, 8, z(i));
      for (let i = 0; i < 8; i++) f(t - 1 - i, 8, z(i)); for (let i = 8; i < 15; i++) f(8, t - 15 + i, z(i)); f(8, t - 8, true);
    };
    formato(0);
    const cod = codigos(bytes, v); let i = 0;
    for (let der = t - 1; der >= 1; der -= 2) { if (der === 6) der = 5; for (let k = 0; k < t; k++) for (let j = 0; j < 2; j++) {
      const x = der - j, y = ((der + 1) & 2) === 0 ? t - 1 - k : k; if (!fijo[y][x] && i < cod.length * 8) { m[y][x] = !!((cod[i >>> 3] >>> (7 - (i & 7))) & 1); i++; }
    } }
    const MASC = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
      (x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2];
    const tapar = (k) => { for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) if (!fijo[y][x] && MASC[k](x, y) === 0) m[y][x] = !m[y][x]; };
    const castigo = () => {
      let c = 0, osc = 0;
      for (const g of [(a, b) => m[a][b], (a, b) => m[b][a]]) for (let a = 0; a < t; a++) {
        let s = ''; for (let b = 0; b < t; b++) s += g(a, b) ? '1' : '0';
        for (const r of s.match(/0{5,}|1{5,}/g) || []) c += r.length - 2;
        for (let b = 0; b + 11 <= t; b++) { const w = s.slice(b, b + 11); if (w === '10111010000' || w === '00001011101') c += 40; }
      }
      for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) { if (m[y][x]) osc++; if (x && y && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) c += 3; }
      return c + Math.floor(Math.abs(osc * 20 - t * t * 10) / (t * t)) * 10;
    };
    let mejor = 0, min = Infinity;
    for (let k = 0; k < 8; k++) { tapar(k); formato(k); const c = castigo(); if (c < min) { min = c; mejor = k; } tapar(k); }
    tapar(mejor); formato(mejor);
    return m;
  }

  function svg(texto) {
    const m = matriz(texto), t = m.length + 8; let d = '';
    m.forEach((f, y) => f.forEach((o, x) => { if (o) d += `M${x + 4} ${y + 4}h1v1h-1z`; }));
    return `<svg viewBox="0 0 ${t} ${t}" role="img" aria-label="Código QR para pagar" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${t}v${t}H0z"/><path fill="#000" d="${d}"/></svg>`;
  }
  return { matriz, svg };
})();
