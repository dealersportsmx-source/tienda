// COBRADOR DE DEALER SPORTS MX (Cloudflare Worker, plan gratis)
// Crea el cobro en Mercado Pago (Checkout Pro, API de Orders) y dice cuánto ya pagó un pedido con tarjeta.
// La llave de Mercado Pago NO va aquí: se guarda en Cloudflare como secreto MP_TOKEN (la pones tú).
//
//   POST /cobro   {tipo:"pedido"|"resto", folio, hash, modo?, nombre?, entrega?}  → {url}
//   GET  /estado?folio=DSM-...                                                                      → {pagado}
//
// Reglas (iguales a la tienda):
// - débito y crédito; sin OXXO ni pagos en efectivo
// - la comisión de Mercado Pago (+ IVA) la paga el cliente: se suma al cobro
// - los meses los escoge el cliente dentro de Mercado Pago (con intereses, los paga él)
// - lo de entrega inmediata se paga completo; lo sobre pedido con anticipo o completo; el envío con lo último
// - el servidor vuelve a calcular todo con los precios de la tienda (datos.json): no se fía de lo que mande el navegador

const TIENDA = 'https://dealersportsmx.com';
const ORIGENES = ['https://dealersportsmx.com', 'https://www.dealersportsmx.com', 'http://localhost:8769'];
// mismos números que TIENDA.tarjeta en index.html (si los cambias allá, cámbialos aquí)
const TARJETA = { pct: 3.49, fijo: 4, iva: 16 };
const ENVIO = { m: 100, n: 170, x: 250, tope: 0 }; // igual que la tienda: Monterrey, FedEx o Estafeta, DHL; arriba de gratisMas gratis (tope 0 = sin tope)

const json = (o, status, origen) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...cors(origen) } });
const cors = o => ({ 'Access-Control-Allow-Origin': ORIGENES.includes(o) ? o : ORIGENES[0], 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });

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

// lo que ya entró con tarjeta para este folio (sin la comisión: solo lo que cuenta para el pedido)
// API de Orders: cada cobro lleva 2 renglones (external_code 'pedido' y 'comision'); se suma solo 'pedido' de las órdenes pagadas.
// La búsqueda pide un rango de máximo 1 mes: se revisan los últimos 87 días en 3 tramos de 29.
const fecha = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// sin la comisión: si Mercado Pago no regresa los renglones, se saca de lo cobrado quitando la comisión
function netoDeOrden(o) {
  const its = o.items || [];
  const ped = its.filter(x => x.external_code === 'pedido' || (x.external_code !== 'comision' && !/comisi/i.test(x.title || '')));
  if (ped.length) return ped.reduce((a, x) => a + (+x.unit_price || 0) * (+x.quantity || 1), 0);
  const iva = 1 + TARJETA.iva / 100, pagado = +o.total_paid_amount || +o.total_amount || 0;
  return pagado > 0 ? Math.floor(pagado * (1 - TARJETA.pct / 100 * iva) - TARJETA.fijo * iva + 0.5) : 0;
}
async function pagadoDe(folio, env, diag) {
  const DIA = 864e5, ahora = Date.now(), ids = new Set();
  for (let i = 0; i < 3; i++) {
    const fin = fecha(ahora + 60000 - i * 29 * DIA), ini = fecha(ahora + 60000 - (i + 1) * 29 * DIA); // tramos de 29 días (el máximo es 1 mes)
    const r = await mp('/v1/orders?external_reference=' + encodeURIComponent(folio) + '&begin_date=' + ini + '&end_date=' + fin + '&limit=50', env);
    const j = await r.json().catch(() => ({}));
    if (diag) diag.push({ busqueda: i, http: r.status, error: j.message || j.errors || undefined, ordenes: (j.data || []).map(o => ({ id: o.id, status: o.status, detalle: o.status_detail, pagado: o.total_paid_amount })) });
    (j.data || []).filter(o => o.status === 'processed').forEach(o => ids.add(o.id));
  }
  let total = 0;
  for (const id of ids) {
    const o = await (await mp('/v1/orders/' + id, env)).json().catch(() => ({}));
    if (o.status !== 'processed') continue;
    const n = netoDeOrden(o); total += n;
    if (diag) diag.push({ orden: id, neto: n, renglones: (o.items || []).map(x => [x.title, x.unit_price, x.external_code]) });
  }
  return total;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origen = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(origen) });
    if (!env.MP_TOKEN) return json({ error: 'Falta la llave de Mercado Pago (MP_TOKEN) en Cloudflare.' }, 500, origen);
    try {
      if (url.pathname === '/estado') {
        const folio = url.searchParams.get('folio') || '';
        if (!/^DSM-[\w-]{4,20}$/.test(folio)) return json({ error: 'Folio no válido' }, 400, origen);
        const diag = url.searchParams.get('ver') === '1' ? [] : null; // ?ver=1: muestra lo que respondió Mercado Pago (para revisar)
        const pagado = await pagadoDe(folio, env, diag);
        return json(diag ? { pagado, diag } : { pagado }, 200, origen);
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
        let neto, concepto;
        if (b.tipo === 'resto') {
          neto = total - await pagadoDe(b.folio, env); concepto = 'Resto del pedido ' + b.folio;
          if (neto <= 0) return json({ error: 'Este pedido ya está pagado completo.' }, 400, origen);
        } else {
          const todo = b.modo === 'todo' || sp <= 0;
          neto = todo ? total : inm + anticipo(+aj.anticipo || 30);
          concepto = (todo ? 'Pedido ' : 'Anticipo del pedido ') + b.folio;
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
        return json({ url: j.checkout_url, cobro }, 200, origen);
      }
      return json({ error: 'No encontrado' }, 404, origen);
    } catch (e) {
      return json({ error: e.message || 'Error' }, 400, origen);
    }
  },
};
