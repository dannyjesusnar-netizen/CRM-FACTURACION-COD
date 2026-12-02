const express = require('express');
const db = require('../db');
const { requireAuth, resolveSucursal } = require('../middleware/auth');
const { requirePermiso, requireAlgunPermiso, requireAccion, puedeCambiarSede, tieneAccionSupervisor } = require('../utils/permisos');
const { buildResumen } = require('../utils/cajaCalculos');
const { hoyPeru } = require('../utils/fechas');
const { reconstruirSaldosPorSede } = require('../utils/stock');

const router = express.Router();
router.use(requireAuth);
router.use(resolveSucursal);
// Inicio (Dashboard) y Reportes comparten estos tres endpoints; el resto es
// exclusivo de la pantalla de Reportes.
const requireDashboardOReportes = requireAlgunPermiso(['dashboard', 'reportes']);
const requireReportes = requirePermiso('reportes');

// Resumen para el dashboard principal
router.get('/summary', requireDashboardOReportes, (req, res) => {
  const today = hoyPeru();
  const startOfMonth = today.slice(0, 8) + '01';

  // Las notas de crédito restan de las ventas (netean), no se excluyen: si
  // se anula/devuelve parte de una venta, "Ventas del mes/hoy" debe bajar.
  const ventasMes = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -total ELSE total END), 0) AS total,
            COUNT(*) AS cantidad
     FROM invoices WHERE estado = 'emitido' AND tipo_comprobante != 'nota_credito'
     AND date(fecha_emision) >= date(?) AND sucursal_id = ?`
  ).get(startOfMonth, req.sucursalId);
  const ventasMesNc = db.prepare(
    `SELECT COALESCE(SUM(total), 0) AS total
     FROM invoices WHERE estado = 'emitido' AND tipo_comprobante = 'nota_credito'
     AND date(fecha_emision) >= date(?) AND sucursal_id = ?`
  ).get(startOfMonth, req.sucursalId);
  ventasMes.total = round2(ventasMes.total - ventasMesNc.total);

  const ventasHoy = db.prepare(
    `SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS cantidad
     FROM invoices WHERE estado = 'emitido' AND tipo_comprobante != 'nota_credito'
     AND date(fecha_emision) = date(?) AND sucursal_id = ?`
  ).get(today, req.sucursalId);
  const ventasHoyNc = db.prepare(
    `SELECT COALESCE(SUM(total), 0) AS total
     FROM invoices WHERE estado = 'emitido' AND tipo_comprobante = 'nota_credito'
     AND date(fecha_emision) = date(?) AND sucursal_id = ?`
  ).get(today, req.sucursalId);
  ventasHoy.total = round2(ventasHoy.total - ventasHoyNc.total);

  // Nota de Venta Interna: cuenta con su total completo, sin importar la
  // forma de pago — igual que una Boleta/Factura "abonado" ya cuenta con su
  // total completo arriba. No tiene concepto de nota de crédito que restar.
  const nvVentasMes = db.prepare(
    `SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS cantidad FROM notas_venta
     WHERE estado = 'emitido' AND date(fecha_emision) >= date(?) AND sucursal_id = ?`
  ).get(startOfMonth, req.sucursalId);
  ventasMes.total = round2(ventasMes.total + nvVentasMes.total);
  ventasMes.cantidad += nvVentasMes.cantidad;
  const nvVentasHoy = db.prepare(
    `SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS cantidad FROM notas_venta
     WHERE estado = 'emitido' AND date(fecha_emision) = date(?) AND sucursal_id = ?`
  ).get(today, req.sucursalId);
  ventasHoy.total = round2(ventasHoy.total + nvVentasHoy.total);
  ventasHoy.cantidad += nvVentasHoy.cantidad;

  const totalClientes = db.prepare('SELECT COUNT(*) AS n FROM clients').get().n;
  const totalProductos = db.prepare('SELECT COUNT(*) AS n FROM products WHERE activo = 1').get().n;
  const comprobantesAnulados = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE estado = 'anulado' AND sucursal_id = ?").get(req.sucursalId).n;

  const ultimasVentas = db.prepare(
    `SELECT i.id, i.tipo_comprobante, i.serie, i.numero, i.total, i.fecha_emision, i.estado, c.nombre AS cliente_nombre
     FROM invoices i JOIN clients c ON c.id = i.client_id
     WHERE i.sucursal_id = ?
     ORDER BY i.id DESC LIMIT 8`
  ).all(req.sucursalId);

  const topProductos = db.prepare(
    `SELECT p.nombre,
            SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.cantidad ELSE ii.cantidad END) AS cantidad_vendida,
            SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.subtotal ELSE ii.subtotal END) AS total_vendido
     FROM invoice_items ii
     JOIN invoices i ON i.id = ii.invoice_id
     LEFT JOIN products p ON p.id = ii.product_id
     WHERE i.estado = 'emitido' AND i.sucursal_id = ?
     GROUP BY ii.product_id
     ORDER BY total_vendido DESC
     LIMIT 5`
  ).all(req.sucursalId);

  res.json({
    ventasMes,
    ventasHoy,
    totalClientes,
    totalProductos,
    comprobantesAnulados,
    ultimasVentas,
    topProductos,
  });
});

// Ventas agrupadas por dia dentro de un rango (para grafico de linea)
router.get('/ventas-por-dia', requireDashboardOReportes, (req, res) => {
  const { from, to } = req.query;
  const fromDate = from || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
  const toDate = to || hoyPeru();
  const rows = db.prepare(
    `SELECT date(fecha_emision) AS dia,
            COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -total ELSE total END), 0) AS total
     FROM invoices
     WHERE estado = 'emitido' AND sucursal_id = ?
       AND date(fecha_emision) BETWEEN date(?) AND date(?)
     GROUP BY date(fecha_emision)
     ORDER BY dia ASC`
  ).all(req.sucursalId, fromDate, toDate);
  res.json(rows);
});

// Ventas por tipo de comprobante
// GET /reports/ventas-por-tipo?month=&year=&todas_las_sedes=&sucursal_id=
// Antes solo mostraba boleta/factura de "invoices", sin filtro de
// fecha (todo el histórico) ni más sede que la actual. Se agrega
// filtro de mes/año (mismo criterio que ventas-por-vendedor) y el
// mismo selector de sede puntual que ya usan los reportes avanzados
// (sedeIdFiltro en reportesAvanzados.js): Gerencia puede pedir
// ?sucursal_id=<id> para ver una sede distinta a la suya, o
// ?todas_las_sedes=1 para el consolidado — y se suman como filas
// aparte Notas de venta y Órdenes de compra (documentos de otras
// tablas, no boletas/facturas SUNAT) y los comprobantes Anulados,
// para tener de un vistazo todo lo que se emitió/registró en el
// período, no solo lo facturado.
router.get('/ventas-por-tipo', requireDashboardOReportes, (req, res) => {
  const { month, year } = req.query;
  const y = year || String(new Date().getFullYear());
  const esGerencia = req.user.role === 'gerencia';
  const verTodasLasSedes = esGerencia && req.query.todas_las_sedes === '1';
  const sucursalIdEfectiva = (esGerencia && req.query.sucursal_id) ? Number(req.query.sucursal_id) : req.sucursalId;

  function filtroFecha(columna) {
    let sql = ` AND strftime('%Y', ${columna}) = ?`;
    const params = [y];
    if (month) { sql += ` AND strftime('%m', ${columna}) = ?`; params.push(String(month).padStart(2, '0')); }
    return { sql, params };
  }
  function filtroSede(columna) {
    if (verTodasLasSedes) return { sql: '', params: [] };
    return { sql: ` AND ${columna} = ?`, params: [sucursalIdEfectiva] };
  }

  const rows = [];

  const fInv = filtroFecha('i.fecha_emision');
  const sInv = filtroSede('i.sucursal_id');
  rows.push(...db.prepare(
    `SELECT tipo_comprobante, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
     FROM invoices i
     WHERE estado = 'emitido' ${fInv.sql} ${sInv.sql}
     GROUP BY tipo_comprobante`
  ).all(...fInv.params, ...sInv.params));

  const fNv = filtroFecha('nv.fecha_emision');
  const sNv = filtroSede('nv.sucursal_id');
  const notasVenta = db.prepare(
    `SELECT 'nota_venta' AS tipo_comprobante, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
     FROM notas_venta nv
     WHERE estado != 'anulado' ${fNv.sql} ${sNv.sql}`
  ).get(...fNv.params, ...sNv.params);
  if (notasVenta.cantidad > 0) rows.push(notasVenta);

  const fOc = filtroFecha('po.fecha');
  const sOc = filtroSede('po.sucursal_id');
  const ordenesCompra = db.prepare(
    `SELECT 'orden_compra' AS tipo_comprobante, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
     FROM purchase_orders po
     WHERE estado != 'anulada' ${fOc.sql} ${sOc.sql}`
  ).get(...fOc.params, ...sOc.params);
  if (ordenesCompra.cantidad > 0) rows.push(ordenesCompra);

  const fAn = filtroFecha('i.fecha_emision');
  const sAn = filtroSede('i.sucursal_id');
  const anulados = db.prepare(
    `SELECT 'anulado' AS tipo_comprobante, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
     FROM invoices i
     WHERE estado = 'anulado' ${fAn.sql} ${sAn.sql}`
  ).get(...fAn.params, ...sAn.params);
  if (anulados.cantidad > 0) rows.push(anulados);

  res.json(rows.map((r) => ({ ...r, total: round2(r.total) })));
});

// Top clientes por monto comprado
router.get('/top-clientes', requireReportes, (req, res) => {
  const rows = db.prepare(
    `SELECT c.id, c.nombre,
            COUNT(CASE WHEN i.tipo_comprobante != 'nota_credito' THEN i.id END) AS cantidad_compras,
            COALESCE(SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -i.total ELSE i.total END), 0) AS total_comprado
     FROM invoices i JOIN clients c ON c.id = i.client_id
     WHERE i.estado = 'emitido' AND i.sucursal_id = ?
     GROUP BY c.id
     ORDER BY total_comprado DESC
     LIMIT 10`
  ).all(req.sucursalId);
  res.json(rows);
});

// Ventas mensuales de un año (para "VENTAS MENSUALES")
router.get('/ventas-mensuales', requireReportes, (req, res) => {
  const year = req.query.year || String(new Date().getFullYear());
  const rows = db.prepare(
    `SELECT strftime('%m', fecha_emision) AS mes,
            COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -total ELSE total END), 0) AS total,
            COUNT(CASE WHEN tipo_comprobante != 'nota_credito' THEN 1 END) AS cantidad
     FROM invoices
     WHERE estado = 'emitido' AND strftime('%Y', fecha_emision) = ? AND sucursal_id = ?
     GROUP BY mes
     ORDER BY mes ASC`
  ).all(year, req.sucursalId);
  const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const byMonth = {};
  rows.forEach((r) => { byMonth[r.mes] = r; });
  const full = MESES.map((nombre, idx) => {
    const key = String(idx + 1).padStart(2, '0');
    const found = byMonth[key];
    return { mes: nombre, total: found ? found.total : 0, cantidad: found ? found.cantidad : 0 };
  });
  res.json(full);
});

// Ventas por vendedor (usuario que emitio el comprobante)
router.get('/ventas-por-vendedor', requireReportes, requireAccion('reportes', 'vendedor'), (req, res) => {
  const { month, year } = req.query;
  const y = year || String(new Date().getFullYear());
  let sql = `
    SELECT u.id, COALESCE(u.full_name, 'Sin asignar') AS vendedor,
           COUNT(CASE WHEN i.tipo_comprobante != 'nota_credito' THEN i.id END) AS cantidad,
           COALESCE(SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -i.total ELSE i.total END), 0) AS total,
           COALESCE(SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -i.subtotal ELSE i.subtotal END), 0) AS ventas_sin_igv
    FROM invoices i
    LEFT JOIN users u ON u.id = i.created_by
    WHERE i.estado = 'emitido'
      AND strftime('%Y', i.fecha_emision) = ?
      AND i.sucursal_id = ?
  `;
  const params = [y, req.sucursalId];
  if (month) { sql += " AND strftime('%m', i.fecha_emision) = ?"; params.push(String(month).padStart(2, '0')); }
  sql += ' GROUP BY u.id ORDER BY total DESC';
  const rows = db.prepare(sql).all(...params);
  const totalGeneral = rows.reduce((s, r) => s + r.total, 0);
  const withPct = rows.map((r) => ({ ...r, porcentaje: totalGeneral ? round2((r.total / totalGeneral) * 100) : 0 }));
  res.json(withPct);
});

// Productos mas vendidos (lista completa, no solo top 5)
router.get('/productos-mas-vendidos', requireReportes, requireAccion('reportes', 'producto'), (req, res) => {
  const { month, year } = req.query;
  let sql = `
    SELECT p.id, COALESCE(p.nombre, ii.descripcion) AS nombre, COALESCE(p.unidad, '-') AS unidad,
           SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.cantidad ELSE ii.cantidad END) AS cantidad_vendida,
           SUM(CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.subtotal ELSE ii.subtotal END) AS total_vendido,
           COALESCE(SUM(CASE WHEN i.moneda = 'USD' THEN 0 WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.subtotal ELSE ii.subtotal END), 0) AS monto_soles,
           COALESCE(SUM(CASE WHEN i.moneda != 'USD' THEN 0 WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.subtotal ELSE ii.subtotal END), 0) AS monto_dolares
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    LEFT JOIN products p ON p.id = ii.product_id
    WHERE i.estado = 'emitido' AND i.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (year) { sql += " AND strftime('%Y', i.fecha_emision) = ?"; params.push(String(year)); }
  if (month) { sql += " AND strftime('%m', i.fecha_emision) = ?"; params.push(String(month).padStart(2, '0')); }
  sql += ' GROUP BY ii.product_id ORDER BY total_vendido DESC';
  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

