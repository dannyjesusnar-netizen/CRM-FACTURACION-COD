const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { tieneAccion, requireAccionConfiguracion } = require('../utils/permisos');
const { round2 } = require('../utils/cajaCalculos');
const { hoyPeru } = require('../utils/fechas');
const { CATEGORIAS, deudaPendienteDe, limiteDe, inicioMesPeru, ajusteDeudaEsteMesDe, mesActual } = require('../utils/limitesAbonado');

const router = express.Router();
router.use(requireAuth);

// Configurar los topes (por categoría o por persona) — antes exclusivo de
// Gerencia a secas; ahora delegable desde Configuración → Roles →
// Configuración → "Límite de venta al crédito" (mismo patrón que
// 'metodos_pago'/'series'/etc., ver ACCIONES_POR_MODULO.configuracion).
const requireLimiteCredito = requireAccionConfiguracion('limite_credito');

// Mismo candado que Cuentas por Cobrar en invoices.js/notasVenta.js: ver y
// cobrar un ajuste manual de deuda (ver /ajustes/deudas más abajo) es parte
// de la misma pantalla, así que usa el mismo permiso.
function requireVerCuentasPorCobrar(req, res, next) {
  if (tieneAccion(req.user, 'caja', 'cuentas_por_cobrar') || tieneAccion(req.user, 'ventas', 'cuentas_por_cobrar')) return next();
  return res.status(403).json({ error: 'No tienes permiso para ver cuentas por cobrar.' });
}
function requireRegistrarCobro(req, res, next) {
  if (tieneAccion(req.user, 'caja', 'registrar_cobro') || tieneAccion(req.user, 'ventas', 'registrar_cobro')) return next();
  return res.status(403).json({ error: 'No tienes permiso para registrar cobros.' });
}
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

// Deuda pendiente DE ESTE MES, sumada entre todas las personas de una
// categoría — solo de contexto en Configuración, para que Gerencia vea
// cuánto le afectaría bajar el tope antes de guardarlo (no se usa para
// validar ninguna venta, eso lo hace utils/limitesAbonado.js por persona).
// Mismo criterio que deudaPendienteDe/staffDeCliente: solo cuenta cuando el
// Cliente de la venta es, por su documento, esa misma persona comprando
// para sí misma (nada que ver con "Atribuir venta a", eso es del Ranking),
// y solo ventas emitidas este mes — el tope se reinicia cada mes.
function deudaPendienteDeCategoria(categoria) {
  const desde = inicioMesPeru();
  const porPersona = (tabla) => `
    SELECT c.numero_documento AS dni, SUM(${tabla}.total - ${tabla}.monto_pagado) AS saldo
    FROM ${tabla} JOIN clients c ON c.id = ${tabla}.client_id
    WHERE ${tabla}.forma_pago = 'abonado' AND ${tabla}.estado = 'emitido' AND c.tipo_documento = 'DNI'
      AND ${tabla}.fecha_emision >= ?${tabla === 'invoices' ? ` AND ${tabla}.tipo_comprobante != 'nota_credito'` : ''}
    GROUP BY c.numero_documento
  `;
  const { t } = db.prepare(`
    SELECT COALESCE(SUM(d.saldo), 0) AS t FROM (
      SELECT * FROM (${porPersona('invoices')})
      UNION ALL
      SELECT * FROM (${porPersona('notas_venta')})
    ) d
    JOIN users u ON u.dni = d.dni
    WHERE u.categoria_staff = ? AND u.activo = 1
  `).get(desde, desde, categoria);
  return t;
}

// GET /api/limites-abonado -> una fila por categoría de personal (trainer,
// supervisor, vendedor), con el tope vigente (null = sin tope todavía) y la
// deuda pendiente actual sumada de esa categoría, de contexto.
router.get('/', (req, res) => {
  const filas = db.prepare('SELECT categoria_staff, monto_maximo FROM limites_abonado').all();
  const mapa = new Map(filas.map((f) => [f.categoria_staff, f.monto_maximo]));
  res.json(CATEGORIAS.map((categoria_staff) => ({
    categoria_staff,
    monto_maximo: mapa.has(categoria_staff) ? mapa.get(categoria_staff) : null,
    deuda_pendiente: deudaPendienteDeCategoria(categoria_staff),
  })));
});

