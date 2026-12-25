'use strict';
/* Caja del kiosco. Todo se guarda primero en el teléfono; después se envía a Google Sheets. */

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pesos = (n) => (n < 0 ? '−$' : '$') + Math.abs(n).toLocaleString('es-AR', { maximumFractionDigits: 2, minimumFractionDigits: n % 1 ? 2 : 0 });
const cifra = (n) => n.toLocaleString('es-AR', { maximumFractionDigits: 3 });
const plano = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const r2 = (n) => Math.round((n + 1e-9) * 100) / 100;
const r6 = (n) => Math.round(n * 1e6) / 1e6;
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
const VACIO = { usuario: null, productos: [], clientes: [], tickets: [], cfg: {} };
let conexion = mem.leer('conexion', null);
let base = mem.leer('base', VACIO);           // última foto que mandó Google
let cola = mem.leer('cola', []);              // operaciones todavía sin enviar
let rechazos = mem.leer('rechazos', []);
let carrito = mem.leer('carrito', []);
let qr = mem.leer('qr', null);                // cobro con QR en curso: sobrevive si se cierra la app
let sueltos = mem.leer('sueltos', []);        // QR abandonados sin poder cancelarlos
let E = VACIO, prod = {}, cli = {};           // lo que se ve: base + cola
let vista = 'vender', busca = '', enviando = false, problema = '';

function rearmar() {
  E = structuredClone(base);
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
  } else if (op.tipo === 'pago') {
    if (cli[d.idCliente]) cli[d.idCliente].s = r2(cli[d.idCliente].s - d.monto);
  }
}

function precioPY(p) {
  const c = E.cfg, q = 1 - c.com * (1 + c.iva) - c.otros;
  return p > 0 && q > 0 ? r2(Math.ceil(p / q / (c.red || 1) - 1e-9) * (c.red || 1)) : 0;
}

/** Guarda la operación en el teléfono. Si no se puede guardar, avisa y no la da por hecha. */
function registrar(tipo, datos, id) {
  const op = { id, tipo, fecha: Date.now(), datos };
  try { mem.poner('cola', [...cola, op]); } catch { avisar('El teléfono no tiene espacio: NO se guardó.'); return false; }
  cola.push(op); aplicar(op); sincronizar();
  return true;
}

/* ───────────── Sincronización ───────────── */

async function llamar(datos, ms = 60000) {
  const ctl = new AbortController(), reloj = setTimeout(() => ctl.abort(), ms);
  try {
    // text/plain evita una consulta previa que Google no admite.
    const r = await fetch(conexion.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ clave: conexion.clave, ...datos }), signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(reloj); }
}

let repetir = false;
async function sincronizar() {
  if (!conexion) return;
  if (enviando) { repetir = true; return; }
  enviando = true; repetir = false;
  let avance = false;
  const ops = cola.slice(0, 50);
  try {
    const j = await llamar({ ops });
    if (!j.ok) { problema = j.auth === false ? 'Clave rechazada' : 'Error de Google'; console.error(j.error); }
    else {
      problema = '';
      const fin = {};
      j.resultados.forEach((x) => { if (x.ok || !x.reintentar) fin[x.id] = x; });
      ops.forEach((o) => { if (fin[o.id] && !fin[o.id].ok) rechazos.push({ op: o, error: fin[o.id].error }); });
      avance = Object.keys(fin).length > 0;
      cola = cola.filter((o) => !fin[o.id]);
      base = { usuario: j.usuario, productos: j.productos, clientes: j.clientes, tickets: j.tickets, cfg: j.cfg };
      mem.poner('rechazos', rechazos); mem.poner('cola', cola);
      try { mem.poner('base', base); } catch { /* la foto se vuelve a bajar; las ventas ya están guardadas */ }
      rearmar(); refrescar();
    }
  } catch { problema = 'Sin conexión'; }
  enviando = false; pintarEstado();
  if (!problema && sueltos.length) revisarSueltos();
  if (!problema && (repetir || (avance && cola.length))) sincronizar();
}

function pintarEstado() {
  const b = $('#estado'), n = cola.length;
  b.className = rechazos.length || problema === 'Clave rechazada' ? 'error' : problema || n ? 'espera' : '';
  b.textContent = rechazos.length ? `${rechazos.length} con error` : [problema, n ? `${n} por enviar` : ''].filter(Boolean).join(' · ') || 'Al día';
  $('#quien').textContent = E.usuario ? E.usuario.n : '';
}

