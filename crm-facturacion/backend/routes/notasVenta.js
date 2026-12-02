const express = require('express');
const db = require('../db');
const { requireAuth, requireGerencia, resolveSucursal } = require('../middleware/auth');
const { requirePermiso, requireAccion, tieneAccion, requireAccionSupervisor } = require('../utils/permisos');
const { requireTurnoCajaAbierto } = require('../utils/cajaTurno');
const { siguienteNumero } = require('../utils/series');
const { resolverDescuentoPct } = require('../utils/descuentos');
const { resolverDescuentoItemPct } = require('../utils/promociones');
const { usuarioAtribuible } = require('../utils/atribucion');
const { validarLimiteAbonado, staffDeCliente } = require('../utils/limitesAbonado');
const { consumirStock, incrementarStock, StockInsuficienteError } = require('../utils/stock');
const { buildNotaVentaPdf } = require('../utils/pdf');
const { hoyPeru } = require('../utils/fechas');

const router = express.Router();
router.use(requireAuth);
router.use(resolveSucursal);

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

const CLIENTE_GENERICO_DOCUMENTO = '10000000'; // "CLIENTES VARIOS", sembrado en db.js

// El único valor "especial" que no es un método de pago real (venta a
// crédito). Todo lo demás sale del catálogo dinámico de metodos_pago.
function esMetodoPagoValido(codigo) {
  if (!codigo) return false;
  return !!db.prepare('SELECT 1 FROM metodos_pago WHERE codigo = ? AND activo = 1').get(codigo);
}

// Ver el mismo helper en routes/invoices.js.
function fechaCobroValida(fecha) {
  const hoy = hoyPeru();
  if (!fecha) return hoy;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || fecha > hoy) return null;
  return fecha;
}

// Cuentas por cobrar es visible tanto desde Ventas como desde Caja y Bancos,
// así que estos tres endpoints se registran ANTES del candado general
// `requirePermiso('ventas')` de más abajo — mismo patrón que invoices.js. El
// toggle que Gerencia edita en Configuración → Roles vive en Caja y Bancos →
// Cuentas por cobrar; el de Ventas se acepta como respaldo por
// compatibilidad, para no quitarle el acceso a un rol que ya lo tuviera
// configurado ahí desde antes de que este toggle existiera en Caja.
function requireVerCuentasPorCobrar(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
  if (tieneAccion(req.user, 'caja', 'cuentas_por_cobrar') || tieneAccion(req.user, 'ventas', 'cuentas_por_cobrar')) return next();
  return res.status(403).json({ error: 'No tienes permiso para ver cuentas por cobrar.' });
}
function requireRegistrarCobro(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
  if (tieneAccion(req.user, 'caja', 'registrar_cobro') || tieneAccion(req.user, 'ventas', 'registrar_cobro')) return next();
  return res.status(403).json({ error: 'No tienes permiso para registrar cobros.' });
}

// GET /api/notas-venta/deudas -> notas de venta "abonado" con saldo pendiente
// Mismo criterio que /invoices/deudas: cualquiera con permiso para ver
// cuentas por cobrar ve por defecto todas las sedes juntas (un cliente
// puede deber en varias), con filtro opcional (sucursal_id) para acotar a
// una sede puntual si hace falta.
router.get('/deudas', requireVerCuentasPorCobrar, (req, res) => {
  const sucursalFiltro = req.query.sucursal_id ? Number(req.query.sucursal_id) : null;
  const rows = db.prepare(`
    SELECT nv.id, nv.serie, nv.numero, nv.fecha_emision, nv.moneda, nv.total, nv.monto_pagado,
           (nv.total - nv.monto_pagado) AS saldo,
           c.id AS client_id, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
           c.tipo_documento AS cliente_tipo_documento, c.telefono AS cliente_telefono,
           u.full_name AS vendedor_nombre, s.nombre AS sede_nombre
    FROM notas_venta nv JOIN clients c ON c.id = nv.client_id
    LEFT JOIN users u ON u.id = nv.created_by
    JOIN sucursales s ON s.id = nv.sucursal_id
    WHERE (? IS NULL OR nv.sucursal_id = ?) AND nv.forma_pago = 'abonado' AND nv.estado = 'emitido'
      AND (nv.total - nv.monto_pagado) > 0.005
    ORDER BY nv.fecha_emision ASC, nv.id ASC
  `).all(sucursalFiltro, sucursalFiltro);
  res.json(rows.map((r) => ({ ...r, saldo: round2(r.saldo) })));
});