// PUT /api/limites-abonado { categoria_staff, monto_maximo } -> crea o
// reemplaza el tope de una categoría. monto_maximo null/vacío = quita el
// tope (deja a esa categoría sin límite). Requiere el permiso
// 'limite_credito' (Configuración → Roles → Configuración).
router.put('/', requireLimiteCredito, (req, res) => {
  const { categoria_staff, monto_maximo } = req.body || {};
  if (!CATEGORIAS.includes(categoria_staff)) {
    return res.status(400).json({ error: 'categoria_staff inválida. Use trainer, supervisor o vendedor.' });
  }
  if (monto_maximo === null || monto_maximo === undefined || monto_maximo === '') {
    db.prepare('DELETE FROM limites_abonado WHERE categoria_staff = ?').run(categoria_staff);
    return res.json({ categoria_staff, monto_maximo: null });
  }
  const monto = Number(monto_maximo);
  if (!Number.isFinite(monto) || monto <= 0) {
    return res.status(400).json({ error: 'El monto máximo debe ser un número mayor a 0.' });
  }
  db.prepare(
    `INSERT INTO limites_abonado (categoria_staff, monto_maximo, updated_by) VALUES (?, ?, ?)
     ON CONFLICT(categoria_staff) DO UPDATE SET monto_maximo = excluded.monto_maximo, updated_at = datetime('now'), updated_by = excluded.updated_by`
  ).run(categoria_staff, monto, req.user?.id || null);
  res.json({ categoria_staff, monto_maximo: monto });
});

// GET /api/limites-abonado/personas?q= -> Trainers/Supervisores/Vendedores
// activos (con o sin usuario de login, ver /api/users/operativos) con su
// categoría, sede, deuda pendiente de este mes, el tope heredado de su
// categoría y su excepción individual si Gerencia le puso una (ver
// limites_abonado_usuario) — para la lista de "Límite por persona" de
// Configuración. Requiere 'limite_credito': muestra deuda de cada empleado
// por nombre.
router.get('/personas', requireLimiteCredito, (req, res) => {
  const { q } = req.query;
  let sql = `
    SELECT u.id, u.full_name, u.categoria_staff, s.nombre AS sucursal_nombre
    FROM users u LEFT JOIN sucursales s ON s.id = u.sucursal_id
    WHERE u.activo = 1 AND u.role != 'gerencia' AND u.categoria_staff IN ('trainer', 'supervisor', 'vendedor')
  `;
  const params = [];
  if (q) {
    sql += ' AND u.full_name LIKE ?';
    params.push(`%${q}%`);
  }
  sql += ' ORDER BY u.full_name ASC';
  const personas = db.prepare(sql).all(...params);
  const overrides = new Map(
    db.prepare('SELECT user_id, monto_maximo FROM limites_abonado_usuario').all().map((f) => [f.user_id, f.monto_maximo])
  );
  res.json(personas.map((p) => ({
    ...p,
    deuda_pendiente: deudaPendienteDe(p.id),
    deuda_pendiente_ajustada: ajusteDeudaEsteMesDe(p.id) != null,
    limite_categoria: limiteDe(p.categoria_staff),
    limite_personal: overrides.has(p.id) ? overrides.get(p.id) : null,
  })));
});

