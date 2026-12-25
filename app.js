'use strict';
/* Caja del kiosco. Todo se guarda primero en el teléfono; después se envía a Google Sheets. */

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pesos = (n) => (n < 0 ? '−$' : '$') + Math.abs(n).toLocaleString('es-AR', { maximumFractionDigits: 2, minimumFractionDigits: n % 1 ? 2 : 0 });
const cifra = (n) => n.toLocaleString('es-AR', { maximumFractionDigits: 3 });
const plano = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const r2 = (n) => Math.round((n + 1e-9) * 100) / 100;
const r6 = (n) => Math.round(n * 1e6) / 1e6;
const hora = (f) => new Date(f).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const nuevoId = (p) => p + '-' + Date.now().toString(36) + '-' + [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Entiende "1.500", "1500", "1.500,50" y "1500.5". */
function leerNum(s) {
  s = String(s ?? '').replace(/[$\s]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^-?(\d+\.?\d*|\.\d+)$/.test(s) ? parseFloat(s) : NaN;
}

/* ───────────── Memoria del teléfono ───────────── */

const mem = {
  leer(k, def) { try { return JSON.parse(localStorage.getItem('caja.' + k)) ?? def; } catch { return def; } },
  poner(k, v) { localStorage.setItem('caja.' + k, JSON.stringify(v)); },
};
const VACIO = { usuario: null, productos: [], clientes: [], tickets: [], cfg: {}, sinReg: [], propio: null };
let conexion = mem.leer('conexion', null);
let base = mem.leer('base', VACIO);           // última foto que mandó Google
let cola = mem.leer('cola', []);              // operaciones todavía sin enviar
let rechazos = mem.leer('rechazos', []);
let carrito = mem.leer('carrito', []);
let qr = mem.leer('qr', null);                // cobro con QR en curso: sobrevive si se cierra la app
// Al abrir, la venta empieza vacía. Un ticket que quedó sin cobrar se ofrece aparte, por si el teléfono cerró la app en medio de una venta.
let pendiente = mem.leer('pendiente', null);
if (carrito.length && !qr) { pendiente = { items: carrito, f: mem.leer('carritoF', Date.now()) }; carrito = []; mem.poner('pendiente', pendiente); mem.poner('carrito', carrito); }
if (pendiente && Date.now() - pendiente.f > 12 * 3600e3) pendiente = null;
function dejarPendiente() { pendiente = null; mem.poner('pendiente', null); }
let sueltos = mem.leer('sueltos', []);        // QR abandonados sin poder cancelarlos
let E = VACIO, prod = {}, cli = {};           // lo que se ve: base + cola
let vista = 'vender', busca = '', enviando = false, problema = '', detalleError = '';

function rearmar() {
  E = structuredClone(base); E.sinReg ||= []; E.propio ||= { avisos: [], ficha: null };
  prod = Object.fromEntries(E.productos.map((p) => [p.id, p]));
  cli = Object.fromEntries(E.clientes.map((c) => [c.id, c]));
  cola.forEach(aplicar);
}

/** Muestra al instante el efecto de una operación; Google después confirma el valor definitivo. */
function aplicar(op) {
  const d = op.datos;
  if (op.tipo === 'venta') {
    let t = 0;
    const i = d.items.map((x) => {
      const p = prod[x.id], env = p && p.de ? prod[p.de] : p, sub = r2(x.cant * x.precio);
      if (env && env.cs) env.st = r6(env.st - x.cant / (p.de ? Math.max(1, p.ue) : 1));
      if (x.cod) E.sinReg = [...E.sinReg.filter((s) => s.cod !== x.cod), { cod: x.cod, n: x.desc, pr: x.precio, id: x.id, f: op.fecha }];
      t += sub; return [x.cant, x.desc, sub];
    });
    t = r2(t);
    if (d.metodo === 'Fiado' && cli[d.idCliente]) cli[d.idCliente].s = r2(cli[d.idCliente].s + t);
    E.tickets.push({ id: op.id, f: op.fecha, v: E.usuario.n, c: d.canal, m: d.metodo, cl: d.idCliente, t, e: 'Cerrado', i, pend: true, sc: d.metodo === 'Mercado Pago' && !d.confirmado });
  } else if (op.tipo === 'anular') {
    const t = E.tickets.find((x) => x.id === d.idTicket);
    if (t && t.e !== 'Anulado') { t.e = 'Anulado'; t.pend = true; if (t.m === 'Fiado' && cli[t.cl]) cli[t.cl].s = r2(cli[t.cl].s - t.t); }
  } else if (op.tipo === 'ajuste') {
    const p = prod[d.idProducto]; if (p) { p.st = r6(p.st + d.delta); p.cs = true; }
  } else if (op.tipo === 'producto') {
    let p = prod[d.id];
    if (!p) { p = { id: d.id, n: '', cb: '', cat: '', pr: 0, py: 0, st: 0, cs: false, de: '', ue: 0, pl: false, br: false, act: true }; E.productos.push(p); prod[p.id] = p; }
    const k = { Nombre: 'n', Codigo_Barras: 'cb', Categoria: 'cat', Precio_Mostrador: 'pr', Controla_Stock: 'cs', Sale_De: 'de', Unidades_Por_Envase: 'ue',
      Precio_Libre: 'pl', Boton_Rapido: 'br', Costo_Compra: 'co', Publicar_PedidosYa: 'pub', SKU_PedidosYa: 'sku', Activo: 'act' };
    for (const c in d.campos) p[k[c]] = d.campos[c];
    if ('Precio_Mostrador' in d.campos) p.py = precioPY(p.pr);
  } else if (op.tipo === 'cliente') {
    const c = cli[d.id];
    if (c) { c.n = d.nombre; c.tel = d.telefono; } else { const n = { id: d.id, n: d.nombre, tel: d.telefono, s: d.saldoInicial || 0 }; E.clientes.push(n); cli[n.id] = n; }
  } else if (op.tipo === 'ficha') {
    E.propio.ficha = { q: d.que, f: op.fecha };
  } else if (op.tipo === 'leido') {
    E.propio.avisos.forEach((a) => { if (d.ids.includes(a.id)) a.l = true; });
  } else if (op.tipo === 'aviso') {
    E.sinReg = E.sinReg.filter((s) => s.cod !== d.cod);
  } else if (op.tipo === 'pago') {
    if (cli[d.idCliente]) cli[d.idCliente].s = r2(cli[d.idCliente].s - d.monto);
  }
}

function precioPY(p) {
  const c = E.cfg, q = 1 - c.com * (1 + c.iva) - c.otros;
  return p > 0 && q > 0 ? r2(Math.ceil(p / q / (c.red || 1) - 1e-9) * (c.red || 1)) : 0;
}

/** Guarda la operación en el teléfono. Si no se puede guardar, avisa y no la da por hecha. */
function registrar(tipo, datos, id, fecha = Date.now()) {
  const op = { id, tipo, fecha, datos };
  try { mem.poner('cola', [...cola, op]); } catch { avisar('El teléfono no tiene espacio: NO se guardó.'); return false; }
  cola.push(op); aplicar(op); sincronizar();
  return true;
}

/* ───────────── Sincronización ───────────── */

async function llamar(datos, ms = 60000) {
  const ctl = new AbortController(); if (datos.ops) cortarEnvio = () => ctl.abort();
  const reloj = setTimeout(() => ctl.abort(), ms);
  try {
    // text/plain evita una consulta previa que Google no admite.
    const r = await fetch(conexion.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ clave: conexion.clave, ...datos }), signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(reloj); }
}

let repetir = false, cortarEnvio = null;
/** Al volver internet, el envío que quedó colgado se corta y se hace de nuevo: Google no duplica. */
function volvioInternet() { if (enviando) { repetir = true; cortarEnvio?.(); } else sincronizar(); }
async function sincronizar() {
  if (!conexion) return;
  if (enviando) { repetir = true; return; }
  enviando = true; repetir = false;
  let avance = false;
  const ops = cola.slice(0, 50);
  try {
    const j = await llamar({ ops });
    if (!j.ok) { problema = j.auth === false ? 'Clave rechazada' : 'Error de Google'; detalleError = String(j.error || ''); console.error(j.error); if (j.auth === false && base.usuario && !$('dialog[open]')) reentrar(); }
    else if (j.productos.some((p) => !p.id)) { problema = 'Error de Google'; detalleError = 'La planilla tiene productos sin ID. Hay que actualizar el código de Google.'; }
    else {
      problema = '';
      const fin = {};
      j.resultados.forEach((x) => { if (x.ok || !x.reintentar) fin[x.id] = x; });
      ops.forEach((o) => { if (fin[o.id] && !fin[o.id].ok) rechazos.push({ op: o, error: fin[o.id].error }); });
      avance = Object.keys(fin).length > 0;
      cola = cola.filter((o) => !fin[o.id]);
      base = { usuario: j.usuario, productos: j.productos, clientes: j.clientes, tickets: j.tickets, cfg: j.cfg, sinReg: j.sinReg || [], propio: j.propio || null };
      mem.poner('rechazos', rechazos); mem.poner('cola', cola);
      try { mem.poner('base', base); } catch { /* la foto se vuelve a bajar; las ventas ya están guardadas */ }
      rearmar(); refrescar();
    }
  } catch { problema = 'Sin conexión'; }
  enviando = false; pintarEstado();
  if (!problema && sueltos.length) revisarSueltos();
  if (problema ? repetir : repetir || (avance && cola.length)) problema ? setTimeout(sincronizar, 1500) : sincronizar();
}

function pintarEstado() {
  const b = $('#estado'), n = cola.length;
  b.className = rechazos.length || problema === 'Clave rechazada' ? 'error' : problema || n ? 'espera' : '';
  const avisos = pendientes(); $('#menu').classList.toggle('hay', avisos > 0); $('#menu').dataset.n = avisos;
  b.textContent = rechazos.length ? `${rechazos.length} con error` : [problema, n ? `${n} por enviar` : ''].filter(Boolean).join(' · ') || 'Al día';
}

/* ───────────── Pantallas ───────────── */

function pintar() {
  const dentro = conexion && base.usuario, lector = !!dentro && vista === 'vender';
  document.body.className = lector ? 'lector' : '';
  $('#barra').hidden = !dentro; $('#visor').hidden = !lector;
  $('#volver').hidden = lector; $('#menu').hidden = !lector;
  $('#cobro').hidden = !lector || !carrito.length;
  if (!dentro) { Escaner.parar(); $('#vista').innerHTML = vConectar(); return; }
  $('#vista').innerHTML = { vender: vVender, productos: vProductos, ventas: vVentas, informe: vInforme, personas: vPersonas, ajustes: vAjustes, perfil: vPerfil, cuentas: vCuentas, funciones: vFunciones, fiados: vFiados, calendario: vCalendario, avisos: vAvisos }[vista]();
  const sube = vista === 'calendario' && calDe ? 'personas' : ['perfil', 'personas', 'cuentas', 'funciones'].includes(vista) && E.usuario.admin ? 'ajustes' : 'vender';
  $('#volver').dataset.v = sube; $('#volver').lastChild.textContent = { vender: 'Lector', ajustes: 'Ajustes', personas: 'Personas' }[sube];
  if (vista === 'informe') traerInforme(); else if (vista === 'personas') traerPersonas(); else if (vista === 'cuentas') traerAjustes(); else if (vista === 'calendario') traerCalendario(); else if (vista === 'avisos') marcarLeidos();
  pintarLista(); pintarEstado();
  if (lector) mirarCaja(); else if (!$('#cam').open) Escaner.parar();
}

/** Repinta sin perder lo que se está escribiendo. */
function refrescar() {
  if (vista === 'informe' && rehacerInforme && !cola.length) { rehacerInforme = false; traerInforme(); }
  if (vista === 'calendario' && rehacerCal && !cola.length) { rehacerCal = false; traerCalendario(); }
  if (['personas', 'ajustes', 'perfil', 'cuentas', 'calendario'].includes(vista) || (vista === 'informe' && parteInforme !== 'Fiados')) return pintarEstado();
  if (!$('#busca')) return pintar();
  pintarLista(); pintarEstado();
  if (vista === 'vender') pintarCarrito();
}

/** La invitación junta la dirección del negocio y la clave de la persona. Se puede pegar el mensaje entero. */
function armarInvitacion(clave) {
  const m = /^https:\/\/script\.google\.com\/macros\/s\/([\w-]+)\/exec$/.exec(conexion.url);
  return m ? `CAJA.${m[1]}.${clave}` : `CAJA!${encodeURIComponent(conexion.url)}!${clave}`;
}
function leerInvitacion(t) {
  const m = /CAJA\.([\w-]+)\.([0-9a-f]{32})\b/.exec(t || ''), o = /CAJA!([^!\s]+)!([0-9a-f]{32})\b/.exec(t || '');
  return m ? { url: `https://script.google.com/macros/s/${m[1]}/exec`, clave: m[2] } : o ? { url: decodeURIComponent(o[1]), clave: o[2] } : null;
}
const vConectar = () => `
  <h1>Conectar este teléfono</h1>
  <p>Pegá la invitación que te mandó quien administra el negocio. Se hace una sola vez.</p>
  <form data-f="conectar" class="campos">
    <label>Invitación<textarea name="codigo" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="CAJA…"></textarea></label>
    <details><summary>Soy el dueño: tengo la dirección y la clave</summary><div class="campos">
      <label>Dirección de la planilla<input name="url" type="url" autocomplete="off" placeholder="https://script.google.com/…/exec"></label>
      <label>Tu clave<input name="clave" type="password" autocomplete="off"></label></div></details>
    <button class="ppal">Conectar</button>
    <p id="falla" class="mal" role="alert"></p>
  </form>`;

const buscador = (txt) => `<div class="fila"><input id="busca" type="search" placeholder="${txt}" aria-label="${txt}" value="${esc(busca)}" autocomplete="off" enterkeyhint="search">
  <button class="ppal" data-a="escanear">Escanear</button></div>`;

const vVender = () => `<div class="fila"><input id="busca" type="search" placeholder="Sin código: buscá por nombre" aria-label="Buscar producto por nombre" value="${esc(busca)}" autocomplete="off" enterkeyhint="search"><button id="salir" data-a="salirBusca">Cancelar</button></div>
  <ul class="lista" id="lista"></ul>
  <div class="rapidos" id="rapidos"></div>
  <div id="carrito"></div>`;

const vProductos = () => `<div class="fila entre" style="margin-bottom:12px"><h1>Productos</h1><button data-a="nuevoProducto">Agregar</button></div>
  ${buscador('Buscar producto')}<ul class="lista" id="lista"></ul><button class="vaciar" id="eliminados" data-a="eliminados" hidden></button>`;

/** Se pueden sacar desde Ajustes. Si quedó gente debiendo, el dueño los sigue viendo hasta cobrar todo. */
const fia = () => E.cfg.fia !== false, medios = () => ['Efectivo', 'Mercado Pago', ...(fia() ? ['Fiado'] : [])];
const verFiados = () => fia() || (E.usuario.admin && E.clientes.some((c) => c.s > 0));
function vFiados() {
  const l = [...E.clientes].sort((a, b) => b.s - a.s || a.n.localeCompare(b.n)), t = l.reduce((s, c) => s + Math.max(0, c.s), 0);
  return `<div class="fila entre"><h1>Fiados</h1><button data-a="nuevoCliente">Agregar cliente</button></div>
    <p>Te deben en total <strong class="num">${pesos(t)}</strong></p>
    ${l.length ? `<ul class="lista">${l.map((c) => `<li><button class="item" data-a="cliente" data-id="${esc(c.id)}"><span>${esc(c.n)}</span>
      <span class="num ${c.s > 0 ? 'debe' : 'suave'}">${c.s < 0 ? 'A favor ' + pesos(-c.s) : pesos(c.s)}</span></button></li>`).join('')}</ul>`
    : '<p class="vacio">Todavía no hay clientes. Agregá el primero para poder vender fiado.</p>'}`;
}

function vVentas() {
  const hoy = new Date().toDateString(), l = [...E.tickets].sort((a, b) => b.f - a.f), dia = l.filter((t) => t.e === 'Cerrado' && new Date(t.f).toDateString() === hoy);
  const por = (k) => Object.entries(dia.reduce((o, t) => { o[t[k]] = (o[t[k]] || 0) + t.t; return o; }, {})).map(([n, v]) => `<dt>${esc(n)}</dt><dd class="num">${pesos(v)}</dd>`).join('');
  return `${rechazos.map((r, i) => `<div class="alerta"><strong>No se pudo registrar: ${esc(r.op.tipo)}</strong><br>${esc(r.error)}
      ${r.op.datos?.items ? '<br>' + esc(r.op.datos.items.map((x) => cifra(x.cant) + ' × ' + x.desc).join(', ')) : ''}<br><button data-a="descartar" data-i="${i}">Quitar aviso</button></div>`).join('')}
    <div class="fila entre"><h1>Hoy: <span class="num">${pesos(dia.reduce((s, t) => s + t.t, 0))}</span></h1><button data-a="ventaMano">Agregar venta</button></div>
    ${dia.length ? `<dl class="resumen">${por('m')}</dl><h2>Por vendedor</h2><dl class="resumen">${por('v')}</dl>` : ''}
    <h2>Últimas ventas</h2>
    ${l.length ? `<ul class="lista">${l.slice(0, 80).map((t) => `<li><button class="item" data-a="ticket" data-id="${esc(t.id)}"><span class="${t.e === 'Anulado' ? 'anulado' : ''}">
      ${esc(t.i.map((x) => x[1]).join(', ')) || 'Venta'}<small>${new Date(t.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} · ${esc(t.v)} · ${esc(t.m)}${t.cl && cli[t.cl] ? ' a ' + esc(cli[t.cl].n) : ''}${t.sc ? ' · sin confirmar' : ''}${t.pend ? ' · por enviar' : ''}</small></span>
      <span class="num ${t.e === 'Anulado' ? 'anulado' : ''}">${pesos(t.t)}</span></button></li>`).join('')}</ul>` : '<p class="vacio">Las ventas van a aparecer acá.</p>'}`;
}

const stockDe = (p) => {
  const e = p.de ? prod[p.de] : p;
  if (!e || !e.cs) return '';
  const suelto = !p.de && e.st > 0 && e.st % 1 ? E.productos.find((q) => q.de === p.id && q.ue > 1) : null;
  if (suelto) { const ent = Math.floor(e.st + 1e-6), r = Math.round((e.st - ent) * suelto.ue); return `Quedan ${cifra(ent)}${r ? ` + ${r} sueltos` : ''}`; }
  const n = p.de ? Math.floor(e.st * p.ue + 1e-6) : e.st;
  return `Quedan ${cifra(n)}`;
};

function buscar(q, filtro = () => true) {
  const ts = plano(q).split(/\s+/).filter(Boolean);
  return E.productos.filter((p) => filtro(p) && ts.every((t) => plano(p.n + ' ' + p.cat).includes(t) || p.cb.includes(t)))
    .sort((a, b) => plano(b.n).startsWith(ts[0] || '') - plano(a.n).startsWith(ts[0] || '') || a.n.localeCompare(b.n)); // primero los que empiezan así
}

const itemProd = (p, a) => `<li><button class="item" data-a="${a}" data-id="${esc(p.id)}"><span class="${p.act ? '' : 'anulado'}">${esc(p.n)}<small>${[stockDe(p), a === 'producto' && sueltoDe(p.id) ? `suelto ${pesos(sueltoDe(p.id).pr)}` : '', p.cb || p.de ? '' : 'sin código'].filter(Boolean).join(' · ')}</small></span>
  <span class="num">${p.pl ? 'Precio libre' : p.pr ? pesos(p.pr) : '<span class="mal">Sin precio</span>'}</span></button></li>`;

/** Resultados para vender. Si no existe, se vende igual y queda en Notificaciones. */
const paraVender = (q) => buscar(q, (p) => p.act).slice(0, 30).map((p) => itemProd(p, 'sumar')).join('')
  || `<li><button class="item" data-a="venderNombre" data-n="${esc(q.trim())}"><span>Vender “${esc(q.trim())}”<small>No está registrado: poné el precio y seguí</small></span></button></li>`;
/** Fila de Productos. El administrador, o quien tenga permiso, la desliza a la izquierda para eliminar. */
const puedeEliminar = () => E.usuario.elim ?? E.usuario.admin;
const filaProd = (p) => !puedeEliminar() ? itemProd(p, 'producto')
  : itemProd(p, 'producto').replace('<li>', '<li class="desliza">').replace('</li>', `<button class="borrar" data-a="eliminar" data-id="${esc(p.id)}" aria-label="Eliminar ${esc(p.n)}">Eliminar</button></li>`);
let verEliminados = false;
function pintarLista() {
  const ul = $('#lista'); if (!ul) return;
  if (vista === 'vender') {
    document.body.classList.toggle('conbusca', !!busca.trim());
    ul.innerHTML = busca.trim() ? paraVender(busca) : '';
    $('#rapidos').hidden = !!busca.trim();
    $('#rapidos').innerHTML = `<button data-a="varios">Varios<small>Precio libre</small></button>` + E.productos.filter((p) => p.br && p.act).sort((a, b) => a.n.localeCompare(b.n))
      .map((p) => `<button data-a="sumar" data-id="${esc(p.id)}">${esc(p.n)}<small class="num">${p.pl ? 'Precio libre' : pesos(p.pr)}</small></button>`).join('');
    pintarCarrito();
  } else {
    const fuera = E.productos.filter((p) => !p.act).length, l = [...new Set(buscar(busca, (p) => p.act !== verEliminados).map((p) => p.de && prod[p.de] ? prod[p.de] : p))].filter((p) => p.act !== verEliminados);
    if (verEliminados && !fuera) { verEliminados = false; return pintarLista(); }
    $('#eliminados').hidden = !fuera || !puedeEliminar(); $('#eliminados').textContent = verEliminados ? 'Volver a los productos' : `Ver eliminados (${fuera})`;
    ul.innerHTML = l.slice(0, 100).map((p) => verEliminados ? itemProd(p, 'recuperar').replace('<span class="num">', '<span class="num recupera">Recuperar</span><span hidden>') : filaProd(p)).join('') || `<li><p class="vacio">${busca ? 'No hay productos con ese nombre.' : 'Todavía no hay productos.'}</p></li>`;
    if (l.length > 100) ul.insertAdjacentHTML('beforeend', `<li><p class="vacio">Hay ${l.length - 100} más. Escribí para encontrarlos.</p></li>`);
  }
}

const total = () => r2(carrito.reduce((s, x) => s + r2(x.cant * x.precio), 0));

/** Si es un atado, su suelto; si es un suelto, su atado. */
const otraForma = (x) => { const p = prod[x.id]; return !p ? null : p.de ? (prod[p.de]?.act ? prod[p.de] : null) : sueltoDe(p.id); };
/** Lo último agregado va primero y en grande, como un cartel de precio, para que lo vea el cliente. */
const lineas = () => carrito.map((x, i) => `<li class="linea ${x === ultimo ? 'ultimo' : ''}"><span class="que">${esc(x.desc)}</span><strong class="num">${pesos(r2(x.cant * x.precio))}</strong>
    <span class="suave num">${x.cant === 1 ? '' : `${cifra(x.cant)} × ${pesos(x.precio)}`}${otraForma(x) ? `<button class="forma" data-a="forma" data-i="${i}">${prod[x.id].de ? 'Vender entero' : 'Vender suelto'}</button>` : ''}</span>
    <div class="cant"><button data-a="menos" data-i="${i}" aria-label="Quitar uno de ${esc(x.desc)}">−</button><button class="n num" data-a="cuantos" data-i="${i}" aria-label="Cambiar cantidad">${cifra(x.cant)}</button><button data-a="mas" data-i="${i}" aria-label="Agregar uno de ${esc(x.desc)}">+</button></div></li>`).reverse().join('');

let ultimo = null;
/** Pone la línea al final, para que el producto recién pasado quede arriba en pantalla. */
function agregarLinea(x) { carrito = carrito.filter((c) => c !== x); carrito.push(x); ultimo = x; }

function pintarCarrito() {
  const c = $('#carrito'); if (!c) return;
  mem.poner('carrito', carrito); if (carrito.length) mem.poner('carritoF', Date.now());
  if (!carrito.includes(ultimo)) ultimo = carrito[carrito.length - 1] || null;
  const q = !!busca.trim();
  c.hidden = q;
  c.innerHTML = carrito.length ? `<ul class="ticket">${lineas()}</ul><button class="vaciar" data-a="vaciar">Vaciar ticket</button>`
    : '<p class="vacio">Pasá un producto por la cámara.<br>El precio aparece acá.</p>' + (pendiente ? `<div class="pendiente"><p>Quedó un ticket sin cobrar de las ${hora(pendiente.f)}: <strong>${pesos(r2(pendiente.items.reduce((s, x) => s + r2(x.cant * x.precio), 0)))}</strong></p><div class="pie"><button data-a="descartarPend">Descartar</button><button data-a="seguirPend">Seguir con ese</button></div></div>` : '');
  $('#cobro').hidden = !carrito.length || q;
  const n = carrito.length;
  $('#cobro').innerHTML = `<div><span class="cuanto"><small>Total, ${n} ${n === 1 ? 'producto' : 'productos'}</small><span class="total" aria-live="polite">${pesos(total())}</span></span><button class="cobrar" data-a="cobrar">Cobrar</button></div>`;
}

/* ───────────── Ventanas ───────────── */

function abrirDlg(titulo, html) {
  const d = $('#dlg');
  d.innerHTML = `<div class="cierre"><h1 tabindex="-1">${esc(titulo)}</h1><button data-a="cerrar">Cerrar</button></div>${html}`;
  if (!d.open) d.showModal();
  d.scrollTop = 0; (d.querySelector('[autofocus]') || d.querySelector('h1')).focus();
}
function cerrar() { $('#dlg').close(); }
// El aviso de cierre llega tarde: si ya se abrió otra ventana, no hay que borrarla.
$('#dlg').addEventListener('close', () => {
  if ($('#dlg').open) return;
  if (qr) pintarQR(); else $('#dlg').innerHTML = ''; // un cobro abierto no se cierra por error
});
$('#dlg').addEventListener('cancel', (e) => { if (qr) e.preventDefault(); });

let relojAviso;
function avisar(t, deshacer, dura = 2600) {
  const a = $('#aviso'); a.textContent = t; a.classList.add('ver'); a.classList.toggle('boton', !!deshacer);
  if (deshacer) { const b = document.createElement('button'); b.textContent = 'Deshacer'; b.onclick = () => { a.classList.remove('ver', 'boton'); deshacer(); }; a.append(b); }
  clearTimeout(relojAviso); relojAviso = setTimeout(() => a.classList.remove('ver', 'boton'), deshacer ? 6000 : dura);
}

const alEnviar = {};
function pedir(titulo, campos, boton, fn) {
  alEnviar.pedir = fn;
  abrirDlg(titulo, `<form data-f="pedir">${campos}<p id="falla" class="mal" role="alert" hidden></p><button class="ppal">${boton}</button></form>`);
  $('#dlg input')?.focus();
}
const campo = (n, t, v = '', extra = '') => `<label>${t}<input name="${n}" value="${esc(v)}" autocomplete="off" ${extra}></label>`;
const DEC = 'inputmode="decimal"';
const tilde = (n, t, v) => `<label class="tilde"><input type="checkbox" name="${n}" ${v ? 'checked' : ''}>${t}</label>`;
const seg = (n, t, ops, v) => `<fieldset class="seg" data-seg="${n}"><legend>${t}</legend>${ops.map((o) => `<button type="button" data-a="seg" data-v="${o}" aria-pressed="${o === v}">${o}</button>`).join('')}</fieldset>`;
function falla(t) { const f = $('#dlg #falla') || $('#falla'); if (f) { f.hidden = false; f.textContent = t; } else avisar(t); return false; }

function elegirProducto(titulo, fn, filtro) {
  abrirDlg(titulo, `<div class="campos"><input id="elige" type="search" placeholder="Buscar producto" aria-label="Buscar producto" autocomplete="off"><ul class="lista" id="elegibles" style="margin:0"></ul></div>`);
  const ver = () => { $('#elegibles').innerHTML = buscar($('#elige').value, filtro).slice(0, 20).map((p) => itemProd(p, 'elegido')).join(''); };
  alEnviar.elegido = fn; $('#elige').oninput = ver; ver(); $('#elige').focus();
}

/* ───────────── Vender ───────────── */

function sumar(id, cuantos = 1, cod = '') {
  const p = prod[id]; if (!p) return avisar('No encontré ese producto. Tocá “Al día” para actualizar.');
  if (p.pl || !p.pr) return pedir(p.n, campo('precio', 'Precio', '', DEC + ' required'), 'Agregar', (f) => {
    const n = leerNum(f.precio); if (!(n > 0)) return falla('Escribí un precio mayor que cero.');
    agregarLinea({ id, desc: p.n, cant: 1, precio: n, libre: true, cod }); cerrar(); limpiarBusqueda();
  });
  const x = carrito.find((c) => c.id === id && !c.libre);
  if (x) { x.cant = r6(x.cant + cuantos); x.precio = p.pr; }
  if (x && cod) x.cod = cod;
  agregarLinea(x || { id, desc: p.n, cant: cuantos, precio: p.pr, cod });
  limpiarBusqueda();
}
/** En iPhone, tocar un resultado no cierra el teclado: hay que hacerlo acá para que vuelva la cámara. */
function limpiarBusqueda() { busca = ''; const b = $('#busca'); if (b) { b.value = ''; b.blur(); } document.body.classList.remove('buscando'); pintarLista(); }

function varios() {
  pedir('Varios', campo('precio', 'Precio', '', DEC + ' required') + campo('desc', 'Qué es (opcional)', '', 'maxlength="60"'), 'Agregar', (f) => {
    const n = leerNum(f.precio); if (!(n > 0)) return falla('Escribí un precio mayor que cero.');
    agregarLinea({ id: '', desc: f.desc.trim() || 'Varios', cant: 1, precio: n, libre: true }); cerrar(); pintarCarrito();
  });
}

let cobro = null;
function cobrar() { cobro = { metodo: 'Efectivo', cliente: '' }; pintarCobro(); }
const itemsCobro = () => carrito.map((x) => ({ id: x.id, desc: x.desc, cant: x.cant, precio: x.precio, ...(x.cod && { cod: x.cod }) }));
function pintarCobro() {
  const cs = [...E.clientes].sort((a, b) => a.n.localeCompare(b.n)), mp = cobro.metodo === 'Mercado Pago';
  abrirDlg('Cobrar', `<p class="cartel total">${pesos(total())}</p><form data-f="cobrar">
    ${seg('metodo', 'Paga con', medios(), cobro.metodo)}
    ${mp && !E.cfg.mpa ? `<p class="nota">El QR con el monto todavía no está activado${E.usuario.admin ? ': se activa en Menú > Ajustes' : ''}. Cobrá con el QR o alias de siempre y después finalizá.</p>` : ''}
    ${cobro.metodo === 'Fiado' ? `<label>Cliente<select name="cliente"><option value="">Elegí un cliente</option>${cs.map((c) => `<option value="${esc(c.id)}" ${c.id === cobro.cliente ? 'selected' : ''}>${esc(c.n)} (${c.s < 0 ? 'a favor ' + pesos(-c.s) : 'debe ' + pesos(c.s)})</option>`).join('')}</select></label>
      <button type="button" data-a="clienteEnCobro">Cliente nuevo</button>` : ''}
    <p id="falla" class="mal" role="alert" hidden></p>
    <button class="ppal">${mp && E.cfg.mpa ? 'Mostrar QR' : 'Finalizar venta'}</button></form>`);
}
function finalizar() {
  const metodo = cobro.metodo;
  if (!medios().includes(metodo)) return falla('Los fiados están desactivados.');
  if (metodo === 'Fiado' && !cli[cobro.cliente]) return falla('Elegí a quién le fiás.');
  const items = itemsCobro(), t = total();
  if (metodo === 'Mercado Pago' && E.cfg.mpa) return cobrarConQR(items, t);
  if (!items.length || !registrar('venta', { canal: 'Mostrador', metodo, idCliente: metodo === 'Fiado' ? cobro.cliente : '', items }, nuevoId('T'))) return;
  ventaLista(t);
}
function ventaLista(t) { dejarPendiente(); carrito = []; ultimo = null; mem.poner('carrito', carrito); cerrar(); pintar(); avisar(`Venta guardada: ${pesos(t)}`); }

/* ───────────── Venta a mano: para pasar lo anotado en papel ───────────── */

let mano = null; // si se cierra la ventana sin guardar, lo cargado sigue ahí al volver a abrirla
const paraCampo = (f) => { const d = new Date(f); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const conComa = (n) => String(n || '').replace('.', ',');
function ventaMano() {
  mano ||= { f: '', items: [], metodo: 'Efectivo', cliente: '' };
  if (!medios().includes(mano.metodo)) mano.metodo = 'Efectivo';
  abrirDlg('Agregar venta', `<form data-f="mano">
    <label>Cuándo fue<input name="f" type="datetime-local" required value="${mano.f || paraCampo(Date.now())}"></label>
    <label>Qué se vendió<input id="manoBusca" type="search" placeholder="Escribí el producto" autocomplete="off" enterkeyhint="search"></label>
    <ul class="lista" id="manoLista"></ul><div id="manoItems"></div>
    ${seg('metodo', 'Pagó con', medios(), mano.metodo)}
    <label id="manoCliente" ${mano.metodo === 'Fiado' ? '' : 'hidden'}>Cliente<select name="cli"><option value="">Elegí un cliente</option>${[...E.clientes].sort((a, b) => a.n.localeCompare(b.n)).map((c) => `<option value="${esc(c.id)}" ${c.id === mano.cliente ? 'selected' : ''}>${esc(c.n)}</option>`).join('')}</select></label>
    <p class="suave" style="margin:0">Descuenta el stock de los productos cargados.</p>
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal" id="manoGuardar"></button></form>`);
  pintarManoItems();
}
function pintarManoLista() {
  const q = $('#manoBusca').value.trim();
  $('#manoLista').innerHTML = !q ? '' : buscar(q, (p) => p.act).slice(0, 6).map((p) => itemProd(p, 'manoSumar')).join('')
    + `<li><button type="button" class="item" data-a="manoSumar" data-n="${esc(q)}"><span>Usar “${esc(q)}”<small>Sin cargarlo como producto</small></span></button></li>`;
}
function pintarManoItems() {
  $('#manoItems').innerHTML = mano.items.map((x, i) => `<fieldset class="manolinea"><legend>${esc(x.desc)}</legend><label>Cantidad<input data-mano="cant" data-i="${i}" value="${esc(x.cant)}" ${DEC}></label>
    <label>Precio de cada uno<input data-mano="precio" data-i="${i}" value="${esc(x.precio)}" ${DEC}></label><button type="button" class="peligro" data-a="manoQuitar" data-i="${i}">Quitar</button></fieldset>`).join('');
  pintarManoTotal();
}
function pintarManoTotal() {
  const t = r2(mano.items.reduce((s, x) => s + r2(leerNum(x.cant) * leerNum(x.precio)), 0));
  $('#manoGuardar').textContent = t > 0 ? `Guardar venta de ${pesos(t)}` : 'Guardar venta';
}
function guardarMano(f) {
  const cuando = new Date(f.f).getTime(), fiado = mano.metodo === 'Fiado';
  if (!cuando) return falla('Completá cuándo fue la venta.');
  if (cuando > Date.now() + 60000) return falla('Esa fecha todavía no llegó.');
  if (!mano.items.length) return falla('Agregá al menos un producto.');
  const items = mano.items.map((x) => ({ id: x.id, desc: x.desc, cant: leerNum(x.cant), precio: leerNum(x.precio) })), malo = items.find((x) => !(x.cant > 0) || !(x.precio > 0));
  if (malo) return falla(`Revisá la cantidad y el precio de ${malo.desc}.`);
  if (fiado && !cli[mano.cliente]) return falla('Elegí a quién le fiaste.');
  if (!registrar('venta', { canal: 'Mostrador', metodo: mano.metodo, idCliente: fiado ? mano.cliente : '', items }, nuevoId('T'), Math.min(cuando, Date.now()))) return;
  mano = null; cerrar(); pintar(); avisar('Venta agregada');
}

/* ───────────── Cobro con QR de Mercado Pago ───────────── */

function guardarQR(x) { qr = x; mem.poner('qr', qr); }
function cobrarConQR(items, t) { guardarQR({ id: nuevoId('T'), items, total: t, estado: 'creando' }); pintarQR(); crearQR(); }

async function crearQR() {
  const mio = qr; mio.estado = 'creando'; mio.error = ''; pintarQR();
  try {
    const j = await llamar({ mp: { accion: 'crear', id: mio.id, total: mio.total } }, 30000);
    if (qr !== mio) return;
    if (!j.ok) throw Object.assign(new Error(j.error), { visible: true });
    Object.assign(mio, { orden: j.orden, datos: j.qr, estado: 'esperando' }); guardarQR(mio); pintarQR(); vigilarQR();
  } catch (e) { if (qr === mio) { mio.estado = 'fallo'; mio.error = e.visible ? e.message : 'No hay conexión para generar el QR.'; pintarQR(); } }
}

let vigilando = false;
async function vigilarQR() {
  if (vigilando) return;
  vigilando = true;
  while (qr && qr.orden) {
    await new Promise((f) => setTimeout(f, 3000));
    const mio = qr;
    if (document.hidden || !mio || !mio.orden || mio.estado === 'cancelando') continue;
    try { const j = await llamar({ mp: { accion: 'estado', orden: mio.orden } }, 20000); if (qr === mio) estadoQR(j); }
    catch { if (qr === mio) textoQR('Sin conexión: no puedo confirmar el pago. Sigo intentando…'); }
  }
  vigilando = false;
}

function estadoQR(j) {
  if (!j.ok) return textoQR('No pude consultar el pago. Sigo intentando…');
  if (j.estado === 'processed') return terminarQR(true);
  if (j.estado === 'expired' || j.estado === 'canceled') { Object.assign(qr, { orden: null, datos: null, id: nuevoId('T'), estado: 'fallo', error: j.estado === 'expired' ? 'El QR venció sin que se pagara.' : 'El cobro se canceló.' }); guardarQR(qr); return pintarQR(); }
  textoQR('Esperando el pago…');
}

function terminarQR(confirmado) {
  const q = qr;
  if (!registrar('venta', { canal: 'Mostrador', metodo: 'Mercado Pago', idCliente: '', items: q.items, orden: q.orden || '', confirmado }, q.id)) return;
  guardarQR(null); ventaLista(q.total);
  if (confirmado) { pip(); abrirDlg('Pago recibido', `<p class="total pagado">${pesos(q.total)}</p><button class="ppal ancho" data-a="cerrar">Listo</button>`); }
}

async function cancelarQR() {
  const mio = qr;
  if (!mio.orden) { guardarQR(null); return pintarCobro(); }
  mio.estado = 'cancelando'; pintarQR();
  try {
    const j = await llamar({ mp: { accion: 'cancelar', orden: mio.orden } }, 30000);
    if (qr !== mio) return;
    if (j.ok && (j.estado === 'canceled' || j.estado === 'expired')) { guardarQR(null); return pintarCobro(); }
    mio.estado = 'esperando'; pintarQR(); estadoQR(j); // si justo pagó, la venta se registra
  } catch { if (qr === mio) { mio.estado = 'trabado'; pintarQR(); } }
}

/** Sin conexión no se puede anular el QR: se deja anotado y después se verifica que nadie lo haya pagado. */
function soltarQR() { sueltos.push({ orden: qr.orden, total: qr.total, items: qr.items }); mem.poner('sueltos', sueltos); guardarQR(null); pintarCobro(); }
let revisando = false;
async function revisarSueltos() {
  if (revisando) return;
  revisando = true;
  try {
    for (const x of [...sueltos]) {
      const j = await llamar({ mp: { accion: 'cancelar', orden: x.orden } }, 30000);
      if (!j.ok || !['canceled', 'expired', 'processed', 'refunded'].includes(j.estado)) continue;
      if (j.estado === 'processed') { rechazos.push({ op: { tipo: 'cobro de Mercado Pago', datos: { items: x.items } }, error: `Pagaron ${pesos(x.total)} con un QR que habías dejado. Revisá si esa venta se cobró dos veces.` }); mem.poner('rechazos', rechazos); }
      sueltos = sueltos.filter((y) => y !== x); mem.poner('sueltos', sueltos);
    }
  } catch { /* se reintenta en la próxima sincronización */ }
  revisando = false; pintarEstado();
}

function textoQR(t) { const e = $('#qrEstado'); if (e && e.textContent !== t) e.textContent = t; }
function pintarQR() {
  const q = qr, ocupado = q.estado === 'creando' || q.estado === 'cancelando', seguro = 'Registrar sin confirmar';
  $('#dlg').innerHTML = `<div class="cobroqr"><h1>${q.datos ? 'Escaneá para pagar' : 'Mercado Pago'}</h1><p class="total">${pesos(q.total)}</p>
    ${q.datos ? `<div class="qr">${QR.svg(q.datos)}</div>` : ''}
    <p id="qrEstado" role="status" class="${q.error ? 'mal' : ''}">${esc(q.error || { creando: 'Generando el QR…', cancelando: 'Cancelando el cobro…', trabado: 'Sin conexión: no pude anular el QR. Si el cliente todavía no pagó, pedile que no lo use.' }[q.estado] || 'Esperando el pago…')}</p>
    ${q.estado === 'fallo' ? '<button class="ppal ancho" data-a="reintentarQR">Generar QR de nuevo</button>' : ''}
    ${q.estado === 'trabado' ? '<button class="ppal ancho" data-a="soltarQR">Cobrar de otra forma igual</button>' : ''}
    <div class="pie"><button data-a="cancelarQR" ${ocupado ? 'disabled' : ''}>${q.orden ? 'Cancelar cobro' : 'Volver'}</button>
    ${q.orden ? `<button data-a="sinConfirmar" ${ocupado ? 'disabled' : ''}>${seguro}</button>` : ''}</div></div>`;
  if (!$('#dlg').open) $('#dlg').showModal();
  $('#dlg').scrollTop = 0;
  navigator.wakeLock?.request('screen').catch(() => {}); // que no se apague mientras el cliente paga
}

/* ───────────── Escáner ───────────── */

let audio = null;
/** El teléfono solo deja sonar después del primer toque en la pantalla. */
document.addEventListener('pointerdown', () => { try { audio ||= new AudioContext(); if (audio.state !== 'running') audio.resume(); } catch { /* sin sonido */ } });
function pip() {
  try { if (audio?.state === 'running') { const o = audio.createOscillator(), g = audio.createGain(); g.gain.value = .15; o.frequency.value = 1400; o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + .08); } } catch { /* sin sonido */ }
  navigator.vibrate?.(60);
}
function destello(visor) { visor.classList.remove('leyo'); void visor.offsetWidth; visor.classList.add('leyo'); }
const sinCamara = (e) => e.name === 'NotAllowedError' ? 'La cámara no tiene permiso. Tocá el botón y elegí Permitir.' : 'No pude encender la cámara. Mientras tanto, buscá por nombre.';

/** El lector de la pantalla principal: siempre encendido, sin tocar nada. */
async function mirarCaja() {
  if ($('#cam').open) return;
  const texto = $('#visorTexto'), boton = $('#prender');
  try {
    await Escaner.mirar($('#video'), (c) => { if ($('#dlg').open || $('#cam').open) return; pip(); destello($('#visor')); codigoLeido(c); });
    texto.textContent = ''; boton.hidden = true; $('#visor').classList.remove('apagado');
  } catch (e) { texto.textContent = sinCamara(e); boton.hidden = false; $('#visor').classList.add('apagado'); }
}
/** Lee un solo código, para cargar o buscar un producto. */
async function escanear(alLeer) {
  $('#camTexto').textContent = 'Apuntá al código de barras'; if (!$('#cam').open) $('#cam').showModal();
  try { await Escaner.mirar($('#video2'), (c) => { pip(); alLeer(c); }); } catch (e) { $('#camTexto').textContent = sinCamara(e); }
}
$('#cam').addEventListener('close', () => { if ($('#cam').open) return; if (vista === 'vender' && base.usuario) mirarCaja(); else Escaner.parar(); });

// La imagen quedó congelada: se vuelve a encender una vez y, si no alcanza, queda el botón a mano.
Escaner.siSeTraba((insistio) => {
  Escaner.apagar();
  if ($('#cam').open) { $('#cam').close(); return avisar('La cámara se cortó. Probá de nuevo.'); }
  if (vista !== 'vender' || !base.usuario) return;
  if (!insistio) return mirarCaja();
  $('#visorTexto').textContent = 'La cámara se detuvo.'; $('#prender').hidden = false; $('#visor').classList.add('apagado');
});

const porCodigo = (c) => E.productos.find((p) => p.cb && Escaner.normal(p.cb) === c);
function codigoLeido(c) {
  const p = porCodigo(c);
  if (vista === 'productos') { if ($('#cam').open) $('#cam').close(); return p ? editarProducto(p.id) : codigoNuevo(c); }
  if (busca) limpiarBusqueda(); // pasar un producto siempre vuelve al ticket
  if (!p) return venderSinRegistrar(c);
  if (!p.act) return avisar(`${p.n} está eliminado. ${puedeEliminar() ? 'Se recupera desde Productos.' : 'Lo puede recuperar el administrador.'}`);
  sumar(p.id);
  $('#vista').scrollTop = 0;
}

/** Productos propios, todavía sin código, que se parecen a ese nombre. */
function parecidos(nombre) {
  const de = (t) => plano(t).split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !/^\d/.test(w)), ts = de(nombre);
  return E.productos.filter((p) => p.act && !p.cb && !p.de).map((p) => ({ p, v: de(p.n).reduce((s, w) => s + (ts.some((t) => t.startsWith(w) || w.startsWith(t)) ? w.length : 0), 0) }))
    .filter((x) => x.v).sort((a, b) => b.v - a.v || a.p.n.length - b.p.n.length).slice(0, 4).map((x) => x.p);
}
const listaParecidos = (l, a, c) => `<ul class="lista" style="margin:0">${l.map((p) => itemProd(p, a).replace('<button ', `<button type="button" data-c="${esc(c)}" `)).join('')}</ul>`;