// Misma lógica que products.js (PROVEEDOR_SUBQUERY): el proveedor de un
// producto es el que tiene asignado directamente, o si no tiene, el de su
// compra más reciente. Recibe el alias de la tabla products a usar (p / p2)
// porque esta consulta junta invoices y notas_venta con UNION ALL. Es un
// dato distinto de products.marca (la marca real del producto, ej. "Optimum
// Nutrition") — el proveedor es la empresa a la que se le compra.
function proveedorExpr(alias) {
  return `COALESCE(
    (SELECT s.nombre FROM suppliers s WHERE s.id = ${alias}.proveedor_id),
    (
      SELECT s.nombre FROM purchase_items pi
      JOIN purchases pu ON pu.id = pi.purchase_id
      JOIN suppliers s ON s.id = pu.supplier_id
      WHERE pi.product_id = ${alias}.id AND pu.estado = 'registrada'
      ORDER BY pu.fecha DESC, pu.id DESC LIMIT 1
    ),
    'Sin proveedor'
  )`;
}
const ATRIBUIDO_CATEGORIA_EXPR = (alias) => `CASE ${alias}.categoria_staff
  WHEN 'trainer' THEN 'Entrenador' WHEN 'supervisor' THEN 'Supervisor' WHEN 'vendedor' THEN 'Vendedor' ELSE '' END`;
