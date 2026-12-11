const express = require('express');
const multer = require('multer');
const db = require('../db');
const { requireAuth, resolveSucursal } = require('../middleware/auth');
const { round2, ajustarStockSucursal, getStockSucursal, setStockSucursal, reconstruirSaldosPorSede } = require('../utils/stock');
const { requirePermiso, requireAccion, requireAccionSupervisor, tieneAccionSupervisor } = require('../utils/permisos');
const { analizarEtiqueta } = require('../utils/ocrEtiqueta');
const { analizarGuia } = require('../utils/ocrGuia');
const { parseGuiaXml, parseGuiaPdf } = require('../utils/guiaParser');
const { buscarProductoPorAlias, guardarAlias } = require('../utils/productoAlias');
const { ejecutarTodoONada } = require('../utils/cargaMasiva');
const { consultarRuc } = require('../utils/rucLookup');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
router.use(requireAuth);
router.use(requirePermiso('inventario'));
router.use(resolveSucursal);

const requireGerenciaOSupervisorCanales = requireAccionSupervisor(
  'canales_movimiento',
  'No tienes permiso para administrar los canales de movimiento.'
);
const requireAprobadorIngresos = requireAccionSupervisor(
  'aprobar_ingresos_stock',
  'No tienes permiso para aprobar o rechazar solicitudes de movimiento de stock.'
);

// GET /api/movements/canales — canales activos, para el selector al registrar
// un movimiento y para el filtro del listado.
router.get('/canales', (req, res) => {
  res.json(db.prepare('SELECT * FROM movimiento_canales WHERE activo = 1 ORDER BY id ASC').all());
});

// POST /api/movements/canales { nombre } — Gerencia/Supervisor únicamente.
router.post('/canales', requireGerenciaOSupervisorCanales, (req, res) => {
  const nombre = (req.body?.nombre || '').toString().trim();
  if (!nombre) return res.status(400).json({ error: 'nombre es requerido.' });
  try {
    const info = db.prepare('INSERT INTO movimiento_canales (nombre) VALUES (?)').run(nombre);
    res.status(201).json(db.prepare('SELECT * FROM movimiento_canales WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Ya existe un canal con ese nombre.' });
    }
    res.status(500).json({ error: 'No se pudo crear el canal.' });
  }
});