let turnoCodigo = 0;
/** El lector solo vende: si el código no está registrado, alcanza con el precio y queda anotado en Notificaciones. */
async function venderSinRegistrar(c, nombre = '') {
  const ya = c && carrito.find((x) => x.cod === c);
  if (ya) { ya.cant = r6(ya.cant + 1); agregarLinea(ya); return pintarCarrito(); }
  const turno = ++turnoCodigo, s = E.sinReg.find((x) => x.cod === c);
  if (s?.n && !s.n.startsWith('Código ')) nombre = s.n;
  abrirDlg('Todavía no está registrado', `<form data-f="sinReg" data-c="${esc(c)}"><p style="margin:0">Poné el precio y seguí vendiendo. Queda anotado en Notificaciones para registrarlo después.</p>
    ${campo('precio', 'Precio', s ? conComa(s.pr) : '', DEC + ' required autofocus')}${campo('desc', 'Qué es (opcional)', nombre, 'maxlength="100"')}
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Agregar al ticket</button><div id="parecidos"></div></form>`);
  if (!c) return;
  if (!nombre) nombre = await Catalogo.nombre(c);
  const f = $('#dlg [data-f=sinReg]'); if (turno !== turnoCodigo || !f || !nombre) return;
  if (!f.elements.desc.value) f.elements.desc.value = nombre;
  const l = parecidos(nombre);
  if (l.length) $('#parecidos').innerHTML = `<p style="margin:8px 0">O tocá el tuyo, si es alguno de estos:</p>${listaParecidos(l, 'esEste', c)}`;
}