// PUT /api/limites-abonado/personas/:id/deuda-mes { monto } -> ajuste manual
// de "Deuda pendiente (este mes)" de esa persona, SOLO para el mes actual —
// reemplaza el cálculo automático (ver utils/limitesAbonado.js:
// deudaPendienteDe) para efectos del tope de crédito. null/vacío = quitar
// el ajuste (vuelve a calcularse solo). Esto SÍ aparece como una deuda real
// y cobrable en Cuentas por Cobrar (ver GET /ajustes/deudas más abajo) —
// pero NO toca ningún comprobante real (invoice/nota_venta): es un monto
// aparte, para cuando Gerencia sabe que esa persona debe algo que el
// cálculo automático no refleja. Cada vez que se guarda acá, resetea
// también `monto_original` (el total "de referencia" que se muestra en
// Cuentas por Cobrar) — cualquier cobro parcial que ya se le haya
// registrado a un ajuste anterior deja de contar: es un monto nuevo.
// Como la clave incluye el mes, deja de aplicar solo con que cambie el mes
// (no hace falta borrarlo a mano). Requiere 'limite_credito'.
router.put('/personas/:id/deuda-mes', requireLimiteCredito, (req, res) => {
  const userId = Number(req.params.id);
  const persona = db.prepare(
    `SELECT id FROM users WHERE id = ? AND activo = 1 AND role != 'gerencia' AND categoria_staff IN ('trainer', 'supervisor', 'vendedor')`
  ).get(userId);
  if (!persona) return res.status(404).json({ error: 'Persona no encontrada.' });
  const { monto } = req.body || {};
  const mes = mesActual();
  if (monto === null || monto === undefined || monto === '') {
    db.prepare('DELETE FROM limites_abonado_ajuste_mes WHERE user_id = ? AND mes = ?').run(userId, mes);
    return res.json({ user_id: userId, mes, monto: null });
  }
  const montoNum = Number(monto);
  if (!Number.isFinite(montoNum) || montoNum < 0) {
    return res.status(400).json({ error: 'El monto debe ser un número mayor o igual a 0.' });
  }
  db.prepare(
    `INSERT INTO limites_abonado_ajuste_mes (user_id, mes, monto, monto_original, updated_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, mes) DO UPDATE SET monto = excluded.monto, monto_original = excluded.monto_original, updated_at = datetime('now'), updated_by = excluded.updated_by`
  ).run(userId, mes, montoNum, montoNum, req.user?.id || null);
  res.json({ user_id: userId, mes, monto: montoNum });
});

// GET /api/limites-abonado/ajustes/deudas -> ajustes manuales de deuda del
// mes actual con saldo pendiente > 0, para que Cuentas por Cobrar los
// muestre junto con las facturas/notas de venta "abonado" (ver
// routes/invoices.js y routes/notasVenta.js: GET /deudas). Mismo criterio
// de sede que esos dos: por defecto todas las sedes juntas, con el filtro
// opcional sucursal_id (acá, la sede fija de la persona en `users`).
router.get('/ajustes/deudas', requireVerCuentasPorCobrar, (req, res) => {
  const sucursalFiltro = req.query.sucursal_id ? Number(req.query.sucursal_id) : null;
  const rows = db.prepare(`
    SELECT a.user_id, a.mes, a.monto AS saldo, a.monto_original AS total,
           u.full_name AS nombre, u.dni, u.categoria_staff, u.sucursal_id, s.nombre AS sede_nombre
    FROM limites_abonado_ajuste_mes a
    JOIN users u ON u.id = a.user_id
    LEFT JOIN sucursales s ON s.id = u.sucursal_id
    WHERE a.mes = ? AND a.monto > 0.005 AND (? IS NULL OR u.sucursal_id = ?)
    ORDER BY u.full_name ASC
  `).all(mesActual(), sucursalFiltro, sucursalFiltro);
  res.json(rows.map((r) => ({ ...r, saldo: round2(r.saldo), total: round2(r.total) })));
});

