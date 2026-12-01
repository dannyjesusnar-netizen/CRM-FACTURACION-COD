const db = require('../db');
const { round2 } = require('./cajaCalculos');
const { hoyPeru } = require('./fechas');

const CATEGORIAS = ['trainer', 'supervisor', 'vendedor'];

// Primer día del mes actual (hora de Perú), como corte para deudaPendienteDe
// — a pedido: el tope de crédito es por mes, no de por vida. La deuda de
// meses anteriores se sigue cobrando aparte (descuento/gestión de cobranza
// normal, ver Cuentas por Cobrar), pero ya no debe bloquearle una compra
// nueva de ESTE mes a alguien que se puso al día con su tope de antes.
function inicioMesPeru() {
  return `${hoyPeru().slice(0, 7)}-01`;
}

// Mes actual ('YYYY-MM', hora de Perú) — clave de limites_abonado_ajuste_mes.
function mesActual() {
  return hoyPeru().slice(0, 7);
}

// Ajuste manual de "Deuda pendiente (este mes)" que Gerencia le puso a esta
// persona para el mes actual (ver limites_abonado_ajuste_mes) — null si no
// le puso ninguno este mes (sigue el cálculo automático). Se usa en vez del
// cálculo normal SOLO para el tope de crédito; no es un pago real, Cuentas
// por Cobrar no se entera.
function ajusteDeudaEsteMesDe(userId) {
  if (!userId) return null;
  const fila = db.prepare(
    'SELECT monto FROM limites_abonado_ajuste_mes WHERE user_id = ? AND mes = ?'
  ).get(userId, mesActual());
  return fila ? fila.monto : null;
}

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

// Si el Cliente de una venta es, por su documento, el mismo que un
// Trainer/Supervisor/Vendedor activo — está comprando para sí mismo (se le
// busca y se le elige como Cliente de la nota de venta, no hace falta
// nada más) — devuelve su id de usuario; null si es un cliente real sin
// tope. No tiene nada que ver con "Atribuir venta a" (columna atribuido_a),
// que es solo para el Ranking/comisión del Tablero de Ventas — ver
// validarLimiteAbonado.
function staffDeCliente(client) {
  if (!client || client.tipo_documento !== 'DNI' || !client.numero_documento) return null;
  const u = db.prepare(
    `SELECT id FROM users WHERE dni = ? AND activo = 1 AND categoria_staff IN ('trainer', 'supervisor', 'vendedor')`
  ).get(client.numero_documento);
  return u ? u.id : null;
}

// Suma la deuda "abonado" pendiente (saldo > 0) de un documento (DNI) como
// Cliente, con fecha_emision antes (comparador '<') o desde (comparador
// '>=') la fecha dada — comparador fijo interno, nunca entra texto de
// afuera. Compartido por deudaPendienteDe (este mes) y
// deudaAntesDeEsteMes (el acumulado de antes, para el "sobrante" de
// limiteEsteMesDe).
function sumarDeudaCliente(dni, comparador, fecha) {
  const { t } = db.prepare(
    `SELECT COALESCE(SUM(i.total - i.monto_pagado), 0) AS t FROM invoices i
     JOIN clients c ON c.id = i.client_id
     WHERE i.forma_pago = 'abonado' AND i.estado = 'emitido' AND i.tipo_comprobante != 'nota_credito'
       AND i.fecha_emision ${comparador} ?
       AND c.tipo_documento = 'DNI' AND c.numero_documento = ?`
  ).get(fecha, dni);
  const { t: t2 } = db.prepare(
    `SELECT COALESCE(SUM(nv.total - nv.monto_pagado), 0) AS t FROM notas_venta nv
     JOIN clients c ON c.id = nv.client_id
     WHERE nv.forma_pago = 'abonado' AND nv.estado = 'emitido'
       AND nv.fecha_emision ${comparador} ?
       AND c.tipo_documento = 'DNI' AND c.numero_documento = ?`
  ).get(fecha, dni);
  return round2(t + t2);
}

// Deuda pendiente DE ESTE MES (ventas "abonado" EMITIDAS este mes, con saldo
// > 0) que esta persona acumula COMO CLIENTE (ver staffDeCliente) — no como
// quien registró o atribuyó la venta. El tope se reinicia cada mes: una
// venta de un mes anterior, aunque siga sin pagarse del todo, no cuenta acá
// directamente (ver limiteEsteMesDe para cómo sí se descuenta, como
// "sobrante", del tope disponible este mes) ni se da por pagada — se sigue
// cobrando aparte, ver Cuentas por Cobrar. Suma Notas de Venta Interna
// (notas_venta, la única forma de vender al crédito hoy) y Facturas/Boletas
// (invoices) por si quedó alguna "abonado" de antes de que esa venta se
// moviera por completo a Nota de Venta Interna (ver routes/invoices.js
// POST /). Si Gerencia le puso un ajuste manual este mes (ver
// ajusteDeudaEsteMesDe — p.ej. ya le cobró algo por planilla y el cálculo
// automático no lo refleja), se usa ese número en vez de calcularlo.
function deudaPendienteDe(userId) {
  if (!userId) return 0;
  const ajuste = ajusteDeudaEsteMesDe(userId);
  if (ajuste != null) return round2(ajuste);
  const persona = db.prepare('SELECT dni FROM users WHERE id = ?').get(userId);
  if (!persona?.dni) return 0;
  return sumarDeudaCliente(persona.dni, '>=', inicioMesPeru());
}