/** Desde Productos: ese código puede ser de un producto que ya está cargado sin código, o de uno nuevo. */
async function codigoNuevo(c) {
  const turno = ++turnoCodigo;
  abrirDlg('Buscando producto…', `<p>Código <strong>${esc(c)}</strong></p>`);
  const nombre = await Catalogo.nombre(c);
  if (turno === turnoCodigo && $('#dlg').open) resolver(c, nombre);
}
function resolver(c, nombre, aviso) {
  const conCodigo = /^\d/.test(c), usado = aviso?.id && prod[aviso.id], l = conCodigo ? [...new Set([usado && !usado.cb ? usado : null, ...parecidos(nombre)])].filter(Boolean).slice(0, 4) : [];
  turnoCodigo++;
  abrirDlg(nombre || 'Código sin registrar', `<div class="campos">${conCodigo ? `<p class="suave" style="margin:0">Código ${esc(c)}</p>` : ''}
    ${l.length ? `<p style="margin:0">¿Es alguno de tus productos? Tocalo y le queda guardado el código.</p>${listaParecidos(l, 'vincularA', c)}` : ''}
    ${conCodigo ? `<button data-a="vincular" data-c="${esc(c)}">Buscar en mis productos</button>` : ''}
    <button class="ppal" data-a="registrarNuevo" data-c="${esc(c)}" data-n="${esc(nombre)}">Es un producto nuevo</button>
    ${aviso ? `<button data-a="olvidar" data-c="${esc(c)}">No avisarme más</button>` : ''}</div>`);
}
/** Le guarda el código a un producto que ya existía y lo abre, para poder sumarle mercadería. */
function vincularA(id, c) {
  if (!registrar('producto', { id, campos: { Codigo_Barras: c } }, nuevoId('E'))) return;
  cerrar(); pintar(); avisar(`Código guardado en ${prod[id].n}`);
  if (vista === 'productos') editarProducto(id);
}

