// Pedidos hechos desde el carrito de la tienda pública (ver
// routes/catalogoPublico.js POST /:ruc/pedido). Pantalla para que un
// vendedor (o cualquier rol con el módulo "Pedidos Online" habilitado) los
// vea y despache. Todavía no hay pasarela de pago: todo pedido llega como
// "pago contra entrega". Al despachar, se descuenta stock real y se emite
// una boleta de una vez (mismo mecanismo que routes/invoices.js, pero sin
// promociones/descuentos/nota-de-crédito/pago-mixto: un pedido online es
// siempre un solo comprobante, un solo método de pago, sin fiado).
const express = require('express');
const db = require('../db');
const { requireAuth, resolveSucursal } = require('../middleware/auth');
const { requirePermiso, tieneAccion, tieneAccionSupervisor } = require('../utils/permisos');
const { tieneTurnoAbierto } = require('../utils/cajaTurno');
const { siguienteNumero } = require('../utils/series');
const { consumirStock, StockInsuficienteError } = require('../utils/stock');
const { hoyPeru } = require('../utils/fechas');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermiso('pedidos_online'));
router.use(resolveSucursal);

const CLIENTE_GENERICO_DOCUMENTO = '10000000'; // "CLIENTES VARIOS", sembrado en db.js

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function igvRate() {
  const row = db.prepare('SELECT igv_rate FROM empresa_config WHERE id = 1').get();
  return Number(row?.igv_rate) || 0.18;
}

// GET /api/pedidos-online?estado=pendiente|despachado|cancelado|todos
router.get('/', (req, res) => {
  const estado = req.query.estado || 'pendiente';
  const where = ['pt.sucursal_id = ?'];
  const params = [req.sucursalId];
  if (estado !== 'todos') {
    where.push('pt.estado = ?');
    params.push(estado);
  }
  const pedidos = db.prepare(
    `SELECT pt.id, pt.codigo, pt.cliente_nombre, pt.cliente_telefono, pt.tipo_entrega, pt.direccion_entrega,
            pt.metodo_pago, pt.total, pt.estado, pt.observaciones, pt.created_at, pt.despachado_at,
            i.tipo_comprobante AS comprobante_tipo, i.serie AS comprobante_serie, i.numero AS comprobante_numero
     FROM pedidos_tienda pt
     LEFT JOIN invoices i ON i.id = pt.invoice_id
     WHERE ${where.join(' AND ')}
     ORDER BY pt.created_at DESC`
  ).all(...params);

  if (!pedidos.length) return res.json([]);

  const ids = pedidos.map((p) => p.id);
  const placeholders = ids.map(() => '?').join(',');
  const items = db.prepare(
    `SELECT pedido_id, nombre, cantidad, precio_unitario, subtotal
     FROM pedido_tienda_items WHERE pedido_id IN (${placeholders})`
  ).all(...ids);
  const itemsPorPedido = new Map();
  for (const it of items) {
    if (!itemsPorPedido.has(it.pedido_id)) itemsPorPedido.set(it.pedido_id, []);
    itemsPorPedido.get(it.pedido_id).push(it);
  }

  res.json(pedidos.map((p) => ({ ...p, items: itemsPorPedido.get(p.id) || [] })));
});

