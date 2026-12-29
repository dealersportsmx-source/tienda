// COBRADOR DE DEALER SPORTS MX (Cloudflare Worker, plan gratis)
// Crea el cobro en Mercado Pago (Checkout Pro, API de Orders) y dice cuánto ya pagó un pedido con tarjeta.
// La llave de Mercado Pago NO va aquí: se guarda en Cloudflare como secreto MP_TOKEN (la pones tú).
//
//   POST /cobro   {tipo:"pedido"|"resto", folio, hash, modo?, nombre?, entrega?}  → {url}
//   GET  /estado?folio=DSM-...   → {pagado, pagos:[{fecha, neto, tarjeta, meses}]}
//   GET  /estado?folio=…&tel=últimos4 → además en qué va el pedido (Rastrea tu pedido)
//   GET  /existencias → {ventas:[{v, id, c, t, n}]} piezas de entrega inmediata vendidas con tarjeta (la tienda y el Catálogo las descuentan)
//   Con tu clave (header X-Clave = secreto PANEL_CLAVE), para tu app Pedidos:
//   GET /pedidos · POST /pedidos/etapa {folio, etapa, guia?, paq?, avisar?} · POST /telegram {accion} · GET /revisar
// Los pedidos se guardan en Cloudflare KV (binding PEDIDOS). Cada 10 min (Cron) revisa pagos nuevos, pagos sin terminar y saldos.
// Avisos: a ti por Telegram (secreto TG_TOKEN) y al cliente por correo (secreto RESEND_KEY; opcionales CORREO_DE y CORREO_RESPUESTA).
//
// Reglas (iguales a la tienda):
// - débito y crédito; sin OXXO ni pagos en efectivo
// - la comisión de Mercado Pago (+ IVA) la paga el cliente: se suma al cobro
// - los meses los escoge el cliente dentro de Mercado Pago (con intereses, los paga él)
// - lo de entrega inmediata se paga completo; lo sobre pedido con anticipo o completo; el envío con lo último
// - el servidor vuelve a calcular todo con los precios de la tienda (datos.json): no se fía de lo que mande el navegador

const TIENDA = 'https://dealersportsmx.com';
const ORIGENES = ['https://dealersportsmx.com', 'https://www.dealersportsmx.com', 'https://dealersportsmx-source.github.io', 'http://localhost:8769', 'http://localhost:8772'];
// mismos números que TIENDA.tarjeta en index.html (si los cambias allá, cámbialos aquí)
const TARJETA = { pct: 3.49, fijo: 4, iva: 16 };
const ENVIO = { m: 100, n: 170, x: 250, tope: 0 }; // igual que la tienda: Monterrey, FedEx o Estafeta, DHL; arriba de gratisMas gratis (tope 0 = sin tope)