/* ───────────── Notificaciones ───────────── */

const pendientes = () => sinRegistrar().length + E.propio.avisos.filter((a) => !a.l).length;
function marcarLeidos() { const ids = E.propio.avisos.filter((a) => !a.l).map((a) => a.id); if (ids.length) registrar('leido', { ids }, nuevoId('LE')); }
const sinRegistrar = () => { const n = new Set(E.productos.map((p) => 'N:' + plano(p.n).trim().slice(0, 80))); return E.sinReg.filter((s) => !n.has(s.cod) && !(/^\d/.test(s.cod) && porCodigo(s.cod))).sort((a, b) => b.f - a.f); };
function vAvisos() {
  const l = sinRegistrar(), av = [...E.propio.avisos].sort((a, b) => b.f - a.f);
  return `<h1>Notificaciones</h1>${av.length ? `<h2>Tus horarios</h2><ul class="lista">${av.map((a) => `<li><button class="item" data-a="ir" data-v="calendario"><span>${esc(a.t)}<small>${new Date(a.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</small></span></button></li>`).join('')}</ul>` : ''}
    ${l.length ? `${av.length ? '<h2>Productos</h2>' : ''}<p>Se vendieron sin estar registrados. Tocá uno para registrarlo.</p><ul class="lista">${l.map((s) => `<li><button class="item" data-a="verAviso" data-c="${esc(s.cod)}"><span>${esc(s.n)}<small>Este producto todavía no fue registrado</small><small>Última venta: ${new Date(s.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</small></span><span class="num">${pesos(s.pr)}</span></button></li>`).join('')}</ul>`
    : av.length ? '' : '<p class="vacio">No hay nada pendiente.</p>'}`;
}

/* ───────────── Productos ───────────── */

let edita = null;
function editarProducto(id, codigo = '', nombre = '', conocido = false, precio = '', aviso = '') {
  if (prod[id]?.de && prod[prod[id].de]) id = prod[id].de; // el suelto se cambia desde el entero
  if (id !== null && !prod[id]) return avisar('No encontré ese producto. Tocá “Al día” para actualizar.'); // nunca abrir uno nuevo en su lugar
  const p = prod[id], n = !p, x = p || { n: nombre, cb: codigo, cat: '', pr: precio, act: true }, adm = E.usuario.admin;
  edita = { id: id || nuevoId('P'), nuevo: n, aviso };
  const cats = [...new Set(E.productos.map((q) => q.cat).filter(Boolean))].sort();
  abrirDlg(conocido ? '¡Lo encontré!' : n ? 'Producto nuevo' : 'Producto', conocido ? `<form data-f="producto">
    ${campo('n', 'Nombre', x.n, 'required maxlength="120"')}
    <div class="par">${campo('pr', 'A cuánto lo vendés', conComa(x.pr), DEC + ' required autofocus')}${campo('real', 'Cuántos tenés', '', DEC)}</div>
    ${adm ? campo('co', 'Cuánto te costó cada uno (opcional)', '', DEC) + tilde('compra', 'Es una compra nueva: sumarla a lo invertido') : ''}
    <input type="hidden" name="cat" value=""><input type="hidden" name="cb" value="${esc(codigo)}"><input type="hidden" name="sku" value="">
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar</button>
    <small class="suave">Nombre de referencia: SEPA, Precios Claros (<a href="https://creativecommons.org/licenses/by/4.0/deed.es" target="_blank" rel="noopener">CC BY 4.0</a>). Podés corregirlo.</small></form>` : `<form data-f="producto">
    ${campo('n', 'Nombre', x.n, 'required maxlength="120"')}
    ${adm ? `<div class="par">${campo('pr', 'Precio de venta', conComa(x.pr), DEC)}${campo('co', 'Costo de compra', conComa(x.co), DEC)}</div>` : campo('pr', 'Precio', conComa(x.pr), DEC)}
    <label>Categoría<input name="cat" list="cats" value="${esc(x.cat)}" autocomplete="off"></label>
    <datalist id="cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <label>Código de barras<span class="fila"><input name="cb" value="${esc(x.cb)}" inputmode="numeric" autocomplete="off"><button type="button" data-a="escanearCampo">Escanear</button></span></label>
    <div id="stock">${camposStock(x)}</div>${camposSuelto(n ? '' : id)}
    <div>${tilde('br', 'Botón rápido debajo del lector', x.br)}${tilde('pl', 'Precio libre: se escribe en cada venta', x.pl)}</div>
    ${adm && E.cfg.pya ? campo('sku', 'SKU en PedidosYa', x.sku || '') + tilde('pub', 'Publicar en PedidosYa' + (x.py ? ` a ${pesos(x.py)}` : ''), x.pub) : ''}
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar</button>
    ${puedeEliminar() && !n && x.act ? `<button type="button" class="peligro" data-a="eliminar" data-id="${esc(id)}">Eliminar producto</button>` : ''}</form>`);
}
/** Eliminar lo saca de la venta y de las listas, pero queda en la planilla: las ventas viejas lo siguen nombrando y se puede recuperar. */
function activar(id, act) {
  const p = prod[id], h = act ? sueltoDe(id, true) : sueltoDe(id);
  if (h && !act && !registrar('producto', { id: h.id, campos: { Activo: false } }, nuevoId('E'))) return; // el suelto se va con el entero
  if (!registrar('producto', { id, campos: { Activo: act } }, nuevoId('E'))) return;
  if (h && act) registrar('producto', { id: h.id, campos: { Activo: true } }, nuevoId('E'));
  if ($('#dlg').open) cerrar();
  pintarLista(); pintarEstado();
  if (act) avisar(`${p.n} recuperado`); else avisar(`${p.n} eliminado`, () => activar(id, true));
}
function camposStock(x) {
  return edita.nuevo ? campo('real', 'Cuántos hay (vacío: no controlar stock)', '', DEC) + (E.usuario.admin ? tilde('compra', 'Es una compra nueva: sumarla a lo invertido') : '')
    : `<p style="margin:0 0 8px">Stock: <strong>${x.cs ? cifra(x.st) : 'no se controla'}</strong></p><div class="par">${campo('entra', 'Entró mercadería', '', DEC + ' placeholder="0"')}${campo('real', 'O conté y hay', '', DEC)}</div>${E.usuario.admin ? '<p class="suave" style="margin:6px 0 0">Lo que entró se suma a lo invertido, con el costo de compra de arriba.</p>' : ''}`;
}
/** El suelto es otro producto que descuenta del entero, pero se maneja siempre desde el entero. */
const sueltoDe = (id, todos) => E.productos.find((q) => q.de === id && q.act) || (todos && E.productos.find((q) => q.de === id)) || null;
function camposSuelto(id) {
  const h = id && sueltoDe(id, true);
  return `<div class="suelto">${tilde('suelto', 'También lo vendo suelto (por unidad)', h?.act).replace('<input', `<input ${h && !puedeEliminar() ? 'disabled' : ''}`)}
    <div class="par" ${h?.act ? '' : 'hidden'}>${campo('ue', 'Cuántos trae', h?.ue || '', 'inputmode="numeric" placeholder="20"')}${campo('prs', 'Precio de cada uno', conComa(h?.pr), DEC)}</div></div>`;
}
function guardarSuelto(f, quiere, antes) {
  const h = sueltoDe(edita.id, true), n = f.n.trim();
  if (!quiere) return h?.act ? registrar('producto', { id: h.id, campos: { Activo: false } }, nuevoId('E')) : true;
  const c = {}, pon = (k, v, a) => { if (!h || v !== a) c[k] = v; };
  pon('Nombre', !h || h.n === antes + ' suelto' ? n + ' suelto' : h.n, h?.n); pon('Precio_Mostrador', leerNum(f.prs), h?.pr); pon('Unidades_Por_Envase', leerNum(f.ue), h?.ue);
  if (!h) Object.assign(c, { Sale_De: edita.id, Categoria: f.cat.trim(), Codigo_Barras: '', Boton_Rapido: false, Precio_Libre: false }); else if (!h.act) c.Activo = true;
  return !Object.keys(c).length || registrar('producto', { id: h?.id || nuevoId('P'), campos: c }, nuevoId('E'));
}
function guardarProducto(f, form) {
  const p = prod[edita.id], c = {}, marcado = (n) => form.elements[n]?.checked;
  const nums = {}, leidos = { pr: 'Precio', co: 'Costo', ue: 'Cuántos trae', prs: 'Precio de cada uno', real: 'Cantidad', entra: 'Cantidad' };
  for (const k in leidos) if (f[k]?.trim()) { nums[k] = leerNum(f[k]); if (!(nums[k] >= 0)) return falla(`Revisá el número en ${leidos[k]}.`); }
  if (!f.n.trim()) return falla('Falta el nombre.');
  const igual = edita.nuevo && E.productos.find((q) => q.act && plano(q.n).trim() === plano(f.n).trim());
  if (igual) return falla(`Ya tenés “${igual.n}”. Para sumarle mercadería, cerrá esto y tocalo en Productos.`);
  const cb = Escaner.normal(f.cb), otro = cb && porCodigo(cb);
  if (otro && otro.id !== edita.id) return falla(`Ese código ya es de ${otro.n}.`);
  const quiere = marcado('suelto'), antes = p?.n;
  if (quiere && !(nums.ue >= 2)) return falla('Escribí cuántos trae, por ejemplo 20.');
  if (quiere && !(nums.prs > 0)) return falla('Falta el precio de cada uno suelto.');
  if (nums.real !== undefined && nums.entra) return falla('Completá solo una: lo que entró o lo que contaste.');
  const pon = (k, v, antes) => { if (!p || v !== antes) c[k] = v; };
  pon('Nombre', f.n.trim(), p?.n); pon('Precio_Mostrador', nums.pr || 0, p?.pr); pon('Categoria', f.cat.trim(), p?.cat);
  if (!p || cb !== Escaner.normal(p.cb)) c.Codigo_Barras = cb;
  pon('Boton_Rapido', marcado('br'), p?.br); pon('Precio_Libre', marcado('pl'), p?.pl);
  if (E.usuario.admin) {
    pon('Costo_Compra', nums.co || 0, p?.co); if ('sku' in f && form.elements.pub) { pon('SKU_PedidosYa', f.sku.trim(), p?.sku); pon('Publicar_PedidosYa', marcado('pub'), p?.pub); }
  }
  if (Object.keys(c).length && !registrar('producto', { id: edita.id, campos: c }, nuevoId('E'))) return;
  if (nums.entra || nums.real !== undefined) {
    const delta = r6(nums.entra || nums.real - (p?.st || 0));
    if (delta || !p?.cs) registrar('ajuste', { idProducto: edita.id, delta, motivo: edita.nuevo ? (marcado('compra') ? 'Compra' : 'Inicial') : nums.entra ? 'Compra' : 'Ajuste' }, nuevoId('M'));
  }
  if (form.elements.suelto && !form.elements.suelto.disabled && !guardarSuelto(f, quiere, antes)) return;
  datosInforme = {}; rehacerInforme = true;
  if (edita.aviso) registrar('aviso', { cod: edita.aviso }, nuevoId('AV'));
  cerrar(); pintar(); avisar('Producto guardado');
}

