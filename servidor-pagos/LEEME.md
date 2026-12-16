# Cobrador con tarjeta (Mercado Pago)

Tu página es fija (GitHub Pages) y no puede guardar la llave de Mercado Pago. Este pequeño
servidor (`worker.js`) la guarda y crea el cobro. Corre gratis en Cloudflare Workers.

## Qué hace
- **POST /cobro**: arma el cobro en Mercado Pago y regresa el link de pago. Usa los precios de
  tu tienda (`datos.json`), no los del navegador.
- **GET /estado?folio=DSM-...**: dice cuánto ya se pagó con tarjeta en ese pedido (para "Te falta").

## Pasos (los hacemos juntos, punto por punto)
1. **Tú:** cuenta de vendedor en Mercado Pago, y en "Tus integraciones" crear una aplicación
   (Checkout Pro, tipo de API: **API de Orders**). Ahí salen las **credenciales de prueba** y las de **producción**.
2. **Tú:** cuenta gratis en Cloudflare, crear un Worker y pegar `worker.js`.
3. **Tú:** en el Worker, Settings → Variables → **Secret** `MP_TOKEN` = tu Access Token
   (primero el de **prueba**). Nadie más la escribe.
4. **Yo:** pongo la dirección del Worker en `TIENDA.tarjeta.servidor` del borrador y probamos
   con tarjetas de prueba de Mercado Pago (sin dinero real).
5. **Tú:** confirmas en tu cuenta de Mercado Pago los % de comisión y de meses sin intereses; si
   son otros, los cambio en `index.html` (TIENDA.tarjeta) y aquí (TARJETA).
6. Cuando todo esté bien: cambias `MP_TOKEN` por el de producción y prendemos
   `TIENDA.tarjeta.activo:true` en la tienda real.
