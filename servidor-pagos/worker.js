// COBRADOR DE DEALER SPORTS MX (Cloudflare Worker, plan gratis)
// Crea el cobro en Mercado Pago (Checkout Pro, API de Orders) y dice cuánto ya pagó un pedido con tarjeta.
// La llave de Mercado Pago NO va aquí: se guarda en Cloudflare como secreto MP_TOKEN (la pones tú).
//
//   POST /cobro   {tipo:"pedido"|"resto", folio, hash, modo?, nombre?, entrega?}  → {url}
//   GET  /estado?folio=DSM-...   → {pagado, pagos:[{fecha, neto, tarjeta, meses}]}
//   GET  /pedidos  (header X-Clave = secreto PANEL_CLAVE) → todos los pedidos con tarjeta, para tu app Pedidos
// Los pedidos se guardan en Cloudflare KV (binding PEDIDOS).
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

// ---------- pedidos guardados (Cloudflare KV "PEDIDOS"): uno por folio, con su link y sus cobros ----------
const FINAL = ['processed', 'failed', 'canceled', 'expired', 'refunded', 'charged_back'];
async function leerPedido(env, folio) { return env.PEDIDOS ? await env.PEDIDOS.get('p:' + folio, 'json') : null; }
async function guardarPedido(env, ped) { if (env.PEDIDOS) await env.PEDIDOS.put('p:' + ped.folio, JSON.stringify(ped)); }
// pregunta a Mercado Pago solo por los cobros que todavía no terminan (los pagados ya quedan guardados)
async function actualizar(env, ped, cupo) {
  let cambio = false;
  for (const c of ped.cobros || []) {
    if (FINAL.includes(c.estado)) continue;
    if (c.revisado && Date.now() - Date.parse(c.creado) > 3 * 864e5) continue; // cobro abandonado hace más de 3 días: ya no se revisa
    if (cupo && cupo.n-- <= 0) break;
    const o = await (await mp('/v1/orders/' + c.id, env)).json().catch(() => null);
    if (!o || !o.status) continue;
    Object.assign(c, datosPago(o), { revisado: true }); cambio = true;
  }
  if (cambio) await guardarPedido(env, ped);
  return ped;
}
const pagosDe = ped => (ped.cobros || []).filter(c => c.estado === 'processed').map(c => ({ tipo: c.tipo, neto: c.neto, cobro: c.cobro, fecha: c.pagadoEl, tarjeta: c.tarjeta, tipoTarjeta: c.tipoTarjeta, meses: c.meses }));
async function pagadoFolio(env, folio) {
  const ped = await leerPedido(env, folio);
  if (ped) { await actualizar(env, ped); const pagos = pagosDe(ped); return { pagado: pagos.reduce((a, p) => a + p.neto, 0), pagos }; }
  const pagos = (await buscarPagados(folio, env)).map(p => ({ tipo: '', neto: p.neto, fecha: p.pagadoEl, tarjeta: p.tarjeta, tipoTarjeta: p.tipoTarjeta, meses: p.meses }));
  return { pagado: pagos.reduce((a, p) => a + p.neto, 0), pagos };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origen = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(origen) });
    if (!env.MP_TOKEN) return json({ error: 'Falta la llave de Mercado Pago (MP_TOKEN) en Cloudflare.' }, 500, origen);
    try {
      // lo que ve el cliente en el link de su pedido: cuánto pagó y cuándo
      if (url.pathname === '/estado') {
        const folio = url.searchParams.get('folio') || '';
        if (!/^DSM-[\w-]{4,20}$/.test(folio)) return json({ error: 'Folio no válido' }, 400, origen);
        if (url.searchParams.get('ver') === '1') { const diag = []; await buscarPagados(folio, env, diag); return json({ diag, guardado: !!(await leerPedido(env, folio)) }, 200, origen); }
        return json(await pagadoFolio(env, folio), 200, origen);
      }
      // tu panel de pedidos (app Pedidos): pide tu clave (secreto PANEL_CLAVE en Cloudflare)
      if (url.pathname === '/pedidos') {
        if (!env.PANEL_CLAVE) return json({ error: 'Falta poner tu clave del panel (PANEL_CLAVE) en Cloudflare.' }, 500, origen);
        if ((req.headers.get('X-Clave') || '') !== env.PANEL_CLAVE) return json({ error: 'Clave incorrecta' }, 401, origen);
        if (!env.PEDIDOS) return json({ error: 'Falta conectar el almacén de pedidos (PEDIDOS) en Cloudflare.' }, 500, origen);
        const dias = Math.min(+url.searchParams.get('dias') || 120, 400), desde = Date.now() - dias * 864e5;
        const lista = [], cupo = { n: 40 }; let cursor;
        do {
          const r = await env.PEDIDOS.list({ prefix: 'p:', cursor }); cursor = r.list_complete ? null : r.cursor;
          for (const k of r.keys) { const p = await env.PEDIDOS.get(k.name, 'json'); if (p && Date.parse(p.creado) >= desde) lista.push(p); }
        } while (cursor);
        for (const p of lista) await actualizar(env, p, cupo);
        const out = lista.map(p => { const pagos = pagosDe(p), pagado = pagos.reduce((a, x) => a + x.neto, 0);
          return { folio: p.folio, hash: p.hash, creado: p.creado, borrador: !!p.borrador, sub: p.sub, envio: p.env, total: p.total, pagado, falta: Math.max(0, p.total - pagado), pagos,
            intentos: (p.cobros || []).filter(c => c.estado !== 'processed').map(c => ({ tipo: c.tipo, cobro: c.cobro, creado: c.creado, estado: c.estado || 'sin pagar', detalle: c.detalle || '' })) }; })
          .sort((a, b) => Date.parse(b.creado) - Date.parse(a.creado));
        return json({ pedidos: out }, 200, origen);
      }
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
          neto = total - (await pagadoFolio(env, b.folio)).pagado; concepto = 'Resto del pedido ' + b.folio; tipo = 'resto';
          if (neto <= 0) return json({ error: 'Este pedido ya está pagado completo.' }, 400, origen);
        } else {
          const todo = b.modo === 'todo' || sp <= 0;
          neto = todo ? total : inm + anticipo(+aj.anticipo || 30);
          concepto = (todo ? 'Pedido ' : 'Anticipo del pedido ') + b.folio; tipo = todo ? 'completo' : 'anticipo';
        }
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
        if (!r.ok || !j.checkout_url) return json({ error: 'Mercado Pago no respondió, intenta otra vez', detalle: j.message || j.errors || '' }, 502, origen);
        // se guarda el pedido (con su link: prendas, dirección, envío) y este cobro, para tu panel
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