/* ───────────── Fiados y tickets ───────────── */

function nuevoCliente(alTerminar) {
  pedir('Cliente nuevo', campo('nombre', 'Nombre', '', 'required maxlength="80"') + campo('tel', 'Teléfono (opcional)', '', 'type="tel"') + campo('saldo', 'Deuda que ya tenía', '', DEC + ' placeholder="0"'), 'Guardar', (f) => {
    const s = f.saldo.trim() ? leerNum(f.saldo) : 0, id = nuevoId('C');
    if (!f.nombre.trim()) return falla('Falta el nombre.');
    if (!isFinite(s)) return falla('Revisá la deuda.');
    if (!registrar('cliente', { id, nombre: f.nombre.trim(), telefono: f.tel.trim(), saldoInicial: s }, nuevoId('E'))) return;
    if (alTerminar) alTerminar(id); else { cerrar(); pintar(); avisar('Cliente guardado'); }
  });
}
function verCliente(id) {
  const c = cli[id], ts = E.tickets.filter((t) => t.cl === id && t.e === 'Cerrado').sort((a, b) => b.f - a.f).slice(0, 10);
  abrirDlg(c.n, `<p class="total ${c.s > 0 ? 'debe' : ''}" style="margin:12px 0 0">${c.s < 0 ? 'A favor ' + pesos(-c.s) : pesos(c.s)}</p>${c.tel ? `<p class="suave" style="margin:4px 0 0">${esc(c.tel)}</p>` : ''}
    <form data-f="pago" data-id="${esc(id)}">${campo('monto', 'Cuánto paga', '', DEC + ' required')}${c.s > 0 ? '<button type="button" data-a="pagaTodo">Paga todo</button>' : ''}
    ${seg('medio', 'Con', ['Efectivo', 'Mercado Pago'], 'Efectivo')}<p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Registrar pago</button></form>
    ${ts.length ? `<h2>Últimos fiados</h2><ul class="lista" style="margin:0">${ts.map((t) => `<li class="linea"><span>${esc(t.i.map((x) => cifra(x[0]) + ' × ' + x[1]).join(', '))}<small class="suave" style="display:block">${new Date(t.f).toLocaleDateString('es-AR')}</small></span><span class="num">${pesos(t.t)}</span></li>`).join('')}</ul>` : ''}`);
}
function verTicket(id) {
  const t = E.tickets.find((x) => x.id === id); if (!t) return;
  const puede = t.e === 'Cerrado' && E.usuario.admin;
  abrirDlg(t.e === 'Anulado' ? 'Venta anulada' : 'Venta', `<p class="suave">${new Date(t.f).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })} · ${esc(t.v)} · ${esc(t.c)} · ${esc(t.m)}</p>
    <ul class="lista">${t.i.map((x) => `<li class="linea"><span>${cifra(x[0])} × ${esc(x[1])}</span><span class="num">${pesos(x[2])}</span></li>`).join('')}</ul>
    <p class="total" style="margin:16px 0">${pesos(t.t)}</p>${puede && t.m === 'Mercado Pago' ? '<p>Anular corrige el stock, pero no devuelve la plata: eso se hace desde Mercado Pago.</p>' : ''}${puede ? `<button class="peligro ancho" data-a="anular" data-id="${esc(id)}">Anular venta</button>` : ''}`);
}

/* ───────────── Informe del mes y personas (solo administrador) ───────────── */

let mesInforme = '', datosInforme = {}, rehacerInforme = false, parteInforme = 'El mes', turnoInforme = 0, filtroReg = 'todo';
const mesDe = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const nombreMes = (m, corto) => new Date(+m.slice(0, 4), +m.slice(5) - 1, 1).toLocaleDateString('es-AR', corto ? { month: 'short' } : { month: 'long', year: 'numeric' });
const FALTA_GOOGLE = 'Falta actualizar el código en Google para usar esta parte.';
const vInforme = () => {
  mesInforme ||= mesDe(new Date());
  if (parteInforme === 'Fiados' && !verFiados()) parteInforme = 'El mes';
  const partes = `<div class="seg partes">${['El mes', ...(verFiados() ? ['Fiados'] : []), 'Registro'].map((p) => `<button data-a="parte" data-v="${p}" aria-pressed="${p === parteInforme}">${p}</button>`).join('')}</div>`;
  if (parteInforme === 'Fiados') return partes + vFiados();
  return `${partes}<div class="fila entre mes"><button data-a="mes" data-d="-1" aria-label="Mes anterior">‹</button><h1>${nombreMes(mesInforme)}</h1><button data-a="mes" data-d="1" aria-label="Mes siguiente" ${mesInforme >= mesDe(new Date()) ? 'disabled' : ''}>›</button></div>
    <div id="informe">${datosInforme[parteInforme + mesInforme] ? cuerpoParte(datosInforme[parteInforme + mesInforme]) : `<p class="vacio">${parteInforme === 'El mes' ? 'Sumando las ventas…' : 'Buscando los cambios…'}</p>`}</div>`;
};
const cuerpoParte = (r) => r.lista ? cuerpoRegistro(r) : cuerpoInforme(r);
async function traerInforme() {
  if (parteInforme === 'Fiados') return;
  const parte = parteInforme, m = parte + mesInforme, turno = ++turnoInforme; let j, html;
  try { j = await llamar({ [parte === 'El mes' ? 'informe' : 'registro']: mesInforme }); } catch { /* se avisa abajo */ }
  if (vista !== 'informe' || turno !== turnoInforme || !$('#informe')) return;
  const r = j?.informe || j?.registro;
  if (r) { datosInforme[m] = r; html = cuerpoParte(r); }
  else if (datosInforme[m]) return avisar('Sin conexión: es el último informe que se pudo traer.');
  else html = `<p class="vacio">${j ? esc(j.error || FALTA_GOOGLE) : 'El informe necesita internet. Probá de nuevo en un rato.'}</p>`;
  $('#informe').innerHTML = html;
}
/** Barras de un solo color. Al tocar una se lee su valor arriba; la tabla tiene todos los números. */
function barras(titulo, filas, ejes, clase = '') {
  const max = Math.max(...filas.map((f) => f[1])), i = filas.findIndex((f) => f[1] === max);
  return `<section class="grafico"><h2>${titulo}</h2><p class="lectura" aria-live="polite"><strong class="num">${pesos(max)}</strong> <span>${filas[i][0]}, lo más alto</span></p>
    <div class="barras ${clase}">${filas.map((f, k) => `<button data-a="barra" data-t="${esc(f[0])}" data-v="${f[1]}" class="${k === i ? 'elegida' : ''}" aria-label="${esc(f[0])}: ${pesos(f[1])}"><i style="height:${f[1] > 0 ? Math.max(2, f[1] / max * 100) : 0}%"></i></button>`).join('')}</div>
    <div class="ejes ${clase}" aria-hidden="true">${filas.map((f, k) => `<span>${ejes(k, f)}</span>`).join('')}</div>
    <details><summary>Ver los números</summary><dl class="resumen">${filas.filter((f) => f[1]).map((f) => `<dt>${esc(f[0])}</dt><dd class="num">${pesos(f[1])}</dd>`).join('')}</dl></details></section>`;
}
const ranking = (titulo, filas) => { const max = Math.max(...filas.map((f) => f[1])); return `<section class="grafico"><h2>${titulo}</h2>${filas.map((f) => `<div class="puesto"><span>${esc(f[0])}${f[2] ? `<small>${f[2]}</small>` : ''}</span><strong class="num">${pesos(f[1])}</strong><i style="width:${Math.max(1, f[1] / max * 100)}%"></i></div>`).join('')}</section>`; };
const cuantosProd = (n) => n === 1 ? 'un producto' : `${cifra(n)} productos`;
const faltaCosto = (titulo, filas, nota = 'Tocá uno para agregarle el costo.') => `<details class="falta"><summary>${titulo}</summary><p>${nota}</p>
  <ul>${filas.map(([id, n, v]) => `<li>${id && prod[id] ? `<button class="item" data-a="producto" data-id="${esc(id)}">` : '<div class="item">'}<span>${esc(n)}${id ? '' : '<small>Vendido sin cargarlo como producto</small>'}</span>${v ? `<span class="num">${pesos(v)}</span>` : ''}${id && prod[id] ? '</button>' : '</div>'}</li>`).join('')}</ul></details>`;
const FILTROS = { todo: 'Todo', precio: 'Precios', producto: 'Productos', stock: 'Stock', cliente: 'Clientes' };
function cuerpoRegistro(r) {
  const l = r.lista.filter((x) => filtroReg === 'todo' || x.k === filtroReg); let dia = '';
  const detalle = (x) => {
    if (x.k !== 'precio') return x.b === undefined ? '' : `<span class="num">${x.k === 'stock' ? esc(x.b) : pesos(x.b)}</span>`;
    const p = x.a > 0 ? Math.round((x.b - x.a) / x.a * 100) : 0;
    return `<span class="num cambio">${pesos(x.b)}<small>${x.a > 0 ? `antes ${pesos(x.a)}${p ? ` (${p > 0 ? '+' : '−'}${Math.abs(p)}%)` : ''}` : 'antes sin cargar'}</small></span>`;
  };
  return `<div class="rapidos filtros">${Object.entries(FILTROS).map(([k, t]) => `<button data-a="filtroReg" data-v="${k}" aria-pressed="${k === filtroReg}">${t} ${cifra(k === 'todo' ? r.total : r.n[k])}</button>`).join('')}</div>
    ${l.map((x) => { const d = new Date(x.f).toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' }), t = d === dia ? '' : `${dia ? '</ul>' : ''}<h2>${d}</h2><ul class="lista">`; dia = d;
      return `${t}<li class="item"><span>${esc(x.q)}<small>${esc(x.h)} · ${esc(x.u)}, ${hora(x.f)}</small></span>${detalle(x)}</li>`; }).join('')}${l.length ? '</ul>' : '<p class="vacio">No hay cambios de este tipo en el mes.</p>'}
    ${r.total > r.lista.length ? `<p class="nota">Se muestran los últimos ${r.lista.length} cambios.</p>` : ''}
    <p class="nota">Lo que se cambia directo en la planilla de Google no queda en este registro.</p>`;
}
function cuerpoInforme(r) {
  const invertiste = `<div><dt>Invertiste en mercadería</dt><dd class="num">${pesos(r.invertido)}</dd></div>`,
    sinCompra = r.comprasSinCosto.length ? faltaCosto(`Entró mercadería de ${cuantosProd(r.comprasSinCosto.length)} sin precio de costo: lo invertido es más de lo que figura`, r.comprasSinCosto) : '';
  if (!r.ventas) return `<dl class="datos">${invertiste}</dl>${sinCompra}<p class="vacio">No hay ventas en este mes.</p>`;
  const dif = r.antes ? Math.round((r.total - r.antes) / r.antes * 100) : null, orden = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
  const [a, m] = r.mes.split('-').map(Number), dia = (k) => new Date(a, m - 1, k + 1).toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric' });
  const horas = r.horas.map((v, h) => [`De ${h} a ${h + 1} h`, v]), desde = r.horas.findIndex((v) => v), hasta = 23 - [...r.horas].reverse().findIndex((v) => v);
  return `<div class="cartel ganaste"><span>Ganaste</span><strong class="total">${pesos(r.ganancia)}</strong></div>
    ${r.nFaltan ? faltaCosto(`En ${cuantosProd(r.nFaltan)} no agregaste el precio de costo, por lo que el resultado no será correcto`, r.faltan, `“Ganaste” no cuenta ${pesos(r.sinCosto)} en ventas de estos productos. Tocá uno para agregarle el costo.`) : ''}
    <p class="nota">Es lo que vendiste menos lo que te costó esa mercadería, con el costo que tenía el día de la venta. No descuenta alquiler, sueldos ni comisiones.</p>
    <dl class="datos"><div><dt>Vendiste</dt><dd class="num">${pesos(r.total)}</dd></div>${invertiste}<div><dt>Ventas</dt><dd class="num">${cifra(r.ventas)}</dd></div><div><dt>Promedio</dt><dd class="num">${pesos(Math.round(r.total / r.ventas))}</dd></div></dl>
    ${sinCompra}<p class="nota">Lo invertido suma lo que cargaste en “Entró mercadería”. Puede ser más que lo vendido si todavía te queda stock.</p>
    ${dif === null ? '' : `<p>${dif === 0 ? 'Igual' : `<strong>${Math.abs(dif)}% ${dif > 0 ? 'más' : 'menos'}</strong>`} que ${r.enCurso ? 'a esta altura d' : ''}el mes anterior (${pesos(r.antes)}).</p>`}
    ${barras('Por día', r.dias.map((v, k) => [dia(k), v]), (k) => k === 0 || (k + 1) % 5 === 0 && k < 30 ? k + 1 : '')}
    ${barras('Por hora', horas.slice(desde, hasta + 1), (k) => (hasta - desde < 9 || k % 3 === 0) ? desde + k : '')}
    ${barras('Mes a mes', r.meses.map(([k, v]) => [nombreMes(k), v]), (k) => nombreMes(r.meses[k][0], true), 'anchas')}
    ${ranking('Lo que más vendiste', r.productos.map((p) => [p[0], p[2], `${cifra(p[1])} vendidos`]))}
    ${ranking('Cómo te pagaron', orden(r.metodos))}
    ${ranking('Quién vendió', orden(r.personas))}`;
}