const LINEA_EXPR = (alias) => `CASE ${alias}.linea WHEN 'organic' THEN 'Organic' WHEN 'fit' THEN 'Fit' ELSE '' END`;

// Detalle línea por línea de todo lo vendido (Boletas/Facturas/Notas de
// Crédito + Notas de Venta Interna), con producto, marca, línea (Organic/
// Fit), proveedor, categoría, vendedor y a quién se le atribuyó la venta (y
// si es Entrenador/Supervisor/Vendedor) — pensado para el Exportador de
// Datos Masivos de Configuración, sin límite de fecha (a diferencia de los
// demás reportes de esta pantalla, que sí filtran por mes/año). Trae los
// dos descuentos que puede tener una venta por separado: descuento_pct (el
// de ese ítem puntual, de una Oferta o Combo) y descuento_global_pct (el de
// toda la venta, de un Descuento con nombre elegido al facturar).
//
// todas_sedes=1: descarga global cruzando las 11 sedes en un solo Excel, en
// vez de solo la sede activa en el selector — solo para quien puede ver
// todas las sedes (puedeCambiarSede: Gerencia, Supervisor, o un rol con el
// toggle de Configuración → Roles → Inicio → "Cambiar de sede"); cualquier
// otro usuario sigue limitado a su propia sede, aunque mande el parámetro.
// product_id/desde/hasta son opcionales: sin ellos, se comporta exactamente
// igual que antes (el export completo sin filtrar de Configuración →
// Exportador de Datos Masivos). Con product_id, es el detalle de ventas de
// UN producto puntual — usado por Reportes → Detalle de ventas por producto
// (buscas el producto y ves cada línea de venta/descuento que lo incluyó).
//
// cantidad/subtotal_item/total_venta de una Nota de Crédito salen en
// NEGATIVO (mismo criterio que el resto de reportes de venta, ver
// ITEMS_VENDIDOS_SUBQUERY en tablero.js) — así una suma simple de esas
// columnas en Excel ya descuenta las devoluciones solas, igual que las
// "Ventas Totales" del Dashboard; antes salían en positivo y sumarlas sin
// restarlas a mano inflaba el total.
router.get('/ventas-detalle', requireAlgunPermiso(['ventas', 'reportes']), (req, res) => {
  const todasLasSedes = req.query.todas_sedes === '1' && puedeCambiarSede(req.user);
  const productId = req.query.product_id ? Number(req.query.product_id) : null;
  const desde = req.query.desde || null;
  const hasta = req.query.hasta || null;

  const condicionesInvoices = [todasLasSedes ? '1 = 1' : 'i.sucursal_id = ?'];
  const paramsInvoices = todasLasSedes ? [] : [req.sucursalId];
  const condicionesNV = [todasLasSedes ? '1 = 1' : 'nv.sucursal_id = ?'];
  const paramsNV = todasLasSedes ? [] : [req.sucursalId];
  if (productId) {
    condicionesInvoices.push('ii.product_id = ?'); paramsInvoices.push(productId);
    condicionesNV.push('nvi.product_id = ?'); paramsNV.push(productId);
  }
  if (desde) {
    condicionesInvoices.push('i.fecha_emision >= ?'); paramsInvoices.push(desde);
    condicionesNV.push('nv.fecha_emision >= ?'); paramsNV.push(desde);
  }
  if (hasta) {
    condicionesInvoices.push('i.fecha_emision <= ?'); paramsInvoices.push(hasta);
    condicionesNV.push('nv.fecha_emision <= ?'); paramsNV.push(hasta);
  }
  const filtroInvoices = condicionesInvoices.join(' AND ');
  const filtroNotasVenta = condicionesNV.join(' AND ');

  // detalle_pago_mixto: cuando forma_pago = 'mixto', el tramo por cada medio
  // (ej. "Efectivo S/50.00 + Yape S/20.00") queda en la tabla `cobros` (ver
  // routes/invoices.js POST /), no en invoices.forma_pago, que solo guarda
  // el texto "mixto". Solo aplica a Boletas/Facturas/Notas de Crédito — las
  // Notas de Venta Interna no tienen pago mixto, por eso NULL en esa mitad.
  // metodo_trabajo/costo/costo_total: datos del producto (contado/crédito/
  // consignación con el proveedor, y el precio de compra) — a diferencia de
  // GET /products, acá sí se exponen (sin ocultarlos como `visible` en
  // routes/products.js), porque este reporte ya es exclusivo de quien tenga
  // el permiso "exportador" de Configuración (Gerencia lo asigna a propósito,
  // no es un listado de productos de uso diario). costo_total sigue el mismo
  // signo que cantidad/subtotal_item (negativo en una Nota de Crédito).
  const sql = `
    SELECT i.fecha_emision, suc.nombre AS sede,
      CASE i.tipo_comprobante WHEN 'factura' THEN 'Factura' WHEN 'boleta' THEN 'Boleta' WHEN 'nota_credito' THEN 'Nota de crédito' ELSE i.tipo_comprobante END AS tipo,
      i.serie, i.numero,
      c.numero_documento AS cliente_documento, c.nombre AS cliente_nombre,
      COALESCE(p.codigo, '') AS producto_codigo, COALESCE(p.nombre, ii.descripcion) AS producto_nombre,
      COALESCE(p.categoria, '') AS categoria,
      COALESCE(p.marca, '') AS marca,
      ${LINEA_EXPR('p')} AS linea,
      ${proveedorExpr('p')} AS proveedor,
      CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.cantidad ELSE ii.cantidad END AS cantidad,
      ii.precio_unitario, ii.descuento_pct,
      CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.subtotal ELSE ii.subtotal END AS subtotal_item,
      i.forma_pago, i.descuento_global_pct,
      CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -i.total ELSE i.total END AS total_venta,
      i.estado,
      u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre,
      ${ATRIBUIDO_CATEGORIA_EXPR('au')} AS atribuido_categoria,
      COALESCE(p.metodo_trabajo, '') AS metodo_trabajo,
      p.precio_compra AS costo,
      ROUND(COALESCE(p.precio_compra, 0) * (CASE WHEN i.tipo_comprobante = 'nota_credito' THEN -ii.cantidad ELSE ii.cantidad END), 2) AS costo_total,
      (SELECT GROUP_CONCAT(COALESCE(mp.nombre, c.medio) || ' S/' || printf('%.2f', c.monto), ' + ')
       FROM cobros c LEFT JOIN metodos_pago mp ON mp.codigo = c.medio
       WHERE c.invoice_id = i.id) AS detalle_pago_mixto
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    JOIN sucursales suc ON suc.id = i.sucursal_id
    JOIN clients c ON c.id = i.client_id
    LEFT JOIN products p ON p.id = ii.product_id
    LEFT JOIN users u ON u.id = i.created_by
    LEFT JOIN users au ON au.id = i.atribuido_a
    WHERE ${filtroInvoices}
    UNION ALL
    SELECT nv.fecha_emision, suc2.nombre AS sede,
      'Nota de Venta Interna' AS tipo,
      nv.serie, nv.numero,
      c2.numero_documento AS cliente_documento, c2.nombre AS cliente_nombre,
      COALESCE(p2.codigo, '') AS producto_codigo, COALESCE(p2.nombre, nvi.descripcion) AS producto_nombre,
      COALESCE(p2.categoria, '') AS categoria,
      COALESCE(p2.marca, '') AS marca,
      ${LINEA_EXPR('p2')} AS linea,
      ${proveedorExpr('p2')} AS proveedor,
      nvi.cantidad, nvi.precio_unitario, nvi.descuento_pct, nvi.subtotal AS subtotal_item,
      nv.forma_pago, nv.descuento_global_pct, nv.total AS total_venta, nv.estado,
      u2.full_name AS vendedor_nombre, au2.full_name AS atribuido_nombre,
      ${ATRIBUIDO_CATEGORIA_EXPR('au2')} AS atribuido_categoria,
      COALESCE(p2.metodo_trabajo, '') AS metodo_trabajo,
      p2.precio_compra AS costo,
      ROUND(COALESCE(p2.precio_compra, 0) * nvi.cantidad, 2) AS costo_total,
      NULL AS detalle_pago_mixto
    FROM nota_venta_items nvi
    JOIN notas_venta nv ON nv.id = nvi.nota_venta_id
    JOIN sucursales suc2 ON suc2.id = nv.sucursal_id
    LEFT JOIN clients c2 ON c2.id = nv.client_id
    LEFT JOIN products p2 ON p2.id = nvi.product_id
    LEFT JOIN users u2 ON u2.id = nv.created_by
    LEFT JOIN users au2 ON au2.id = nv.atribuido_a
    WHERE ${filtroNotasVenta}
    ORDER BY fecha_emision DESC
  `;
  const rows = db.prepare(sql).all(...paramsInvoices, ...paramsNV);
  // descuento_global_pct viene de la consulta como el % del Descuento con
  // nombre aplicado a TODO el comprobante (igual en cada ítem de una misma
  // venta) — Gerencia lo quiere en soles, no en %, para saber cuánto se
  // descontó realmente. Se recalcula desde el total ya con descuento
  // (bruto = total / (1 - pct/100); descuento = bruto - total), así que
  // reutiliza el mismo total_venta que ya trae la fila, sin depender de si
  // el ítem individual quedó o no ajustado por el descuento global (los de
  // Notas de Venta Interna no lo están, a diferencia de Boletas/Facturas).
  const rowsConDescuentoSoles = rows.map((r) => {
    const pct = Number(r.descuento_global_pct) || 0;
    const descuentoSoles = pct > 0 && pct < 100
      ? round2((r.total_venta * pct) / (100 - pct))
      : (pct >= 100 ? r.total_venta : 0);
    return { ...r, descuento_global_pct: descuentoSoles };
  });
  res.json(rowsConDescuentoSoles);
});