// DELETE /api/movements/canales/:id — Gerencia/Supervisor únicamente. No
// borra movimientos históricos (su columna "canal" queda con el nombre tal
// cual quedó guardado en su momento), solo lo saca de la lista de opciones.
router.delete('/canales/:id', requireGerenciaOSupervisorCanales, (req, res) => {
  const canal = db.prepare('SELECT * FROM movimiento_canales WHERE id = ?').get(req.params.id);
  if (!canal) return res.status(404).json({ error: 'Canal no encontrado.' });
  db.prepare('DELETE FROM movimiento_canales WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// GET /api/movements/consultar-proveedor?ruc=XXXXXXXXXXX -> autocompletar el
// nombre del proveedor al registrar un movimiento manual (Registrar
// Movimiento). Primero busca si ese RUC ya está registrado en Proveedores
// (Compras); si no, consulta SUNAT vía rucLookup (mismo proveedor externo
// que ya usa Clientes). Nunca falla la petición por un problema del
// proveedor externo -- responde 200 con encontrado:false para que el
// frontend simplemente deje el nombre en blanco para completarlo a mano.
router.get('/consultar-proveedor', async (req, res) => {
  const ruc = (req.query.ruc || '').trim();
  if (!/^\d{11}$/.test(ruc)) return res.json({ encontrado: false });
  const proveedor = db.prepare('SELECT nombre FROM suppliers WHERE ruc = ?').get(ruc);
  if (proveedor) return res.json({ encontrado: true, nombre: proveedor.nombre, fuente: 'proveedores' });
  const info = await consultarRuc(ruc);
  if (info.verificado && info.existe) {
    return res.json({ encontrado: true, nombre: info.razonSocial, fuente: 'sunat' });
  }
  return res.json({ encontrado: false });
});

// cliente_proveedor: nombre del proveedor o cliente del documento que originó
// el movimiento. Para un ingreso manual (Registrar Movimiento) es el
// proveedor_nombre guardado directo en el movimiento; para el resto se
// resuelve a partir de la referencia (movimientos ligados a una Compra o a
// un comprobante de Ventas). El resto queda en blanco.
const CLIENTE_PROVEEDOR_SUBQUERY = `m.proveedor_nombre, (
  SELECT s.nombre FROM purchases pu JOIN suppliers s ON s.id = pu.supplier_id
  WHERE 'COMPRA-' || printf('%05d', pu.numero) = m.referencia LIMIT 1
), (
  SELECT c.nombre FROM invoices i JOIN clients c ON c.id = i.client_id
  WHERE i.serie || '-' || printf('%06d', i.numero) = m.referencia LIMIT 1
)`;

// GET /api/movements?product_id=&tipo=&canal=&from=&to=&q=
router.get('/', (req, res) => {
  const { product_id, tipo, canal, from, to, q } = req.query;
  let sql = `
    SELECT m.*, p.nombre AS producto_nombre, p.codigo AS producto_codigo, u.full_name AS usuario_nombre,
           COALESCE(${CLIENTE_PROVEEDOR_SUBQUERY}) AS cliente_proveedor,
           COALESCE((SELECT ss.stock FROM sucursal_stock ss WHERE ss.product_id = m.product_id AND ss.sucursal_id = m.sucursal_id), 0) AS stock_actual
    FROM stock_movements m
    JOIN products p ON p.id = m.product_id
    LEFT JOIN users u ON u.id = m.created_by
    WHERE m.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (product_id) { sql += ' AND m.product_id = ?'; params.push(product_id); }
  if (tipo) { sql += ' AND m.tipo = ?'; params.push(tipo); }
  if (canal) { sql += ' AND m.canal = ?'; params.push(canal); }
  // created_at se guarda en UTC (datetime('now')); se resta 5h antes de
  // sacar la fecha para comparar contra el "hoy" de Perú (ver hoyPeru()) —
  // si no, un movimiento registrado después de las 7pm ya cae en el día
  // siguiente en UTC y desaparece de "hasta: hoy" hasta el día siguiente.
  if (from) { sql += " AND date(m.created_at, '-5 hours') >= date(?)"; params.push(from); }
  if (to) { sql += " AND date(m.created_at, '-5 hours') <= date(?)"; params.push(to); }
  if (q) {
    sql += ' AND (p.nombre LIKE ? OR p.codigo LIKE ? OR m.referencia LIKE ? OR m.motivo LIKE ?)';
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY m.id DESC LIMIT 300';
  const rows = db.prepare(sql).all(...params);

  // m.stock_resultante (traído por m.* de arriba) es el stock agregado de
  // TODA la empresa en ese instante, no el de esta sede (ver utils/stock.js)
  // -- se reemplaza por el saldo real de esta sede, reconstruido por
  // producto (un producto puede repetirse varias veces en esta lista).
  const saldosPorProducto = new Map();
  for (const row of rows) {
    if (!saldosPorProducto.has(row.product_id)) {
      saldosPorProducto.set(row.product_id, reconstruirSaldosPorSede(row.product_id, req.sucursalId).saldoDespuesPorId);
    }
    row.stock_resultante = saldosPorProducto.get(row.product_id).get(row.id);
  }

  res.json(rows);
});

// GET /api/movements/resumen-por-producto?tipo=&canal=&from=&to=&q=
// Agrupa los movimientos por producto Y por usuario que los registró —
// para saber, por ejemplo, cuántas unidades de cada producto salieron por
// un canal como "Canje" en un rango de fechas (y quién las registró), sin
// sumar a mano la lista completa (que además está limitada a las últimas
// 300 filas en GET /).
router.get('/resumen-por-producto', (req, res) => {
  const { tipo, canal, from, to, q } = req.query;
  let sql = `
    SELECT p.id AS product_id, p.codigo AS producto_codigo, p.nombre AS producto_nombre, p.unidad AS producto_unidad,
           u.full_name AS usuario_nombre,
           SUM(m.cantidad) AS cantidad_total, COUNT(*) AS total_movimientos
    FROM stock_movements m
    JOIN products p ON p.id = m.product_id
    LEFT JOIN users u ON u.id = m.created_by
    WHERE m.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (tipo) { sql += ' AND m.tipo = ?'; params.push(tipo); }
  if (canal) { sql += ' AND m.canal = ?'; params.push(canal); }
  if (from) { sql += " AND date(m.created_at, '-5 hours') >= date(?)"; params.push(from); }
  if (to) { sql += " AND date(m.created_at, '-5 hours') <= date(?)"; params.push(to); }
  if (q) {
    sql += ' AND (p.nombre LIKE ? OR p.codigo LIKE ?)';
    params.push(`%${q}%`, `%${q}%`);
  }
  sql += ' GROUP BY m.product_id, m.created_by ORDER BY p.nombre ASC, ABS(cantidad_total) DESC';
  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

// POST /api/movements  { product_id, cantidad, motivo, codigo_lote?, fecha_vencimiento?, lote_id? }  -- ajuste manual (+ ingreso / - salida)
// Si es un ingreso (cantidad > 0) y viene codigo_lote, se crea el lote junto con el
// movimiento en la misma transacción (mismo patrón que POST /api/lotes). Si es una
// salida (cantidad < 0) y viene lote_id, se descuenta ese lote/serie existente en
// vez de solo el stock agregado -- para saber exactamente qué lote salió.
router.post('/', requireAccion('inventario', 'ajustes'), (req, res) => {
  const { product_id, cantidad, motivo, codigo_lote, fecha_vencimiento, canal, proveedor_ruc, proveedor_nombre, lote_id } = req.body || {};
  if (!product_id || !cantidad) {
    return res.status(400).json({ error: 'product_id y cantidad son requeridos.' });
  }
  const canalFinal = (canal || '').toString().trim() || 'Compras';
  const proveedorRuc = (proveedor_ruc || '').toString().trim();
  if (proveedorRuc && !/^\d{11}$/.test(proveedorRuc)) {
    return res.status(400).json({ error: 'El RUC del proveedor debe tener 11 dígitos.' });
  }
  const proveedorNombre = (proveedor_nombre || '').toString().trim() || null;
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(product_id);
  if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
  if (product.tipo === 'servicio' || product.stock === null) {
    return res.status(400).json({ error: 'No se puede ajustar stock de un servicio.' });
  }

  const cant = Number(cantidad);
  const codigoLote = cant > 0 ? (codigo_lote || '').toString().trim() : '';
  if (codigo_lote && cant <= 0) {
    return res.status(400).json({ error: 'El lote solo puede registrarse en un ingreso (cantidad positiva).' });
  }

  // A pedido: un movimiento (ingreso O salida) de quien NO tiene el permiso
  // de supervisor 'aprobar_ingresos_stock' no se aplica de una vez — queda
  // como solicitud pendiente (ver tabla ingresos_pendientes) hasta que
  // Gerencia o un Supervisor la apruebe o la rechace (mismo patrón que
  // Traslados). Por eso acá NO se valida si hay stock suficiente para una
  // salida — quien registra la solicitud no debe enterarse de cuánto stock
  // hay (ver routes/products.js: ya no se le manda ese dato); esa
  // validación la hace recién quien aprueba, en aplicarMovimientoAprobado.
  const requiereAprobacion = !tieneAccionSupervisor(req.user, 'aprobar_ingresos_stock');

  let loteSalida = null;
  if (cant < 0 && lote_id) {
    loteSalida = db.prepare('SELECT * FROM lotes WHERE id = ? AND product_id = ? AND activo = 1').get(lote_id, product_id);
    if (!loteSalida) return res.status(404).json({ error: 'El lote seleccionado no existe o no pertenece a este producto.' });
    if (!requiereAprobacion && loteSalida.cantidad_actual < Math.abs(cant)) {
      return res.status(409).json({ error: `Stock insuficiente en el lote ${loteSalida.codigo_lote} (disponible: ${loteSalida.cantidad_actual}).` });
    }
  }
  if (!requiereAprobacion && cant < 0 && !loteSalida && Math.abs(cant) > getStockSucursal(product_id, req.sucursalId)) {
    return res.status(409).json({ error: `Stock insuficiente en esta sede (disponible: ${getStockSucursal(product_id, req.sucursalId)}).` });
  }

  if (requiereAprobacion) {
    const info = db.prepare(
      `INSERT INTO ingresos_pendientes (product_id, cantidad, motivo, codigo_lote, fecha_vencimiento, canal, proveedor_ruc, proveedor_nombre, lote_id, sucursal_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      product_id, cant, motivo || null, codigoLote || null, (codigoLote ? (fecha_vencimiento || null) : null),
      canalFinal, proveedorRuc || null, proveedorNombre, loteSalida ? loteSalida.id : null, req.sucursalId, req.user?.id || null
    );
    const solicitud = db.prepare('SELECT * FROM ingresos_pendientes WHERE id = ?').get(info.lastInsertRowid);
    return res.status(201).json({ ok: true, pendiente: true, solicitud });
  }

  const insertAll = db.transaction(() => {
    db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(cant, product_id);
    const updated = db.prepare('SELECT stock FROM products WHERE id = ?').get(product_id);
    ajustarStockSucursal(product_id, req.sucursalId, cant);

    if (codigoLote) {
      const loteInfo = db.prepare(
        `INSERT INTO lotes (product_id, codigo_lote, tipo, fecha_vencimiento, cantidad_inicial, cantidad_actual, created_by)
         VALUES (?, ?, 'lote', ?, ?, ?, ?)`
      ).run(product_id, codigoLote, fecha_vencimiento || null, cant, cant, req.user?.id || null);
      db.prepare(
        `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, ?, 'ingreso_lote', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(product_id, loteInfo.lastInsertRowid, cant, updated.stock, motivo || null, codigoLote, canalFinal, proveedorRuc || null, proveedorNombre, req.user?.id || null, req.sucursalId);
    } else if (loteSalida) {
      db.prepare('UPDATE lotes SET cantidad_actual = cantidad_actual - ? WHERE id = ?').run(Math.abs(cant), loteSalida.id);
      db.prepare(
        `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, ?, 'salida_lote', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(product_id, loteSalida.id, cant, updated.stock, motivo || null, loteSalida.codigo_lote, canalFinal, proveedorRuc || null, proveedorNombre, req.user?.id || null, req.sucursalId);
    } else {
      db.prepare(
        `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, 'ajuste', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(product_id, cant, updated.stock, motivo || null, canalFinal, proveedorRuc || null, proveedorNombre, req.user?.id || null, req.sucursalId);
    }
    return updated.stock;
  });

  const stockFinal = insertAll();
  res.status(201).json({ ok: true, stock: stockFinal });
});

// Aplica de verdad una solicitud de movimiento pendiente ya aprobada — mismo
// efecto que las ramas correspondientes de POST / de arriba (codigo_lote ->
// ingreso_lote, lote_id -> salida_lote, si no -> ajuste normal), pero recién
// en este momento: nada de esto corrió cuando se creó la solicitud. Para una
// salida, acá SÍ se valida que siga habiendo stock suficiente (pudo cambiar
// entre que se pidió y se aprobó) — quien aprueba puede ver ese mensaje sin
// problema, a diferencia de quien la pidió (lanza un error, que el endpoint
// de abajo convierte en 409 sin tocar nada). created_by del movimiento
// resultante es quien aprueba (quien de verdad ejecuta el movimiento ahora),
// no quien lo pidió — igual criterio que Traslados al completarse.
function aplicarMovimientoAprobado(solicitud, aprobadoPorUserId) {
  return db.transaction(() => {
    let loteSalida = null;
    if (solicitud.cantidad < 0) {
      if (solicitud.lote_id) {
        loteSalida = db.prepare('SELECT * FROM lotes WHERE id = ?').get(solicitud.lote_id);
        if (!loteSalida || loteSalida.cantidad_actual < Math.abs(solicitud.cantidad)) {
          throw new Error(
            loteSalida
              ? `Stock insuficiente en el lote ${loteSalida.codigo_lote} (disponible: ${loteSalida.cantidad_actual}).`
              : 'El lote de esa solicitud ya no existe.'
          );
        }
      } else if (Math.abs(solicitud.cantidad) > getStockSucursal(solicitud.product_id, solicitud.sucursal_id)) {
        throw new Error(`Stock insuficiente en esta sede (disponible: ${getStockSucursal(solicitud.product_id, solicitud.sucursal_id)}).`);
      }
    }

    db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(solicitud.cantidad, solicitud.product_id);
    const updated = db.prepare('SELECT stock FROM products WHERE id = ?').get(solicitud.product_id);
    ajustarStockSucursal(solicitud.product_id, solicitud.sucursal_id, solicitud.cantidad);

    if (solicitud.codigo_lote) {
      const loteInfo = db.prepare(
        `INSERT INTO lotes (product_id, codigo_lote, tipo, fecha_vencimiento, cantidad_inicial, cantidad_actual, created_by)
         VALUES (?, ?, 'lote', ?, ?, ?, ?)`
      ).run(solicitud.product_id, solicitud.codigo_lote, solicitud.fecha_vencimiento, solicitud.cantidad, solicitud.cantidad, aprobadoPorUserId);
      db.prepare(
        `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, ?, 'ingreso_lote', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(solicitud.product_id, loteInfo.lastInsertRowid, solicitud.cantidad, updated.stock, solicitud.motivo, solicitud.codigo_lote, solicitud.canal, solicitud.proveedor_ruc, solicitud.proveedor_nombre, aprobadoPorUserId, solicitud.sucursal_id);
    } else if (loteSalida) {
      db.prepare('UPDATE lotes SET cantidad_actual = cantidad_actual - ? WHERE id = ?').run(Math.abs(solicitud.cantidad), loteSalida.id);
      db.prepare(
        `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, ?, 'salida_lote', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(solicitud.product_id, loteSalida.id, solicitud.cantidad, updated.stock, solicitud.motivo, loteSalida.codigo_lote, solicitud.canal, solicitud.proveedor_ruc, solicitud.proveedor_nombre, aprobadoPorUserId, solicitud.sucursal_id);
    } else {
      db.prepare(
        `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
         VALUES (?, 'ajuste', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(solicitud.product_id, solicitud.cantidad, updated.stock, solicitud.motivo, solicitud.canal, solicitud.proveedor_ruc, solicitud.proveedor_nombre, aprobadoPorUserId, solicitud.sucursal_id);
    }
    return updated.stock;
  })();
}

// GET /api/movements/ingresos-pendientes?estado=&from=&to=&q= -> solicitudes
// de movimiento (ingreso O salida) de stock de ESTA sede (quien las aprueba
// actúa por sede, igual que el resto de Inventario). Abierto a cualquiera
// con acceso a Inventario (no solo a quien aprueba) para que un Vendedor
// pueda ver el estado de lo que él mismo pidió — aprobar/rechazar sí está
// restringido, ver abajo.
router.get('/ingresos-pendientes', (req, res) => {
  const { estado, from, to, q } = req.query;
  let sql = `
    SELECT ip.*, p.nombre AS producto_nombre, p.codigo AS producto_codigo, p.unidad AS producto_unidad,
           u.full_name AS solicitante_nombre, ua.full_name AS aprobador_nombre,
           l.codigo_lote AS lote_salida_codigo
    FROM ingresos_pendientes ip
    JOIN products p ON p.id = ip.product_id
    LEFT JOIN users u ON u.id = ip.created_by
    LEFT JOIN users ua ON ua.id = ip.aprobado_por
    LEFT JOIN lotes l ON l.id = ip.lote_id
    WHERE ip.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (estado) { sql += ' AND ip.estado = ?'; params.push(estado); }
  // created_at está en UTC; se resta 5h para comparar contra el "hoy" de
  // Perú, mismo criterio que el resto de filtros de fecha de este archivo.
  if (from) { sql += " AND date(ip.created_at, '-5 hours') >= date(?)"; params.push(from); }
  if (to) { sql += " AND date(ip.created_at, '-5 hours') <= date(?)"; params.push(to); }
  if (q) {
    sql += ' AND (p.nombre LIKE ? OR p.codigo LIKE ?)';
    params.push(`%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY ip.id DESC';
  res.json(db.prepare(sql).all(...params));
});

// POST /api/movements/ingresos-pendientes/:id/aprobar — Gerencia o
// Supervisor únicamente. Recién acá se mueve el stock de verdad.
router.post('/ingresos-pendientes/:id/aprobar', requireAprobadorIngresos, (req, res) => {
  const solicitud = db.prepare('SELECT * FROM ingresos_pendientes WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada.' });
  if (solicitud.estado !== 'pendiente') {
    return res.status(400).json({ error: 'Esta solicitud ya fue aprobada o rechazada.' });
  }
  try {
    aplicarMovimientoAprobado(solicitud, req.user.id);
  } catch (err) {
    return res.status(409).json({ error: err.message });
  }
  db.prepare(
    "UPDATE ingresos_pendientes SET estado = 'aprobado', aprobado_por = ?, aprobado_at = datetime('now') WHERE id = ?"
  ).run(req.user.id, req.params.id);
  res.json(db.prepare('SELECT * FROM ingresos_pendientes WHERE id = ?').get(req.params.id));
});

// POST /api/movements/ingresos-pendientes/:id/rechazar { motivo? } —
// Gerencia o Supervisor únicamente. No mueve stock (nunca llegó a moverse).
router.post('/ingresos-pendientes/:id/rechazar', requireAprobadorIngresos, (req, res) => {
  const solicitud = db.prepare('SELECT * FROM ingresos_pendientes WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada.' });
  if (solicitud.estado !== 'pendiente') {
    return res.status(400).json({ error: 'Esta solicitud ya fue aprobada o rechazada.' });
  }
  const { motivo } = req.body || {};
  db.prepare(
    "UPDATE ingresos_pendientes SET estado = 'rechazado', aprobado_por = ?, aprobado_at = datetime('now'), motivo_rechazo = ? WHERE id = ?"
  ).run(req.user.id, (motivo || '').toString().trim() || null, req.params.id);
  res.json(db.prepare('SELECT * FROM ingresos_pendientes WHERE id = ?').get(req.params.id));
});

// POST /api/movements/conteo  { product_id, cantidad_contada, motivo }  -- Inventario Físico
router.post('/conteo', requireAccion('inventario', 'conteo'), (req, res) => {
  const { product_id, cantidad_contada, motivo } = req.body || {};
  if (!product_id || cantidad_contada === undefined || cantidad_contada === null || cantidad_contada === '') {
    return res.status(400).json({ error: 'product_id y cantidad_contada son requeridos.' });
  }
  const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(product_id);
  if (!prod) return res.status(404).json({ error: 'Producto no encontrado.' });
  if (prod.tipo !== 'producto' || prod.stock === null) {
    return res.status(400).json({ error: 'Solo los productos (no servicios) tienen inventario físico.' });
  }

  const contado = Number(cantidad_contada);
  const actual = getStockSucursal(product_id, req.sucursalId);
  const diferencia = round2(contado - actual);

  if (diferencia !== 0) {
    db.transaction(() => {
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(diferencia, product_id);
      const nuevoAgregado = db.prepare('SELECT stock FROM products WHERE id = ?').get(product_id).stock;
      setStockSucursal(product_id, req.sucursalId, contado);
      db.prepare(
        `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, referencia, created_by, sucursal_id)
         VALUES (?, 'ajuste', ?, ?, ?, 'INV-FISICO', ?, ?)`
      ).run(product_id, diferencia, nuevoAgregado, motivo ? `Inventario físico: ${motivo}` : 'Inventario físico', req.user?.id || null, req.sucursalId);
    })();
  }

  res.json({ diferencia, stock_anterior: actual, stock_nuevo: contado });
});

// POST /api/movements/importar  { rows: [{ codigo, stock_real }] }  -- Importar Stock Real
router.post('/importar', requireAccion('inventario', 'importacion'), (req, res) => {
  const { rows } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows es requerido y debe tener al menos una fila.' });
  }
  const aplicados = [];
  const errores = [];

  db.transaction(() => {
    for (const r of rows) {
      const codigo = (r.codigo || '').toString().trim();
      const stockReal = Number(r.stock_real);
      if (!codigo || Number.isNaN(stockReal)) {
        errores.push({ codigo: codigo || '(vacío)', error: 'Fila inválida (código o stock_real faltante/no numérico).' });
        continue;
      }
      const prod = db.prepare('SELECT * FROM products WHERE codigo = ?').get(codigo);
      if (!prod) {
        errores.push({ codigo, error: 'Producto no encontrado.' });
        continue;
      }
      if (prod.tipo !== 'producto' || prod.stock === null) {
        errores.push({ codigo, error: 'No es un producto con stock (es un servicio).' });
        continue;
      }
      const actual = getStockSucursal(prod.id, req.sucursalId);
      const diferencia = round2(stockReal - actual);
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(diferencia, prod.id);
      const nuevoAgregado = db.prepare('SELECT stock FROM products WHERE id = ?').get(prod.id).stock;
      setStockSucursal(prod.id, req.sucursalId, stockReal);
      if (diferencia !== 0) {
        db.prepare(
          `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, referencia, created_by, sucursal_id)
           VALUES (?, 'ajuste', ?, ?, 'Importación de stock real', 'IMPORT-STOCK', ?, ?)`
        ).run(prod.id, diferencia, nuevoAgregado, req.user?.id || null, req.sucursalId);
      }
      aplicados.push({ codigo, producto: prod.nombre, stock_anterior: actual, stock_nuevo: stockReal, diferencia });
    }
  })();

  res.json({ aplicados, errores });
});

// POST /api/movements/importar-lotes
// { rows: [{ codigo, cantidad, codigo_lote?, fecha_vencimiento?, motivo? }], afectar_stock? }
// -- Carga masiva de stock (ingresos), cada fila reutiliza el mismo flujo que
// POST /api/movements: si trae codigo_lote crea el lote, si no es un ajuste simple.
//
// afectar_stock (default true): en false NO se suma nada al stock del
// producto ni de la sede — solo se registra el lote (cantidad + fecha de
// vencimiento), para el caso de una migración donde el stock ya fue cargado
// por otra vía (p.ej. carga masiva de productos) y esto solo debe agregar el
// detalle de vencimiento por lote sin duplicar cantidades.
//
// Todo o nada (ver utils/cargaMasiva.js): si CUALQUIER fila tiene un error,
// no se guarda NADA.
router.post('/importar-lotes', requireAccion('inventario', 'ajustes'), async (req, res) => {
  const { rows, afectar_stock: afectarStock = true, proveedor_ruc, proveedor_nombre } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows es requerido y debe tener al menos una fila.' });
  }
  const proveedorRucInput = (proveedor_ruc || '').toString().trim();
  if (proveedorRucInput && !/^\d{11}$/.test(proveedorRucInput)) {
    return res.status(400).json({ error: 'El RUC del proveedor debe tener 11 dígitos.' });
  }
  const proveedorNombreInput = (proveedor_nombre || '').toString().trim() || null;
  // El RUC pudo haber llegado editado a mano (ver CargarGuiaFoto.jsx) después
  // de la detección automática al analizar la guía -- se vuelve a identificar
  // (y registrar en Proveedores si hace falta) acá mismo, con el valor final
  // que confirmó el usuario, antes de entrar a la transacción (identificarOC
  // rearProveedor es async, y db.transaction de better-sqlite3 no lo es).
  const proveedor = proveedorRucInput ? await identificarOCrearProveedor(proveedorRucInput, proveedorNombreInput) : null;
  const proveedorRuc = proveedor ? proveedorRucInput : null;
  const proveedorNombre = proveedor?.nombre || proveedorNombreInput;

  const resultado = ejecutarTodoONada(() => {
    const aplicados = [];
    const errores = [];

    for (const r of rows) {
      const codigo = (r.codigo || '').toString().trim();
      const cant = Number(r.cantidad);
      const codigoLote = (r.codigo_lote || '').toString().trim();
      const fechaVencimiento = (r.fecha_vencimiento || '').toString().trim();
      const motivo = (r.motivo || '').toString().trim();
      const canalFila = (r.canal || '').toString().trim() || 'Compras';

      if (!codigo || !Number.isFinite(cant) || cant <= 0) {
        errores.push({ codigo: codigo || '(vacío)', error: 'Fila inválida (código o cantidad faltante/no es un ingreso positivo).' });
        continue;
      }
      if (!afectarStock && !codigoLote) {
        errores.push({ codigo, error: 'Sin código de lote y sin afectar stock no hay nada que registrar en esta fila.' });
        continue;
      }
      const prod = db.prepare('SELECT * FROM products WHERE codigo = ?').get(codigo);
      if (!prod) {
        errores.push({ codigo, error: 'Producto no encontrado.' });
        continue;
      }
      if (prod.tipo !== 'producto' || prod.stock === null) {
        errores.push({ codigo, error: 'No es un producto con stock (es un servicio).' });
        continue;
      }
      // Si esta fila venía de una guía por foto sin match automático y el
      // usuario la vinculó a mano a este producto, recordamos esa relación
      // para la próxima guía que traiga el mismo texto (ver
      // utils/productoAlias.js).
      if (r.descripcion_detectada) guardarAlias(prod.id, r.descripcion_detectada);

      let nuevoStock = prod.stock;
      if (afectarStock) {
        db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(cant, prod.id);
        nuevoStock = db.prepare('SELECT stock FROM products WHERE id = ?').get(prod.id).stock;
        ajustarStockSucursal(prod.id, req.sucursalId, cant);
      }

      if (codigoLote) {
        const loteInfo = db.prepare(
          `INSERT INTO lotes (product_id, codigo_lote, tipo, fecha_vencimiento, cantidad_inicial, cantidad_actual, created_by)
           VALUES (?, ?, 'lote', ?, ?, ?, ?)`
        ).run(prod.id, codigoLote, fechaVencimiento || null, cant, cant, req.user?.id || null);
        if (afectarStock) {
          db.prepare(
            `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
             VALUES (?, ?, 'ingreso_lote', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(prod.id, loteInfo.lastInsertRowid, cant, nuevoStock, motivo || null, codigoLote, canalFila, proveedorRuc || null, proveedorNombre, req.user?.id || null, req.sucursalId);
        }
      } else {
        db.prepare(
          `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, referencia, canal, proveedor_ruc, proveedor_nombre, created_by, sucursal_id)
           VALUES (?, 'ajuste', ?, ?, ?, 'IMPORT-LOTES', ?, ?, ?, ?, ?)`
        ).run(prod.id, cant, nuevoStock, motivo || null, canalFila, proveedorRuc || null, proveedorNombre, req.user?.id || null, req.sucursalId);
      }

      aplicados.push({ codigo, producto: prod.nombre, cantidad: cant, codigo_lote: codigoLote || null, stock_nuevo: nuevoStock });
    }

    return { aplicados, errores };
  });

  res.json(resultado);
});

function esDataUrlImagen(s) {
  return typeof s === 'string' && s.startsWith('data:image/');
}

// POST /api/movements/analizar-etiqueta { foto_data_url } -> intenta leer el
// N.º de lote y la fecha de vencimiento desde la foto de la etiqueta de un
// producto (pantalla "Cargar Stock por Fotos"). Cualquiera de los dos puede
// salir null si el OCR no encontró nada — es solo una sugerencia, el usuario
// siempre revisa y puede corregir antes de agregar la fila.
router.post('/analizar-etiqueta', requireAccion('inventario', 'ajustes'), async (req, res) => {
  const { foto_data_url } = req.body || {};
  if (!esDataUrlImagen(foto_data_url)) {
    return res.status(400).json({ error: 'foto_data_url debe ser una imagen válida.' });
  }
  try {
    const resultado = await analizarEtiqueta(foto_data_url);
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo analizar la foto. Completa el lote y vencimiento manualmente.' });
  }
});

// Quita tildes/mayúsculas y deja solo letras/números para poder comparar el
// texto leído por OCR contra el catálogo sin que un acento o un símbolo
// distinto arruine la comparación.
function normalizarTexto(s) {
  return (s || '')
    .toString()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Sugiere el producto del catálogo cuyo nombre comparte más palabras (de 3+
// letras) con la descripción leída en la guía. Es solo una sugerencia — el
// usuario siempre puede cambiarla o dejarla en blanco antes de confirmar.
function mejorProductoParaDescripcion(descripcion, productos) {
  const palabras = normalizarTexto(descripcion).split(' ').filter((w) => w.length >= 3);
  if (palabras.length === 0) return null;
  let mejor = null;
  let mejorScore = 0;
  for (const p of productos) {
    const nombreNorm = normalizarTexto(p.nombre);
    const score = palabras.reduce((acc, palabra) => acc + (nombreNorm.includes(palabra) ? 1 : 0), 0);
    if (score > mejorScore) { mejorScore = score; mejor = p; }
  }
  return mejor;
}

// Antes de adivinar por similitud de palabras, revisa si ya alguien vinculó
// manualmente este mismo texto (de una guía anterior) a un producto — esa
// relación confirmada por una persona es más confiable que cualquier heurística.
function matchPorDescripcion(descripcion, productos) {
  const aliasId = buscarProductoPorAlias(descripcion);
  if (aliasId) {
    const porAlias = productos.find((p) => p.id === aliasId);
    if (porAlias) return porAlias;
  }
  return mejorProductoParaDescripcion(descripcion, productos);
}

// Encabezado de una guía de remisión SUNAT: el RUC del remitente casi
// siempre aparece con la etiqueta "RUC" delante (mismo patrón que ya usa
// utils/guiaParser.js para el PDF) — se usa el primero que aparece en el
// texto leído por OCR, que en la práctica es el del remitente (el
// destinatario suele aparecer más abajo, después de los datos del traslado).
const RUC_EN_TEXTO = /RUC\s*(?:N[°ºo.]?)?\s*:?\s*(\d{11})/i;

// Identifica el proveedor de una guía a partir de su RUC: primero busca si
// ya está registrado en Proveedores; si no, consulta SUNAT (mismo proveedor
// externo que ya usa Clientes/Registrar Movimiento) y, si consigue un
// nombre (de SUNAT o el que ya traía la propia guía), lo da de alta ahí
// mismo — así la carga por guía deja el proveedor identificado y registrado
// sin que el usuario tenga que ir a crearlo a mano. Nunca falla la petición
// por esto: si no hay RUC o no se pudo conseguir ningún nombre, devuelve
// null y el resto del análisis sigue igual.
async function identificarOCrearProveedor(ruc, razonSocialSugerida) {
  if (!ruc || !/^\d{11}$/.test(ruc)) return null;
  const existente = db.prepare('SELECT id, nombre FROM suppliers WHERE ruc = ?').get(ruc);
  if (existente) return { id: existente.id, nombre: existente.nombre, creado: false };

  const info = await consultarRuc(ruc);
  const nombre = (info.verificado && info.existe ? info.razonSocial : null) || razonSocialSugerida || null;
  if (!nombre) return { id: null, nombre: null, creado: false };

  const insert = db.prepare('INSERT INTO suppliers (ruc, nombre) VALUES (?, ?)').run(ruc, nombre);
  return { id: insert.lastInsertRowid, nombre, creado: true };
}

// POST /api/movements/analizar-guia { foto_data_url } -> lee una foto de la
// guía de remisión COMPLETA del proveedor e intenta separar sus líneas de
// producto (cantidad + descripción), sugiriendo a qué producto del catálogo
// corresponde cada una. A diferencia de "analizar-etiqueta" (una sola foto
// por producto), acá se sube una sola foto de todo el documento — la lectura
// de una tabla escaneada es mucho menos confiable, así que el frontend
// siempre muestra las filas para revisión antes de cargarlas al inventario.
router.post('/analizar-guia', requireAccion('inventario', 'ajustes'), async (req, res) => {
  const { foto_data_url } = req.body || {};
  if (!esDataUrlImagen(foto_data_url)) {
    return res.status(400).json({ error: 'foto_data_url debe ser una imagen válida.' });
  }
  try {
    const resultado = await analizarGuia(foto_data_url);
    const productos = db.prepare("SELECT id, codigo, nombre FROM products WHERE tipo = 'producto'").all();
    const filas = resultado.filas_detectadas.map((f) => {
      const match = matchPorDescripcion(f.descripcion, productos);
      return {
        descripcion_detectada: f.descripcion,
        cantidad_detectada: f.cantidad,
        product_id: match ? match.id : null,
        producto_codigo: match ? match.codigo : null,
        producto_nombre: match ? match.nombre : null,
      };
    });
    // El RUC leído por OCR es best-effort (puede no aparecer, o el OCR puede
    // leerlo mal) — si no se consigue uno válido, simplemente no hay
    // proveedor identificado y el resto de la guía se carga igual.
    const rucMatch = resultado.texto.match(RUC_EN_TEXTO);
    const proveedor = rucMatch ? await identificarOCrearProveedor(rucMatch[1], null) : null;
    // Se devuelve también el texto crudo del OCR: si no detectó ninguna fila
    // (o las detectó mal), el frontend lo muestra para poder ver qué leyó
    // realmente el sistema en esa foto y agregar las filas a mano.
    res.json({
      filas,
      texto: resultado.texto,
      ruc: rucMatch ? rucMatch[1] : null,
      razon_social: proveedor?.nombre || null,
      proveedor_id: proveedor?.id || null,
      proveedor_creado: proveedor?.creado || false,
    });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo analizar la foto de la guía.' });
  }
});

// POST /api/movements/analizar-guia-archivo (multipart, campo "file") -> lee
// el XML (SUNAT/UBL) o PDF con texto embebido de la guía, SIN usar OCR: es la
// misma lectura estructurada que ya usa "Registrar Compra", reutilizada acá
// para poder cargar el inventario directo cuando se tiene el archivo real de
// la guía (no una foto/captura de pantalla) — mucho más confiable que leer
// una tabla chica desde una imagen.
router.post('/analizar-guia-archivo', requireAccion('inventario', 'ajustes'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Sube un archivo de guía (XML o PDF).' });
  const nombreArchivo = (req.file.originalname || '').toLowerCase();
  const esXml = nombreArchivo.endsWith('.xml') || req.file.mimetype === 'text/xml' || req.file.mimetype === 'application/xml';
  const esPdf = nombreArchivo.endsWith('.pdf') || req.file.mimetype === 'application/pdf';

  let resultado;
  try {
    if (esXml) {
      resultado = await parseGuiaXml(req.file.buffer);
    } else if (esPdf) {
      resultado = await parseGuiaPdf(req.file.buffer);
    } else {
      return res.status(400).json({
        error: 'Formato no soportado. Sube el XML de la guía o un PDF con texto (no una foto/escaneo).',
      });
    }
  } catch (err) {
    console.error('Error leyendo el archivo de guía:', err);
    return res.status(422).json({ error: 'No se pudo leer este archivo — verifica que sea un XML o PDF de guía válido.' });
  }
  if (resultado.error) return res.status(422).json({ error: resultado.error });

  const productos = db.prepare("SELECT id, codigo, nombre, codigo_barras FROM products WHERE tipo = 'producto'").all();
  const filas = (resultado.items || []).map((it) => {
    let match = null;
    if (it.codigo) {
      match = productos.find((p) => p.codigo === it.codigo || p.codigo_barras === it.codigo);
    }
    if (!match) match = matchPorDescripcion(it.descripcion, productos);
    return {
      descripcion_detectada: it.descripcion,
      cantidad_detectada: it.cantidad,
      unidad_detectada: it.unidad || null,
      product_id: match ? match.id : null,
      producto_codigo: match ? match.codigo : null,
      producto_nombre: match ? match.nombre : null,
    };
  });

  // La guía trae el RUC/razón social del REMITENTE — se identifica el
  // proveedor (o se da de alta, ver identificarOCrearProveedor) para poder
  // asignárselo automáticamente a los productos nuevos que se creen desde
  // esta guía (igual que ya hace "Registrar Compra" con parse-guia) y a los
  // movimientos que se carguen al confirmar.
  const proveedor = await identificarOCrearProveedor(resultado.ruc, resultado.razon_social);

  res.json({
    filas,
    fuente: resultado.fuente,
    advertencia: resultado.advertencia || null,
    ruc: resultado.ruc || null,
    razon_social: proveedor?.nombre || resultado.razon_social || null,
    proveedor_id: proveedor?.id || null,
    proveedor_creado: proveedor?.creado || false,
    guia: resultado.guia_serie && resultado.guia_numero ? `${resultado.guia_serie}-${resultado.guia_numero}` : null,
  });
});

module.exports = router;