const vPersonas = () => '<div class="fila entre"><h1>Personas</h1><button data-a="personaNueva">Agregar</button></div><div id="personas"><p class="vacio">Buscando…</p></div>';
async function traerPersonas(cambio = {}) {
  let j;
  try { j = await llamar({ equipo: { ver: true, ...cambio } }); } catch { /* se avisa abajo */ }
  if (vista !== 'personas' || !$('#personas')) return;
  if ((cambio.id || cambio.nuevo) && !j?.equipo) {
    if (cambio.nuevo && $('#dlg').open) { $('#dlg .ppal').disabled = false; return falla(j?.error || 'No pude conectar. Probá de nuevo.'); }
    avisar(j?.error || 'No se pudo cambiar. Revisá la conexión.'); return traerPersonas();
  }
  $('#personas').innerHTML = j?.equipo ? `<ul class="lista">${j.equipo.map((p) => `<li class="persona"><strong>${esc(p.n)}</strong><small class="suave">${p.admin ? 'Dueño: puede hacer todo' : 'Empleado: vende y carga productos'}</small>
      ${p.admin ? '' : `<button class="ancho" data-a="verCal" data-id="${esc(p.id)}" style="margin-top:8px">Horario y asistencia</button><label class="tilde"><input type="checkbox" data-permiso="${esc(p.id)}" ${p.elim ? 'checked' : ''}>Puede eliminar productos</label><div class="pie"><button data-a="invitar" data-id="${esc(p.id)}" data-n="${esc(p.n)}">Ver invitación</button><button class="peligro" data-a="quitarPersona" data-id="${esc(p.id)}">Quitar</button></div>`}</li>`).join('')}</ul>`
    : `<p class="vacio">${j ? esc(j.error || FALTA_GOOGLE) : 'Esta parte necesita internet.'}</p>`;
  if (j?.invitacion) verInvitacion(j.invitacion); else if (cambio.quitar) avisar('Ya no puede entrar'); else if (cambio.id) avisar('Permiso guardado');
}
let mensajeInvitacion = '';
function verInvitacion({ id, n, clave }) {
  const codigo = armarInvitacion(clave);
  mensajeInvitacion = `Hola ${n}. Para usar la caja${E.cfg.neg ? ' de ' + E.cfg.neg : ''}:\n1. Abrí ${location.origin}${location.pathname.replace(/index\.html$/, '')} (iPhone: con Safari. Android: con Chrome).\n2. Tocá Compartir o el menú, y Agregar a inicio.\n3. Abrila desde el ícono y pegá esta invitación:\n${codigo}`;
  abrirDlg(`Invitación para ${n}`, `<div class="campos"><p style="margin:0">Mandásela solo a ${esc(n)}: con esto entra con su nombre. Sirve siempre la misma.</p>
    <textarea readonly rows="4" aria-label="Invitación">${esc(codigo)}</textarea>${navigator.share ? '<button class="ppal" data-a="compartirInv">Enviar</button>' : ''}<button data-a="copiarInv">Copiar mensaje</button>${id ? `<button class="peligro" data-a="renovar" data-id="${esc(id)}">Anular esta y hacer otra</button>` : ''}</div>`);
}

/* ───────────── Ajustes ───────────── */

