/* Lector de códigos EAN-13, EAN-8 y UPC-A. Usa el lector del teléfono si existe (Android) y si no, uno propio (iPhone). */
const Escaner = (() => {
  const ANCHOS = ['3211', '2221', '2122', '1411', '1132', '1231', '1114', '1312', '1213', '3112'].map((s) => [...s].map(Number));
  const PARIDAD = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

  /** UPC-A es un EAN-13 con cero adelante: se guarda siempre de una sola forma. */
  const normal = (c) => { c = String(c || '').replace(/[\s'-]/g, ''); return /^0\d{12}$/.test(c) ? c.slice(1) : c; };

  function verificador(d) {
    let s = 0;
    for (let i = d.length - 2, p = 3; i >= 0; i--, p = 4 - p) s += d[i] * p;
    return (10 - s % 10) % 10 === d[d.length - 1];
  }

  function digito(r, i, conG) {
    const t = r[i] + r[i + 1] + r[i + 2] + r[i + 3];
    let mejor = null, dist = 1.5;
    for (let n = 0; n < 10; n++) for (const g of conG ? [false, true] : [false]) {
      let d = 0;
      for (let k = 0; k < 4; k++) d += Math.abs(r[i + k] * 7 / t - ANCHOS[n][g ? 3 - k : k]);
      if (d < dist) { dist = d; mejor = { n, g }; }
    }
    return mejor && { ...mejor, t };
  }

  function probar(r, i, mitad) {
    const largo = 11 + mitad * 8, modulos = 11 + mitad * 14;
    if (i + largo > r.length) return null;
    let total = 0;
    for (let k = 0; k < largo; k++) total += r[i + k];
    const m = total / modulos, guia = (k) => r[i + k] > m * .35 && r[i + k] < m * 2;
    if ((i > 0 && r[i - 1] < m * 4) || !guia(0) || !guia(1) || !guia(2)) return null;
    const dig = []; let par = '';
    for (let k = 0; k < mitad * 2; k++) {
      const izq = k < mitad, d = digito(r, i + 3 + k * 4 + (izq ? 0 : 5), izq && mitad === 6);
      if (!d || Math.abs(d.t - 7 * m) > 2.2 * m) return null;
      dig.push(d.n); if (izq) par += d.g ? 'G' : 'L';
    }
    if (mitad === 6) { const p = PARIDAD.indexOf(par); if (p < 0) return null; dig.unshift(p); }
    return verificador(dig) ? dig.join('') : null;
  }

  /** Busca un código en una línea de grises (0-255). */
  function linea(g) {
    const n = g.length, v = Math.max(8, n >> 4), ac = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) ac[i + 1] = ac[i] + g[i];
    const r = []; let negro = false, largo = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - v), b = Math.min(n, i + v + 1), b2 = g[i] < (ac[b] - ac[a]) / (b - a) - 6;
      if (b2 === negro) largo++; else { r.push(largo); negro = b2; largo = 1; }
    }
    r.push(largo); // r[0] siempre es claro: las barras están en los índices impares
    if (r.length % 2 === 0) r.push(0);
    const al = r.slice().reverse();
    for (const q of [r, al]) for (let i = 1; i < q.length; i += 2) { const c = probar(q, i, 6) || probar(q, i, 4); if (c) return c; }
    return null;
  }

  function cuadro(ctx, w, h) {
    for (let k = 0; k < 15; k++) {
      const y = Math.floor(h * (.3 + .4 * ((k * 7) % 15) / 14)), d = ctx.getImageData(0, y, w, 1).data, g = new Float32Array(w);
      for (let x = 0; x < w; x++) g[x] = d[x * 4] * .3 + d[x * 4 + 1] * .59 + d[x * 4 + 2] * .11;
      const c = linea(g);
      if (c) return c;
    }
    return null;
  }

  /* La cámara se pide una sola vez y queda encendida mientras se usa la app: cada pedido puede volver a preguntar el permiso. */
  let stream = null, pidiendo = null, vivo = 0, donde = null, nativo;
  const sirve = () => !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live');

  function encender() {
    if (sirve()) return Promise.resolve(stream);
    if (!navigator.mediaDevices) return Promise.reject(new Error('Este navegador no permite usar la cámara'));
    pidiendo ||= navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } })
      .then((s) => (stream = s)).finally(() => { pidiendo = null; });
    return pidiendo;
  }

  /** Muestra la cámara en ese video y avisa cada código. Si ya estaba leyendo ahí, no hace nada. */
  async function mirar(video, alLeer) {
    if (donde === video && sirve()) return;
    const turno = ++vivo; donde = video; tiempo = -1; desde = Date.now();
    try {
      const s = await encender();
      if (turno !== vivo) return;
      if (video.srcObject !== s) video.srcObject = s;
      await video.play().catch((e) => { if (e.name !== 'AbortError') throw e; });
      if (nativo === undefined) {
        nativo = null;
        try {
          const f = 'BarcodeDetector' in window ? await BarcodeDetector.getSupportedFormats() : [];
          if (f.includes('ean_13')) nativo = new BarcodeDetector({ formats: f.filter((x) => ['ean_13', 'ean_8', 'upc_a'].includes(x)) });
        } catch { /* se usa el propio */ }
      }
    } catch (e) { if (turno === vivo) { donde = null; throw e; } return; }
    const cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
    let anterior = '', ultimo = '', cuando = 0;
    const paso = async () => {
      if (turno !== vivo) return;
      let c = null;
      if (video.videoWidth && !document.hidden) {
        try {
          if (nativo) c = ((await Promise.race([nativo.detect(video), new Promise((f) => setTimeout(() => f([]), 1500))]))[0] || {}).rawValue || null;
          else {
            cv.width = Math.min(1280, video.videoWidth); cv.height = Math.round(video.videoHeight * cv.width / video.videoWidth);
            ctx.drawImage(video, 0, 0, cv.width, cv.height); c = cuadro(ctx, cv.width, cv.height);
          }
        } catch { c = null; }
      }
      if (turno !== vivo) return;
      if (c) {
        c = normal(c); const t = Date.now();
        // Dos lecturas iguales seguidas para aceptar; el mismo código recién vuelve a contar si se alejó 1,5 s.
        if (c === ultimo && t - cuando < 1500) cuando = t;
        else if (c === anterior) { ultimo = c; cuando = t; anterior = ''; alLeer(c); }
        else anterior = c;
      }
      setTimeout(paso, 90);
    };
    paso();
  }

  /* El teléfono puede dejar la imagen congelada (al abrir el centro de control, por ejemplo) sin avisar.
     Si no llegan imágenes nuevas: primero se reanuda, después se vuelve a encender y, si sigue, se avisa. */
  let tiempo = -1, desde = 0, intento = 0, alTrabarse = null;
  setInterval(() => {
    const ahora = Date.now();
    if (!donde || !stream || document.hidden) { desde = ahora; return; }
    if (tiempo < 0) { tiempo = donde.currentTime; return; } // recién encendida: todavía no prueba que se mueva
    if (donde.currentTime !== tiempo && sirve()) { tiempo = donde.currentTime; desde = ahora; intento = 0; return; }
    const quieta = ahora - desde;
    if (intento === 0 && quieta > 2000) { intento = 1; donde.play().catch(() => {}); }
    else if (intento === 1 && quieta > 4000) { intento = 2; alTrabarse?.(false); }
    else if (intento === 2 && quieta > 6000) { intento = 3; alTrabarse?.(true); }
  }, 500);

  /** Deja de leer, sin apagar la cámara. */
  function parar() { vivo++; donde = null; }
  function apagar() { parar(); if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; pidiendo = null; }
  /** Al volver a la app, el teléfono puede haber cortado la cámara. */
  const cortada = () => !!stream && (!sirve() || stream.getVideoTracks()[0].muted);

  return { mirar, parar, apagar, cortada, normal, linea, reiniciar: () => { apagar(); intento = 0; }, siSeTraba: (f) => { alTrabarse = f; } };
})();
