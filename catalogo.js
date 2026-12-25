/* Catálogo genérico: código de barras → nombre. Son 100 archivos chicos, separados por los dos últimos dígitos. */
const Catalogo = (() => {
  const CACHE = 'catalogo';
  const ruta = (n) => `catalogo/${n}.json`;
  const guardado = async (r) => { try { return await (await caches.open(CACHE)).match(r); } catch { return null; } };
  async function bajar(r) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 6000);
    try {
      const x = await fetch(r, { signal: ctl.signal, cache: 'no-cache' });
      if (!x.ok) return null;
      const d = await x.json();
      try { await (await caches.open(CACHE)).put(r, new Response(JSON.stringify(d))); } catch { /* sin espacio: igual sirve ahora */ }
      return d;
    } catch { return null; } finally { clearTimeout(t); }
  }
  /** Nombre del producto, o '' si no está. Primero mira en el teléfono y después en internet. */
  const nombre = (codigo) => Promise.race([buscar(codigo).catch(() => ''), new Promise((f) => setTimeout(() => f(''), 2500))]); // sin internet no hay que esperar
  async function buscar(codigo) {
    if (!/^\d{8,14}$/.test(codigo)) return '';
    const r = ruta(codigo.slice(-2)), g = await guardado(r), d = g ? await g.json() : await bajar(r);
    return (d && Object.hasOwn(d, codigo) && d[codigo]) || '';
  }
  /** Baja todo una vez por versión del catálogo, de fondo, para reconocer productos sin internet. */
  let bajando = false;
  async function preparar() {
    if (bajando) return; bajando = true;
    try {
      const x = await fetch(ruta('info'), { cache: 'no-cache' }); if (!x.ok) return;
      const info = await x.json(), g = await guardado(ruta('info'));
      if (g && (await g.json()).version === info.version) return;
      for (let i = 0; i < 100; i++) if (!await bajar(ruta(String(i).padStart(2, '0')))) return; // se retoma en la próxima apertura
      await (await caches.open(CACHE)).put(ruta('info'), new Response(JSON.stringify(info)));
    } catch { /* sin conexión */ } finally { bajando = false; }
  }
  return { nombre, preparar };
})();