const ICO = { funciones: 'M4 8h10M18 8h2M4 16h2M10 16h10M14 8a2 2 0 104 0 2 2 0 00-4 0M6 16a2 2 0 104 0 2 2 0 00-4 0', calendario: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4', perfil: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 3.500-6 8-6s8 2 8 6', cuentas: 'M3 6h18v12H3zM3 10h18M7 15h4', avisos: 'M6 16v-5a6 6 0 0112 0v5l2 2H4zM10 21h4', productos: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8', fiados: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6', ventas: 'M4 7h16v12H4zM8 7V4h8v3M8 12h8M8 15h5', informe: 'M5 20V11M12 20V4M19 20v-6', personas: 'M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM3 20c0-4 2.500-6 6-6s6 2 6 6M16 4.500a3.500 3.500 0 010 6M18 14.500c2 .800 3 2.500 3 5.500', ajustes: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5' };
const boton = (a, v, t, d) => `<button data-a="${a}" data-v="${v}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICO[v]}"/></svg><span>${t}<small>${d}</small></span></button>`;
const vAjustes = () => !E.usuario.admin ? vPerfil() : `<h1>Ajustes</h1><div class="menu claro">${boton('ir', 'perfil', 'Perfil', 'Tu nombre y el de tu negocio')}${boton('ir', 'personas', 'Personas', 'Tu equipo, permisos y horarios')}${boton('ir', 'cuentas', 'Cuentas', 'Mercado Pago y PedidosYa')}${boton('ir', 'funciones', 'Funciones', 'Qué partes de la app se usan')}</div>`;
const vFunciones = () => { const deben = E.clientes.reduce((s, c) => s + Math.max(0, c.s), 0); return `<h1>Funciones</h1><p>Sacá lo que tu negocio no usa. No se borra nada y lo podés volver a poner.</p>
  <section class="grafico"><h2>Fiados</h2><p style="margin:0 0 12px">${fia() ? 'Activado: se puede vender fiado y anotar lo que pagan.' : 'Desactivado: nadie puede vender fiado.'}${!fia() && deben ? ` Todavía te deben ${pesos(deben)}: lo cobrás en Informe > Fiados.` : ''}</p>
    <button class="ancho" data-a="fiados" data-v="${fia() ? '' : 1}">${fia() ? 'Sacar los fiados' : 'Volver a poner los fiados'}</button></section>`; };
const vPerfil = () => `<h1>${E.usuario.admin ? 'Perfil' : 'Ajustes'}</h1>
  <section class="grafico"><h2>Tu perfil</h2><form data-f="perfil" class="campos">${campo('nombre', 'Tu nombre', E.usuario.n, 'required maxlength="40"')}<button>Guardar</button></form></section>
  ${E.usuario.admin ? `<section class="grafico"><h2>Tu negocio</h2><form data-f="negocio" class="campos">${campo('negocio', 'Nombre del negocio', E.cfg.neg || '', 'maxlength="60" placeholder="Kiosco…"')}<button>Guardar</button></form></section>` : ''}
  <section class="grafico"><h2>Este teléfono</h2><p style="margin:0 0 12px">Lo usa ${esc(E.usuario.n)}.</p><div class="campos" style="margin:0"><button data-a="persona">Cambiar de persona</button><button data-a="otroTel">Usar mi cuenta en otro teléfono</button></div></section>`;
const vCuentas = () => '<h1>Cuentas</h1><div id="ajustes"><p class="vacio">Buscando…</p></div>';
async function traerAjustes(cambio = {}) {
  let j;
  try { j = await llamar({ ajustes: { ver: true, ...cambio } }); } catch { /* se avisa abajo */ }
  if (j?.ajustes && Object.keys(cambio).length) sincronizar();
  if (vista !== 'cuentas' || !$('#ajustes')) return j;
  if (j?.ajustes) $('#ajustes').innerHTML = cuerpoAjustes(j.ajustes);
  else if (!Object.keys(cambio).length) $('#ajustes').innerHTML = `<p class="vacio">${j ? esc(j.error || FALTA_GOOGLE) : 'Esta parte necesita internet.'}</p>`;
  return j;
}
/** Provincias y ciudades escritas como las tiene Mercado Libre: Mercado Pago rechaza cualquier otra forma. */
const opciones = (lista, v) => `<option value="">Elegí…</option>${lista.map((x) => `<option${v && plano(x) === plano(v) ? ' selected' : ''}>${esc(x)}</option>`).join('')}`;
const ciudadesDe = (prov, v) => opciones(LUGARES[Object.keys(LUGARES).find((p) => prov && plano(p) === plano(prov))] || [], v);
const paso = (bien, t, x = '') => `<li class="${bien ? 'hecho' : ''}"><strong>${bien ? 'Listo' : 'Falta'}:</strong> ${t}${x ? `<small class="suave">${x}</small>` : ''}</li>`;
function cuerpoAjustes({ mp, py }) {
  const listo = mp.token && !mp.error && mp.caja && mp.activo;
  return `<section class="grafico"><h2>Mercado Pago</h2><p style="margin:0">${listo ? `El QR está activado${mp.prueba ? ' <strong>en modo de prueba</strong>: no cobra plata real' : ''}.` : 'Con esto aparece el QR con el monto al cobrar.'}</p>
    <ul class="pasos">${paso(mp.token, 'credencial guardada en Google', mp.token ? '' : 'En Apps Script: Configuración del proyecto > Propiedades de la secuencia de comandos > MP_ACCESS_TOKEN.')}
      ${mp.token ? paso(!mp.error, mp.error ? 'Mercado Pago no aceptó la credencial' : `cuenta ${esc(mp.cuenta)}${mp.prueba ? ' (de prueba)' : ''}`, esc(mp.error)) : ''}
      ${mp.token && !mp.error ? paso(mp.caja, 'caja creada en esa cuenta') + paso(mp.activo, 'QR activado') : ''}</ul>
    ${mp.token && !mp.error && !mp.caja ? `<form data-f="mpDatos" class="campos"><p style="margin:0">Mercado Pago pide la dirección del negocio para crear la caja.</p><div class="par">${campo('calle', 'Calle', mp.calle, 'required')}${campo('numero', 'Número', mp.numero, 'required')}</div>
      <div class="par"><label>Provincia<select name="provincia" required>${opciones(Object.keys(LUGARES), mp.provincia)}</select></label><label>Ciudad<select name="ciudad" required>${ciudadesDe(mp.provincia, mp.ciudad)}</select></label></div>
      <small class="suave">Si tu localidad no aparece, elegí la más cercana o el partido.</small>
      ${campo('lugar', 'Ubicación', mp.lugar, 'required placeholder="-34.6037, -58.3816"')}<small class="suave">En Google Maps, mantené apretado sobre el negocio y copiá los dos números.</small>
      <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Crear caja y activar el QR</button></form>` : ''}
    ${mp.token && !mp.error && mp.caja ? `<button class="ancho" data-a="mpActivo" data-v="${mp.activo ? '' : 1}">${mp.activo ? 'Apagar el QR' : 'Activar el QR'}</button>` : ''}</section>
  <section class="grafico"><h2>PedidosYa <span class="suave">(opcional)</span></h2><p style="margin:0">${py.activo && py.credencial ? 'Vinculado: el stock y los precios se actualizan solos.' : 'Sin vincular. Si tu negocio no vende por PedidosYa, no tenés que hacer nada. Si vende, pedile a tu ejecutivo de cuenta de PedidosYa el acceso para integrar tu sistema.'}</p></section>`;
}


/* ───────────── Eventos ───────────── */

function verMenu() {
  const hoy = new Date().toDateString(), dia = E.tickets.filter((t) => t.e === 'Cerrado' && new Date(t.f).toDateString() === hoy).reduce((s, t) => s + t.t, 0), n = pendientes(), adm = E.usuario.admin;
  const ir = (v, t, d) => boton('ir', v, t, d);
  abrirDlg(E.usuario.n, `<div class="menu">${ir('productos', 'Productos', `${cifra(E.productos.filter((p) => p.act && !p.de).length)} cargados`)}${ir('ventas', 'Ventas', `Hoy ${pesos(dia)}`)}${!adm && fia() ? ir('fiados', 'Fiados', 'Anotar y cobrar') : ''}${ir('avisos', 'Notificaciones', n ? `${cifra(n)} ${n === 1 ? 'pendiente' : 'pendientes'}` : 'Nada pendiente')}${adm ? ir('informe', 'Informe', verFiados() ? 'El mes, fiados y registro' : 'El mes y registro') : ir('calendario', 'Calendario', 'Tus horarios y asistencia')}${ir('ajustes', 'Ajustes', adm ? 'Perfil, personas, cuentas y funciones' : 'Tu perfil')}</div>`);
}
const CODIGO = '<label>Invitación o clave<textarea name="codigo" rows="3" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="CAJA…"></textarea></label>';
/** Cada venta queda a nombre de quien tiene la clave: antes de cambiar, tiene que estar todo enviado. */
function cambiarPersona() {
  if (problema === 'Clave rechazada') return reentrar();
  if (cola.length || qr || sueltos.length || carrito.length) return abrirDlg('Todavía no', `<p>${carrito.length ? 'Cobrá o vaciá el ticket antes de cambiar de persona.' : 'Hay ventas sin enviar. Esperá a que arriba diga “Al día”.'}</p>`);
  pedir('Cambiar de persona', '<p style="margin:0">Pegá la invitación de quien va a usar este teléfono.</p>' + CODIGO, 'Entrar', entrarCon);
}
/** El acceso de este teléfono se anuló: sin esto quedaba trabado, sin dónde poner la invitación nueva. */
function reentrar() {
  pedir('Volvé a entrar', `<p style="margin:0">El acceso de ${esc(base.usuario.n)} en este teléfono ya no sirve. Pedí tu invitación a quien administra el negocio y pegala acá.${cola.length ? ` <strong>Hay ${cola.length} sin enviar</strong>: se mandan cuando entres.` : ''}</p>` + CODIGO, 'Entrar', entrarCon);
}
async function entrarCon(f) {
  const b = $('#dlg .ppal'), t = f.codigo.trim(), nueva = leerInvitacion(t) || (/^[0-9a-f]{32}$/.test(t) ? { ...conexion, clave: t } : null), antes = conexion; let j;
  if (!nueva) return falla('No encontré el código. Copiá la invitación completa, desde CAJA hasta el final.');
  b.disabled = true; conexion = nueva;
  try { j = await llamar({ ops: [] }); } catch { /* se avisa abajo */ }
  if (!j?.ok) { conexion = antes; b.disabled = false; return falla(j?.auth === false ? 'Esa invitación ya no sirve. Pedí la actual: está en Ajustes > Personas > Ver invitación.' : j?.error || 'No pude conectar. Probá de nuevo.'); }
  base = { usuario: j.usuario, productos: j.productos, clientes: j.clientes, tickets: j.tickets, cfg: j.cfg, sinReg: j.sinReg || [], propio: j.propio || null }; mem.poner('conexion', conexion); mem.poner('base', base); dejarPendiente(); mano = null;
  problema = ''; vista = 'vender'; datosInforme = {}; calDatos = {}; calDe = ''; mem.poner('cal', null); rearmar(); cerrar(); pintar(); sincronizar(); avisar(`Hola, ${j.usuario.n}`);
}

/* ───────────── Calendario ───────────── */

let calDe = '', calMes = '', calDia = '', calDatos = {}, turnoCal = 0, rehacerCal = false;
const AR = 'America/Argentina/Buenos_Aires', hoyAr = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const horaDeAr = (f) => new Date(f).toLocaleTimeString('es-AR', { timeZone: AR, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const turnoLindo = (t) => t.split(',').map((x) => x.replace('-', ' a ')).join(' y ');
const SEMANA = [[1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'], [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo']];
const ESTADOS = { bien: ['✓', 'Cumplido'], parcial: ['½', 'Cumplido en parte'], falta: ['✕', 'Faltó'], curso: ['', 'Hoy'], futuro: ['', 'Le toca trabajar'], libre: ['', 'Sin turno'] };
const claveCal = () => calDe + '|' + calMes;
const cartelFicha = (x) => `${x.q === 'entra' ? 'Entrada' : 'Salida'} marcada a las ${horaDeAr(x.f)} hs el día ${new Date(x.f).toLocaleDateString('es-AR', { timeZone: AR, day: '2-digit', month: '2-digit', year: 'numeric' })}`;
function vCalendario() {
  calMes ||= hoyAr().slice(0, 7);
  const r = calDatos[claveCal()] || (!calDe && mem.leer('cal', null)?.mes === calMes && mem.leer('cal', null)), fi = E.propio.ficha, adentro = fi?.q === 'entra' && Date.now() - fi.f < 16 * 3600e3;
  return `${calDe ? `<div class="fila entre"><h1 id="calNombre">${esc(r?.n || 'Horario')}</h1><button data-a="semana" ${r ? '' : 'disabled'}>Cambiar horario</button></div>`
    : `<h1>Calendario</h1><section class="ficha"><p>${fi ? cartelFicha(fi) : 'Marcá cuando llegás al negocio y cuando te vas.'}</p><button class="ppal" data-a="fichar" data-v="${adentro ? 'sale' : 'entra'}">${adentro ? 'Marcar salida' : 'Marcar entrada'}</button></section>`}
    <div class="fila entre mes"><button data-a="mesCal" data-d="-1" aria-label="Mes anterior">‹</button><h2>${nombreMes(calMes)}</h2><button data-a="mesCal" data-d="1" aria-label="Mes siguiente">›</button></div>
    <div id="cal">${r ? cuerpoCal(r) : '<p class="vacio">Buscando…</p>'}</div>`;
}
function cuerpoCal(r) {
  const el = r.dias.find((x) => x.d === calDia) || r.dias.find((x) => x.d === r.hoy), hueco = (new Date(r.dias[0].d + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const nombre = (d, o) => new Date(d + 'T12:00:00Z').toLocaleDateString('es-AR', { timeZone: 'UTC', ...o });
  const detalle = (x) => `<section class="grafico"><h2>${nombre(x.d, { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
    <p style="margin:0"><strong>${{ futuro: calDe ? 'Le toca trabajar' : 'Te toca trabajar', curso: 'Turno de hoy', falta: calDe ? 'Faltó' : 'Faltaste' }[x.e] || ESTADOS[x.e][1]}</strong>${x.t ? `: de ${turnoLindo(x.t)}` : ''}</p>
    ${x.p.map((p) => `<p class="suave" style="margin:4px 0 0">Llegó ${p[0]}${p[1] ? `, se fue ${p[1]}` : x.d === r.hoy ? '' : ', no marcó la salida'}</p>`).join('')}${x.nota ? `<p style="margin:6px 0 0">${esc(x.nota)}</p>` : ''}
    ${calDe ? `<button class="ancho" data-a="cambiarDia" data-v="${x.d}" style="margin-top:12px">Cambiar este día</button>` : ''}</section>`;
  return `<div class="cal" role="group" aria-label="Días del mes">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((d) => `<span aria-hidden="true">${d}</span>`).join('')}${'<i></i>'.repeat(hueco)}${r.dias.map((x) => `<button class="e-${x.e}${x.d === r.hoy ? ' hoy' : ''}" data-a="dia" data-v="${x.d}" aria-pressed="${x === el}" aria-label="${+x.d.slice(8)}: ${ESTADOS[x.e][1]}">${+x.d.slice(8)}<small>${ESTADOS[x.e][0] || (x.t ? x.t.slice(0, 5) : '')}</small></button>`).join('')}</div>
    <ul class="leyenda"><li class="e-bien">✓ Cumplido</li><li class="e-parcial">½ En parte</li><li class="e-falta">✕ Faltó</li></ul>
    ${r.semana || r.dias.some((x) => x.t) ? '' : `<p class="nota">${calDe ? 'Todavía no tiene horario. Tocá “Cambiar horario” para ponerlo.' : 'Todavía no te asignaron un horario.'}</p>`}
    ${el ? detalle(el) : ''}
    <dl class="datos"><div><dt>Días cumplidos</dt><dd class="num">${r.cuenta.bien}</dd></div><div><dt>En parte</dt><dd class="num">${r.cuenta.parcial}</dd></div><div><dt>Faltas</dt><dd class="num">${r.cuenta.falta}</dd></div><div><dt>Horas trabajadas</dt><dd class="num">${Math.floor(r.minutos / 60)}:${String(r.minutos % 60).padStart(2, '0')}</dd></div></dl>`;
}
async function traerCalendario(cambio) {
  const k = claveCal(), turno = ++turnoCal; let j;
  try { j = await llamar({ calendario: { mes: calMes, ...(calDe && { id: calDe }), ...cambio } }); } catch { /* se avisa abajo */ }
  if (j?.calendario) { calDatos[k] = j.calendario; if (!calDe && calMes === hoyAr().slice(0, 7)) mem.poner('cal', j.calendario); }
  if (cambio && !j?.calendario) { $('#dlg .ppal') && ($('#dlg .ppal').disabled = false); falla(j?.error || (j ? FALTA_GOOGLE : 'No pude conectar. Probá de nuevo.')); return false; }
  if (vista === 'calendario' && turno === turnoCal && $('#cal')) {
    if (j?.calendario) { $('#cal').innerHTML = cuerpoCal(j.calendario); if (calDe) { $('#calNombre').textContent = j.calendario.n; $('[data-a=semana]').disabled = false; } }
    else if ($('#cal .vacio')) $('#cal').innerHTML = `<p class="vacio">${j ? esc(j.error || FALTA_GOOGLE) : 'Esta parte necesita internet.'}</p>`;
  }
  return true;
}
const hora2 = (n, v, t) => `<label>${t}<input type="time" name="${n}" value="${v}"></label>`;
const horas = (k, t) => { const [a = '', b = ''] = (t || '').split(','); return `<div class="par">${hora2(k + 'a', a.slice(0, 5), 'Desde')}${hora2(k + 'b', a.slice(6), 'Hasta')}</div><details ${b ? 'open' : ''}><summary>Vuelve más tarde (turno cortado)</summary><div class="par">${hora2(k + 'c', b.slice(0, 5), 'Desde')}${hora2(k + 'd', b.slice(6), 'Hasta')}</div></details>`; };
/** Lee las horas del formulario. Devuelve null si falta alguna mitad. */
function leerTurno(f, k) {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => f[k + x] || '');
  if (!a !== !b || !c !== !d || (c && !a)) return null;
  return [a && `${a}-${b}`, c && `${c}-${d}`].filter(Boolean).join(',');
}
function verSemana() {
  const s = calDatos[claveCal()]?.semana || Array(7).fill('');
  abrirDlg('Horario de la semana', `<form data-f="semana"><p style="margin:0">Dejá vacío el día que no trabaja. Vale desde hoy, y le llega un aviso.</p>
    ${SEMANA.map(([i, n]) => `<fieldset class="dia"><legend>${n}</legend>${horas('d' + i, s[i])}</fieldset>${i === 1 ? '<button type="button" data-a="copiarLunes">Copiar el lunes a toda la semana</button>' : ''}`).join('')}
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar horario</button></form>`);
}
function verDia(fecha) {
  const x = calDatos[claveCal()].dias.find((y) => y.d === fecha), modo = x.cambio === 'LIBRE' ? 'libre' : x.cambio ? 'otro' : 'igual', op = (v, t, s) => `<option value="${v}" ${v === s ? 'selected' : ''}>${t}</option>`;
  abrirDlg(new Date(fecha + 'T12:00:00Z').toLocaleDateString('es-AR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }), `<form data-f="dia" data-v="${fecha}">
    <label>Ese día<select name="modo">${op('igual', 'Su horario de siempre', modo)}${op('otro', 'Otro horario', modo)}${op('libre', 'No trabaja', modo)}</select></label>
    <div id="otroTurno" class="campos" style="margin:0" ${modo === 'otro' ? '' : 'hidden'}>${horas('x', x.t)}</div>
    <label>Asistencia<select name="marca">${op('', 'Automática, según lo que marcó', x.m)}${op('bien', 'Cumplió', x.m)}${op('parcial', 'Cumplió una parte', x.m)}${op('falta', 'Faltó', x.m)}</select></label>
    ${campo('nota', 'Nota (opcional)', x.nota, 'maxlength="100" placeholder="Avisó, estaba enfermo…"')}<small class="suave">La nota también la ve la persona.</small>
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar</button></form>`);
}

const A = {
  menu: verMenu, prender: () => { Escaner.reiniciar(); mirarCaja(); }, persona: cambiarPersona, ventaMano,
  mes: (b) => { const d = new Date(+mesInforme.slice(0, 4), +mesInforme.slice(5) - 1 + +b.dataset.d, 1); mesInforme = mesDe(d); pintar(); },
  personaNueva: () => pedir('Agregar una persona', campo('nombre', 'Nombre', '', 'required maxlength="40"') + '<p class="suave" style="margin:0">Entra como empleado. Después le mandás la invitación.</p>', 'Crear invitación', (f) => { $('#dlg .ppal').disabled = true; traerPersonas({ nuevo: f.nombre.trim() }); }),
  invitar: (b) => { b.disabled = true; traerPersonas({ id: b.dataset.id, invitar: true }); },
  renovar: (b) => { if (!b.dataset.seguro) { b.dataset.seguro = 1; b.textContent = 'Se desconectan sus teléfonos. ¿Seguir?'; return; } b.disabled = true; traerPersonas({ id: b.dataset.id, renovar: true }); },
  otroTel: () => { mensajeInvitacion = armarInvitacion(conexion.clave); abrirDlg('Usar en otro teléfono', `<div class="campos"><p style="margin:0">Con este código se entra con <strong>tu</strong> cuenta. No se lo pases a nadie.</p><textarea readonly rows="4" aria-label="Código">${esc(mensajeInvitacion)}</textarea><button class="ppal" data-a="copiarInv">Copiar</button></div>`); },
  quitarPersona: (b) => { if (!b.dataset.seguro) { b.dataset.seguro = 1; b.textContent = 'Tocá otra vez para quitar'; return; } b.disabled = true; traerPersonas({ id: b.dataset.id, quitar: true }); },
  compartirInv: () => navigator.share({ text: mensajeInvitacion }).catch(() => {}),
  copiarInv: () => navigator.clipboard.writeText(mensajeInvitacion).then(() => avisar('Copiado'), () => avisar('No se pudo copiar. Mantené apretado el código.')),
  fiados: async (b) => {
    b.disabled = true; let j; try { j = await llamar({ ajustes: { fiados: !!b.dataset.v } }); } catch { /* se avisa abajo */ }
    if (typeof j?.fiados !== 'boolean') { b.disabled = false; return avisar(j ? j.error || FALTA_GOOGLE : 'Esta parte necesita internet.'); }
    base.cfg.fia = j.fiados; mem.poner('base', base); rearmar(); pintar(); avisar(j.fiados ? 'Fiados activados' : 'Fiados desactivados'); sincronizar();
  },
  mpActivo: (b) => { b.disabled = true; traerAjustes({ mpActivo: !!b.dataset.v }).then((j) => { if (!j?.ajustes) { b.disabled = false; avisar(j?.error || 'No pude conectar.'); } }); },
  parte: (b) => { parteInforme = b.dataset.v; pintar(); },
  filtroReg: (b) => { filtroReg = b.dataset.v; $('#informe').innerHTML = cuerpoParte(datosInforme[parteInforme + mesInforme]); },
  barra: (b) => { const g = b.closest('.grafico'); g.querySelectorAll('.elegida').forEach((x) => x.classList.remove('elegida')); b.classList.add('elegida'); g.querySelector('.lectura').innerHTML = `<strong class="num">${pesos(+b.dataset.v)}</strong> <span>${esc(b.dataset.t)}</span>`; },
  eliminar: (b) => activar(b.dataset.id, false), recuperar: (b) => activar(b.dataset.id, true),
  eliminados: () => { verEliminados = !verEliminados; pintarLista(); $('#vista').scrollTop = 0; },
  descartarPend: () => { dejarPendiente(); pintarCarrito(); },
  seguirPend: () => { carrito = pendiente.items; dejarPendiente(); pintarCarrito(); },
  manoSumar: (b) => { const p = prod[b.dataset.id]; mano.items.push({ id: p ? p.id : '', desc: p ? p.n : b.dataset.n, cant: '1', precio: p && !p.pl ? conComa(p.pr) : '' }); $('#manoBusca').value = ''; pintarManoLista(); pintarManoItems(); },
  manoQuitar: (b) => { mano.items.splice(b.dataset.i, 1); pintarManoItems(); },
  verCal: (b) => { calDe = b.dataset.id; calMes = ''; calDia = ''; vista = 'calendario'; pintar(); $('#vista').scrollTop = 0; },
  mesCal: (b) => { const d = new Date(+calMes.slice(0, 4), +calMes.slice(5) - 1 + +b.dataset.d, 1); calMes = mesDe(d); calDia = ''; pintar(); },
  dia: (b) => { calDia = b.dataset.v; const r = calDatos[claveCal()] || mem.leer('cal', null); $('#cal').innerHTML = cuerpoCal(r); },
  semana: verSemana, cambiarDia: (b) => verDia(b.dataset.v),
  copiarLunes: (b) => { const f = b.closest('form').elements; for (const i of [2, 3, 4, 5, 6, 0]) for (const x of 'abcd') f[`d${i}${x}`].value = f['d1' + x].value; b.closest('form').querySelectorAll('details').forEach((d) => { d.open = !!f.d1c.value; }); },
  fichar: (b) => { if (!b.dataset.seguro) { b.dataset.seguro = 1; b.textContent = `Confirmar ${b.dataset.v === 'entra' ? 'entrada' : 'salida'}`; return; } if (registrar('ficha', { que: b.dataset.v }, nuevoId('FI'))) { rehacerCal = true; pintar(); avisar(cartelFicha(E.propio.ficha), null, 7000); } },
  ir: (b) => { if ($('#dlg').open) cerrar(); if (b.dataset.v === 'calendario') { calDe = ''; calMes = ''; calDia = ''; } vista = b.dataset.v; busca = ''; verEliminados = false; pintar(); $('#vista').scrollTop = 0; },
  cerrar, cerrarCam: () => $('#cam').close(),
  estado: () => { if (problema === 'Clave rechazada') reentrar(); else if (problema === 'Error de Google' && detalleError) { abrirDlg('Google no pudo responder', `<p>${esc(detalleError)}</p>`); sincronizar(); } else if (rechazos.length) { vista = 'ventas'; busca = ''; pintar(); } else { $('#estado').textContent = 'Actualizando…'; sincronizar(); } },
  sumar: (b) => sumar(b.dataset.id), varios,
  escanear: () => escanear(codigoLeido),
  reintentarQR: crearQR, cancelarQR, soltarQR,
  sinConfirmar: (b) => { if (b.dataset.seguro) terminarQR(false); else { b.dataset.seguro = 1; b.textContent = '¿Viste el pago? Tocá otra vez'; } },
  menos: (b) => { const x = carrito[b.dataset.i]; x.cant = r6(x.cant - 1); if (x.cant <= 0) carrito.splice(b.dataset.i, 1); pintarCarrito(); },
  mas: (b) => { const x = carrito[b.dataset.i]; x.cant = r6(x.cant + 1); pintarCarrito(); },
  forma: (b) => { const x = carrito[b.dataset.i], o = otraForma(x); carrito.splice(b.dataset.i, 1); sumar(o.id, x.cant); },
  cuantos: (b) => { const x = carrito[b.dataset.i]; pedir(x.desc, campo('n', 'Cantidad', cifra(x.cant), DEC + ' required'), 'Cambiar', (f) => { const n = leerNum(f.n); if (!(n >= 0)) return falla('Revisá la cantidad.'); if (n) x.cant = n; else carrito.splice(carrito.indexOf(x), 1); cerrar(); pintarCarrito(); }); },
  vaciar: () => abrirDlg('¿Vaciar el ticket?', '<div class="campos"><button class="peligro" data-a="vaciarSi">Vaciar</button></div>'),
  vaciarSi: () => { carrito = []; cerrar(); pintarCarrito(); },
  cobrar,
  seg: (b) => { b.parentNode.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b)); if (b.closest('[data-f=cobrar]')) { cobro[b.parentNode.dataset.seg] = b.dataset.v; pintarCobro(); } else if (b.closest('[data-f=mano]')) { mano.metodo = b.dataset.v; $('#manoCliente').hidden = b.dataset.v !== 'Fiado'; } },
  clienteEnCobro: () => nuevoCliente((id) => { cobro.cliente = id; pintarCobro(); }),
  elegido: (b) => alEnviar.elegido(b.dataset.id),
  producto: (b) => editarProducto(b.dataset.id),
  nuevoProducto: (b) => editarProducto(null, b.dataset.c || '', b.dataset.n || ''),
  vincular: (b) => { const c = b.dataset.c; elegirProducto('¿Cuál de tus productos es?', (id) => vincularA(id, c), (p) => p.act && !p.cb && !p.de); },
  escanearCampo: (b) => escanear((c) => { $('#cam').close(); b.previousElementSibling.value = c; }),
  salirBusca: () => { if (busca || document.body.classList.contains('buscando')) { limpiarBusqueda(); $('#vista').scrollTop = 0; } },
  venderNombre: (b) => venderSinRegistrar('', b.dataset.n),
  esEste: (b) => { cerrar(); sumar(b.dataset.id, 1, b.dataset.c); },
  vincularA: (b) => vincularA(b.dataset.id, b.dataset.c),
  verAviso: (b) => { const s = E.sinReg.find((x) => x.cod === b.dataset.c); if (s) resolver(s.cod, s.n.startsWith('Código ') ? '' : s.n, s); },
  olvidar: (b) => { if (registrar('aviso', { cod: b.dataset.c }, nuevoId('AV'))) { cerrar(); pintar(); avisar('Aviso quitado'); } },
  registrarNuevo: (b) => { const s = E.sinReg.find((x) => x.cod === b.dataset.c); editarProducto(null, /^\d/.test(b.dataset.c) ? b.dataset.c : '', b.dataset.n, !!b.dataset.n && /^\d/.test(b.dataset.c), s?.pr || '', s?.cod || ''); },
  nuevoCliente: () => nuevoCliente(),
  cliente: (b) => verCliente(b.dataset.id),
  pagaTodo: (b) => { const f = b.closest('form'); f.elements.monto.value = String(cli[f.dataset.id].s).replace('.', ','); },
  ticket: (b) => verTicket(b.dataset.id),
  anular: (b) => { if (b.dataset.seguro) { if (registrar('anular', { idTicket: b.dataset.id }, nuevoId('X'))) { cerrar(); pintar(); avisar('Venta anulada'); } } else { b.dataset.seguro = 1; b.textContent = 'Tocá otra vez para anular'; } },
  descartar: (b) => { rechazos.splice(b.dataset.i, 1); mem.poner('rechazos', rechazos); pintar(); },
};
const F = {
  async semana(f, form) {
    const s = Array.from({ length: 7 }, (_, i) => leerTurno(f, 'd' + i)), m = s.findIndex((x) => x === null);
    if (m >= 0) return falla(`Al ${SEMANA.find((x) => x[0] === m)[1].toLowerCase()} le falta una hora: poné desde y hasta.`);
    form.querySelector('.ppal').disabled = true; if (await traerCalendario({ semana: s })) { cerrar(); avisar('Horario guardado'); }
  },
  async dia(f, form) {
    const t = f.modo === 'otro' ? leerTurno(f, 'x') : f.modo === 'libre' ? 'LIBRE' : ''; if (t === null || (f.modo === 'otro' && !t)) return falla('Poné desde y hasta qué hora.');
    form.querySelector('.ppal').disabled = true; if (await traerCalendario({ dia: { fecha: form.dataset.v, turno: t, marca: f.marca, nota: f.nota } })) { cerrar(); avisar('Guardado'); }
  },
  sinReg(f, form) {
    const n = leerNum(f.precio), c = form.dataset.c, desc = f.desc.trim(); if (!(n > 0)) return falla('Escribí un precio mayor que cero.');
    agregarLinea({ id: '', desc: desc || `Código ${c}`, cant: 1, precio: n, libre: true, cod: c || 'N:' + plano(desc).slice(0, 80) }); cerrar(); limpiarBusqueda();
  },
  async conectar(f, form) {
    const inv = leerInvitacion(f.codigo);
    if (!inv && f.codigo.trim()) return falla('No encontré el código. Copiá la invitación completa, desde CAJA hasta el final.');
    if (inv) Object.assign(f, inv); else if (!f.url.trim() || !f.clave.trim()) return falla('Pegá la invitación para entrar.');
    let u; try { u = new URL(f.url.trim()); } catch { return falla('La dirección no es válida.'); }
    if (u.protocol !== 'https:' && u.hostname !== 'localhost') return falla('La dirección tiene que empezar con https.');
    const b = form.querySelector('.ppal'); b.disabled = true; b.textContent = 'Conectando…';
    conexion = { url: u.href, clave: f.clave.trim() }; await sincronizar();
    if (problema) { const p = problema; conexion = null; pintar(); return falla(p === 'Clave rechazada' ? 'Esa invitación o clave ya no sirve. Pedí una nueva.' : 'No pude conectar. Revisá la dirección e internet.'); }
    mem.poner('conexion', conexion); navigator.storage?.persist?.(); pintar();
  },
  pedir: (f) => alEnviar.pedir(f),
  cobrar: finalizar, mano: guardarMano,
  async perfil(f, form) {
    if (cola.length) return avisar('Esperá a que arriba diga “Al día”.');
    const b = form.querySelector('button'); b.disabled = true; let j; try { j = await llamar({ perfil: { nombre: f.nombre } }); } catch { /* se avisa abajo */ }
    b.disabled = false; if (!j?.perfil) return avisar(j?.error || (j ? FALTA_GOOGLE : 'No pude conectar.'));
    base.usuario.n = j.perfil.n; rearmar(); sincronizar(); avisar('Nombre guardado');
  },
  async negocio(f, form) { form.querySelector('button').disabled = true; const j = await traerAjustes({ negocio: f.negocio.trim() }); if (j?.ajustes) avisar('Nombre guardado'); else { form.querySelector('button').disabled = false; avisar(j?.error || 'No pude conectar.'); } },
  async mpDatos(f, form) {
    const b = form.querySelector('.ppal'), t = b.textContent; b.disabled = true; b.textContent = 'Creando la caja…';
    const j = await traerAjustes({ mpDatos: f }); if (j?.ajustes) return avisar('QR activado');
    b.disabled = false; b.textContent = t; const p = form.querySelector('#falla'); p.hidden = false; p.textContent = j?.error || 'No pude conectar. Probá de nuevo.';
  },
  producto: guardarProducto,
  pago(f, form) {
    const m = leerNum(f.monto), id = form.dataset.id; if (!(m > 0)) return falla('Escribí cuánto paga.');
    if (!registrar('pago', { idCliente: id, monto: r2(m), medio: form.querySelector('[data-seg=medio] [aria-pressed=true]').dataset.v }, nuevoId('PG'))) return;
    cerrar(); pintar(); avisar(`Pago guardado. ${cli[id].s > 0 ? 'Le queda ' + pesos(cli[id].s) : 'Quedó al día'}`);
  },
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b) A[b.dataset.a](b); });
// Al deslizar un producto, se cierra el que había quedado abierto.
document.addEventListener('scroll', (e) => { const f = e.target; if (f.classList?.contains('desliza') && f.scrollLeft > 20) document.querySelectorAll('.desliza').forEach((x) => { if (x !== f && x.scrollLeft) x.scrollLeft = 0; }); }, true);
document.addEventListener('submit', (e) => { e.preventDefault(); F[e.target.dataset.f](Object.fromEntries(new FormData(e.target)), e.target); });
document.addEventListener('input', (e) => { if (e.target.id === 'busca') { busca = e.target.value; pintarLista(); }
  if (e.target.id === 'manoBusca') pintarManoLista();
  if (mano && e.target.dataset.mano) { mano.items[e.target.dataset.i][e.target.dataset.mano] = e.target.value; pintarManoTotal(); }
  if (mano && e.target.name === 'f' && e.target.type === 'datetime-local') mano.f = e.target.value;
});
// Al escribir, la cámara se achica para dejar lugar a los resultados. La demora evita que la lista se mueva justo al tocarla.
document.addEventListener('focusin', (e) => { if (e.target.id === 'busca') document.body.classList.add('buscando'); });
document.addEventListener('focusout', (e) => { if (e.target.id === 'busca') setTimeout(() => { if (document.activeElement?.id !== 'busca') document.body.classList.remove('buscando'); }, 300); });
document.addEventListener('mouseover', (e) => { const b = e.target.closest?.('.barras button'); if (b && !b.classList.contains('elegida')) A.barra(b); });
document.addEventListener('change', (e) => { if (e.target.name === 'suelto') e.target.closest('.suelto').querySelector('.par').hidden = !e.target.checked; if (e.target.name === 'modo') $('#otroTurno').hidden = e.target.value !== 'otro'; if (e.target.name === 'provincia') e.target.form.ciudad.innerHTML = ciudadesDe(e.target.value); if (e.target.dataset.permiso) { e.target.disabled = true; traerPersonas({ id: e.target.dataset.permiso, eliminar: e.target.checked }); } if (e.target.name === 'cliente' && cobro) cobro.cliente = e.target.value; if (e.target.name === 'cli' && mano) mano.cliente = e.target.value; });
// Enter: sirve también para lectores de código USB o Bluetooth, que escriben el número y mandan Enter.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'manoBusca') { e.preventDefault(); $('#manoLista .item')?.click(); return; }
  if (e.key !== 'Enter' || e.target.id !== 'busca') return;
  e.preventDefault();
  const q = e.target.value.trim(), c = Escaner.normal(q), p = q && porCodigo(c), l = buscar(q, (x) => x.act);
  if (p || /^\d{8,14}$/.test(c)) { limpiarBusqueda(); codigoLeido(c); }
  else if (l.length === 1 && q) vista === 'vender' ? sumar(l[0].id) : editarProducto(l[0].id);
});

/* ───────────── Arranque ───────────── */

function actualizarApp(reg) {
  if (reg.waiting && !carrito.length && !qr && !$('dialog[open]')) reg.waiting.postMessage('actualizar');
}
if ('serviceWorker' in navigator && window === window.top) {
  const habia = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (habia) location.reload(); });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    actualizarApp(reg);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { actualizarApp(reg); reg.update().catch(() => {}); } });
  }).catch(() => {});
}
addEventListener('online', volvioInternet);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  sincronizar();
  // El teléfono corta la cámara al salir de la app y suele devolverla solo; si no, se vuelve a encender.
  setTimeout(() => { if (document.hidden || !Escaner.cortada()) return; Escaner.apagar(); if ($('#cam').open) $('#cam').close(); else if (vista === 'vender' && base.usuario) mirarCaja(); }, 1500);
});
setInterval(() => { if (!document.hidden) sincronizar(); }, 60000);
rearmar(); pintar(); sincronizar();
setTimeout(Catalogo.preparar, 5000);
if (qr && conexion) { if (qr.orden) { qr.estado = 'esperando'; pintarQR(); vigilarQR(); } else crearQR(); }
