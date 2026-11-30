const db = require('../db');
const { round2 } = require('./cajaCalculos');

const CATEGORIAS = ['trainer', 'supervisor', 'vendedor'];

// Categoría de personal (users.categoria_staff) a la que pertenece el
// atribuido de una venta al crédito, para saber qué tope de
// limites_abonado le aplica. Gerencia no tiene tope (null).
function categoriaDe(userId) {
  if (!userId) return null;
  const u = db.prepare('SELECT categoria_staff, role FROM users WHERE id = ?').get(userId);
  if (!u || u.role === 'gerencia') return null;
  return CATEGORIAS.includes(u.categoria_staff) ? u.categoria_staff : null;
}

function limiteDe(categoria) {
  if (!categoria) return null;
  const fila = db.prepare('SELECT monto_maximo FROM limites_abonado WHERE categoria_staff = ?').get(categoria);
  return fila ? fila.monto_maximo : null;
}

// Excepción puntual de UNA persona (ver limites_abonado_usuario) — null si
// Gerencia nunca le puso una a esta persona.
function limiteOverrideDe(userId) {
  if (!userId) return null;
  const fila = db.prepare('SELECT monto_maximo FROM limites_abonado_usuario WHERE user_id = ?').get(userId);
  return fila ? fila.monto_maximo : null;
}

// Tope que de verdad le aplica a esta persona: su excepción individual si
// Gerencia le puso una, si no el de su categoría (trainer/supervisor/
// vendedor), si no null (sin tope). { limite, esPersonal } — esPersonal
// dice si el tope que ganó es la excepción individual, para el mensaje de
// error de validarLimiteAbonado.
function limiteEfectivoDe(userId, categoria) {
  const override = limiteOverrideDe(userId);
  if (override != null) return { limite: override, esPersonal: true };
  return { limite: limiteDe(categoria), esPersonal: false };
}

// Deuda pendiente total (ventas "abonado" emitidas, con saldo > 0)
// atribuida hoy a esta persona — SOLO ventas donde se le eligió
// explícitamente en "Atribuir venta a" (columna atribuido_a), nunca por
// defecto a quien la registró (created_by): el crédito es del cliente, no
// de quien tipeó la venta (ver validarLimiteAbonado). Suma Notas de Venta
// Interna (notas_venta, la única forma de vender al crédito hoy) y
// Facturas/Boletas (invoices) por si quedó alguna "abonado" de antes de
// que esa venta se moviera por completo a Nota de Venta Interna (ver
// routes/invoices.js POST /).
function deudaPendienteDe(userId) {
  const { t } = db.prepare(
    `SELECT COALESCE(SUM(total - monto_pagado), 0) AS t FROM invoices
     WHERE forma_pago = 'abonado' AND estado = 'emitido' AND tipo_comprobante != 'nota_credito'
       AND atribuido_a = ?`
  ).get(userId);
  const { t: t2 } = db.prepare(
    `SELECT COALESCE(SUM(total - monto_pagado), 0) AS t FROM notas_venta
     WHERE forma_pago = 'abonado' AND estado = 'emitido'
       AND atribuido_a = ?`
  ).get(userId);
  return round2(t + t2);
}

// Valida que atribuirle a `userId` una venta al crédito nueva, con
// `saldoPendienteNuevo` (total - monto pagado ahora) de saldo, no haga que
// su deuda pendiente total supere el tope de Gerencia para su categoría
// (Configuración → Métodos de pago → Límite de venta al crédito). `userId`
// debe ser SIEMPRE la atribución explícita (atribuido_a) de la venta, nunca
// quien la registró por defecto — una venta normal a un cliente no debe
// contarle en contra a quien la tipeó, solo a quien de verdad se le
// atribuyó a propósito. Devuelve un mensaje de error listo para el 400, o
// null si no hay problema (incluye el caso sin tope configurado para esa
// categoría, sin atribución explícita, o venta de Gerencia).
function validarLimiteAbonado(userId, saldoPendienteNuevo) {
  if (!(saldoPendienteNuevo > 0)) return null;
  const categoria = categoriaDe(userId);
  if (!categoria) return null;
  const { limite } = limiteEfectivoDe(userId, categoria);
  if (limite == null) return null;
  const deudaActual = deudaPendienteDe(userId);
  const deudaTotal = round2(deudaActual + saldoPendienteNuevo);
  if (deudaTotal > limite + 0.005) {
    const persona = db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId);
    const nombre = persona?.full_name || 'Esta persona';
    // A pedido: mensaje corto y accionable para quien está registrando la
    // venta (un vendedor/cajero cualquiera, no solo Gerencia) — sin el
    // detalle técnico de deuda/tope de antes, que no le servía para saber
    // qué hacer. "Sin crédito" cuando ya no le queda nada disponible (ej.
    // tope en 0, o ya alcanzó su tope); si todavía le queda algo pero no
    // alcanza para ESTA venta, se le dice cuánto le queda.
    const creditoRestante = round2(limite - deudaActual);
    if (creditoRestante <= 0) {
      return `${nombre} no tiene crédito disponible — cambia la forma de pago.`;
    }
    return `A ${nombre} no le quedan más de S/ ${creditoRestante.toFixed(2)} de crédito disponible — cambia la forma de pago o reduce el monto.`;
  }
  return null;
}

module.exports = {
  CATEGORIAS, categoriaDe, limiteDe, limiteOverrideDe, limiteEfectivoDe, deudaPendienteDe, validarLimiteAbonado,
};
