const express = require('express');
const db = require('../db');
const { requireAuth, requireGerencia } = require('../middleware/auth');
const { CATEGORIAS, deudaPendienteDe, limiteDe, inicioMesPeru, limiteEsteMesDe, ajusteDeudaEsteMesDe, mesActual } = require('../utils/limitesAbonado');

const router = express.Router();
router.use(requireAuth);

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
// tope (deja a esa categoría sin límite). Exclusivo de Gerencia ("el
// administrador"), igual que el resto de ajustes de negocio en
// Configuración.
router.put('/', requireGerencia, (req, res) => {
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
// categoría, su excepción individual si Gerencia le puso una (ver
// limites_abonado_usuario) y el tope que de verdad tiene disponible este
// mes (limite_disponible_mes — descuenta el sobrante de deuda de antes del
// tope, ver limiteEsteMesDe) — para la lista de "Límite por persona" de
// Configuración. Exclusivo de Gerencia: muestra deuda de cada empleado por
// nombre.
router.get('/personas', requireGerencia, (req, res) => {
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
  res.json(personas.map((p) => {
    const { limiteEsteMes, sobrante } = limiteEsteMesDe(p.id, p.categoria_staff);
    return {
      ...p,
      deuda_pendiente: deudaPendienteDe(p.id),
      deuda_pendiente_ajustada: ajusteDeudaEsteMesDe(p.id) != null,
      limite_categoria: limiteDe(p.categoria_staff),
      limite_personal: overrides.has(p.id) ? overrides.get(p.id) : null,
      limite_disponible_mes: limiteEsteMes,
      sobrante_mes_anterior: sobrante,
    };
  }));
});

// PUT /api/limites-abonado/personas/:id/deuda-mes { monto } -> ajuste manual
// de "Deuda pendiente (este mes)" de esa persona, SOLO para el mes actual —
// reemplaza el cálculo automático (ver utils/limitesAbonado.js:
// deudaPendienteDe) para efectos del tope de crédito. null/vacío = quitar
// el ajuste (vuelve a calcularse solo). No toca ningún comprobante real: no
// es un pago ni una anulación, Cuentas por Cobrar sigue mostrando la deuda
// real tal cual — es solo para cuando Gerencia ya cobró algo por fuera del
// sistema (ej. descuento por planilla) y el cálculo automático no lo
// refleja. Como la clave incluye el mes, deja de aplicar solo con que
// cambie el mes (no hace falta borrarlo a mano). Exclusivo de Gerencia.
router.put('/personas/:id/deuda-mes', requireGerencia, (req, res) => {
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
    `INSERT INTO limites_abonado_ajuste_mes (user_id, mes, monto, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, mes) DO UPDATE SET monto = excluded.monto, updated_at = datetime('now'), updated_by = excluded.updated_by`
  ).run(userId, mes, montoNum, req.user?.id || null);
  res.json({ user_id: userId, mes, monto: montoNum });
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
// nuevo, por mínimo que sea, dispare ese bloqueo). Exclusivo de Gerencia.
router.put('/personas/:id', requireGerencia, (req, res) => {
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