const json = (o, status, origen) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...cors(origen) } });
const cors = o => ({ 'Access-Control-Allow-Origin': ORIGENES.includes(o) ? o : ORIGENES[0], 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Clave' });

function conComision(neto) {
  const iva = 1 + TARJETA.iva / 100, pct = TARJETA.pct / 100;
  return neto > 0 ? Math.ceil((neto + TARJETA.fijo * iva) / (1 - pct * iva)) : 0;
}
function redondear(x, r) { r = +r || 1; const v = Math.round((+x || 0) * 100) / 100; return Math.floor(v / r + 0.5 + 1e-9) * r; }

async function datosTienda() {
  const r = await fetch(TIENDA + '/datos.json?t=' + Date.now(), { cf: { cacheTtl: 60 } });
  return r.json();
}

// el pedido viene en el link: folio~entrega~pago~nombre!id~color~talla~precio,...
function leerHash(hash) {
  const [cab, its] = String(hash || '').split('!'); const [folio, ent] = (cab || '').split('~');
  const items = (its || '').split(',').filter(Boolean).map(s => { const [id, col, tal, pre] = s.split('~'); return { id, color: dec(col), talla: dec(tal), precio: +pre || 0 }; });
  return { folio, ent: ['n', 'x'].includes(ent) ? ent : 'm', items };
}
const dec = s => { try { return decodeURIComponent(s || ''); } catch (e) { return s || ''; } };

// revisa cada prenda contra la tienda: que exista y que el precio no sea menor al 70 % del de la tienda (deja pasar descuentos)
function revisar(items, d) {
  const P = new Map((d.productos || []).map(p => [p.id, p]));
  let sub = 0, inm = 0;
  for (const x of items) {
    const p = P.get(x.id); if (!p) throw new Error('Una prenda del pedido ya no está en la tienda. Escríbenos por WhatsApp.');
    const c = (p.colores || []).find(c => c.nombre === x.color) || {};
    const ref = +(c.precio != null ? c.precio : p.precio) || 0;
    if (ref && x.precio < ref * 0.7) throw new Error('El precio de una prenda cambió. Vuelve a abrir la tienda y arma tu pedido otra vez.');
    sub += x.precio;
    const sp = p.estado !== 'disponible'; // igual que sobrePedido() de la tienda
    if (!sp) inm += x.precio;
  }
  return { sub, inm, sp: sub - inm };
}

// ---------- existencias de entrega inmediata (también "En camino") ----------
// La tienda publica cuántas piezas hay (datos.json). Cada venta con tarjeta se anota aquí y se resta al momento:
//   KV "v:<folio>" = lo que se llevó ese pedido · KV "stock" = la lista junta (lo que lee la tienda) · KV "a:<pieza>" = apartada mientras alguien paga
// n = 1 vendida, n = -1 regresó (pedido cancelado). Cuando tu Catálogo ya la descontó, su número v queda en la prenda (vt) y aquí deja de contar.
const APARTA_MIN = 15; // minutos que se guarda la pieza mientras el cliente paga
const claveP = (id, c, t) => id + '|' + c + '|' + t;
// busca la talla en la tienda; null = no es de entrega inmediata o no se encontró (no se revisa)
function piezaDe(P, x) {
  const p = P.get(x.id); if (!p || p.estado !== 'disponible') return null;
  const c = (p.colores || []).find(c => (c.nombre || '') === (x.color || '')); if (!c) return null;
  const ts = c.tallas || {}, ks = Object.keys(ts);
  const t = x.talla || ks.find(k => +ts[k] > 0) || ks[0]; if (!t || !(t in ts)) return null; // accesorios: van sin talla
  return { k: claveP(p.id, c.nombre || '', t), id: p.id, c: c.nombre || '', t, hay: Math.max(0, +ts[t] || 0), vt: p.vt || [], nombre: p.nombre };
}
async function leerVentas(env) { return ((env.PEDIDOS && await env.PEDIDOS.get('stock', 'json')) || {}).ventas || []; }
const vendidasDe = (ventas, z) => ventas.reduce((a, v) => a + (v.id === z.id && v.c === z.c && v.t === z.t && !z.vt.includes(v.v) ? v.n : 0), 0);
const quedanDe = (ventas, z) => z.hay - vendidasDe(ventas, z);
// junta las piezas iguales del pedido: [{pieza, n}]
function porPieza(items, P) {
  const m = new Map();
  for (const x of items) { const z = piezaDe(P, x); if (!z) continue; const g = m.get(z.k) || { z, n: 0 }; g.n++; m.set(z.k, g); }
  return [...m.values()];
}
async function huella(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].slice(0, 7).map(x => x.toString(16).padStart(2, '0')).join(''); }
// guarda lo de un pedido y lo mete a la lista junta (si dos pagos caen al mismo tiempo, la revisión de cada 10 min lo empareja)
async function guardarVenta(env, folio, reg) {
  await env.PEDIDOS.put('v:' + folio, JSON.stringify(reg), { metadata: { n: reg.v.length } });
  const st = (await env.PEDIDOS.get('stock', 'json')) || { ventas: [] };
  st.ventas = st.ventas.filter(v => v.f !== folio).concat(reg.v.map(v => ({ ...v, f: folio })));
  await env.PEDIDOS.put('stock', JSON.stringify(st)); return st.ventas;
}
async function emparejarVentas(env) {
  const st = (await env.PEDIDOS.get('stock', 'json')) || { ventas: [] }, tiene = {}; let cursor, cambio = false;
  st.ventas.forEach(v => { tiene[v.f] = (tiene[v.f] || 0) + 1; });
  do {
    const r = await env.PEDIDOS.list({ prefix: 'v:', cursor }); cursor = r.list_complete ? null : r.cursor;
    for (const k of r.keys) {
      const folio = k.name.slice(2); if ((k.metadata || {}).n <= (tiene[folio] || 0)) continue;
      const reg = await env.PEDIDOS.get(k.name, 'json'); if (!reg) continue;
      st.ventas = st.ventas.filter(v => v.f !== folio).concat(reg.v.map(v => ({ ...v, f: folio }))); cambio = true;
    }
  } while (cursor);
  if (cambio) await env.PEDIDOS.put('stock', JSON.stringify(st));
}
// antes de cobrar: que alcancen las piezas y que nadie más esté pagando la última
async function revisarPiezas(env, ped, P, quien) {
  if (!env.PEDIDOS || await env.PEDIDOS.get('v:' + ped.folio)) return { apartar: [] }; // este pedido ya se pagó: sus piezas ya están descontadas
  const grupos = porPieza(ped.items, P); if (!grupos.length) return { apartar: [] };
  const ventas = await leerVentas(env), agotadas = []; let ocupada = false;
  for (const { z, n } of grupos) {
    const q = quedanDe(ventas, z); if (q < n) { agotadas.push({ id: z.id, color: z.c, talla: z.t, quedan: Math.max(0, q) }); continue; }
    const ap = ((await env.PEDIDOS.get('a:' + encodeURIComponent(z.k), 'json')) || []).filter(a => a.hasta > Date.now() && a.quien !== quien && a.folio !== ped.folio);
    if (q - ap.reduce((a, x) => a + x.n, 0) < n) ocupada = true;
  }
  if (agotadas.length) return { agotadas, error: 'Una de tus prendas se acaba de agotar. Quítala de tu bolsa para continuar.' };
  if (ocupada) return { ocupada, error: 'Otra persona está pagando la última pieza. Intenta de nuevo en ' + APARTA_MIN + ' minutos.' };
  return { apartar: grupos };
}
async function apartarPiezas(env, folio, quien, grupos, soltar) {
  for (const { z, n } of grupos) {
    const k = 'a:' + encodeURIComponent(z.k), otros = ((await env.PEDIDOS.get(k, 'json')) || []).filter(a => a.hasta > Date.now() && a.folio !== folio && a.quien !== quien);
    if (!soltar) otros.push({ folio, quien, n, hasta: Date.now() + APARTA_MIN * 60000 });
    if (otros.length) await env.PEDIDOS.put(k, JSON.stringify(otros), { expirationTtl: APARTA_MIN * 60 }); else await env.PEDIDOS.delete(k);
  }
}
// al pagarse: descuenta las piezas una sola vez por pedido y regresa el texto para tu Telegram
async function descontar(env, ped) {
  if (!env.PEDIDOS || await env.PEDIDOS.get('v:' + ped.folio)) return '';
  const d = await datosTienda(), P = new Map((d.productos || []).map(p => [p.id, p])), items = leerHash(ped.hash).items, v = [], sin = [];
  for (const x of items) {
    const z = piezaDe(P, x);
    if (z) v.push({ v: await huella(ped.folio + '|' + ped.cobros.map(c => c.id).join() + '|' + v.length), id: z.id, c: z.c, t: z.t, n: 1 });
    else if ((P.get(x.id) || {}).estado === 'disponible') sin.push(P.get(x.id).nombre + (x.talla ? ' ' + x.talla : ''));
  }
  let txt = '';
  if (v.length) {
    await apartarPiezas(env, ped.folio, '', porPieza(items, P), true).catch(() => {}); // ya se pagó: se suelta lo apartado
    const ventas = await guardarVenta(env, ped.folio, { v }), l = porPieza(items, P).map(({ z }) => ({ z, q: quedanDe(ventas, z) }));
    txt += '\n\n📦 <b>Ya se descontó de tu tienda</b> (no la bajes a mano):\n' + l.map(({ z, q }) => '• ' + h([z.nombre, z.c, z.t].filter(Boolean).join(' · ')) + ': ' + (q > 0 ? (q === 1 ? 'queda 1' : 'quedan ' + q) : 'agotada')).join('\n');
    const doble = l.filter(({ q }) => q < 0);
    if (doble.length) txt += '\n\n🚨 <b>Se vendió de más:</b> ' + doble.map(({ z }) => h(z.nombre + ' ' + z.t)).join(', ') + '. Ya no quedaba pieza cuando entró este pago: contacta al cliente.';
  }
  if (sin.length) txt += '\n\n⚠️ No pude descontar: ' + h(sin.join(', ')) + '. Bájala a mano.';
  return txt;
}
// cancelar un pedido regresa sus piezas a la tienda; reactivarlo las vuelve a descontar
async function moverVenta(env, folio, regresa) {
  const reg = env.PEDIDOS && await env.PEDIDOS.get('v:' + folio, 'json'); if (!reg || !!reg.regreso === regresa) return;
  const vend = reg.v.filter(x => !x.m), m = (reg.m || 0) + 1;
  for (const x of vend) reg.v.push({ ...x, v: await huella(x.v + '|' + m), n: regresa ? -1 : 1, m });
  reg.m = m; reg.regreso = regresa; await guardarVenta(env, folio, reg);
}

// llamada a Mercado Pago con tu llave
async function mp(ruta, env, opt) {
  opt = opt || {};
  return fetch('https://api.mercadopago.com' + ruta, { ...opt, headers: { Authorization: 'Bearer ' + env.MP_TOKEN, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
}

// ---------- lo que ya entró con tarjeta (sin la comisión: solo lo que cuenta para el pedido) ----------
// API de Orders: cada cobro lleva 2 renglones (external_code 'pedido' y 'comision'); se suma solo 'pedido' de las órdenes pagadas.
const fecha = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
function netoDeOrden(o) {
  const its = o.items || [];
  const ped = its.filter(x => x.external_code === 'pedido' || (x.external_code !== 'comision' && !/comisi/i.test(x.title || '')));
  if (ped.length) return ped.reduce((a, x) => a + (+x.unit_price || 0) * (+x.quantity || 1), 0);
  const iva = 1 + TARJETA.iva / 100, pagado = +o.total_paid_amount || +o.total_amount || 0; // respaldo: lo cobrado menos la comisión
  return pagado > 0 ? Math.floor(pagado * (1 - TARJETA.pct / 100 * iva) - TARJETA.fijo * iva + 0.5) : 0;
}
// datos del pago para tu panel: cuándo, con qué tarjeta y a cuántos meses
function datosPago(o) {
  const p = ((o.transactions || {}).payments || [])[0] || {}, m = p.payment_method || {};
  return { estado: o.status, detalle: o.status_detail || '', pagadoEl: o.last_updated_date || o.created_date || '',
    tarjeta: m.id || '', tipoTarjeta: m.type || '', meses: +m.installments || 1, cobrado: +o.total_paid_amount || +p.paid_amount || 0 };
}
// respaldo para pedidos que no están guardados: busca en Mercado Pago por folio (rango máximo 1 mes: 3 tramos de 29 días)
async function buscarPagados(folio, env, diag) {
  const DIA = 864e5, ahora = Date.now(), ids = new Set();
  for (let i = 0; i < 3; i++) {
    const fin = fecha(ahora + 60000 - i * 29 * DIA), ini = fecha(ahora + 60000 - (i + 1) * 29 * DIA);
    const r = await mp('/v1/orders?external_reference=' + encodeURIComponent(folio) + '&begin_date=' + ini + '&end_date=' + fin + '&limit=50', env);
    const j = await r.json().catch(() => ({}));
    if (diag) diag.push({ busqueda: i, http: r.status, error: j.message || j.errors || undefined, ordenes: (j.data || []).map(o => ({ id: o.id, status: o.status })) });
    (j.data || []).filter(o => o.status === 'processed').forEach(o => ids.add(o.id));
  }
  const pagos = [];
  for (const id of ids) {
    const o = await (await mp('/v1/orders/' + id, env)).json().catch(() => ({}));
    if (o.status !== 'processed') continue;
    pagos.push({ id, neto: netoDeOrden(o), ...datosPago(o) });
    if (diag) diag.push({ orden: id, pago: datosPago(o), renglones: (o.items || []).map(x => [x.title, x.unit_price, x.external_code]) });
  }
  return pagos;
}

// ---------- pedidos guardados (Cloudflare KV "PEDIDOS"): uno por folio, con su link, sus cobros y en qué va ----------
const DIA = 864e5, WHATSAPP = '528120796757';
const FINAL = ['processed', 'failed', 'canceled', 'expired', 'refunded', 'charged_back'];
const DIR_K = ['tel', 'cp', 'col', 'ciudad', 'edo', 'calle', 'ext', 'int', 'ref', 'mail', 'promo']; // igual que la tienda (promo '1' = acepta promociones)
const ETAPAS = { pagado: 'Pago recibido', camino: 'En camino', llego: 'Llegó a Monterrey', enviado: 'Enviado', entregado: 'Entregado' };
const PAQ = { dhl: 'DHL', fedex: 'FedEx', estafeta: 'Estafeta', mty: 'Entrega a domicilio en Monterrey' };
const ENVIO_TXT = { m: 'Monterrey y área metropolitana (a domicilio)', n: 'FedEx o Estafeta (3 a 7 días hábiles)', x: 'DHL (1 a 3 días hábiles)' };
const TIPO_TXT = { anticipo: 'Anticipo', completo: 'Pago completo', resto: 'Resto' };
const TARJ = { visa: 'Visa', master: 'Mastercard', amex: 'American Express', debvisa: 'Visa débito', debmaster: 'Mastercard débito', carnet: 'Carnet' };
function rastreo(paq, g) {
  g = encodeURIComponent(String(g || '').trim()); if (!g) return '';
  return paq === 'dhl' ? 'https://www.dhl.com/mx-es/home/rastreo.html?tracking-id=' + g + '&submit=1'
    : paq === 'fedex' ? 'https://www.fedex.com/fedextrack/?trknbr=' + g
    : paq === 'estafeta' ? 'https://cs.estafeta.com/es/Tracking/searchByGet?wayBill=' + g + '&wayBillType=1&isShipmentDetail=False' : '';
}
const h = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = n => '$' + Math.round(+n || 0).toLocaleString('es-MX');
const hora = iso => iso ? new Date(iso).toLocaleString('es-MX', { timeZone: 'America/Monterrey', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
const linkPedido = p => TIENDA + '/' + (p.borrador ? 'borrador/' : '') + '#pedido=' + p.hash;
const tarjetaTxt = c => [TARJ[c.tarjeta] || c.tarjeta || '', c.meses > 1 ? 'a ' + c.meses + ' meses' : ''].filter(Boolean).join(' ');
function cliente(hash) {
  const [cab, , dirS] = String(hash || '').split('!'), nombre = dec((cab || '').split('~')[3] || '');
  const d = dirS ? Object.fromEntries(DIR_K.map((k, i) => [k, dec(dirS.split('~')[i] || '')])) : {};
  return { nombre, ...d, tel10: String(d.tel || '').replace(/\D/g, '').slice(-10) };
}
const dirTexto = d => [[d.calle, d.ext, d.int ? 'int. ' + d.int : ''].filter(Boolean).join(' '), d.col, d.cp ? 'C.P. ' + d.cp : '', d.ciudad, d.edo].filter(x => String(x || '').trim()).join(', ') + (d.ref ? '. Ref: ' + d.ref : '');
let DATOS = null, DATOS_T = 0;
async function datosCache() { if (!DATOS || Date.now() - DATOS_T > 120000) { DATOS = await datosTienda(); DATOS_T = Date.now(); } return DATOS; }
function prendas(p, d) {
  const P = new Map(((d && d.productos) || []).map(x => [x.id, x]));
  return leerHash(p.hash).items.map(x => {
    const pr = P.get(x.id), c = pr ? ((pr.colores || []).find(c => c.nombre === x.color) || (pr.colores || [])[0] || {}) : {};
    let foto = (c.fotos && c.fotos[0]) || (pr && pr.fotos && pr.fotos[0]) || ''; if (foto && !/^https?:/.test(foto)) foto = TIENDA + '/' + foto.replace(/^\.?\//, '');
    return { ...x, nombre: pr ? (pr.codigo ? pr.codigo + ' · ' : '') + pr.nombre : 'Prenda', marca: (pr && pr.marca) || '', foto, sp: pr ? pr.estado !== 'disponible' : false, llegaFecha: (pr && pr.llegaFecha) || '', dropFecha: (pr && pr.dropFecha) || '' };
  });
}
// entrega inmediata que todavía no llega a Monterrey (fecha de llegada futura): en los correos se dice "En camino", nunca "entrega inmediata"
const enCamino = x => !!(x && !x.sp && x.llegaFecha && new Date(String(x.llegaFecha).slice(0, 10) + 'T23:59:00-06:00') > new Date());
const fechaLarga = s => new Date(String(s).slice(0, 10) + 'T18:00:00Z').toLocaleDateString('es-MX', { timeZone: 'America/Monterrey', day: 'numeric', month: 'long' });
const caminoTxt = x => 'En camino'; // solo "En camino", sin fecha (regla del dueño)
// entrega estimada (igual que la tienda): entrega inmediata sale hoy; sobre pedido llega a Monterrey de 12 a 15 días naturales (regla del dueño, 22-dic-2026)
// después del cierre de la preventa (o en su fecha de llegada); más los días hábiles de la paquetería. Se fija al primer pago.
// regla del dueño (27-dic-2026): el día de la compra no cuenta; el pedido sale el siguiente día hábil y de ahí corren los días de la paquetería
const DESCANSO = ['01-01', '05-01', '09-16', '12-25']; // festivos sin paquetería
// las fechas se manejan al mediodía de Monterrey (18:00 UTC), para que en la noche no se adelante el día
const mediodia = s => new Date(String(s).slice(0, 10) + 'T18:00:00Z');
const hoyMty = () => mediodia(new Date(Date.now() - 6 * 3600e3).toISOString());
const esHabil = d => d.getUTCDay() % 6 !== 0 && !DESCANSO.includes(d.toISOString().slice(5, 10));
const DIAS_ENVIO = { m: [0, 1], n: [3, 7], x: [1, 3] };
const masDias = (d, n) => new Date(+d + n * DIA);
function masHabiles(d, n) { d = new Date(d); while (n > 0) { d = new Date(+d + DIA); if (esHabil(d)) n--; } return d; }
function entregaEstimada(its, ent) {
  const hoy = hoyMty(); let a0 = hoy, a1 = hoy;
  for (const x of its.filter(x => x.sp || (x.llegaFecha && mediodia(x.llegaFecha) >= hoy))) { // entrega inmediata que aún no llega: su fecha de llegada
    let b0, b1; const lleg = x.llegaFecha ? mediodia(x.llegaFecha) : null, cierre = x.dropFecha ? mediodia(x.dropFecha) : null;
    if (lleg && lleg >= hoy) { b0 = lleg; b1 = masDias(lleg, x.sp ? 5 : 2); }
 else { const base = cierre && cierre > hoy ? cierre : hoy; b0 = masDias(base, 12); b1 = masDias(base, 15); }
    if (b0 > a0) a0 = b0; if (b1 > a1) a1 = b1;
  }
  const [m0, m1] = DIAS_ENVIO[ent] || DIAS_ENVIO.n; return [masHabiles(a0, 1 + m0).toISOString(), masHabiles(a1, 1 + m1).toISOString()];
}
function textoEntrega(r) {
  if (!r) return '';
  const f = iso => new Date(iso).toLocaleDateString('es-MX', { timeZone: 'America/Monterrey', day: 'numeric', month: 'long' });
  return f(r[0]) === f(r[1]) ? 'el ' + f(r[0]) : 'entre el ' + f(r[0]) + ' y el ' + f(r[1]);
}
const pagosDe = ped => (ped.cobros || []).filter(c => c.estado === 'processed').map(c => ({ tipo: c.tipo, neto: c.neto, cobro: c.cobro, fecha: c.pagadoEl, tarjeta: c.tarjeta, tipoTarjeta: c.tipoTarjeta, meses: c.meses }));
const pagadoDe = ped => pagosDe(ped).reduce((a, p) => a + p.neto, 0);
const faltaDe = ped => Math.max(0, (ped.total || 0) - pagadoDe(ped));
// el revisor automático (cada 10 min) solo abre los pedidos marcados: pagos por confirmar o saldo por recordar
const necesita = p => (p.cobros || []).some(c => !FINAL.includes(c.estado) && Date.now() - Date.parse(c.creado) < DIA)
  || (p.etapa === 'llego' && faltaDe(p) > 0 && ((p.avisos || {}).recordatorios || 0) < 2);
async function leerPedido(env, folio) { return env.PEDIDOS ? await env.PEDIDOS.get('p:' + folio, 'json') : null; }
async function guardarPedido(env, ped) { if (env.PEDIDOS) await env.PEDIDOS.put('p:' + ped.folio, JSON.stringify(ped), { metadata: { r: necesita(ped) ? 1 : 0 } }); }

// pregunta a Mercado Pago solo por los cobros que todavía no terminan; regresa los que se acaban de pagar
async function actualizar(env, ped, cupo) {
  const nuevos = []; let cambio = false;
  for (const c of ped.cobros || []) {
    if (FINAL.includes(c.estado)) continue;
    if (c.revisado && Date.now() - Date.parse(c.creado) > DIA) continue; // cobro abandonado hace más de 1 día: ya no se revisa
    if (cupo && cupo.n-- <= 0) break;
    const o = await (await mp('/v1/orders/' + c.id, env)).json().catch(() => null);
    if (!o || !o.status) continue;
    Object.assign(c, datosPago(o), { revisado: true }); cambio = true;
    if (c.estado === 'processed' && !c.avisado) { c.avisado = true; nuevos.push(c); }
  }
  if (cambio) await guardarPedido(env, ped);
  return nuevos;
}
async function pagadoFolio(env, folio, ctx) {
  const ped = await leerPedido(env, folio);
  if (ped) {
    const nuevos = await actualizar(env, ped);
    if (nuevos.length) { const t = avisarPagos(env, ped, nuevos); if (ctx) ctx.waitUntil(t); else await t; }
    return { ped, pagado: pagadoDe(ped), pagos: pagosDe(ped) };
  }
  const pagos = (await buscarPagados(folio, env)).map(p => ({ tipo: '', neto: p.neto, fecha: p.pagadoEl, tarjeta: p.tarjeta, tipoTarjeta: p.tipoTarjeta, meses: p.meses }));
  return { ped: null, pagado: pagos.reduce((a, p) => a + p.neto, 0), pagos };
}

// ---------- avisos: a tu iPhone (Telegram) y al cliente (correo) ----------
async function telegram(env, texto) {
  if (!env.TG_TOKEN) return { ok: false, motivo: 'sin TG_TOKEN' };
  const chat = env.TG_CHAT || (env.PEDIDOS && await env.PEDIDOS.get('cfg:tg'));
  if (!chat) return { ok: false, motivo: 'Telegram sin conectar' };
  const r = await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null);
  return { ok: !!(r && r.ok) };
}
async function enviarCorreo(env, para, asunto, html) {
  if (!env.RESEND_KEY) return { ok: false, motivo: 'correo sin activar' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(para || '')) return { ok: false, motivo: 'el cliente no tiene correo' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.CORREO_DE || 'DEALER SPORTS MX <pedidos@dealersportsmx.com>', to: [para], subject: asunto, html, ...(env.CORREO_RESPUESTA ? { reply_to: env.CORREO_RESPUESTA } : {}) }),
  }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : {};
  return { ok: !!(r && r.ok), motivo: r && !r.ok ? (j.message || 'error ' + r.status) : (r ? undefined : 'sin conexión') };
}
function anotarCorreo(ped, tipo, res) { (ped.correos = ped.correos || []).push({ tipo, fecha: new Date().toISOString(), ok: res.ok, motivo: res.motivo }); }

// correo con el estilo de la tienda: blanco y negro, productos con foto, cuenta, envío y botón
function correoHTML(o) {
  const { ped, its, cli } = o, pagado = pagadoDe(ped), falta = faltaDe(ped);
  const fila = (a, b, fuerte) => '<tr><td style="padding:4px 0;color:' + (fuerte ? '#111' : '#555') + ';' + (fuerte ? 'font-weight:700;' : '') + '">' + a + '</td><td align="right" style="padding:4px 0;' + (fuerte ? 'font-weight:700;' : '') + '">' + b + '</td></tr>';
  const boton = o.boton ? '<tr><td style="padding:22px 28px 6px"><a href="' + h(o.boton[1]) + '" style="display:block;background:#111;color:#fff;text-decoration:none;text-align:center;font-weight:700;padding:14px 18px;border-radius:999px">' + h(o.boton[0]) + '</a></td></tr>' : '';
  return '<!doctype html><html><body style="margin:0;background:#f2f1ee;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#111">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ee"><tr><td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:14px;overflow:hidden">' +
    '<tr><td align="center" style="padding:24px 28px 18px;border-bottom:3px solid #111"><a href="' + TIENDA + '"><img src="' + TIENDA + '/logo.png" width="190" alt="DEALER SPORTS MX" style="display:block;width:190px;max-width:70%;height:auto;border:0"></a></td></tr>' +
    '<tr><td style="padding:26px 28px 0"><p style="margin:0 0 6px;font-size:13px;color:#777;letter-spacing:.06em">PEDIDO ' + h(ped.folio) + '</p>' +
    '<h1 style="margin:0 0 10px;font-size:24px;line-height:1.2">' + h(o.titulo) + '</h1><p style="margin:0;font-size:15px;line-height:1.55;color:#333">' + o.intro + '</p></td></tr>' +
    (o.extra ? '<tr><td style="padding:16px 28px 0">' + o.extra + '</td></tr>' : '') + boton +
    '<tr><td style="padding:22px 28px 0"><p style="margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:.08em;color:#777">PRODUCTOS</p>' +
    its.map(x => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #eee"><tr>' +
      '<td width="68" style="padding:10px 12px 10px 0">' + (x.foto ? '<img src="' + h(x.foto) + '" width="56" height="70" alt="" style="display:block;width:56px;height:70px;object-fit:cover;border-radius:8px">' : '') + '</td>' +
      '<td style="padding:10px 0;font-size:14px"><b>' + h(x.nombre) + '</b><br><span style="color:#777;font-size:13px">' + h([x.marca, x.color, x.talla ? 'Talla ' + x.talla : ''].filter(Boolean).join(' · ')) + '</span>' + (enCamino(x) ? '<br><span style="font-size:12px;font-weight:700;color:#111">' + h(caminoTxt(x)) + '</span>' : '') + '</td>' +
      '<td align="right" style="padding:10px 0;font-size:14px;font-weight:700;white-space:nowrap">' + money(x.precio) + '</td></tr></table>').join('') +
    '</td></tr><tr><td style="padding:10px 28px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #eee;font-size:14px">' +
    fila('Productos', money(ped.sub)) + fila('Envío', ped.env ? money(ped.env) : 'Gratis') + fila('Total', money(ped.total), true) +
    (pagado ? fila('Pagado', money(pagado)) : '') + (falta && pagado ? fila('Saldo pendiente', money(falta), true) : '') + '</table></td></tr>' +
    '<tr><td style="padding:18px 28px 0"><p style="margin:0 0 6px;font-size:12px;font-weight:800;letter-spacing:.08em;color:#777">ENVÍO</p><p style="margin:0;font-size:14px;line-height:1.5">' +
    h(ENVIO_TXT[ped.ent] || ENVIO_TXT.m) + (cli.calle ? '<br><span style="color:#555">' + h([cli.nombre, cli.tel].filter(Boolean).join(' · ')) + '<br>' + h(dirTexto(cli)) + '</span>' : '') + '</p></td></tr>' +
    '<tr><td style="padding:24px 28px 26px;font-size:13px;color:#777;line-height:1.5">¿Dudas sobre tu pedido? Escríbenos por <a href="https://wa.me/' + WHATSAPP + '" style="color:#111">WhatsApp</a>.<br><a href="' + h(linkPedido(ped)) + '" style="color:#111">Ver mi pedido</a></td></tr>' +
    '</table><p style="font-size:11px;color:#999;margin:14px 0 0">DEALER SPORTS MX · Monterrey, N.L.</p></td></tr></table></body></html>';
}
// texto de cada correo al cliente
function correoDe(tipo, ped, extra, its) {
  const falta = faltaDe(ped), pagado = pagadoDe(ped), f = ped.folio, ult = extra && extra.cobro;
  const cam = (its || []).filter(enCamino), llega = cam.length ? cam.map(x => x.llegaFecha).sort().pop() : '';
  const soloCamino = !!llega && !(its || []).some(x => x.sp); // solo piezas en camino: la misma fecha que vio en la página, sin rango
  const pagar = ['Pagar ' + money(falta), linkPedido(ped)], ver = ['Ver mi pedido', linkPedido(ped)];
  switch (tipo) {
    case 'pago': return {
      asunto: 'Confirmación de tu pedido ' + f, titulo: 'Gracias por tu compra', boton: ver,
      extra: ped.entrega ? '<div style="background:#f6f5f2;border-radius:10px;padding:14px 16px;font-size:14px">' + (soloCamino ? 'Fecha de llegada a Monterrey' : 'Entrega estimada') + '<br><b style="font-size:16px">' + h(soloCamino ? 'aprox. ' + fechaLarga(llega) : textoEntrega(ped.entrega)) + '</b>' +
        (leerHash(ped.hash).items.length && falta > 0 ? '<br><span style="color:#777;font-size:12px">La fecha de los productos sobre pedido depende de la marca.</span>' : '') +
        (llega ? '<br><span style="color:#777;font-size:12px">' + (cam.length > 1 ? 'Algunos productos vienen' : (its.length > 1 ? 'Uno de tus productos viene' : 'Tu producto viene')) + ' en camino. Tu pedido se envía en cuanto llegue. El tiempo de la paquetería es aparte.</span>' : '') + '</div>' : '',
      intro: falta > 0 ? 'Recibimos tu anticipo de <b>' + money(ult ? ult.neto : pagado) + '</b>. Te avisaremos por este medio cuando tu pedido vaya en camino y cuando llegue, para liquidar el saldo de <b>' + money(falta) + '</b>.'
        : 'Recibimos tu pago de <b>' + money(ult ? ult.neto : pagado) + '</b>.' + (llega ? ' Te avisaremos en cuanto tu pedido salga.' : ' Te enviaremos tu número de guía en cuanto tu pedido salga.'),
    };
    case 'resto': return {
      asunto: 'Pago recibido · pedido ' + f, titulo: 'Pago recibido', boton: ver,
      intro: 'Recibimos tu pago de <b>' + money(ult ? ult.neto : 0) + '</b>.' + (falta > 0 ? ' Tu saldo pendiente es de <b>' + money(falta) + '</b>.' : ' Tu pedido está liquidado y lo estamos preparando para enviarlo.'),
    };
    case 'camino': return { asunto: 'Tu pedido ' + f + ' va en camino', titulo: 'Tu pedido va en camino', boton: ver, intro: 'Tus productos ya fueron solicitados y van en camino. Te avisaremos en cuanto lleguen.' };
    case 'llego': return {
      asunto: 'Tu pedido ' + f + ' ya llegó', titulo: 'Tu pedido ya llegó', boton: falta > 0 ? pagar : ver,
      intro: falta > 0 ? 'Tus productos ya están con nosotros. Para enviártelos, liquida el saldo pendiente de <b>' + money(falta) + '</b> con tarjeta o por transferencia.' : 'Tus productos ya están con nosotros y estamos preparando tu envío.',
    };
    case 'recordatorio': return {
      asunto: 'Recordatorio: saldo pendiente de tu pedido ' + f, titulo: 'Tu pedido te espera', boton: pagar,
      intro: 'Tus productos ya están con nosotros. Para enviártelos, liquida el saldo pendiente de <b>' + money(falta) + '</b> con tarjeta o por transferencia.',
    };
    case 'enviado': {
      const url = rastreo(ped.paq, ped.guia), mty = ped.paq === 'mty';
      return {
        asunto: 'Tu pedido ' + f + ' fue enviado', titulo: mty ? 'Tu pedido va en ruta' : 'Tu pedido fue enviado',
        intro: mty ? 'Tu pedido va en ruta a tu domicilio. Te contactaremos por WhatsApp al llegar.' : 'Tu pedido ya fue enviado por <b>' + h(PAQ[ped.paq] || 'paquetería') + '</b>.',
        extra: ped.guia ? '<div style="background:#f6f5f2;border-radius:10px;padding:14px 16px;font-size:14px">Número de guía<br><b style="font-size:18px;letter-spacing:.04em">' + h(ped.guia) + '</b></div>' : '',
        boton: url ? ['Rastrear mi pedido', url] : ver,
      };
    }
    case 'entregado': return { asunto: 'Tu pedido ' + f + ' fue entregado', titulo: 'Pedido entregado', boton: null, intro: 'Tu pedido fue entregado. Gracias por tu compra en DEALER SPORTS MX.' };
  }
  return null;
}
async function correoCliente(env, ped, tipo, extra) {
  const cli = cliente(ped.hash), its = prendas(ped, await datosCache().catch(() => null)), c = correoDe(tipo, ped, extra, its); if (!c) return { ok: false };
  const res = await enviarCorreo(env, cli.mail, c.asunto, correoHTML({ ...c, ped, its, cli }));
  anotarCorreo(ped, tipo, res); return res;
}
// mensaje para ti: todo el pedido en un vistazo
function resumenTG(ped, its) {
  const cli = cliente(ped.hash), falta = faltaDe(ped);
  return '<b>Cliente:</b> ' + h(cli.nombre || 'Sin nombre') + (cli.tel10 ? ' · <a href="https://wa.me/52' + cli.tel10 + '">' + h(cli.tel) + '</a>' : '') + (cli.mail ? '\n<b>Correo:</b> ' + h(cli.mail) : '') + '\n<b>Promociones:</b> ' + (cli.promo === '1' ? 'Sí acepta' : 'No') +
    (ped.entrega ? '\n<b>Entrega estimada:</b> ' + h(textoEntrega(ped.entrega)) : '') +
    '\n\n<b>Productos:</b>\n' + its.map(x => '• ' + h([x.nombre, x.color, x.talla ? 'Talla ' + x.talla : ''].filter(Boolean).join(' · ')) + ' · ' + money(x.precio) + (x.sp ? ' <i>(sobre pedido)</i>' : enCamino(x) ? ' <i>(' + h(caminoTxt(x)) + ')</i>' : ' <i>(entrega inmediata)</i>')).join('\n') +
    '\n\n<b>Envío:</b> ' + h(ENVIO_TXT[ped.ent] || ENVIO_TXT.m) + ' · ' + (ped.env ? money(ped.env) : 'Gratis') + (cli.calle ? '\n' + h(dirTexto(cli)) : '') +
    '\n\n<b>Total:</b> ' + money(ped.total) + ' · <b>Pagado:</b> ' + money(pagadoDe(ped)) + (falta ? ' · <b>Falta:</b> ' + money(falta) : ' · <b>Liquidado</b>') +
    '\n\n<a href="' + h(linkPedido(ped)) + '">Ver pedido</a>' + (ped.borrador ? '  <i>(prueba)</i>' : '');
}
async function avisarPagos(env, ped, nuevos) {
  const its = prendas(ped, await datosCache().catch(() => null));
  for (const c of nuevos) {
    const desc = c.tipo === 'resto' || ped.cancelado ? '' : await descontar(env, ped).catch(() => '\n\n⚠️ No pude descontar las piezas de la tienda: bájalas a mano.');
    if (!ped.entrega && c.tipo !== 'resto') ped.entrega = entregaEstimada(its, ped.ent);
    if (!ped.etapa) { ped.etapa = 'pagado'; (ped.historial = ped.historial || []).push({ etapa: 'pagado', fecha: c.pagadoEl || new Date().toISOString() }); }
    await telegram(env, '💳 <b>' + (c.tipo === 'resto' ? 'Pago del resto' : 'Nuevo pedido pagado') + ' · ' + h(ped.folio) + '</b>\n' + (TIPO_TXT[c.tipo] || 'Pago') + ' <b>' + money(c.neto) + '</b> (cobrado ' + money(c.cobro) + ')' +
      (tarjetaTxt(c) ? ' · ' + h(tarjetaTxt(c)) : '') + '\n' + h(hora(c.pagadoEl)) + '\n\n' + resumenTG(ped, its) + desc);
    await correoCliente(env, ped, c.tipo === 'resto' ? 'resto' : 'pago', { cobro: c });
  }
  await guardarPedido(env, ped);
}
// revisión automática: pagos nuevos, pagos que no se terminaron y recordatorios de saldo
async function revisarTodo(env) {
  if (!env.PEDIDOS || !env.MP_TOKEN) return { revisados: 0 };
  await emparejarVentas(env).catch(() => {});
  let cursor, n = 0; const cupo = { n: 25 };
  do {
    const r = await env.PEDIDOS.list({ prefix: 'p:', cursor }); cursor = r.list_complete ? null : r.cursor;
    for (const k of r.keys) {
      if (!(k.metadata && k.metadata.r)) continue;
      const p = await env.PEDIDOS.get(k.name, 'json'); if (!p) continue; n++;
      const nuevos = await actualizar(env, p, cupo); if (nuevos.length) await avisarPagos(env, p, nuevos);
      await avisosPendientes(env, p);
    }
  } while (cursor);
  return { revisados: n };
}
async function avisosPendientes(env, p) {
  if (p.cancelado) return; // cancelado, devuelto o prueba: ya no se avisa nada
  const av = p.avisos = p.avisos || {}, ahora = Date.now(); let cambio = false;
  // pago sin terminar: abrió Mercado Pago hace más de 1 hora, no ha pagado nada y no se te ha avisado
  const abierto = (p.cobros || []).filter(c => c.estado !== 'processed' && ahora - Date.parse(c.creado) > 60 * 60000).pop();
  if (abierto && !pagadoDe(p) && !av.abandono) {
    const its = prendas(p, await datosCache().catch(() => null));
    await telegram(env, '⚠️ <b>Pago sin terminar · ' + h(p.folio) + '</b>\nAbrió el pago de ' + money(abierto.cobro) + ' (' + (TIPO_TXT[abierto.tipo] || '') + ') el ' + h(hora(abierto.creado)) + ' y no lo completó. Aceptó que lo contacten sobre este pedido: si quieres, escríbele una sola vez desde tu app Pedidos.\n\n' + resumenTG(p, its));
    av.abandono = new Date().toISOString(); cambio = true;
  }
  // saldo pendiente: ya llegó y no ha liquidado → recordatorio a los 3 y a los 7 días
  if (p.etapa === 'llego' && faltaDe(p) > 0 && p.llegoEl) {
    const dias = (ahora - Date.parse(p.llegoEl)) / DIA, n = av.recordatorios || 0;
    if ((n === 0 && dias >= 3) || (n === 1 && dias >= 7)) {
      const res = await correoCliente(env, p, 'recordatorio'), cli = cliente(p.hash);
      await telegram(env, '🔔 <b>Saldo pendiente · ' + h(p.folio) + '</b>\n' + h(cli.nombre || 'El cliente') + ' debe ' + money(faltaDe(p)) + ' desde hace ' + Math.floor(dias) + ' días.' + (res.ok ? ' Le enviamos un recordatorio por correo.' : '') +
        (cli.tel10 ? '\n<a href="https://wa.me/52' + cli.tel10 + '">Escribirle por WhatsApp</a>' : ''));
      av.recordatorios = n + 1; cambio = true;
    }
  }
  if (cambio) await guardarPedido(env, p);
}
const resumen = p => ({
  folio: p.folio, hash: p.hash, creado: p.creado, borrador: !!p.borrador, ent: p.ent, sub: p.sub, envio: p.env, total: p.total, pagado: pagadoDe(p), falta: faltaDe(p), pagos: pagosDe(p),
  cancelado: p.cancelado || null, etapa: p.etapa || '', historial: p.historial || [], entrega: p.entrega || null, entregaTxt: textoEntrega(p.entrega), guia: p.guia || '', paq: p.paq || '', rastreo: rastreo(p.paq, p.guia), correos: p.correos || [],
  intentos: (p.cobros || []).filter(c => c.estado !== 'processed').map(c => ({ tipo: c.tipo, cobro: c.cobro, creado: c.creado, estado: c.estado || 'sin pagar', detalle: c.detalle || '' })),
});
const esDueno = (req, env) => !!env.PANEL_CLAVE && (req.headers.get('X-Clave') || '') === env.PANEL_CLAVE;

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(revisarTodo(env)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), origen = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(origen) });
    if (!env.MP_TOKEN) return json({ error: 'Falta la llave de Mercado Pago (MP_TOKEN) en Cloudflare.' }, 500, origen);
    try {
      // lo que ve el cliente: cuánto pagó y cuándo; con los últimos 4 del teléfono, también en qué va su pedido (Rastrea tu pedido)
      if (url.pathname === '/estado') {
        const folio = (url.searchParams.get('folio') || '').trim().toUpperCase();
        if (!/^DSM-[\w-]{4,20}$/.test(folio)) return json({ error: 'Folio no válido' }, 400, origen);
        if (url.searchParams.get('ver') === '1') { const diag = []; await buscarPagados(folio, env, diag); return json({ diag, guardado: !!(await leerPedido(env, folio)) }, 200, origen); }
        const { ped, pagado, pagos } = await pagadoFolio(env, folio, ctx), tel = (url.searchParams.get('tel') || '').replace(/\D/g, '');
        const out = { pagado, pagos };
        if (ped && tel.length >= 4 && cliente(ped.hash).tel10.endsWith(tel.slice(-4)))
          out.seguimiento = { etapa: ped.etapa || (pagado > 0 ? 'pagado' : ''), historial: ped.historial || [], guia: ped.guia || '', paq: ped.paq || '', rastreo: rastreo(ped.paq, ped.guia), hash: ped.hash, borrador: !!ped.borrador, total: ped.total, falta: faltaDe(ped) };
        else if (url.searchParams.has('tel')) out.noEncontrado = true;
        return json(out, 200, origen);
      }
      // piezas vendidas con tarjeta: solo prenda, color, talla y un número al azar (nada del cliente ni del pedido)
      if (url.pathname === '/existencias') return json({ ventas: (await leerVentas(env)).map(({ v, id, c, t, n }) => ({ v, id, c, t, n })) }, 200, origen);
      // ---- tu panel (app Pedidos): todo pide tu clave (secreto PANEL_CLAVE en Cloudflare) ----
      if (url.pathname.startsWith('/pedidos') || url.pathname === '/telegram' || url.pathname === '/revisar') {
        if (!env.PANEL_CLAVE) return json({ error: 'Falta poner tu clave del panel (PANEL_CLAVE) en Cloudflare.' }, 500, origen);
        if (!esDueno(req, env)) return json({ error: 'Clave incorrecta' }, 401, origen);
        if (!env.PEDIDOS) return json({ error: 'Falta conectar el almacén de pedidos (PEDIDOS) en Cloudflare.' }, 500, origen);
      }
      if (url.pathname === '/pedidos') {
        const dias = Math.min(+url.searchParams.get('dias') || 120, 400), desde = Date.now() - dias * DIA;
        const lista = [], cupo = { n: 30 }; let cursor;
        do {
          const r = await env.PEDIDOS.list({ prefix: 'p:', cursor }); cursor = r.list_complete ? null : r.cursor;
          for (const k of r.keys) { const p = await env.PEDIDOS.get(k.name, 'json'); if (p && Date.parse(p.creado) >= desde) lista.push(p); }
        } while (cursor);
        for (const p of lista) { const nuevos = await actualizar(env, p, cupo); if (nuevos.length) ctx.waitUntil(avisarPagos(env, p, nuevos)); }
        const tg = !!(env.TG_TOKEN && (env.TG_CHAT || await env.PEDIDOS.get('cfg:tg')));
        return json({ pedidos: lista.map(resumen).sort((a, b) => Date.parse(b.creado) - Date.parse(a.creado)), config: { telegram: tg, telegramLlave: !!env.TG_TOKEN, correo: !!env.RESEND_KEY } }, 200, origen);
      }
      // cambiar la etapa del pedido (En camino, Llegó, Enviado con guía, Entregado) y avisar al cliente por correo
      if (url.pathname === '/pedidos/etapa' && req.method === 'POST') {
        const b = await req.json(), ped = await leerPedido(env, b.folio);
        if (!ped) return json({ error: 'No encontré ese pedido' }, 404, origen);
        if (!ETAPAS[b.etapa]) return json({ error: 'Etapa no válida' }, 400, origen);
        const ahora = new Date().toISOString();
        ped.etapa = b.etapa;
        if (b.etapa === 'enviado') { ped.paq = PAQ[b.paq] ? b.paq : (ped.ent === 'x' ? 'dhl' : ped.ent === 'm' ? 'mty' : 'fedex'); ped.guia = String(b.guia || '').trim().slice(0, 40); }
        if (b.etapa === 'llego') { ped.llegoEl = ahora; ped.avisos = { ...(ped.avisos || {}), recordatorios: 0 }; }
        (ped.historial = ped.historial || []).push({ etapa: b.etapa, fecha: ahora, ...(b.etapa === 'enviado' ? { guia: ped.guia, paq: ped.paq } : {}) });
        let correo = null;
        if (b.avisar !== false && b.etapa !== 'pagado') correo = await correoCliente(env, ped, b.etapa);
        await guardarPedido(env, ped);
        return json({ ok: true, correo, pedido: resumen(ped) }, 200, origen);
      }
      // cancelar un pedido (prueba, cancelado o devuelto): deja de contar en tus totales y ya no manda avisos; motivo vacío = reactivar
      if (url.pathname === '/pedidos/cancelar' && req.method === 'POST') {
        const b = await req.json(), ped = await leerPedido(env, b.folio);
        if (!ped) return json({ error: 'No encontré ese pedido' }, 404, origen);
        if (b.motivo && !['prueba', 'cancelado', 'devuelto'].includes(b.motivo)) return json({ error: 'Motivo no válido' }, 400, origen);
        if (b.motivo) ped.cancelado = { motivo: b.motivo, fecha: new Date().toISOString() }; else delete ped.cancelado;
        await guardarPedido(env, ped);
        await moverVenta(env, ped.folio, !!b.motivo);
        return json({ ok: true, pedido: resumen(ped) }, 200, origen);
      }
      // conectar tu Telegram: le escribes cualquier cosa a tu bot y aquí se guarda tu chat
      if (url.pathname === '/telegram' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (!env.TG_TOKEN) return json({ error: 'Falta poner la llave de tu bot (TG_TOKEN) en Cloudflare.' }, 400, origen);
        if (b.accion === 'conectar') {
          const r = await (await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/getUpdates')).json().catch(() => ({}));
          const ult = (r.result || []).map(u => (u.message || u.my_chat_member || {}).chat).filter(c => c && c.type === 'private').pop();
          if (!ult) return json({ error: 'Primero abre tu bot en Telegram y mándale un mensaje (por ejemplo: hola). Luego vuelve a picar Conectar.' }, 400, origen);
          await env.PEDIDOS.put('cfg:tg', String(ult.id));
        }
        const res = await telegram(env, '✅ <b>Listo.</b> Aquí te llegarán los avisos de tus pedidos de DEALER SPORTS MX.');
        return json(res.ok ? { ok: true } : { error: 'No se pudo mandar el mensaje de prueba' }, res.ok ? 200 : 400, origen);
      }
      if (url.pathname === '/revisar') return json(await revisarTodo(env), 200, origen);
      if (url.pathname === '/cobro' && req.method === 'POST') {
        const b = await req.json();
        const ped = leerHash(b.hash);
        if (!ped.folio || ped.folio !== b.folio || !ped.items.length) return json({ error: 'El pedido no es válido' }, 400, origen);
        const d = await datosTienda(), aj = d.ajustes || {};
        const { sub, inm, sp } = revisar(ped.items, d);
        const gratisMas = +aj.gratisMas || 3000, costo = ped.ent === 'x' ? ENVIO.x : ped.ent === 'n' ? ENVIO.n : ENVIO.m;
        const env_ = sub > gratisMas ? (ENVIO.tope > 0 ? Math.max(0, costo - ENVIO.tope) : 0) : costo;
        const total = sub + env_, anticipo = pct => redondear(sp * pct / 100, aj.red || 50);
        let neto, concepto, tipo;
        if (b.tipo === 'resto') {
          neto = total - (await pagadoFolio(env, b.folio, ctx)).pagado; concepto = 'Resto del pedido ' + b.folio; tipo = 'resto';
          if (neto <= 0) return json({ error: 'Este pedido ya está pagado completo.' }, 400, origen);
        } else {
          const todo = b.modo === 'todo' || sp <= 0;
          neto = todo ? total : inm + anticipo(+aj.anticipo || 30);
          concepto = (todo ? 'Pedido ' : 'Anticipo del pedido ') + b.folio; tipo = todo ? 'completo' : 'anticipo';
        }
        // entrega inmediata: que todavía haya piezas, y se apartan mientras paga
        const quien = String(b.quien || '').slice(0, 40) || b.folio;
        const rev = b.tipo === 'resto' ? { apartar: [] } : await revisarPiezas(env, ped, new Map((d.productos || []).map(p => [p.id, p])), quien);
        if (rev.error) return json({ error: rev.error, agotadas: rev.agotadas || [], ocupada: !!rev.ocupada }, 409, origen);
        await apartarPiezas(env, b.folio, quien, rev.apartar);
        const cobro = conComision(neto);
        const vuelta = TIENDA + '/' + (b.borrador ? 'borrador/' : '') + '?pago=';
        // Checkout Pro con la API de Orders: el cliente ve 2 renglones (su pedido y la comisión de Mercado Pago)
        const pesos = n => (Math.round(n * 100) / 100).toFixed(2);
        const orden = sinTipos => ({
          type: 'online', processing_mode: 'manual', capture_mode: 'automatic_async',
          total_amount: pesos(cobro),
          external_reference: b.folio,
          description: concepto + ' · DEALER SPORTS MX',
          items: [
            { title: concepto, quantity: 1, unit_price: pesos(neto), external_code: 'pedido' },
            { title: 'Comisión de Mercado Pago', quantity: 1, unit_price: pesos(cobro - neto), external_code: 'comision' },
          ],
          config: {
            statement_descriptor: 'DEALERSPORTSMX',
            online: { success_url: vuelta + 'ok', pending_url: vuelta + 'espera', failure_url: vuelta + 'error', auto_return: 'approved' },
            // sin OXXO ni efectivo; hasta 12 meses (con intereses, los paga el cliente)
            payment_method: { not_allowed_types: sinTipos, max_installments: 12 },
          },
        });
        let r, j = {};
        for (const sinTipos of [['ticket', 'atm'], ['ticket']]) { // si Mercado Pago no reconoce 'atm', se intenta solo sin 'ticket'
          r = await mp('/v1/orders', env, { method: 'POST', headers: { 'X-Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(orden(sinTipos)) });
          j = await r.json().catch(() => ({}));
          if (r.ok && j.checkout_url) break;
        }
        if (!r.ok || !j.checkout_url) await apartarPiezas(env, b.folio, quien, rev.apartar, true);
        if (!r.ok || !j.checkout_url) return json({ error: 'Mercado Pago no respondió, intenta otra vez', detalle: j.message || j.errors || '' }, 502, origen);
        // se guarda el pedido (con su link: prendas, dirección, correo, envío) y este cobro, para tu panel y los avisos
        const ahora = new Date().toISOString();
        const g = (await leerPedido(env, b.folio)) || { folio: b.folio, creado: ahora, cobros: [] };
        Object.assign(g, { hash: b.hash, borrador: !!b.borrador, sub, env: env_, total, ent: ped.ent });
        g.cobros.push({ id: j.id, tipo, neto, cobro, creado: ahora });
        await guardarPedido(env, g);
        return json({ url: j.checkout_url, cobro }, 200, origen);
      }
      return json({ error: 'No encontrado' }, 404, origen);
    } catch (e) {
      return json({ error: e.message || 'Error' }, 400, origen);
    }
  },
};
