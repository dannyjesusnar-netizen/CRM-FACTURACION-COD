// Endpoint público para que una página web externa (fuera de este dominio)
// pueda mostrar catálogo y stock por sede sin sesión ni permisos, y para que
// alguien arme un pedido desde el carrito. GET es solo lectura (SELECT). El
// POST /:ruc/pedido es la única escritura de este archivo, y escribe
// exclusivamente en las tablas nuevas pedidos_tienda/pedido_tienda_items —
// nunca toca products, sucursal_stock, invoices ni notas_venta.
const express = require('express');
const db = require('../db');
const tenantRegistry = require('../tenantRegistry');
const { resolveTenantDb } = require('../utils/tenant');

const router = express.Router();

// Resuelve :ruc a la base del tenant correspondiente, o responde 404 y
// devuelve null si no existe/no está aprobado. Usado por GET y POST.
function resolverTenantORechazar(ruc, res) {
  const tenant = tenantRegistry.findTenant(ruc);
  if (!tenant) {
    // Misma excepción que en pagoPublico.js: la instalación base de este
    // despliegue nunca pasó por el registro de tenants hasta que Gerencia
    // guarda su RUC en Configuración.
    const empresaBase = db.runWithDb(db.openTenantDb(db.DEFAULT_DB_PATH), () =>
      db.prepare('SELECT ruc FROM empresa_config WHERE id = 1').get()
    );
    if (!empresaBase?.ruc || empresaBase.ruc !== ruc) {
      res.status(404).json({ error: 'No se encontró ningún comercio con ese código.' });
      return null;
    }
  } else if (tenant.estado !== 'aprobado') {
    res.status(404).json({ error: 'No se encontró ningún comercio con ese código.' });
    return null;
  }
  return resolveTenantDb(ruc);
}

router.get('/:ruc', (req, res) => {
  const { ruc } = req.params;
  const tenantDb = resolverTenantORechazar(ruc, res);
  if (!tenantDb) return;
  db.runWithDb(tenantDb, () => {
    const empresa = db.prepare('SELECT nombre_comercial, razon_social FROM empresa_config WHERE id = 1').get();

    const sedes = db.prepare('SELECT id, nombre FROM sucursales WHERE activo = 1 ORDER BY id').all();

    const productos = db.prepare(
      `SELECT id, codigo, nombre, categoria, marca, precio_unitario, foto_data_url
       FROM products
       WHERE activo = 1 AND tipo = 'producto'
       ORDER BY categoria, nombre`
    ).all();

    const stockRows = db.prepare(
      `SELECT ss.product_id, ss.sucursal_id, ss.stock
       FROM sucursal_stock ss
       JOIN sucursales s ON s.id = ss.sucursal_id
       WHERE s.activo = 1`
    ).all();

    const stockPorProducto = new Map();
    for (const row of stockRows) {
      if (!stockPorProducto.has(row.product_id)) stockPorProducto.set(row.product_id, {});
      stockPorProducto.get(row.product_id)[row.sucursal_id] = row.stock;
    }

    // Cuánto se vendió de cada producto (facturas/boletas + notas de venta
    // internas, sin anulados) para destacar los más vendidos por categoría
    // en la vitrina. Solo lectura, misma idea que el stock de arriba.
    const ventasRows = db.prepare(
      `SELECT product_id, SUM(cantidad) AS total FROM (
         SELECT ii.product_id AS product_id, ii.cantidad AS cantidad
         FROM invoice_items ii
         JOIN invoices i ON i.id = ii.invoice_id
         WHERE i.estado != 'anulado' AND ii.product_id IS NOT NULL
         UNION ALL
         SELECT nvi.product_id AS product_id, nvi.cantidad AS cantidad
         FROM nota_venta_items nvi
         JOIN notas_venta nv ON nv.id = nvi.nota_venta_id
         WHERE nv.estado != 'anulado' AND nvi.product_id IS NOT NULL
       )
       GROUP BY product_id`
    ).all();
    const vendidosPorProducto = new Map(ventasRows.map((r) => [r.product_id, r.total || 0]));

    res.json({
      nombre_comercio: empresa?.nombre_comercial || empresa?.razon_social || 'Comercio',
      sedes,
      productos: productos.map((p) => ({
        codigo: p.codigo,
        nombre: p.nombre,
        categoria: p.categoria,
        marca: p.marca,
        precio: p.precio_unitario,
        foto: p.foto_data_url || null,
        stock_por_sede: stockPorProducto.get(p.id) || {},
        vendidos: vendidosPorProducto.get(p.id) || 0,
      })),
    });
  });
});