// GET /api/notas-venta/:id/cobros -> historial de abonos de una nota de venta
// "abonado" — cualquiera con permiso para ver cuentas por cobrar puede
// consultar una de cualquier sede, no solo la propia (ver /deudas).
router.get('/:id/cobros', requireVerCuentasPorCobrar, (req, res) => {
  const nv = db.prepare('SELECT id FROM notas_venta WHERE id = ?').get(req.params.id);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  const rows = db.prepare(
    `SELECT nvc.*, u.full_name AS usuario_nombre FROM nota_venta_cobros nvc
     LEFT JOIN users u ON u.id = nvc.created_by
     WHERE nvc.nota_venta_id = ? ORDER BY nvc.id DESC`
  ).all(req.params.id);
  res.json(rows);
});

// POST /api/notas-venta/:id/cobros { monto, medio, observacion, fecha } ->
// registra un cobro contra el saldo pendiente. `fecha` es opcional (por
// defecto hoy) — ver fechaCobroValida. Cualquiera con permiso para
// registrar cobros puede cobrar una de cualquier sede, no solo la propia
// (ver comentario de /deudas más arriba).
router.post('/:id/cobros', requireRegistrarCobro, (req, res) => {
  const nv = db.prepare('SELECT * FROM notas_venta WHERE id = ?').get(req.params.id);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  if (nv.forma_pago !== 'abonado') {
    return res.status(400).json({ error: 'Esta nota de venta no es a crédito (abonado).' });
  }
  if (nv.estado !== 'emitido') {
    return res.status(400).json({ error: 'La nota de venta está anulada.' });
  }
  const { monto, medio, observacion, fecha } = req.body || {};
  if (!esMetodoPagoValido(medio)) {
    return res.status(400).json({ error: 'Selecciona un método de pago válido.' });
  }
  const fechaCobro = fechaCobroValida(fecha);
  if (!fechaCobro) {
    return res.status(400).json({ error: 'La fecha del cobro no es válida (no puede ser una fecha futura).' });
  }
  const saldoActual = round2(nv.total - nv.monto_pagado);
  const montoNum = round2(Number(monto || 0));
  if (montoNum <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0.' });
  if (montoNum > saldoActual + 0.005) {
    return res.status(400).json({ error: `El monto no puede superar el saldo pendiente (S/ ${saldoActual.toFixed(2)}).` });
  }
  const client = db.prepare('SELECT nombre FROM clients WHERE id = ?').get(nv.client_id);
  const referencia = `${nv.serie}-${String(nv.numero).padStart(6, '0')}`;

  const registrar = db.transaction(() => {
    db.prepare('UPDATE notas_venta SET monto_pagado = monto_pagado + ? WHERE id = ?').run(montoNum, nv.id);
    db.prepare(
      `INSERT INTO nota_venta_cobros (nota_venta_id, monto, medio, observacion, fecha, created_by) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(nv.id, montoNum, medio, observacion || null, fechaCobro, req.user?.id || null);
    // sucursal_id: la sede DUEÑA de la deuda (nv.sucursal_id), no la sede
    // activa de quien registra el cobro — ver el mismo comentario en
    // routes/invoices.js.
    db.prepare(
      `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id, nota_venta_id)
       VALUES (?, 'ingreso', ?, 'cuentas_cobrar', ?, ?, ?, ?, ?)`
    ).run(fechaCobro, medio, montoNum, `Cobro - ${referencia} - ${client?.nombre || ''}`, req.user?.id || null, nv.sucursal_id, nv.id);
  });
  registrar();

  const updated = db.prepare('SELECT * FROM notas_venta WHERE id = ?').get(nv.id);
  res.json({ ...updated, saldo: round2(updated.total - updated.monto_pagado) });
});

router.use(requirePermiso('ventas'));

router.get('/siguiente-numero', (req, res) => {
  res.json(siguienteNumero('nota_venta', req.sucursalId));
});

// GET /api/notas-venta?estado=&client_id=&from=&to=&q=&forma_pago=
// "subtotal" e "igv" se devuelven como alias de total/0 — la Nota de Venta
// no tiene desglose de IGV (no es un comprobante fiscal) — así el frontend
// puede mostrarla en la misma tabla que facturas/boletas sin casos especiales.
router.get('/', (req, res) => {
  const { estado, client_id, from, to, q, forma_pago } = req.query;
  let sql = `
    SELECT nv.*, nv.total AS subtotal, 0 AS igv,
           c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
           u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
    FROM notas_venta nv
    LEFT JOIN clients c ON c.id = nv.client_id
    LEFT JOIN users u ON u.id = nv.created_by
    LEFT JOIN users au ON au.id = nv.atribuido_a
    WHERE nv.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (estado) { sql += ' AND nv.estado = ?'; params.push(estado); }
  if (client_id) { sql += ' AND nv.client_id = ?'; params.push(client_id); }
  if (from) { sql += ' AND date(nv.fecha_emision) >= date(?)'; params.push(from); }
  if (to) { sql += ' AND date(nv.fecha_emision) <= date(?)'; params.push(to); }
  if (forma_pago) { sql += ' AND nv.forma_pago = ?'; params.push(forma_pago); }
  if (q) {
    sql += ' AND (c.nombre LIKE ? OR c.numero_documento LIKE ? OR CAST(nv.numero AS TEXT) LIKE ?)';
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY nv.fecha_emision DESC, nv.id DESC';
  res.json(db.prepare(sql).all(...params));
});

router.get('/:id', (req, res) => {
  const nv = db.prepare(
    `SELECT nv.*, nv.total AS subtotal, 0 AS igv,
            c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento, c.direccion AS cliente_direccion,
            c.tipo_documento AS cliente_tipo_documento,
            u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
     FROM notas_venta nv
     LEFT JOIN clients c ON c.id = nv.client_id
     LEFT JOIN users u ON u.id = nv.created_by
     LEFT JOIN users au ON au.id = nv.atribuido_a
     WHERE nv.id = ? AND nv.sucursal_id = ?`
  ).get(req.params.id, req.sucursalId);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  const items = db.prepare('SELECT * FROM nota_venta_items WHERE nota_venta_id = ?').all(req.params.id);
  res.json({ ...nv, items });
});

router.post('/', requireAccion('ventas', 'nota_venta'), requireTurnoCajaAbierto, (req, res) => {
  const {
    client_id, items, moneda, observaciones, fecha_emision,
    descuento_id, numero: numeroManual, forma_pago,
    monto_pagado: montoPagadoBody, medio_abono, atribuido_a_id,
  } = req.body || {};

  if (!client_id) return res.status(400).json({ error: 'client_id es requerido.' });
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado.' });
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Debe incluir al menos un item.' });
  }

  // atribuido_a_id: igual que en invoices.js — quien registra la nota de
  // venta puede elegir que cuente para otro Trainer, Supervisor, Vendedor
  // o Gerencia de su misma sede en el Ranking del Tablero de Ventas.
  let atribuidoA = null;
  // atribucion_tipo='referido' — mismo criterio que invoices.js POST /: se
  // eligió acá, al registrar la venta, a diferencia de una reasignación
  // posterior (ver PUT /:id/atribuido-a, que graba 'regalo').
  let atribucionTipo = null;
  if (atribuido_a_id) {
    const entrenador = usuarioAtribuible(atribuido_a_id, req.sucursalId);
    if (!entrenador) {
      return res.status(400).json({ error: 'La persona seleccionada no existe o no pertenece a esta sede.' });
    }
    atribuidoA = entrenador.id;
    atribucionTipo = 'referido';
  }
  for (const it of items) {
    const cantidad = Number(it.cantidad);
    const precio = Number(it.precio_unitario);
    if (!Number.isFinite(cantidad) || cantidad <= 0) return res.status(400).json({ error: 'Cantidad inválida en un item.' });
    if (!Number.isFinite(precio) || precio < 0) return res.status(400).json({ error: 'Precio unitario inválido en un item.' });
  }

  const esAbonado = forma_pago === 'abonado';
  if (forma_pago && forma_pago !== 'abonado' && !esMetodoPagoValido(forma_pago)) {
    return res.status(400).json({ error: 'forma_pago invalida. Debe ser un método de pago activo o "abonado".' });
  }
  if (esAbonado && !tieneAccion(req.user, 'ventas', 'abonado')) {
    return res.status(403).json({ error: 'No tienes permiso para registrar notas de venta a crédito (abonado).' });
  }
  if (esAbonado && client.numero_documento === CLIENTE_GENERICO_DOCUMENTO) {
    return res.status(400).json({ error: 'Para una nota de venta abonada selecciona un cliente real — no puede quedar a nombre de "Clientes Varios".' });
  }
  const medioAbono = esAbonado && Number(montoPagadoBody || 0) > 0 ? medio_abono : null;
  if (esAbonado && Number(montoPagadoBody || 0) > 0 && !esMetodoPagoValido(medioAbono)) {
    return res.status(400).json({ error: 'Selecciona un método de pago válido para el abono inicial.' });
  }

  // El % de descuento global nunca se acepta a mano — solo se resuelve a
  // partir de un descuento_id vigente (Configuración → Descuentos).
  let descuentoGlobalPct;
  try {
    descuentoGlobalPct = resolverDescuentoPct(descuento_id, req.sucursalId);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  // Sin IGV: el total de cada línea es el importe final tal cual, sin
  // separar impuesto — es exactamente lo que diferencia a este documento
  // de una Boleta/Factura reales. El % de descuento de una línea nunca se
  // acepta a mano (mismo criterio que invoices.js): solo puede venir de una
  // Oferta/Combo vigente en Promociones, recalculado en el servidor a
  // partir de promocion_id, ignorando lo que mande el cliente.
  let totalBruto = 0;
  let preparedItems;
  try {
    preparedItems = items.map((it) => {
      const cantidad = Number(it.cantidad);
      const precio_unitario = Number(it.precio_unitario);
      const descuentoPct = resolverDescuentoItemPct(it.promocion_id, req.sucursalId, it.product_id);
      const lineBruta = cantidad * precio_unitario;
      const lineNeta = round2(lineBruta - lineBruta * (descuentoPct / 100));
      totalBruto += lineNeta;
      return {
        product_id: it.product_id || null,
        descripcion: it.descripcion || '',
        cantidad,
        precio_unitario,
        descuento_pct: descuentoPct,
        subtotal: lineNeta,
        promocion_id: it.promocion_id || null,
      };
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  totalBruto = round2(totalBruto);
  const total = round2(totalBruto * (1 - descuentoGlobalPct / 100));

  // El descuento global se aplica proporcionalmente a cada línea (mismo
  // criterio que invoices.js), para que la suma de nota_venta_items —el
  // "Subtotal Ítem" que se ve en Reportes y en el Exportador de Datos
  // Masivos— reconcilie con el total de la nota en vez de quedar con los
  // importes "brutos" sin el descuento, que sumados no coinciden con las
  // "Ventas Totales" del Dashboard.
  if (descuentoGlobalPct > 0) {
    const ratio = totalBruto > 0 ? total / totalBruto : 1;
    for (const it of preparedItems) {
      it.subtotal = round2(it.subtotal * ratio);
    }
  }

  // Para efectivo/tarjeta/banco se asume pagado por completo. Para "abonado"
  // es lo que el cliente entregó ahora (puede ser 0 hasta el total) — el
  // resto queda como saldo pendiente en /notas-venta/deudas.
  const montoPagado = esAbonado ? Math.min(total, Math.max(0, round2(Number(montoPagadoBody || 0)))) : total;

  // Tope de deuda pendiente por categoría de personal (ver
  // utils/limitesAbonado.js) — nada que ver con "Atribuir venta a" (eso es
  // solo para el Ranking/comisión, ver más arriba). El tope es de quien
  // compra: si el Cliente de esta nota de venta es, por su documento, un
  // Trainer/Supervisor/Vendedor activo (compra para sí mismo — se le busca
  // y se le elige como Cliente, no hace falta nada más), se valida su
  // deuda acumulada contra su tope. Si el cliente es un tercero real (como
  // cualquier cliente normal), no hay tope — nunca cuenta en contra de
  // quien registra la venta.
  if (esAbonado) {
    const staffComprador = staffDeCliente(client);
    const errorLimite = validarLimiteAbonado(staffComprador, round2(total - montoPagado));
    if (errorLimite) return res.status(400).json({ error: errorLimite });
  }

  const { serie, numero: numeroSugerido } = siguienteNumero('nota_venta', req.sucursalId);
  const fechaEmisionFinal = fecha_emision || hoyPeru();
  const referencia = `${serie}-${String(numeroManual || numeroSugerido).padStart(6, '0')}`;

  const insertAll = db.transaction(() => {
    const numero = numeroManual ? Number(numeroManual) : numeroSugerido;
    const info = db.prepare(
      `INSERT INTO notas_venta (serie, numero, client_id, created_by, sucursal_id, fecha_emision, moneda, descuento_global_pct, total, forma_pago, monto_pagado, estado, observaciones, atribuido_a, descuento_id, atribucion_tipo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'emitido', ?, ?, ?, ?)`
    ).run(
      serie,
      numero,
      client_id,
      req.user?.id || null,
      req.sucursalId,
      fechaEmisionFinal,
      moneda || 'PEN',
      descuentoGlobalPct,
      total,
      forma_pago || 'efectivo',
      montoPagado,
      observaciones || null,
      atribuidoA,
      descuento_id || null,
      atribucionTipo
    );
    const notaVentaId = info.lastInsertRowid;
    const insertItem = db.prepare(
      `INSERT INTO nota_venta_items (nota_venta_id, product_id, descripcion, cantidad, precio_unitario, descuento_pct, subtotal, promocion_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const it of preparedItems) {
      insertItem.run(notaVentaId, it.product_id, it.descripcion, it.cantidad, it.precio_unitario, it.descuento_pct, it.subtotal, it.promocion_id);
      if (it.product_id) {
        consumirStock(it.product_id, it.cantidad, {
          tipoMovimiento: 'venta',
          motivo: 'Venta - nota de venta (sin IGV)',
          referencia,
          userId: req.user?.id,
          sucursalId: req.sucursalId,
        });
      }
    }

    // Abono inicial de una nota de venta "abonado": queda registrado en el
    // historial de cobros y como ingreso real en Caja (cuentas_cobrar) — el
    // resto del total queda pendiente en /notas-venta/deudas.
    if (esAbonado && montoPagado > 0) {
      db.prepare(
        `INSERT INTO nota_venta_cobros (nota_venta_id, monto, medio, observacion, created_by) VALUES (?, ?, ?, ?, ?)`
      ).run(notaVentaId, montoPagado, medioAbono, 'Abono al emitir la nota de venta', req.user?.id || null);
      db.prepare(
        `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id, nota_venta_id)
         VALUES (?, 'ingreso', ?, 'cuentas_cobrar', ?, ?, ?, ?, ?)`
      ).run(fechaEmisionFinal, medioAbono, montoPagado, `Abono - ${referencia} - ${client.nombre}`, req.user?.id || null, req.sucursalId, notaVentaId);
    }
    return notaVentaId;
  });

  let notaVentaId;
  try {
    notaVentaId = insertAll();
  } catch (err) {
    if (err instanceof StockInsuficienteError) {
      return res.status(409).json({ error: err.message });
    }
    throw err;
  }

  const nv = db.prepare('SELECT *, total AS subtotal, 0 AS igv FROM notas_venta WHERE id = ?').get(notaVentaId);
  const nvItems = db.prepare('SELECT * FROM nota_venta_items WHERE nota_venta_id = ?').all(notaVentaId);
  res.status(201).json({ ...nv, items: nvItems });
});

router.post('/:id/anular', requireAccion('ventas', 'anular_comprobante'), (req, res) => {
  const nv = db.prepare('SELECT * FROM notas_venta WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  if (nv.estado === 'anulado') return res.status(400).json({ error: 'La nota de venta ya está anulada.' });
  // A quien anula se le pide por qué, para que quede registrado el motivo
  // real (no solo que "se anuló") — ver columna motivo_anulacion en db.js.
  const motivoAnulacion = (req.body?.motivo || '').toString().trim();
  if (!motivoAnulacion) return res.status(400).json({ error: 'Debes indicar el motivo de la anulación.' });

  const items = db.prepare('SELECT * FROM nota_venta_items WHERE nota_venta_id = ?').all(nv.id);
  const referencia = `${nv.serie}-${String(nv.numero).padStart(6, '0')}`;
  const anular = db.transaction(() => {
    for (const it of items) {
      if (it.product_id) {
        incrementarStock(it.product_id, it.cantidad, {
          tipoMovimiento: 'anulacion',
          motivo: 'Anulación de nota de venta',
          referencia,
          userId: req.user?.id,
          sucursalId: req.sucursalId,
        });
      }
    }
    db.prepare("UPDATE notas_venta SET estado = 'anulado', motivo_anulacion = ? WHERE id = ?").run(motivoAnulacion, nv.id);
  });
  anular();
  res.json(db.prepare('SELECT *, total AS subtotal, 0 AS igv FROM notas_venta WHERE id = ?').get(nv.id));
});

// PUT /api/notas-venta/:id/atribuido-a { atribuido_a_id } — mismo patrón que
// PUT /api/invoices/:id/atribuido-a: Gerencia o Supervisor corrige, después
// de emitida, a nombre de quién cuenta esta nota de venta en el Ranking.
router.put('/:id/atribuido-a', requireAccionSupervisor('reatribuir_venta', 'No tienes permiso para reatribuir esta venta.'), (req, res) => {
  const nv = db.prepare('SELECT * FROM notas_venta WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  if (nv.estado === 'anulado') {
    return res.status(400).json({ error: 'No se puede reatribuir una nota de venta anulada.' });
  }
  const { atribuido_a_id } = req.body || {};
  let atribuidoA = null;
  // Igual que en invoices.js: esto es siempre una reasignación posterior,
  // así que se graba como 'regalo' (no la refirió el entrenador).
  let atribucionTipo = null;
  if (atribuido_a_id) {
    const entrenador = usuarioAtribuible(atribuido_a_id, nv.sucursal_id);
    if (!entrenador) {
      return res.status(400).json({ error: 'La persona seleccionada no existe o no pertenece a esta sede.' });
    }
    atribuidoA = entrenador.id;
    atribucionTipo = 'regalo';
  }
  db.prepare('UPDATE notas_venta SET atribuido_a = ?, atribucion_tipo = ? WHERE id = ?').run(atribuidoA, atribucionTipo, req.params.id);
  const updated = db.prepare(
    `SELECT nv.*, u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
     FROM notas_venta nv LEFT JOIN users u ON u.id = nv.created_by LEFT JOIN users au ON au.id = nv.atribuido_a
     WHERE nv.id = ?`
  ).get(req.params.id);
  res.json(updated);
});

// PUT /api/notas-venta/:id/forma-pago { forma_pago } — mismo patrón que
// PUT /api/invoices/:id/forma-pago: corrige la forma de pago de una venta
// al contado ya emitida (ej. POS en vez de Yape), lo que de paso corrige el
// cuadre de caja del día (suma directo por notas_venta.forma_pago, ver
// utils/cajaCalculos.js). "abonado" no se edita desde acá — tiene su
// propio flujo de cobros y tope de crédito.
router.put('/:id/forma-pago', requireAccionSupervisor('editar_forma_pago', 'No tienes permiso para editar la forma de pago de esta venta.'), (req, res) => {
  const nv = db.prepare('SELECT * FROM notas_venta WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  if (nv.estado === 'anulado') {
    return res.status(400).json({ error: 'No se puede editar la forma de pago de una nota de venta anulada.' });
  }
  if (nv.forma_pago === 'abonado') {
    return res.status(400).json({ error: 'Esta venta es "abonado" — no se puede corregir desde acá, hay que anularla y volver a emitirla.' });
  }
  const { forma_pago } = req.body || {};
  if (forma_pago === 'abonado') {
    return res.status(400).json({ error: 'No se puede cambiar a "abonado" desde acá — anula la nota de venta y vuelve a emitirla con la forma de pago correcta.' });
  }
  if (!esMetodoPagoValido(forma_pago)) {
    return res.status(400).json({ error: 'forma_pago inválida. Debe ser un método de pago activo.' });
  }
  db.prepare('UPDATE notas_venta SET forma_pago = ? WHERE id = ?').run(forma_pago, nv.id);
  const updated = db.prepare('SELECT * FROM notas_venta WHERE id = ?').get(nv.id);
  res.json(updated);
});

router.get('/:id/pdf', async (req, res) => {
  const nv = db.prepare(
    `SELECT nv.*, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
            c.tipo_documento AS cliente_tipo_documento, c.direccion AS cliente_direccion
     FROM notas_venta nv LEFT JOIN clients c ON c.id = nv.client_id
     WHERE nv.id = ? AND nv.sucursal_id = ?`
  ).get(req.params.id, req.sucursalId);
  if (!nv) return res.status(404).json({ error: 'Nota de venta interna no encontrada.' });
  const items = db.prepare('SELECT * FROM nota_venta_items WHERE nota_venta_id = ?').all(nv.id);
  const empresa = db.prepare('SELECT * FROM empresa_config WHERE id = 1').get();
  let doc;
  try {
    doc = await buildNotaVentaPdf(nv, items, empresa);
  } catch (err) {
    console.error('Error generando el PDF de la nota de venta:', err);
    return res.status(500).json({ error: 'No se pudo generar el PDF de la nota de venta.' });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${nv.serie}-${String(nv.numero).padStart(6, '0')}.pdf"`);
  doc.pipe(res);
  doc.end();
});

// POST /api/notas-venta/corregir-subtotales-descuento — corrección única de
// datos HISTÓRICOS: antes del fix de este mismo cambio, una nota de venta
// con un Descuento con nombre guardaba el subtotal de cada ítem SIN
// aplicarle ese descuento (solo nota.total lo reflejaba) — a diferencia de
// Boletas/Facturas, que siempre lo hicieron bien. Eso hacía que sumar
// "Subtotal Ítem" en reportes/exports diera más que las ventas reales.
// Esto recalcula el subtotal de los ítems de TODAS las notas de venta ya
// registradas (de cualquier sede) que tengan descuento, repartiéndolo
// proporcional igual que al crearlas — NO toca total, monto_pagado ni
// ningún otro dato de la nota, solo el subtotal de sus ítems. Es seguro
// correrlo más de una vez: una nota ya corregida da ratio 1 y no cambia.
// Solo Gerencia, cruza todas las sedes a propósito (es una corrección de
// datos de toda la empresa, no una acción de sede).
router.post('/corregir-subtotales-descuento', requireGerencia, (req, res) => {
  const notas = db.prepare(
    'SELECT id, total FROM notas_venta WHERE descuento_global_pct > 0'
  ).all();
  const obtenerItems = db.prepare('SELECT id, subtotal FROM nota_venta_items WHERE nota_venta_id = ?');
  const actualizarItem = db.prepare('UPDATE nota_venta_items SET subtotal = ? WHERE id = ?');

  let notasCorregidas = 0;
  let itemsCorregidos = 0;
  const transaccion = db.transaction(() => {
    for (const nv of notas) {
      const items = obtenerItems.all(nv.id);
      const totalBruto = round2(items.reduce((acc, it) => acc + it.subtotal, 0));
      if (totalBruto <= 0) continue;
      const ratio = nv.total / totalBruto;
      if (Math.abs(ratio - 1) < 0.0001) continue; // ya está corregida (o nunca tuvo el problema)
      let notaTocada = false;
      for (const it of items) {
        const nuevoSubtotal = round2(it.subtotal * ratio);
        if (nuevoSubtotal !== it.subtotal) {
          actualizarItem.run(nuevoSubtotal, it.id);
          itemsCorregidos += 1;
          notaTocada = true;
        }
      }
      if (notaTocada) notasCorregidas += 1;
    }
  });
  transaccion();

  res.json({ notasRevisadas: notas.length, notasCorregidas, itemsCorregidos });
});

module.exports = router;