/* ───────────── Pantallas ───────────── */

function pintar() {
  const dentro = conexion && base.usuario;
  $('#barra').hidden = $('#nav').hidden = !dentro;
  $('#cobro').hidden = !dentro || vista !== 'vender' || !carrito.length;
  if (!dentro) { $('#vista').innerHTML = vConectar(); return; }
  document.querySelectorAll('#nav button').forEach((b) => b.dataset.v === vista ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  $('#vista').innerHTML = { vender: vVender, productos: vProductos, fiados: vFiados, ventas: vVentas }[vista]();
  pintarLista(); pintarEstado();
}

/** Repinta sin perder lo que se está escribiendo. */
function refrescar() {
  if (!$('#busca')) return pintar();
  pintarLista(); pintarEstado();
  if (vista === 'vender') pintarCarrito();
}

const vConectar = () => `
  <h1>Conectar este teléfono</h1>
  <p>Estos datos los da el administrador, una sola vez por teléfono.</p>
  <form data-f="conectar" class="campos">
    <label>Dirección de la planilla<input name="url" type="url" required autocomplete="off" placeholder="https://script.google.com/…/exec" value="${esc(conexion?.url)}"></label>
    <label>Tu clave<input name="clave" type="password" required autocomplete="off" value=""></label>
    <button class="ppal">Conectar</button>
    <p id="falla" class="mal" role="alert"></p>
  </form>`;

const buscador = (txt) => `<div class="fila"><input id="busca" type="search" placeholder="${txt}" aria-label="${txt}" value="${esc(busca)}" autocomplete="off" enterkeyhint="search">
  <button class="ppal" data-a="escanear">Escanear</button></div>`;

const vVender = () => `${buscador('Buscar producto')}
  <ul class="lista" id="lista"></ul>
  <div class="rapidos" id="rapidos"></div>
  <div id="carrito"></div>`;

const vProductos = () => `<div class="fila entre" style="margin-bottom:12px"><h1>Productos</h1><button data-a="nuevoProducto">Agregar</button></div>
  ${buscador('Buscar producto')}<ul class="lista" id="lista"></ul>`;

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
    <h1>Hoy: <span class="num">${pesos(dia.reduce((s, t) => s + t.t, 0))}</span></h1>
    ${dia.length ? `<dl class="resumen">${por('m')}</dl><h2>Por vendedor</h2><dl class="resumen">${por('v')}</dl>` : ''}
    <h2>Últimas ventas</h2>
    ${l.length ? `<ul class="lista">${l.slice(0, 80).map((t) => `<li><button class="item" data-a="ticket" data-id="${esc(t.id)}"><span class="${t.e === 'Anulado' ? 'anulado' : ''}">
      ${esc(t.i.map((x) => x[1]).join(', ')) || 'Venta'}<small>${new Date(t.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${esc(t.v)} · ${esc(t.m)}${t.cl && cli[t.cl] ? ' a ' + esc(cli[t.cl].n) : ''}${t.sc ? ' · sin confirmar' : ''}${t.pend ? ' · por enviar' : ''}</small></span>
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

const itemProd = (p, a) => `<li><button class="item" data-a="${a}" data-id="${esc(p.id)}"><span class="${p.act ? '' : 'anulado'}">${esc(p.n)}<small>${[stockDe(p), p.cb ? '' : 'sin código'].filter(Boolean).join(' · ')}</small></span>
  <span class="num">${p.pl ? 'Precio libre' : p.pr ? pesos(p.pr) : '<span class="mal">Sin precio</span>'}</span></button></li>`;

/** Resultados para vender. Si no existe, se puede dar de alta con ese nombre y queda en el ticket. */
const paraVender = (q) => buscar(q, (p) => p.act).slice(0, 30).map((p) => itemProd(p, 'sumar')).join('')
  || `<li><button class="item" data-a="nuevoProducto" data-n="${esc(q.trim())}"><span>Agregar “${esc(q.trim())}”<small>No está cargado: poné el precio y sigue en el ticket</small></span></button></li>`;
function pintarLista() {
  const ul = $('#lista'); if (!ul) return;
  if (vista === 'vender') {
    ul.innerHTML = busca.trim() ? paraVender(busca) : '';
    $('#rapidos').hidden = !!busca;
    $('#rapidos').innerHTML = `<button data-a="varios">Varios<small>Precio libre</small></button>` + E.productos.filter((p) => p.br && p.act).sort((a, b) => a.n.localeCompare(b.n))
      .map((p) => `<button data-a="sumar" data-id="${esc(p.id)}">${esc(p.n)}<small class="num">${p.pl ? 'Precio libre' : pesos(p.pr)}</small></button>`).join('');
    pintarCarrito();
  } else {
    const l = buscar(busca);
    ul.innerHTML = l.slice(0, 100).map((p) => itemProd(p, 'producto')).join('') || `<li><p class="vacio">${busca ? 'No hay productos con ese nombre.' : 'Todavía no hay productos.'}</p></li>`;
    if (l.length > 100) ul.insertAdjacentHTML('beforeend', `<li><p class="vacio">Hay ${l.length - 100} más. Escribí para encontrarlos.</p></li>`);
  }
}

const total = () => r2(carrito.reduce((s, x) => s + r2(x.cant * x.precio), 0));

/** Lo último agregado va primero. */
const lineas = () => carrito.map((x, i) => `<li class="linea ${x === ultimo ? 'ultimo' : ''}"><span>${esc(x.desc)}</span><strong class="num">${pesos(r2(x.cant * x.precio))}</strong>
    <span class="suave num">${x.cant === 1 ? '' : `${cifra(x.cant)} × ${pesos(x.precio)}`}</span>
    <div class="cant"><button data-a="menos" data-i="${i}" aria-label="Quitar uno de ${esc(x.desc)}">−</button><button class="n num" data-a="cuantos" data-i="${i}" aria-label="Cambiar cantidad">${cifra(x.cant)}</button><button data-a="mas" data-i="${i}" aria-label="Agregar uno de ${esc(x.desc)}">+</button></div></li>`).reverse().join('');

let ultimo = null;
/** Pone la línea al final, para que el producto recién pasado quede arriba en pantalla. */
function agregarLinea(x) { carrito = carrito.filter((c) => c !== x); carrito.push(x); ultimo = x; }

function pintarCarrito() {
  const c = $('#carrito'); if (!c) return;
  mem.poner('carrito', carrito);
  c.innerHTML = carrito.length ? `<div class="fila entre"><h2>Ticket</h2><button class="peligro" data-a="vaciar">Vaciar</button></div><ul class="lista" style="margin-top:4px">${lineas()}</ul>`
    : busca ? '' : '<p class="vacio">Escaneá, buscá o tocá un producto para empezar.</p>';
  const q = $('#camBusca').value;
  $('#cam').classList.toggle('buscando', !!q.trim());
  $('#camLista').innerHTML = q.trim() ? paraVender(q) : lineas() || '<li><p class="vacio">Los productos van a aparecer acá.</p></li>';
  $('#camTotal').textContent = pesos(total());
  $('#camFin').disabled = !carrito.length;
  $('#cobro').hidden = !carrito.length;
  $('#cobro').innerHTML = `<div class="fila entre"><span class="total" aria-live="polite">${pesos(total())}</span><button class="ppal" data-a="cobrar">Cobrar</button></div>`;
}

/* ───────────── Ventanas ───────────── */

function abrirDlg(titulo, html) {
  const d = $('#dlg');
  d.innerHTML = `<div class="cierre"><h1>${esc(titulo)}</h1><button data-a="cerrar">Cerrar</button></div>${html}`;
  if (!d.open) d.showModal();
  d.scrollTop = 0; d.querySelector('[autofocus]')?.focus();
}
function cerrar() { $('#dlg').close(); }
// El aviso de cierre llega tarde: si ya se abrió otra ventana, no hay que borrarla.
$('#dlg').addEventListener('close', () => {
  if ($('#dlg').open) return;
  if (qr) pintarQR(); else $('#dlg').innerHTML = ''; // un cobro abierto no se cierra por error
});
$('#dlg').addEventListener('cancel', (e) => { if (qr) e.preventDefault(); });

let relojAviso;
function avisar(t) { const a = $('#aviso'); a.textContent = t; a.classList.add('ver'); clearTimeout(relojAviso); relojAviso = setTimeout(() => a.classList.remove('ver'), 2600); }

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

function sumar(id, cuantos = 1) {
  const p = prod[id]; if (!p) return;
  if (p.pl || !p.pr) return pedir(p.n, campo('precio', 'Precio', '', DEC + ' required'), 'Agregar', (f) => {
    const n = leerNum(f.precio); if (!(n > 0)) return falla('Escribí un precio mayor que cero.');
    agregarLinea({ id, desc: p.n, cant: 1, precio: n, libre: true }); cerrar(); limpiarBusqueda();
  });
  const x = carrito.find((c) => c.id === id && !c.libre);
  if (x) { x.cant = r6(x.cant + cuantos); x.precio = p.pr; }
  agregarLinea(x || { id, desc: p.n, cant: cuantos, precio: p.pr });
  limpiarBusqueda();
}
function limpiarBusqueda() { busca = ''; $('#camBusca').value = ''; if ($('#busca')) $('#busca').value = ''; pintarLista(); }

function varios() {
  pedir('Varios', campo('precio', 'Precio', '', DEC + ' required') + campo('desc', 'Qué es (opcional)', '', 'maxlength="60"'), 'Agregar', (f) => {
    const n = leerNum(f.precio); if (!(n > 0)) return falla('Escribí un precio mayor que cero.');
    agregarLinea({ id: '', desc: f.desc.trim() || 'Varios', cant: 1, precio: n, libre: true }); cerrar(); pintarCarrito();
  });
}

let cobro = null;
function cobrar() { cobro = { canal: 'Mostrador', metodo: 'Efectivo', cliente: '' }; pintarCobro(); }
const itemsCobro = () => carrito.map((x) => ({ id: x.id, desc: x.desc, cant: x.cant, precio: cobro.canal === 'PedidosYa' && !x.libre ? prod[x.id]?.py || x.precio : x.precio }));
function pintarCobro() {
  const t = r2(itemsCobro().reduce((s, x) => s + r2(x.cant * x.precio), 0)), cs = [...E.clientes].sort((a, b) => a.n.localeCompare(b.n));
  abrirDlg('Cobrar', `<p class="total" style="margin:12px 0 0">${pesos(t)}</p><form data-f="cobrar">
    ${E.cfg.pya ? '' : seg('canal', 'Venta por', ['Mostrador', 'PedidosYa'], cobro.canal)}
    ${cobro.canal === 'PedidosYa' ? '<p class="suave" style="margin:0">Usa los precios de PedidosYa y queda para la liquidación.</p>' : seg('metodo', 'Paga con', ['Efectivo', 'Mercado Pago', 'Fiado'], cobro.metodo)}
    ${cobro.canal !== 'PedidosYa' && cobro.metodo === 'Mercado Pago' && !E.cfg.mpa ? '<p class="suave" style="margin:0">Cobralo con tu QR o alias de siempre y finalizá. El QR con el monto se activa al vincular la cuenta.</p>' : ''}
    ${cobro.canal !== 'PedidosYa' && cobro.metodo === 'Fiado' ? `<label>Cliente<select name="cliente"><option value="">Elegí un cliente</option>${cs.map((c) => `<option value="${esc(c.id)}" ${c.id === cobro.cliente ? 'selected' : ''}>${esc(c.n)} (debe ${pesos(c.s)})</option>`).join('')}</select></label>
      <button type="button" data-a="clienteEnCobro">Cliente nuevo</button>` : ''}
    <p id="falla" class="mal" role="alert" hidden></p>
    <button class="ppal">${cobro.canal !== 'PedidosYa' && cobro.metodo === 'Mercado Pago' && E.cfg.mpa ? 'Mostrar QR' : 'Finalizar venta'}</button></form>`);
}
function finalizar() {
  const py = cobro.canal === 'PedidosYa', metodo = py ? 'PedidosYa' : cobro.metodo;
  if (metodo === 'Fiado' && !cli[cobro.cliente]) return falla('Elegí a quién le fiás.');
  const items = itemsCobro(), t = r2(items.reduce((s, x) => s + r2(x.cant * x.precio), 0));
  if (metodo === 'Mercado Pago' && E.cfg.mpa) return cobrarConQR(items, t);
  if (!items.length || !registrar('venta', { canal: cobro.canal, metodo, idCliente: metodo === 'Fiado' ? cobro.cliente : '', items }, nuevoId('T'))) return;
  ventaLista(t);
}
function ventaLista(t) { carrito = []; ultimo = null; mem.poner('carrito', carrito); cerrar(); pintar(); avisar(`Venta guardada: ${pesos(t)}`); }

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

function pip() {
  try { const c = pip.c ||= new AudioContext(), o = c.createOscillator(), g = c.createGain(); g.gain.value = .15; o.frequency.value = 1400; o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + .08); } catch { /* sin sonido */ }
  navigator.vibrate?.(60);
}
/** Con lista: cámara chica arriba y, abajo, los precios para mostrarle al cliente. Sin lista: solo leer un código. */
async function escanear(alLeer, conLista = false) {
  if ($('#cam').open) $('#cam').close();
  $('#cam').classList.toggle('caja', conLista);
  $('#camTexto').textContent = 'Apuntá al código de barras'; $('#cam').showModal();
  if (conLista) { ultimo = null; $('#camBusca').value = ''; pintarCarrito(); }
  try { await Escaner.abrir($('#video'), (c) => { if ($('#cam').classList.contains('caja') && $('#dlg').open) return; pip(); alLeer(c); }); }
  catch (e) { $('#camTexto').textContent = e.name === 'NotAllowedError' ? 'La cámara está bloqueada. Permitila en los ajustes del navegador.' : 'No pude abrir la cámara. Buscá el producto por nombre.'; }
}
$('#cam').addEventListener('close', () => { if (!$('#cam').open) Escaner.cerrar(); });

const porCodigo = (c) => E.productos.find((p) => p.cb && Escaner.normal(p.cb) === c);
function codigoLeido(c) {
  const p = porCodigo(c);
  if (vista === 'productos') { $('#cam').close(); return p ? editarProducto(p.id) : codigoNuevo(c); }
  if (!p) return codigoNuevo(c);
  if (!p.act) { $('#camTexto').textContent = p.n + ' está desactivado'; return avisar(p.n + ' está desactivado.'); }
  sumar(p.id);
  $('#camLista').scrollTop = 0;
}
let buscandoCodigo = 0;
/** Código que no está en el negocio: si el catálogo lo conoce, solo falta el precio y la cantidad. */
async function codigoNuevo(c) {
  const turno = ++buscandoCodigo;
  abrirDlg('Buscando producto…', `<p>Código <strong>${esc(c)}</strong></p>`);
  const nombre = await Catalogo.nombre(c);
  if (turno !== buscandoCodigo || !$('#dlg').open) return;
  if (nombre) return editarProducto(null, c, nombre, true);
  abrirDlg('Código sin cargar', `<p>El código <strong>${esc(c)}</strong> no está en ningún producto.</p><div class="campos">
    <button class="ppal" data-a="vincular" data-c="${esc(c)}">Es un producto que ya tengo</button><button data-a="nuevoProducto" data-c="${esc(c)}">Agregar producto nuevo</button></div>`);
}

/* ───────────── Productos ───────────── */

let edita = null;
function editarProducto(id, codigo = '', nombre = '', conocido = false) {
  const p = prod[id], n = !p, x = p || { n: nombre, cb: codigo, cat: '', pr: '', de: '', ue: '', act: true }, adm = E.usuario.admin;
  edita = { id: id || nuevoId('P'), nuevo: n, de: x.de, vender: vista === 'vender' && !!(codigo || nombre) };
  const cats = [...new Set(E.productos.map((q) => q.cat).filter(Boolean))].sort();
  abrirDlg(conocido ? '¡Lo encontré!' : n ? 'Producto nuevo' : 'Producto', conocido ? `<form data-f="producto">
    ${campo('n', 'Nombre', x.n, 'required maxlength="120"')}
    <div class="par">${campo('pr', 'A cuánto lo vendés', '', DEC + ' required autofocus')}${campo('real', 'Cuántos tenés', '', DEC)}</div>
    <input type="hidden" name="cat" value=""><input type="hidden" name="cb" value="${esc(codigo)}"><input type="hidden" name="sku" value="">
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar</button>
    <button type="button" data-a="vincular" data-c="${esc(codigo)}">Ya lo tengo cargado con otro nombre</button>
    <small class="suave">Nombre de referencia: SEPA, Precios Claros (<a href="https://creativecommons.org/licenses/by/4.0/deed.es" target="_blank" rel="noopener">CC BY 4.0</a>). Podés corregirlo.</small></form>` : `<form data-f="producto">
    ${campo('n', 'Nombre', x.n, 'required maxlength="120"')}
    <div class="par">${campo('pr', 'Precio', x.pr || '', DEC)}<label>Categoría<input name="cat" list="cats" value="${esc(x.cat)}" autocomplete="off"></label></div>
    <datalist id="cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <label>Código de barras<span class="fila"><input name="cb" value="${esc(x.cb)}" inputmode="numeric" autocomplete="off"><button type="button" data-a="escanearCampo">Escanear</button></span></label>
    <div id="stock">${camposStock(x)}</div>
    <div>${tilde('br', 'Botón rápido en la pantalla de venta', x.br)}${tilde('pl', 'Precio libre: se escribe en cada venta', x.pl)}</div>
    ${adm ? `<h2 style="margin:0">Solo administrador</h2><div class="par">${campo('co', 'Costo de compra', x.co || '', DEC)}${campo('sku', 'SKU en PedidosYa', x.sku || '')}</div>
      <div>${tilde('pub', 'Publicar en PedidosYa' + (x.py ? ` a ${pesos(x.py)}` : ''), x.pub)}${n ? '' : tilde('act', 'Activo', x.act)}</div>` : ''}
    <p id="falla" class="mal" role="alert" hidden></p><button class="ppal">Guardar</button></form>`);
}
function camposStock(x) {
  const env = edita.de && prod[edita.de];
  if (env) return `<p style="margin:0 0 8px">Se vende suelto de <strong>${esc(env.n)}</strong> y descuenta de su stock.</p><div class="par">${campo('ue', 'Unidades que trae', x.ue || '', 'inputmode="numeric" required')}<button type="button" data-a="sinEnvase" style="align-self:end">Quitar</button></div>`;
  return `${edita.nuevo ? campo('real', 'Cuántos hay (vacío: no controlar stock)', '', DEC)
    : `<p style="margin:0 0 8px">Stock: <strong>${x.cs ? cifra(x.st) : 'no se controla'}</strong></p><div class="par">${campo('entra', 'Entró mercadería', '', DEC + ' placeholder="0"')}${campo('real', 'O conté y hay', '', DEC)}</div>`}
    <button type="button" class="ancho" data-a="elegirEnvase" style="margin-top:12px">Se vende suelto de otro producto</button>`;
}
function guardarProducto(f, form) {
  const p = prod[edita.id], c = {}, marcado = (n) => form.elements[n]?.checked;
  const nums = {}, leidos = { pr: 'Precio', co: 'Costo', ue: 'Unidades', real: 'Cantidad', entra: 'Cantidad' };
  for (const k in leidos) if (f[k]?.trim()) { nums[k] = leerNum(f[k]); if (!(nums[k] >= 0)) return falla(`Revisá el número en ${leidos[k]}.`); }
  if (!f.n.trim()) return falla('Falta el nombre.');
  const cb = Escaner.normal(f.cb), otro = cb && porCodigo(cb);
  if (otro && otro.id !== edita.id) return falla(`Ese código ya es de ${otro.n}.`);
  if (edita.de && !(nums.ue >= 1)) return falla('Escribí cuántas unidades trae el envase.');
  if (nums.real !== undefined && nums.entra) return falla('Completá solo una: lo que entró o lo que contaste.');
  if (edita.de && marcado('pub')) return falla('Los productos sueltos no se publican en PedidosYa.');
  const pon = (k, v, antes) => { if (!p || v !== antes) c[k] = v; };
  pon('Nombre', f.n.trim(), p?.n); pon('Precio_Mostrador', nums.pr || 0, p?.pr); pon('Categoria', f.cat.trim(), p?.cat);
  if (!p || cb !== Escaner.normal(p.cb)) c.Codigo_Barras = cb;
  pon('Boton_Rapido', marcado('br'), p?.br); pon('Precio_Libre', marcado('pl'), p?.pl);
  pon('Sale_De', edita.de || '', p?.de);
  if (edita.de) pon('Unidades_Por_Envase', nums.ue, p?.ue);
  if (E.usuario.admin) {
    pon('Costo_Compra', nums.co || 0, p?.co); pon('SKU_PedidosYa', f.sku.trim(), p?.sku); pon('Publicar_PedidosYa', marcado('pub'), p?.pub);
    if (p) pon('Activo', marcado('act'), p.act);
  }
  if (Object.keys(c).length && !registrar('producto', { id: edita.id, campos: c }, nuevoId('E'))) return;
  if (!edita.de && (nums.entra || nums.real !== undefined)) {
    const delta = r6(nums.entra || nums.real - (p?.st || 0));
    if (delta || !p?.cs) registrar('ajuste', { idProducto: edita.id, delta, motivo: edita.nuevo ? 'Inicial' : nums.entra ? 'Compra' : 'Ajuste' }, nuevoId('M'));
  }
  const alTicket = edita.nuevo && edita.vender;
  cerrar(); pintar(); avisar('Producto guardado');
  if (alTicket) sumar(edita.id);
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
  const puede = t.e === 'Cerrado' && (E.usuario.admin || (t.v === E.usuario.n && new Date(t.f).toDateString() === new Date().toDateString()));
  abrirDlg(t.e === 'Anulado' ? 'Venta anulada' : 'Venta', `<p class="suave">${new Date(t.f).toLocaleString('es-AR')} · ${esc(t.v)} · ${esc(t.c)} · ${esc(t.m)}</p>
    <ul class="lista">${t.i.map((x) => `<li class="linea"><span>${cifra(x[0])} × ${esc(x[1])}</span><span class="num">${pesos(x[2])}</span></li>`).join('')}</ul>
    <p class="total" style="margin:16px 0">${pesos(t.t)}</p>${puede && t.m === 'Mercado Pago' ? '<p>Anular corrige el stock, pero no devuelve la plata: eso se hace desde Mercado Pago.</p>' : ''}${puede ? `<button class="peligro ancho" data-a="anular" data-id="${esc(id)}">Anular venta</button>` : ''}`);
}

/* ───────────── Eventos ───────────── */

const A = {
  ir: (b) => { vista = b.dataset.v; busca = ''; pintar(); $('#vista').scrollTop = 0; },
  cerrar, cerrarCam: () => $('#cam').close(),
  estado: () => { if (rechazos.length) { vista = 'ventas'; busca = ''; pintar(); } else { $('#estado').textContent = 'Actualizando…'; sincronizar(); } },
  sumar: (b) => sumar(b.dataset.id), varios,
  escanear: () => escanear(codigoLeido, vista === 'vender'),
  finCam: () => { $('#cam').close(); cobrar(); },
  reintentarQR: crearQR, cancelarQR, soltarQR,
  sinConfirmar: (b) => { if (b.dataset.seguro) terminarQR(false); else { b.dataset.seguro = 1; b.textContent = '¿Viste el pago? Tocá otra vez'; } },
  menos: (b) => { const x = carrito[b.dataset.i]; x.cant = r6(x.cant - 1); if (x.cant <= 0) carrito.splice(b.dataset.i, 1); pintarCarrito(); },
  mas: (b) => { const x = carrito[b.dataset.i]; x.cant = r6(x.cant + 1); pintarCarrito(); },
  cuantos: (b) => { const x = carrito[b.dataset.i]; pedir(x.desc, campo('n', 'Cantidad', cifra(x.cant), DEC + ' required'), 'Cambiar', (f) => { const n = leerNum(f.n); if (!(n >= 0)) return falla('Revisá la cantidad.'); if (n) x.cant = n; else carrito.splice(carrito.indexOf(x), 1); cerrar(); pintarCarrito(); }); },
  vaciar: () => abrirDlg('¿Vaciar el ticket?', '<div class="campos"><button class="peligro" data-a="vaciarSi">Vaciar</button></div>'),
  vaciarSi: () => { carrito = []; cerrar(); pintarCarrito(); },
  cobrar,
  seg: (b) => { b.parentNode.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b)); if (b.closest('[data-f=cobrar]')) { cobro[b.parentNode.dataset.seg] = b.dataset.v; pintarCobro(); } },
  clienteEnCobro: () => nuevoCliente((id) => { cobro.cliente = id; pintarCobro(); }),
  elegido: (b) => alEnviar.elegido(b.dataset.id),
  producto: (b) => editarProducto(b.dataset.id),
  nuevoProducto: (b) => editarProducto(null, b.dataset.c || '', b.dataset.n || ''),
  vincular: (b) => { const c = b.dataset.c; elegirProducto('¿Cuál es?', (id) => { if (registrar('producto', { id, campos: { Codigo_Barras: c } }, nuevoId('E'))) { cerrar(); if (vista === 'vender') sumar(id); else pintar(); avisar('Código guardado'); } }); },
  escanearCampo: (b) => escanear((c) => { $('#cam').close(); b.previousElementSibling.value = c; }),
  elegirEnvase: () => { const f = Object.fromEntries(new FormData($('#dlg form'))), id = edita.nuevo ? null : edita.id, yo = edita; elegirProducto('¿De qué envase sale?', (env) => {
    editarProducto(id, f.cb); edita = { ...yo, de: env }; const g = $('#dlg form');
    $('#stock').innerHTML = camposStock(prod[yo.id] || {});
    ['n', 'pr', 'cat', 'cb', 'co', 'sku'].forEach((k) => { if (g.elements[k] && k in f) g.elements[k].value = f[k]; });
    ['br', 'pl', 'pub'].forEach((k) => { if (g.elements[k]) g.elements[k].checked = k in f; }); g.elements.ue.focus();
  }, (p) => !p.de && p.id !== yo.id); },
  sinEnvase: () => { edita.de = ''; $('#stock').innerHTML = camposStock(prod[edita.id] || {}); },
  nuevoCliente: () => nuevoCliente(),
  cliente: (b) => verCliente(b.dataset.id),
  pagaTodo: (b) => { const f = b.closest('form'); f.elements.monto.value = String(cli[f.dataset.id].s).replace('.', ','); },
  ticket: (b) => verTicket(b.dataset.id),
  anular: (b) => { if (b.dataset.seguro) { if (registrar('anular', { idTicket: b.dataset.id }, nuevoId('X'))) { cerrar(); pintar(); avisar('Venta anulada'); } } else { b.dataset.seguro = 1; b.textContent = 'Tocá otra vez para anular'; } },
  descartar: (b) => { rechazos.splice(b.dataset.i, 1); mem.poner('rechazos', rechazos); pintar(); },
};
const F = {
  async conectar(f, form) {
    let u; try { u = new URL(f.url.trim()); } catch { return falla('La dirección no es válida.'); }
    if (u.protocol !== 'https:' && u.hostname !== 'localhost') return falla('La dirección tiene que empezar con https.');
    const b = form.querySelector('.ppal'); b.disabled = true; b.textContent = 'Conectando…';
    conexion = { url: u.href, clave: f.clave.trim() }; await sincronizar();
    if (problema) { const p = problema; conexion = null; pintar(); return falla(p === 'Clave rechazada' ? 'Esa clave no es correcta.' : 'No pude conectar. Revisá la dirección e internet.'); }
    mem.poner('conexion', conexion); navigator.storage?.persist?.(); pintar();
  },
  pedir: (f) => alEnviar.pedir(f),
  cobrar: finalizar,
  producto: guardarProducto,
  pago(f, form) {
    const m = leerNum(f.monto), id = form.dataset.id; if (!(m > 0)) return falla('Escribí cuánto paga.');
    if (!registrar('pago', { idCliente: id, monto: r2(m), medio: form.querySelector('[data-seg=medio] [aria-pressed=true]').dataset.v }, nuevoId('PG'))) return;
    cerrar(); pintar(); avisar(`Pago guardado. ${cli[id].s > 0 ? 'Le queda ' + pesos(cli[id].s) : 'Quedó al día'}`);
  },
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b) A[b.dataset.a](b); });
document.addEventListener('submit', (e) => { e.preventDefault(); F[e.target.dataset.f](Object.fromEntries(new FormData(e.target)), e.target); });
document.addEventListener('input', (e) => { if (e.target.id === 'busca') { busca = e.target.value; pintarLista(); } if (e.target.id === 'camBusca') { pintarCarrito(); $('#camLista').scrollTop = 0; } });
document.addEventListener('change', (e) => { if (e.target.name === 'cliente' && cobro) cobro.cliente = e.target.value; });
// Enter: sirve también para lectores de código USB o Bluetooth, que escriben el número y mandan Enter.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !['busca', 'camBusca'].includes(e.target.id)) return;
  e.preventDefault();
  const q = e.target.value.trim(), c = Escaner.normal(q), p = q && porCodigo(c), l = buscar(q, (x) => x.act);
  if (p) { limpiarBusqueda(); codigoLeido(c); } else if (/^\d{8,14}$/.test(c)) { limpiarBusqueda(); codigoNuevo(c); }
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
addEventListener('online', sincronizar);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sincronizar(); });
setInterval(() => { if (!document.hidden) sincronizar(); }, 60000);
rearmar(); pintar(); sincronizar();
setTimeout(Catalogo.preparar, 5000);
if (qr && conexion) { if (qr.orden) { qr.estado = 'esperando'; pintarQR(); vigilarQR(); } else crearQR(); }