// Cierre de Caja: Efectivo (arqueo del día) + Ventas por Documento + Ventas
// por Forma de Pago + Resultado de Turno (bruto/descuento/devoluciones/
// anulaciones/neto). "Turno" se aproxima como (fecha + empleado opcional),
// ya que el sistema no tiene un concepto de sesión/turno propio — es la
// misma granularidad que ya ofrece Caja y Bancos.
router.get('/cierre-caja', requireAlgunPermiso(['caja', 'reportes']), (req, res) => {
  const fecha = req.query.fecha || hoyPeru();
  // Un vendedor/cajero solo puede ver SU propio cierre — nunca el de otro
  // empleado ni el de "todos" (sin importar lo que mande empleado_id).
  // Gerencia y Supervisor sí pueden elegir cualquier empleado o dejarlo
  // vacío para ver el total de la sede.
  const empleadoId = tieneAccionSupervisor(req.user, 'ver_todos_planilla_caja')
    ? (req.query.empleado_id ? Number(req.query.empleado_id) : null)
    : req.user.id;
  const empleadoFiltro = empleadoId ? 'AND created_by = ?' : '';
  const baseParams = empleadoId ? [fecha, req.sucursalId, empleadoId] : [fecha, req.sucursalId];

  const resumenMetodosDia = buildResumen(fecha, fecha, req.sucursalId, { moneda: 'PEN', empleadoId });
  const efectivo = resumenMetodosDia.find((r) => r.codigo === 'efectivo') || null;
  const abonados = resumenMetodosDia.find((r) => r.codigo === 'abonado') || null;

  // Boleta / Factura (invoices) + Nota de Venta Interna (tabla notas_venta,
  // separada desde que dejó de ser "boleta con forma_pago=abonado") — solo
  // comprobantes emitidos.
  const docRows = db.prepare(`
    SELECT
      CASE WHEN tipo_comprobante = 'factura' THEN 'factura' ELSE 'boleta' END AS doc,
      COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
    FROM invoices
    WHERE estado = 'emitido' AND tipo_comprobante IN ('boleta', 'factura')
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
    GROUP BY doc
  `).all(...baseParams);
  const docByKey = {};
  docRows.forEach((r) => { docByKey[r.doc] = { cantidad: r.cantidad, total: round2(r.total) }; });
  const nvDocRow = db.prepare(`
    SELECT COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total FROM notas_venta
    WHERE estado = 'emitido' AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const ventas_por_documento = [
    { doc: 'boleta', label: 'Boleta', ...(docByKey.boleta || { cantidad: 0, total: 0 }) },
    { doc: 'nota_venta_interna', label: 'Nota de Venta Interna', cantidad: nvDocRow.cantidad, total: round2(nvDocRow.total) },
    { doc: 'factura', label: 'Factura', ...(docByKey.factura || { cantidad: 0, total: 0 }) },
  ];

  // "abonado" no es un método de pago real, es crédito — agrupar el total
  // completo de cada venta bajo un bucket genérico "Abonado" no reflejaba qué
  // dinero entró de verdad hoy. Por eso se excluye de la agrupación directa
  // y, más abajo, lo ya cobrado (vía cobros/nota_venta_cobros) se suma al
  // medio real con el que se cobró — ej. si el abono fue en Efectivo, cuenta
  // como Efectivo — y lo pendiente queda en su propio bucket.
  const formaPagoRows = db.prepare(`
    SELECT forma_pago, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
    FROM invoices
    WHERE estado = 'emitido' AND tipo_comprobante IN ('boleta', 'factura') AND forma_pago != 'abonado'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
    GROUP BY forma_pago
  `).all(...baseParams);
  const nvFormaPagoRows = db.prepare(`
    SELECT forma_pago, COUNT(*) AS cantidad, COALESCE(SUM(total), 0) AS total
    FROM notas_venta
    WHERE estado = 'emitido' AND forma_pago != 'abonado'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
    GROUP BY forma_pago
  `).all(...baseParams);
  const formaPagoMap = {};
  formaPagoRows.forEach((r) => { formaPagoMap[r.forma_pago] = { cantidad: r.cantidad, total: r.total }; });
  nvFormaPagoRows.forEach((r) => {
    const prev = formaPagoMap[r.forma_pago] || { cantidad: 0, total: 0 };
    formaPagoMap[r.forma_pago] = { cantidad: prev.cantidad + r.cantidad, total: prev.total + r.total };
  });

  // Lo cobrado hoy de ventas "abonado" (Boleta/Factura y Nota de Venta
  // Interna) emitidas hoy: cada cobro (incluido el abono inicial al emitir)
  // se suma al medio real con el que se cobró.
  const cobradoAbonadoInvoices = db.prepare(`
    SELECT c.medio, COUNT(*) AS cantidad, COALESCE(SUM(c.monto), 0) AS total
    FROM cobros c JOIN invoices i ON i.id = c.invoice_id
    WHERE i.forma_pago = 'abonado' AND i.estado = 'emitido'
      AND date(i.fecha_emision) = date(?) AND i.sucursal_id = ? ${empleadoId ? 'AND i.created_by = ?' : ''}
    GROUP BY c.medio
  `).all(...baseParams);
  const cobradoAbonadoNv = db.prepare(`
    SELECT nvc.medio, COUNT(*) AS cantidad, COALESCE(SUM(nvc.monto), 0) AS total
    FROM nota_venta_cobros nvc JOIN notas_venta nv ON nv.id = nvc.nota_venta_id
    WHERE nv.forma_pago = 'abonado' AND nv.estado = 'emitido'
      AND date(nv.fecha_emision) = date(?) AND nv.sucursal_id = ? ${empleadoId ? 'AND nv.created_by = ?' : ''}
    GROUP BY nvc.medio
  `).all(...baseParams);
  [...cobradoAbonadoInvoices, ...cobradoAbonadoNv].forEach((r) => {
    const prev = formaPagoMap[r.medio] || { cantidad: 0, total: 0 };
    formaPagoMap[r.medio] = { cantidad: prev.cantidad + r.cantidad, total: prev.total + r.total };
  });

  // Lo que sigue pendiente (sin cobrar) de esas mismas ventas "abonado"
  // emitidas hoy, para no perder de vista cuánto sigue siendo crédito real.
  const pendienteAbonadoInvoices = db.prepare(`
    SELECT COUNT(*) AS cantidad, COALESCE(SUM(total - monto_pagado), 0) AS total
    FROM invoices WHERE forma_pago = 'abonado' AND estado = 'emitido'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const pendienteAbonadoNv = db.prepare(`
    SELECT COUNT(*) AS cantidad, COALESCE(SUM(total - monto_pagado), 0) AS total
    FROM notas_venta WHERE forma_pago = 'abonado' AND estado = 'emitido'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const pendienteAbonado = round2(pendienteAbonadoInvoices.total + pendienteAbonadoNv.total);
  const cantidadPendienteAbonado = pendienteAbonadoInvoices.cantidad + pendienteAbonadoNv.cantidad;

  const metodosPago = db.prepare('SELECT codigo, nombre, icono FROM metodos_pago').all();
  const ventas_por_forma_pago = Object.entries(formaPagoMap)
    .sort((a, b) => b[1].total - a[1].total)
    .map(([forma_pago, v]) => {
      if (forma_pago === 'mixto') return { forma_pago, label: '🔀 Pago mixto', cantidad: v.cantidad, total: round2(v.total) };
      const metodo = metodosPago.find((m) => m.codigo === forma_pago);
      return { forma_pago, label: metodo ? `${metodo.icono} ${metodo.nombre}` : (forma_pago || 'Sin especificar'), cantidad: v.cantidad, total: round2(v.total) };
    });
  if (pendienteAbonado > 0) {
    ventas_por_forma_pago.push({
      forma_pago: 'pendiente_credito', label: '🕒 Pendiente por cobrar (crédito)',
      cantidad: cantidadPendienteAbonado, total: pendienteAbonado,
    });
  }

  // Resultado de turno: bruto (antes de cualquier descuento, todas las
  // líneas de boleta/factura + notas de venta interna sin importar el
  // estado), descuento (bruto - total facturado, incluye anuladas),
  // anulaciones (comprobantes anulados) y devoluciones (notas de crédito
  // emitidas — la Nota de Venta Interna no tiene concepto de NC) — el mismo
  // patrón de "netear NC" que usa el resto de reports.js.
  const brutoRow = db.prepare(`
    SELECT COALESCE(SUM(ii.cantidad * ii.precio_unitario), 0) AS bruto
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.tipo_comprobante IN ('boleta', 'factura')
      AND date(i.fecha_emision) = date(?) AND i.sucursal_id = ? ${empleadoId ? 'AND i.created_by = ?' : ''}
  `).get(...baseParams);
  const nvBrutoRow = db.prepare(`
    SELECT COALESCE(SUM(nvi.cantidad * nvi.precio_unitario), 0) AS bruto
    FROM nota_venta_items nvi
    JOIN notas_venta nv ON nv.id = nvi.nota_venta_id
    WHERE date(nv.fecha_emision) = date(?) AND nv.sucursal_id = ? ${empleadoId ? 'AND nv.created_by = ?' : ''}
  `).get(...baseParams);
  const totalTodosRow = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS total FROM invoices
    WHERE tipo_comprobante IN ('boleta', 'factura')
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const nvTotalTodosRow = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS total FROM notas_venta
    WHERE date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const anulacionesRow = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS total FROM invoices
    WHERE tipo_comprobante IN ('boleta', 'factura') AND estado = 'anulado'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const nvAnulacionesRow = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS total FROM notas_venta
    WHERE estado = 'anulado'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);
  const devolucionesRow = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS total FROM invoices
    WHERE tipo_comprobante = 'nota_credito' AND estado = 'emitido'
      AND date(fecha_emision) = date(?) AND sucursal_id = ? ${empleadoFiltro}
  `).get(...baseParams);

  const bruto = round2(brutoRow.bruto + nvBrutoRow.bruto);
  const totalTodos = totalTodosRow.total + nvTotalTodosRow.total;
  const descuento = round2(bruto - totalTodos);
  const anulaciones = round2(anulacionesRow.total + nvAnulacionesRow.total);
  const devoluciones = round2(devolucionesRow.total);
  const neto = round2(bruto - descuento - anulaciones - devoluciones);

  res.json({
    fecha,
    efectivo,
    abonados,
    ventas_por_documento,
    ventas_por_forma_pago,
    turno: { bruto, descuento, devoluciones, anulaciones, neto },
  });
});

const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function fillMeses(byMonth, factory) {
  return MESES.map((nombre, idx) => {
    const key = String(idx + 1).padStart(2, '0');
    return factory(nombre, byMonth[key]);
  });
}

// Informe tributario: ventas e IGV de ventas y compras por mes de un año.
// ISC/Recargos/ICBPER/Percepción no se registran en este sistema (no hay
// esos conceptos en Ventas/Compras), se muestran en 0 solo para mantener
// el mismo formato de columnas. Renta es una estimación simplificada
// (1.5% de ventas netas, método de pago a cuenta), no un cálculo tributario
// oficial: el sistema opera en modo simulado, sin validez tributaria real.
router.get('/informe-tributario', requireReportes, requireAccion('reportes', 'tributario'), (req, res) => {
  const year = req.query.year || String(new Date().getFullYear());
  const ventasRows = db.prepare(
    `SELECT strftime('%m', fecha_emision) AS mes,
            COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -subtotal ELSE subtotal END), 0) AS ventas_netas,
            COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -igv ELSE igv END), 0) AS igv_ventas
     FROM invoices
     WHERE estado = 'emitido' AND strftime('%Y', fecha_emision) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);
  const comprasRows = db.prepare(
    `SELECT strftime('%m', fecha) AS mes, COALESCE(SUM(subtotal), 0) AS compras_netas,
            COALESCE(SUM(igv), 0) AS igv_compras
     FROM purchases
     WHERE estado = 'registrada' AND strftime('%Y', fecha) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);

  const ventasByMonth = {};
  ventasRows.forEach((r) => { ventasByMonth[r.mes] = r; });
  const comprasByMonth = {};
  comprasRows.forEach((r) => { comprasByMonth[r.mes] = r; });

  let creditoDisponible = 0;
  const full = MESES.map((nombre, idx) => {
    const key = String(idx + 1).padStart(2, '0');
    const ventasNetas = ventasByMonth[key] ? ventasByMonth[key].ventas_netas : 0;
    const igvVentas = ventasByMonth[key] ? ventasByMonth[key].igv_ventas : 0;
    const comprasNetas = comprasByMonth[key] ? comprasByMonth[key].compras_netas : 0;
    const igvCompras = comprasByMonth[key] ? comprasByMonth[key].igv_compras : 0;

    const netoMes = round2(igvVentas - igvCompras);
    let igvMes;
    if (netoMes >= 0) {
      igvMes = round2(Math.max(0, netoMes - creditoDisponible));
      creditoDisponible = round2(Math.max(0, creditoDisponible - netoMes));
    } else {
      igvMes = 0;
      creditoDisponible = round2(creditoDisponible - netoMes);
    }

    return {
      periodo: nombre,
      ventas_netas: ventasNetas,
      isc_ventas: 0,
      recargos: 0,
      icbper_ventas: 0,
      compras_netas: comprasNetas,
      igv_ventas: igvVentas,
      igv_compras: igvCompras,
      igv_mes: igvMes,
      saldo_igv: creditoDisponible,
      renta: round2(ventasNetas * 0.015),
      percepcion_compras: 0,
      utilidad_contable: round2(ventasNetas - comprasNetas),
    };
  });
  res.json(full);
});

// Ingresos (ventas) vs Gastos (compras + egresos de caja no relacionados a
// compras, para no duplicar) por mes de un año.
router.get('/ingreso-vs-gastos', requireReportes, requireAccion('reportes', 'financieros'), (req, res) => {
  const year = req.query.year || String(new Date().getFullYear());

  const ventasRows = db.prepare(
    `SELECT strftime('%m', fecha_emision) AS mes,
            COALESCE(SUM(CASE WHEN tipo_comprobante = 'nota_credito' THEN -total ELSE total END), 0) AS total
     FROM invoices
     WHERE estado = 'emitido' AND strftime('%Y', fecha_emision) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);
  const comprasRows = db.prepare(
    `SELECT strftime('%m', fecha) AS mes, COALESCE(SUM(total), 0) AS total
     FROM purchases WHERE estado = 'registrada' AND strftime('%Y', fecha) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);
  const cajaEgresosRows = db.prepare(
    `SELECT strftime('%m', fecha) AS mes, COALESCE(SUM(monto), 0) AS total
     FROM caja_movimientos
     WHERE tipo = 'egreso' AND categoria != 'compras' AND strftime('%Y', fecha) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);

  const ventasByMonth = {}; ventasRows.forEach((r) => { ventasByMonth[r.mes] = r.total; });
  const comprasByMonth = {}; comprasRows.forEach((r) => { comprasByMonth[r.mes] = r.total; });
  const egresosByMonth = {}; cajaEgresosRows.forEach((r) => { egresosByMonth[r.mes] = r.total; });

  const full = MESES.map((nombre, idx) => {
    const key = String(idx + 1).padStart(2, '0');
    const ingresos = round2(ventasByMonth[key] || 0);
    const gastos = round2((comprasByMonth[key] || 0) + (egresosByMonth[key] || 0));
    return { mes: nombre, ingresos, gastos, neto: round2(ingresos - gastos) };
  });
  res.json(full);
});

// Evolución de inventarios: movimiento neto de stock por mes (ingresos vs
// salidas registradas en el kardex). No reconstruye el stock histórico
// absoluto (el stock inicial de los productos de ejemplo no quedó
// registrado como movimiento), pero sí refleja fielmente el volumen de
// entradas/salidas de cada mes.
router.get('/evolucion-inventarios', requireReportes, requireAccion('reportes', 'financieros'), (req, res) => {
  const year = req.query.year || String(new Date().getFullYear());
  const rows = db.prepare(
    `SELECT strftime('%m', created_at) AS mes,
            COALESCE(SUM(CASE WHEN cantidad > 0 THEN cantidad ELSE 0 END), 0) AS ingresos,
            COALESCE(SUM(CASE WHEN cantidad < 0 THEN -cantidad ELSE 0 END), 0) AS salidas
     FROM stock_movements
     WHERE strftime('%Y', created_at) = ? AND sucursal_id = ?
     GROUP BY mes`
  ).all(year, req.sucursalId);
  const byMonth = {};
  rows.forEach((r) => { byMonth[r.mes] = r; });
  res.json(fillMeses(byMonth, (nombre, found) => ({
    mes: nombre,
    ingresos: found ? found.ingresos : 0,
    salidas: found ? found.salidas : 0,
    neto: found ? round2(found.ingresos - found.salidas) : 0,
  })));
});

// Kardex detallado de un producto, con el saldo de ESTA sede después de cada
// movimiento. OJO: stock_movements.stock_resultante NO sirve para esto -- es
// el stock agregado de TODA la empresa en ese instante (lo que queda en
// products.stock al insertar la fila, ver utils/stock.js), no el de la sede
// de este movimiento; filtrar los movimientos por sucursal_id sin corregir
// esa columna hace que el "saldo" salte de forma inconsistente, porque
// incluye ventas/compras de las OTRAS sedes que no aparecen en esta lista.
// Por eso se reconstruye el saldo real de esta sede hacia atrás, partiendo
// del stock actual real (sucursal_stock) y deshaciendo cada movimiento --
// el más reciente primero -- hasta llegar al "saldo inicial" del rango.
router.get('/kardex', requireReportes, requireAccion('reportes', 'financieros'), (req, res) => {
  const productId = Number(req.query.product_id);
  if (!productId) return res.status(400).json({ error: 'product_id es requerido.' });
  const producto = db.prepare('SELECT id, codigo, nombre, unidad FROM products WHERE id = ?').get(productId);
  if (!producto) return res.status(404).json({ error: 'Producto no encontrado.' });

  const from = req.query.from;
  const to = req.query.to;

  const { saldoDespuesPorId, saldoAntesDeTodo } = reconstruirSaldosPorSede(productId, req.sucursalId);

  let condiciones = 'm.product_id = ? AND m.sucursal_id = ?';
  const params = [productId, req.sucursalId];
  // created_at se guarda en UTC -- se resta 5h antes de comparar contra la
  // fecha de Perú (mismo criterio que movements.js), para que un movimiento
  // de después de las 7pm no se cuente en el día siguiente.
  if (from) { condiciones += " AND date(m.created_at, '-5 hours') >= date(?)"; params.push(from); }
  if (to) { condiciones += " AND date(m.created_at, '-5 hours') <= date(?)"; params.push(to); }
  const movimientos = db.prepare(
    `SELECT m.id, m.created_at, m.tipo, m.cantidad, m.motivo, m.referencia, u.full_name AS usuario_nombre
     FROM stock_movements m LEFT JOIN users u ON u.id = m.created_by
     WHERE ${condiciones} ORDER BY m.id ASC`
  ).all(...params);
  const movimientosConSaldo = movimientos.map((m) => ({ ...m, stock_resultante: saldoDespuesPorId.get(m.id) }));

  let saldoInicial = saldoAntesDeTodo;
  if (from) {
    const anterior = db.prepare(
      `SELECT id FROM stock_movements WHERE product_id = ? AND sucursal_id = ? AND date(created_at, '-5 hours') < date(?)
       ORDER BY id DESC LIMIT 1`
    ).get(productId, req.sucursalId, from);
    saldoInicial = anterior ? saldoDespuesPorId.get(anterior.id) : saldoAntesDeTodo;
  }

  res.json({ producto, saldo_inicial: saldoInicial, movimientos: movimientosConSaldo });
});

// GET /reports/sunat-rechazados?desde=&hasta=&sucursal_id=
// Comprobantes (boleta/factura/nota de crédito) con sunat_estado 'rechazado'
// o 'error' — los que de verdad necesitan que alguien los mire, a
// diferencia de 'pendiente' (normal, SUNAT aún no confirma) o 'aceptado'.
// Las Notas de Venta Interna no tienen sunat_estado (no son fiscales, ver
// db.js) y por eso no aparecen acá.
//
// Sede: por defecto, la sede donde está "parado" el usuario en este momento
// (req.sucursalId, resuelta por resolveSucursal — igual que el resto de
// Reportes). Gerencia, además, puede pedir ?sucursal_id= vacío/omitido con
// todas_las_sedes=1 para ver el detalle cruzando TODAS las sedes de la
// empresa de una sola vez; cualquier otro rol se queda siempre con su sede
// activa, sin excepción (mismo criterio que utils/rankingPersonal y
// routes/tablero.js:sedeFiltro).
router.get('/sunat-rechazados', requireReportes, (req, res) => {
  const verTodasLasSedes = req.user.role === 'gerencia' && req.query.todas_las_sedes === '1';
  const { desde, hasta } = req.query;

  let sql = `
    SELECT i.id, i.fecha_emision, i.tipo_comprobante, i.serie, i.numero,
           i.sunat_estado, i.sunat_mensaje, i.total, i.sucursal_id,
           suc.nombre AS sede, c.nombre AS cliente_nombre,
           u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
    FROM invoices i
    JOIN sucursales suc ON suc.id = i.sucursal_id
    JOIN clients c ON c.id = i.client_id
    LEFT JOIN users u ON u.id = i.created_by
    LEFT JOIN users au ON au.id = i.atribuido_a
    WHERE i.estado = 'emitido' AND i.sunat_estado IN ('rechazado', 'error')
  `;
  const params = [];
  if (!verTodasLasSedes) { sql += ' AND i.sucursal_id = ?'; params.push(req.sucursalId); }
  if (desde) { sql += ' AND date(i.fecha_emision) >= date(?)'; params.push(desde); }
  if (hasta) { sql += ' AND date(i.fecha_emision) <= date(?)'; params.push(hasta); }
  sql += ' ORDER BY i.fecha_emision DESC, i.id DESC';

  const rows = db.prepare(sql).all(...params);
  res.json(rows.map((r) => ({ ...r, total: round2(r.total) })));
});

module.exports = router;