// Deuda pendiente de ANTES de este mes (todo lo emitido en meses
// anteriores, todavía sin pagar del todo) — para calcular el "sobrante" en
// limiteEsteMesDe. No se mezcla con deudaPendienteDe (que es solo de este
// mes) para no contar la misma venta dos veces.
function deudaAntesDeEsteMes(userId) {
  if (!userId) return 0;
  const persona = db.prepare('SELECT dni FROM users WHERE id = ?').get(userId);
  if (!persona?.dni) return 0;
  return sumarDeudaCliente(persona.dni, '<', inicioMesPeru());
}

// Tope de crédito que de verdad tiene disponible esta persona ESTE MES para
// seguir comprando: su tope (categoría o excepción individual) menos el
// "sobrante" de deuda que ya tenía de ANTES de este mes por encima de ese
// tope — p.ej., si su tope es S/500 pero ya debía S/700 de antes (porque el
// tope recién se puso después de que se le fiara eso), su sobrante es S/200
// y este mes solo tiene S/300 de tope disponible (no los S/500 completos,
// pero tampoco bloqueado del todo). Esto NO perdona ni da por pagada esa
// deuda vieja — sigue intacta y se sigue cobrando aparte (Cuentas por
// Cobrar) — es solo el criterio para calcular cuánto más se le puede dejar
// comprar al crédito este mes.
function limiteEsteMesDe(userId, categoria) {
  const { limite, esPersonal } = limiteEfectivoDe(userId, categoria);
  if (limite == null) return { limite: null, limiteEsteMes: null, sobrante: 0, esPersonal };
  const sobrante = round2(Math.max(0, deudaAntesDeEsteMes(userId) - limite));
  const limiteEsteMes = round2(Math.max(0, limite - sobrante));
  return { limite, limiteEsteMes, sobrante, esPersonal };
}

// Valida que una venta al crédito nueva (de `userId`, resuelto con
// staffDeCliente a partir del Cliente de la venta — NUNCA de quien la
// registra ni de a quién se le atribuyó), con `saldoPendienteNuevo` (total
// - monto pagado ahora) de saldo, no haga que su deuda pendiente DE ESTE MES
// (ver deudaPendienteDe) supere su tope disponible ESTE MES (ver
// limiteEsteMesDe — ya descuenta el sobrante de deuda de antes, si lo
// tiene). Devuelve un mensaje de error listo para el 400, o null si no hay
// problema (incluye el caso sin tope configurado para esa categoría,
// cliente real sin tope, o venta de Gerencia).
function validarLimiteAbonado(userId, saldoPendienteNuevo) {
  if (!(saldoPendienteNuevo > 0)) return null;
  const categoria = categoriaDe(userId);
  if (!categoria) return null;
  const { limiteEsteMes } = limiteEsteMesDe(userId, categoria);
  if (limiteEsteMes == null) return null;
  const deudaActual = deudaPendienteDe(userId);
  const deudaTotal = round2(deudaActual + saldoPendienteNuevo);
  if (deudaTotal > limiteEsteMes + 0.005) {
    const persona = db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId);
    const nombre = persona?.full_name || 'Esta persona';
    // A pedido: mensaje corto y accionable para quien está registrando la
    // venta (un vendedor/cajero cualquiera, no solo Gerencia) — sin el
    // detalle técnico de deuda/tope de antes, que no le servía para saber
    // qué hacer. "Sin crédito" cuando ya no le queda nada disponible (ej.
    // tope en 0, ya alcanzó su tope, o el sobrante de meses anteriores ya se
    // comió todo su tope de este mes); si todavía le queda algo pero no
    // alcanza para ESTA venta, se le dice cuánto le queda.
    const creditoRestante = round2(limiteEsteMes - deudaActual);
    if (creditoRestante <= 0) {
      return `${nombre} no tiene crédito disponible este mes — cambia la forma de pago.`;
    }
    return `A ${nombre} no le quedan más de S/ ${creditoRestante.toFixed(2)} de crédito disponible este mes — cambia la forma de pago o reduce el monto.`;
  }
  return null;
}

module.exports = {
  CATEGORIAS, categoriaDe, limiteDe, limiteOverrideDe, limiteEfectivoDe, staffDeCliente, inicioMesPeru, mesActual,
  ajusteDeudaEsteMesDe, deudaPendienteDe, deudaAntesDeEsteMes, limiteEsteMesDe, validarLimiteAbonado,
};