// POST /api/catalogo-publico/:ruc/pedido
// body: { cliente_nombre, cliente_telefono, tipo_entrega: 'recojo'|'delivery',
//         sucursal_id (si recojo) | direccion_entrega (si delivery),
//         items: [{ codigo, cantidad }] }
// El precio y el total SIEMPRE se recalculan acá contra `products`, nunca se
// confía en lo que mande el navegador — cualquiera sin sesión puede llamar
// a este endpoint. Sin pasarela de pago todavía: el pedido queda
// 'pendiente' con metodo_pago 'contra_entrega', y un vendedor con el módulo
// "Pedidos Online" lo despacha desde QORIA (ver routes/pedidosOnline.js).
router.post('/:ruc/pedido', (req, res) => {
  const { ruc } = req.params;
  const tenantDb = resolverTenantORechazar(ruc, res);
  if (!tenantDb) return;

  const body = req.body || {};
  const clienteNombre = String(body.cliente_nombre || '').trim();
  const clienteTelefono = String(body.cliente_telefono || '').trim();
  const tipoEntrega = body.tipo_entrega === 'delivery' ? 'delivery' : 'recojo';
  const sucursalId = Number(body.sucursal_id) || null;
  const direccionEntrega = tipoEntrega === 'delivery' ? String(body.direccion_entrega || '').trim() : null;
  const itemsPedidos = Array.isArray(body.items) ? body.items : [];

  if (!clienteNombre || !clienteTelefono) {
    return res.status(400).json({ error: 'Falta el nombre o el teléfono del cliente.' });
  }
  if (!sucursalId) {
    // La sede siempre va (sea recojo o delivery): es la sede que despacha
    // el pedido desde "Pedidos Online" en QORIA — la misma sede que el
    // cliente tenía activa al comprar.
    return res.status(400).json({ error: 'Falta la sede.' });
  }
  if (tipoEntrega === 'delivery' && !direccionEntrega) {
    return res.status(400).json({ error: 'Falta la dirección de entrega.' });
  }
  if (!itemsPedidos.length) {
    return res.status(400).json({ error: 'El carrito está vacío.' });
  }

  db.runWithDb(tenantDb, () => {
    const conn = db.currentDb();

    if (sucursalId) {
      const sede = conn.prepare('SELECT id FROM sucursales WHERE id = ? AND activo = 1').get(sucursalId);
      if (!sede) return res.status(400).json({ error: 'Esa sede no existe o ya no está activa.' });
    }

    const buscarProducto = conn.prepare(
      "SELECT id, nombre, precio_unitario FROM products WHERE codigo = ? AND activo = 1 AND tipo = 'producto'"
    );
    const buscarStock = conn.prepare('SELECT stock FROM sucursal_stock WHERE product_id = ? AND sucursal_id = ?');
    const itemsValidos = [];
    const sinStock = [];
    for (const it of itemsPedidos) {
      const producto = buscarProducto.get(String(it.codigo || ''));
      if (!producto) continue;
      const cantidad = Math.max(1, Math.floor(Number(it.cantidad) || 1));
      // Mismo stock por sede que ve la vitrina (sucursal_stock) — nadie
      // puede pedir más de lo que de verdad hay en la sede que eligió,
      // aunque el navegador mande otra cosa.
      const disponible = buscarStock.get(producto.id, sucursalId)?.stock || 0;
      if (cantidad > disponible) {
        sinStock.push({ nombre: producto.nombre, disponible });
        continue;
      }
      const precioUnitario = producto.precio_unitario;
      itemsValidos.push({
        product_id: producto.id,
        nombre: producto.nombre,
        cantidad,
        precio_unitario: precioUnitario,
        subtotal: Math.round(precioUnitario * cantidad * 100) / 100,
      });
    }
    if (sinStock.length) {
      return res.status(409).json({
        error: 'Algo en tu carrito ya no tiene stock suficiente en esa sede: ' +
          sinStock.map((s) => `${s.nombre} (disponible: ${s.disponible})`).join(', ') + '.',
      });
    }
    if (!itemsValidos.length) {
      return res.status(400).json({ error: 'Ninguno de los productos del carrito existe ya en el catálogo.' });
    }

    const total = Math.round(itemsValidos.reduce((acc, it) => acc + it.subtotal, 0) * 100) / 100;

    const insertarPedido = conn.prepare(
      `INSERT INTO pedidos_tienda
         (codigo, cliente_nombre, cliente_telefono, tipo_entrega, sucursal_id, direccion_entrega, metodo_pago, total, estado)
       VALUES (?, ?, ?, ?, ?, ?, 'contra_entrega', ?, 'pendiente')`
    );
    const insertarItem = conn.prepare(
      `INSERT INTO pedido_tienda_items (pedido_id, product_id, nombre, cantidad, precio_unitario, subtotal)
       VALUES (?, ?, ?, ?, ?, ?)`
    );

    const crear = conn.transaction(() => {
      // Código provisional único para no violar el UNIQUE antes de tener el
      // id real; se reemplaza por el código legible justo después.
      const provisional = 'TEMP-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      const resultado = insertarPedido.run(
        provisional, clienteNombre, clienteTelefono, tipoEntrega, sucursalId, direccionEntrega, total
      );
      const pedidoId = resultado.lastInsertRowid;
      const codigo = 'PED-' + String(pedidoId).padStart(6, '0');
      conn.prepare('UPDATE pedidos_tienda SET codigo = ? WHERE id = ?').run(codigo, pedidoId);
      for (const it of itemsValidos) {
        insertarItem.run(pedidoId, it.product_id, it.nombre, it.cantidad, it.precio_unitario, it.subtotal);
      }
      return { pedidoId, codigo };
    });

    const { codigo } = crear();
    res.json({ codigo, total, items: itemsValidos.length });
  });
});

module.exports = router;