// PUT /api/pedidos-online/:id/despachar
// Descuenta stock real (por sede) y emite una boleta a nombre de "CLIENTES
// VARIOS" (el pedido solo trae nombre/teléfono, no DNI/RUC — para factura
// el cliente tendría que dar su RUC, que hoy el checkout no pide). Mismas
// reglas de negocio que emitir una boleta desde Ventas: hace falta el
// permiso de Ventas → Boleta y el turno de caja abierto.
router.put('/:id/despachar', (req, res) => {
  if (!tieneAccion(req.user, 'ventas', 'boleta')) {
    return res.status(403).json({ error: 'No tienes permiso para emitir boletas (Ventas → Boleta).' });
  }
  if (!tieneAccionSupervisor(req.user, 'sin_turno_caja') && !tieneTurnoAbierto(req.user.id, req.sucursalId)) {
    return res.status(403).json({ error: 'Debes abrir tu turno de caja (pantalla Planillas) antes de despachar un pedido.' });
  }

  const pedido = db.prepare('SELECT * FROM pedidos_tienda WHERE id = ?').get(req.params.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido no encontrado.' });
  if (pedido.sucursal_id !== req.sucursalId) {
    return res.status(403).json({ error: 'Ese pedido pertenece a otra sede.' });
  }
  if (pedido.estado !== 'pendiente') {
    return res.status(400).json({ error: 'Ese pedido ya no está pendiente.' });
  }

  const items = db.prepare('SELECT * FROM pedido_tienda_items WHERE pedido_id = ?').all(pedido.id);
  if (!items.length) return res.status(400).json({ error: 'Ese pedido no tiene productos.' });

  const clienteGenerico = db.prepare(
    "SELECT id FROM clients WHERE tipo_documento = 'DNI' AND numero_documento = ?"
  ).get(CLIENTE_GENERICO_DOCUMENTO);
  if (!clienteGenerico) {
    return res.status(500).json({ error: 'No se encontró el cliente genérico "CLIENTES VARIOS".' });
  }

  const { serie, numero } = siguienteNumero('boleta', req.sucursalId) || {};
  if (!serie) {
    return res.status(400).json({ error: 'No hay una serie de boletas configurada para esta sede (Configuración → Series).' });
  }

  const tasaIgv = igvRate();
  const preparedItems = items.map((it) => {
    const prod = it.product_id ? db.prepare('SELECT afectacion_igv FROM products WHERE id = ?').get(it.product_id) : null;
    const gravado = !prod || prod.afectacion_igv === 'gravado' || prod.afectacion_igv === 'gratuito';
    const subtotalLinea = gravado ? round2(it.subtotal / (1 + tasaIgv)) : it.subtotal;
    const igvLinea = gravado ? round2(it.subtotal - subtotalLinea) : 0;
    return { ...it, subtotalNeto: subtotalLinea, igvItem: igvLinea };
  });
  const total = round2(preparedItems.reduce((acc, it) => acc + it.subtotal, 0));
  const igv = round2(preparedItems.reduce((acc, it) => acc + it.igvItem, 0));
  const subtotal = round2(total - igv);

  try {
    const despachar = db.transaction(() => {
      const infoInvoice = db.prepare(
        `INSERT INTO invoices (
           tipo_comprobante, serie, numero, client_id, created_by, fecha_emision, moneda,
           subtotal, igv, descuento_global_pct, total, estado, observaciones, forma_pago, monto_pagado, sucursal_id
         ) VALUES ('boleta', ?, ?, ?, ?, ?, 'PEN', ?, ?, 0, ?, 'emitido', ?, 'contra_entrega', ?, ?)`
      ).run(
        serie, numero, clienteGenerico.id, req.user.id, hoyPeru(),
        subtotal, igv, total,
        `Pedido online ${pedido.codigo} (${pedido.cliente_nombre}, ${pedido.cliente_telefono})`,
        total, req.sucursalId
      );
      const invoiceId = infoInvoice.lastInsertRowid;
      const referencia = `${serie}-${String(numero).padStart(6, '0')}`;

      const insertItem = db.prepare(
        `INSERT INTO invoice_items (invoice_id, product_id, descripcion, cantidad, precio_unitario, subtotal, igv_item)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const it of preparedItems) {
        const itemInfo = insertItem.run(invoiceId, it.product_id, it.nombre, it.cantidad, it.precio_unitario, it.subtotalNeto, it.igvItem);
        if (it.product_id) {
          consumirStock(it.product_id, it.cantidad, {
            tipoMovimiento: 'venta',
            motivo: `Venta - boleta (pedido online ${pedido.codigo})`,
            referencia,
            userId: req.user.id,
            invoiceItemId: itemInfo.lastInsertRowid,
            sucursalId: req.sucursalId,
          });
        }
      }

      db.prepare(
        "UPDATE pedidos_tienda SET estado = 'despachado', despachado_at = datetime('now'), despachado_por = ?, invoice_id = ? WHERE id = ?"
      ).run(req.user.id, invoiceId, pedido.id);

      return { serie, numero };
    });

    const resultado = despachar();
    res.json({ ok: true, comprobante: `${resultado.serie}-${String(resultado.numero).padStart(6, '0')}` });
  } catch (err) {
    if (err instanceof StockInsuficienteError) {
      return res.status(409).json({ error: err.message });
    }
    throw err;
  }
});

// PUT /api/pedidos-online/:id/cancelar
router.put('/:id/cancelar', (req, res) => {
  const pedido = db.prepare('SELECT id, estado, sucursal_id FROM pedidos_tienda WHERE id = ?').get(req.params.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido no encontrado.' });
  if (pedido.sucursal_id !== req.sucursalId) {
    return res.status(403).json({ error: 'Ese pedido pertenece a otra sede.' });
  }
  if (pedido.estado !== 'pendiente') {
    return res.status(400).json({ error: 'Ese pedido ya no está pendiente.' });
  }
  const { observaciones } = req.body || {};
  db.prepare(
    "UPDATE pedidos_tienda SET estado = 'cancelado', observaciones = ? WHERE id = ?"
  ).run(observaciones || null, pedido.id);
  res.json({ ok: true });
});

module.exports = router;