// POST /api/limites-abonado/ajustes/:userId/cobros { monto, medio,
// observacion, fecha } -> registra un cobro contra el ajuste manual de
// deuda de esa persona (mes actual), igual que POST /invoices/:id/cobros
// pero sin comprobante real detrás: descuenta directo de
// limites_abonado_ajuste_mes.monto (que es a la vez el saldo de Cuentas por
// Cobrar Y la "Deuda pendiente (este mes)" que ve el tope de crédito — se
// liberan juntos) y queda en Caja como cualquier otro cobro. `fecha` es
// opcional (por defecto hoy) — ver fechaCobroValida.
router.post('/ajustes/:userId/cobros', requireRegistrarCobro, (req, res) => {
  const userId = Number(req.params.userId);
  const mes = mesActual();
  const ajuste = db.prepare('SELECT * FROM limites_abonado_ajuste_mes WHERE user_id = ? AND mes = ?').get(userId, mes);
  if (!ajuste || ajuste.monto <= 0.005) {
    return res.status(404).json({ error: 'Esta persona no tiene un ajuste de deuda pendiente este mes.' });
  }
  const { monto, medio, observacion, fecha } = req.body || {};
  if (!esMetodoPagoValido(medio)) {
    return res.status(400).json({ error: 'Selecciona un método de pago válido.' });
  }
  const fechaCobro = fechaCobroValida(fecha);
  if (!fechaCobro) {
    return res.status(400).json({ error: 'La fecha del cobro no es válida (no puede ser una fecha futura).' });
  }
  const saldoActual = round2(ajuste.monto);
  const montoNum = round2(Number(monto || 0));
  if (montoNum <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0.' });
  if (montoNum > saldoActual + 0.005) {
    return res.status(400).json({ error: `El monto no puede superar el saldo pendiente (S/ ${saldoActual.toFixed(2)}).` });
  }
  const persona = db.prepare('SELECT full_name, sucursal_id FROM users WHERE id = ?').get(userId);

  const registrar = db.transaction(() => {
    db.prepare('UPDATE limites_abonado_ajuste_mes SET monto = monto - ? WHERE user_id = ? AND mes = ?').run(montoNum, userId, mes);
    db.prepare(
      `INSERT INTO limites_abonado_ajuste_cobros (user_id, mes, monto, medio, observacion, fecha, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(userId, mes, montoNum, medio, observacion || null, fechaCobro, req.user?.id || null);
    db.prepare(
      `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id)
       VALUES (?, 'ingreso', ?, 'cuentas_cobrar', ?, ?, ?, ?)`
    ).run(fechaCobro, medio, montoNum, `Cobro - Ajuste de crédito ${mes} - ${persona?.full_name || ''}`, req.user?.id || null, persona?.sucursal_id || null);
  });
  registrar();

  const updated = db.prepare('SELECT monto, monto_original FROM limites_abonado_ajuste_mes WHERE user_id = ? AND mes = ?').get(userId, mes);
  res.json({ user_id: userId, mes, saldo: round2(updated.monto), total: round2(updated.monto_original) });
});

// PUT /api/limites-abonado/personas/:id { monto_maximo } -> excepción
// individual de esa persona. null/vacío = quitarla (vuelve a seguir el tope
// de su categoría). 0 es un valor válido y distinto de vacío: deja a esa
// persona SIN crédito del todo (a diferencia del tope de categoría, que no
// acepta 0 — acá sí se permite a propósito, para poder cortarle el crédito
// a una sola persona puntual, sin importar su cargo, sin tener que crearle
// un rol aparte solo para quitarle el permiso de "Abonado" — ver
// utils/limitesAbonado.js:validarLimiteAbonado, que ya bloquea cualquier
// venta nueva en cuanto deudaTotal > limite, y 0 hace que cualquier saldo
// nuevo, por mínimo que sea, dispare ese bloqueo). Requiere 'limite_credito'.
router.put('/personas/:id', requireLimiteCredito, (req, res) => {
  const userId = Number(req.params.id);
  const persona = db.prepare(
    `SELECT id FROM users WHERE id = ? AND activo = 1 AND role != 'gerencia' AND categoria_staff IN ('trainer', 'supervisor', 'vendedor')`
  ).get(userId);
  if (!persona) return res.status(404).json({ error: 'Persona no encontrada.' });
  const { monto_maximo } = req.body || {};
  if (monto_maximo === null || monto_maximo === undefined || monto_maximo === '') {
    db.prepare('DELETE FROM limites_abonado_usuario WHERE user_id = ?').run(userId);
    return res.json({ user_id: userId, monto_maximo: null });
  }
  const monto = Number(monto_maximo);
  if (!Number.isFinite(monto) || monto < 0) {
    return res.status(400).json({ error: 'El monto máximo debe ser un número mayor o igual a 0.' });
  }
  db.prepare(
    `INSERT INTO limites_abonado_usuario (user_id, monto_maximo, updated_by) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET monto_maximo = excluded.monto_maximo, updated_at = datetime('now'), updated_by = excluded.updated_by`
  ).run(userId, monto, req.user?.id || null);
  res.json({ user_id: userId, monto_maximo: monto });
});

module.exports = router;
