const express = require('express');
const db = require('../db');
const { requireAuth, resolveSucursal } = require('../middleware/auth');
const { buildInvoicePdf } = require('../utils/pdf');
const { consumirStock, incrementarStock, ajustarStockSucursal, getStockSucursal, StockInsuficienteError } = require('../utils/stock');
const { emitirComprobante, consultarComprobante, estaConfigurado } = require('../utils/facturacionElectronica');
const { reenviarComprobante, guardarResultado } = require('../utils/sincronizarSunat');
const { requirePermiso, requireAccion, requireAlgunPermiso, tieneAccion, requireAccionSupervisor, tieneAccionSupervisor } = require('../utils/permisos');
const { tieneTurnoAbierto } = require('../utils/cajaTurno');
const { siguienteNumero } = require('../utils/series');
const { resolverDescuentoPct } = require('../utils/descuentos');
const { resolverDescuentoItemPct } = require('../utils/promociones');
const { enviarComprobanteCliente } = require('../utils/correo');
const { usuarioAtribuible } = require('../utils/atribucion');
const { hoyPeru } = require('../utils/fechas');

const router = express.Router();
router.use(requireAuth);
router.use(resolveSucursal);

// Tipos de comprobante que este router emite (deben existir en series_config).
const TIPOS_COMPROBANTE = ['factura', 'boleta', 'nota_credito'];

function igvRate() {
  const row = db.prepare('SELECT igv_rate FROM empresa_config WHERE id = 1').get();
  return Number(row?.igv_rate) || 0.18;
}

// Tipos de Nota de Crédito que revierten una entrega física de mercadería
// (por eso devuelven stock); el resto son ajustes puramente financieros y
// no mueven inventario (descuentos, corrección de descripción, etc.).
const TIPOS_NOTA_DEVUELVEN_STOCK = ['anulacion_operacion', 'anulacion_error_ruc', 'devolucion_total', 'devolucion_item'];

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// Cuentas por cobrar es visible tanto desde Ventas como desde Caja y Bancos
// (pantalla "Cuentas por Cobrar" enlazada desde ambas), así que estos tres
// endpoints se registran ANTES del candado general `requirePermiso('ventas')`
// de más abajo. El toggle que Gerencia ve y edita en Configuración → Roles
// vive en Caja y Bancos → Cuentas por cobrar (ver ACCIONES_POR_MODULO.caja);
// también se acepta el de Ventas como respaldo por compatibilidad, para no
// quitarle el acceso a un rol que ya lo tuviera configurado ahí desde antes
// de que este toggle existiera en Caja.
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

// GET /api/invoices/deudas -> ventas "abonado" con saldo pendiente (cuentas por cobrar)
// Un cliente ("colaborador") suele comprar en varias sedes, así que
// cualquiera con permiso para ver cuentas por cobrar ve por defecto la
// deuda de TODAS las sedes juntas (mismo criterio que el Tablero de Ventas
// y Planillas: sedeFiltro) — no solo su propia deuda de pendiente, sino la
// de ese cliente en cualquier sede donde haya comprado — con un filtro
// opcional (sucursal_id) para acotar a una sede puntual si hace falta.
router.get('/deudas', requireVerCuentasPorCobrar, (req, res) => {
  const sucursalFiltro = req.query.sucursal_id ? Number(req.query.sucursal_id) : null;
  const rows = db.prepare(`
    SELECT i.id, i.tipo_comprobante, i.serie, i.numero, i.fecha_emision, i.moneda, i.total, i.monto_pagado,
           (i.total - i.monto_pagado) AS saldo,
           c.id AS client_id, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
           c.tipo_documento AS cliente_tipo_documento, c.telefono AS cliente_telefono,
           u.full_name AS vendedor_nombre, s.nombre AS sede_nombre
    FROM invoices i JOIN clients c ON c.id = i.client_id
    LEFT JOIN users u ON u.id = i.created_by
    JOIN sucursales s ON s.id = i.sucursal_id
    WHERE (? IS NULL OR i.sucursal_id = ?) AND i.forma_pago = 'abonado' AND i.estado = 'emitido'
      AND (i.total - i.monto_pagado) > 0.005
    ORDER BY i.fecha_emision ASC, i.id ASC
  `).all(sucursalFiltro, sucursalFiltro);
  res.json(rows.map((r) => ({ ...r, saldo: round2(r.saldo) })));
});

// GET /api/invoices/:id/cobros -> historial de abonos/cobros de una venta "abonado"
// Cualquiera con permiso para ver cuentas por cobrar puede consultar una
// deuda de cualquier sede (ver /deudas) — no solo las de su propia sede.
router.get('/:id/cobros', requireVerCuentasPorCobrar, (req, res) => {
  const invoice = db.prepare('SELECT id FROM invoices WHERE id = ?').get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  const rows = db.prepare(
    `SELECT co.*, u.full_name AS usuario_nombre FROM cobros co
     LEFT JOIN users u ON u.id = co.created_by
     WHERE co.invoice_id = ? ORDER BY co.id DESC`
  ).all(req.params.id);
  res.json(rows);
});

// POST /api/invoices/:id/cobros { monto, medio, observacion, fecha } ->
// registra un cobro contra el saldo pendiente. `fecha` es opcional (por
// defecto hoy) — ver fechaCobroValida. Cualquiera con permiso para
// registrar cobros puede cobrar una deuda de cualquier sede, no solo la
// propia — ver comentario de /deudas más arriba.
router.post('/:id/cobros', requireRegistrarCobro, (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  if (invoice.forma_pago !== 'abonado') {
    return res.status(400).json({ error: 'Este comprobante no es una venta abonada.' });
  }
  if (invoice.estado !== 'emitido') {
    return res.status(400).json({ error: 'El comprobante está anulado.' });
  }
  const { monto, medio, observacion, fecha } = req.body || {};
  if (!esMetodoPagoValido(medio)) {
    return res.status(400).json({ error: 'Selecciona un método de pago válido.' });
  }
  const fechaCobro = fechaCobroValida(fecha);
  if (!fechaCobro) {
    return res.status(400).json({ error: 'La fecha del cobro no es válida (no puede ser una fecha futura).' });
  }
  const saldoActual = round2(invoice.total - invoice.monto_pagado);
  const montoNum = round2(Number(monto || 0));
  if (montoNum <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0.' });
  if (montoNum > saldoActual + 0.005) {
    return res.status(400).json({ error: `El monto no puede superar el saldo pendiente (S/ ${saldoActual.toFixed(2)}).` });
  }
  const client = db.prepare('SELECT nombre FROM clients WHERE id = ?').get(invoice.client_id);
  const referenciaComprobante = `${invoice.serie}-${String(invoice.numero).padStart(6, '0')}`;

  const registrar = db.transaction(() => {
    db.prepare('UPDATE invoices SET monto_pagado = monto_pagado + ? WHERE id = ?').run(montoNum, invoice.id);
    db.prepare(
      `INSERT INTO cobros (invoice_id, monto, medio, observacion, fecha, created_by) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(invoice.id, montoNum, medio, observacion || null, fechaCobro, req.user?.id || null);
    // sucursal_id: la sede DUEÑA de la deuda (invoice.sucursal_id), no la
    // sede activa de quien registra el cobro — Gerencia puede cobrar una
    // deuda de cualquier sede sin tener que cambiar de sede primero, y el
    // ingreso debe cuadrar en el arqueo de Caja de la sede correcta. La
    // fecha es la elegida (fechaCobro), no necesariamente hoy — ver
    // fechaCobroValida.
    db.prepare(
      `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id, invoice_id)
       VALUES (?, 'ingreso', ?, 'cuentas_cobrar', ?, ?, ?, ?, ?)`
    ).run(fechaCobro, medio, montoNum, `Cobro - ${referenciaComprobante} - ${client?.nombre || ''}`, req.user?.id || null, invoice.sucursal_id, invoice.id);
  });
  registrar();

  const updated = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id);
  res.json({ ...updated, saldo: round2(updated.total - updated.monto_pagado) });
});

router.use(requirePermiso('ventas'));

// GET /api/invoices/siguiente-numero?tipo=factura -> { serie, numero } sugerido para el formulario
router.get('/siguiente-numero', (req, res) => {
  const tipo = req.query.tipo;
  if (!TIPOS_COMPROBANTE.includes(tipo)) return res.status(400).json({ error: 'tipo invalido.' });
  const sugerido = siguienteNumero(tipo, req.sucursalId);
  res.json(sugerido);
});

// GET /api/invoices/entrenadores — empleados operativos activos de la sede
// actual (Trainers, Supervisores, Vendedores y Gerencia) a quienes se les
// puede atribuir una venta, para el selector "Atribuir venta a" en
// RegistroVenta.jsx (y la reatribución en Invoices.jsx). Incluye tanto
// empleados con usuario real como los registros operativos sin login (ver
// /api/users/operativos) — a todos se les puede atribuir una venta para que
// alimente su Ranking correspondiente en el Tablero de Ventas (Gerencia no
// tiene Ranking propio, pero puede recibir la atribución igual). Se excluye
// al propio usuario que llama: para atribuirse la venta a sí mismo ya está
// la opción por defecto "Yo (vendedor)", no hace falta que se vea listado
// aparte. Sin permiso de Gerencia (a diferencia de /api/users): cualquier
// vendedor que registra una venta debe poder ver esta lista, no solo
// administrar empleados.
router.get('/entrenadores', (req, res) => {
  const entrenadores = db.prepare(
    `SELECT id, full_name, categoria_staff, role FROM users
     WHERE activo = 1
       AND (categoria_staff IN ('trainer', 'supervisor', 'vendedor') OR role = 'gerencia')
       AND (sucursal_id IS NULL OR sucursal_id = ?)
       AND id != ?
     ORDER BY full_name ASC`
  ).all(req.sucursalId, req.user.id);
  res.json(entrenadores);
});

// GET /api/invoices/buscar?tipo=&serie=&numero= -> comprobante original (para Nota de Credito -> Recuperar)
router.get('/buscar', (req, res) => {
  const { tipo, serie, numero } = req.query;
  const invoice = db.prepare(
    `SELECT i.*, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
            c.tipo_documento AS cliente_tipo_documento, c.direccion AS cliente_direccion
     FROM invoices i JOIN clients c ON c.id = i.client_id
     WHERE i.tipo_comprobante = ? AND i.serie = ? AND i.numero = ? AND i.sucursal_id = ?`
  ).get(tipo, serie, Number(numero), req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'No se encontró un comprobante con esos datos.' });
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id);
  res.json({ ...invoice, items });
});

// GET /api/invoices?tipo=&estado=&client_id=&from=&to=&q=
router.get('/', (req, res) => {
  const { tipo, estado, client_id, from, to, q, forma_pago } = req.query;
  let sql = `
    SELECT i.*, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
           u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
    FROM invoices i
    JOIN clients c ON c.id = i.client_id
    LEFT JOIN users u ON u.id = i.created_by
    LEFT JOIN users au ON au.id = i.atribuido_a
    WHERE i.sucursal_id = ?
  `;
  const params = [req.sucursalId];
  if (tipo) {
    sql += ' AND i.tipo_comprobante = ?'; params.push(tipo);
  }
  if (estado) { sql += ' AND i.estado = ?'; params.push(estado); }
  if (client_id) { sql += ' AND i.client_id = ?'; params.push(client_id); }
  if (from) { sql += ' AND date(i.fecha_emision) >= date(?)'; params.push(from); }
  if (to) { sql += ' AND date(i.fecha_emision) <= date(?)'; params.push(to); }
  if (forma_pago) { sql += ' AND i.forma_pago = ?'; params.push(forma_pago); }
  if (q) {
    sql += ' AND (c.nombre LIKE ? OR c.numero_documento LIKE ? OR i.serie LIKE ? OR CAST(i.numero AS TEXT) LIKE ?)';
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY i.fecha_emision DESC, i.id DESC';
  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

router.get('/:id', (req, res) => {
  const invoice = db.prepare(
    `SELECT i.*, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
            c.tipo_documento AS cliente_tipo_documento, c.direccion AS cliente_direccion
     FROM invoices i JOIN clients c ON c.id = i.client_id WHERE i.id = ? AND i.sucursal_id = ?`
  ).get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(req.params.id);
  res.json({ ...invoice, items });
});

// POST /:id/sincronizar-sunat -> pone al día el estado de este comprobante
// con el OSE. Existe porque hoy sunat_estado solo se graba una vez, al
// emitir, y dos cosas distintas pueden quedar sin resolver ahí para siempre
// si nadie vuelve a actuar:
//   - 'pendiente': sí se envió, pero SUNAT aún no había respondido (normal,
//     se confirman al día siguiente) -> solo hay que volver a CONSULTAR.
//   - 'error': ni siquiera llegó a enviarse (Nubefact/SUNAT caídos, sin
//     internet) -> hay que REENVIAR. Esto es seguro para la numeración: la
//     fila ya existe con su serie/número desde el primer intento, reenviar
//     solo repite la llamada al OSE con esos mismos datos — nunca genera ni
//     consume un número nuevo.
// Botón manual, además del job automático (ver utils/sincronizarSunat.js).
router.post('/:id/sincronizar-sunat', async (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  if (invoice.estado === 'anulado') {
    return res.status(400).json({ error: 'Este comprobante está anulado — no se puede reenviar ni volver a consultar con SUNAT.' });
  }
  if (invoice.modo_emision !== 'real') {
    return res.status(400).json({ error: 'Este comprobante no se envió realmente a SUNAT (modo simulado).' });
  }
  let resultado;
  if (invoice.sunat_estado === 'error') {
    resultado = await reenviarComprobante(invoice.id); // ya deja guardado el resultado
  } else {
    resultado = await consultarComprobante(invoice);
    if (resultado) guardarResultado(invoice, resultado); // consultarComprobante no guarda por su cuenta
  }
  if (!resultado) {
    return res.status(502).json({ error: 'No se pudo comunicar con el OSE. Intenta de nuevo en un momento.' });
  }
  res.json(db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id));
});

const CLIENTE_GENERICO_DOCUMENTO = '10000000'; // "CLIENTES VARIOS", sembrado en db.js

// El único valor "especial" que no es un método de pago real (venta a
// crédito). Todo lo demás sale del catálogo dinámico de metodos_pago.
function esMetodoPagoValido(codigo) {
  if (!codigo) return false;
  return !!db.prepare('SELECT 1 FROM metodos_pago WHERE codigo = ? AND activo = 1').get(codigo);
}

// Fecha "de negocio" opcional de un cobro (ver cobros.fecha) — a pedido:
// por defecto es hoy, pero se puede elegir una fecha pasada (p.ej. un cobro
// que ya se hizo antes y recién se está poniendo al día en el sistema). Es
// la fecha que cuenta para el cuadre de Caja de ese día, no el momento real
// en que se registra (ver created_at). Nunca una fecha futura: no se puede
// cobrar algo que todavía no se ha cobrado. null = fecha inválida.
function fechaCobroValida(fecha) {
  const hoy = hoyPeru();
  if (!fecha) return hoy;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || fecha > hoy) return null;
  return fecha;
}

router.post('/', async (req, res) => {
  // Toda la función queda bajo un único try/catch: antes había dos "throw
  // err" (más abajo, en la resolución de descuentos) que re-lanzaban sin que
  // nada los atrapara, y el await a emitirComprobante tampoco tenía
  // protección propia — cualquiera de los dos podía quedar como una promesa
  // rechazada sin manejar en este endpoint (el que registra cada venta), con
  // el mismo riesgo que las rutas de PDF/OCR ya corregidas. Los catch
  // internos de más abajo siguen resolviendo sus casos específicos (código
  // de estado correcto); este es solo la red de seguridad para todo lo demás.
  try {
  const {
    tipo_comprobante, client_id, items, moneda, observaciones, fecha_emision, forma_pago,
    numero: numeroManual, descuento_global_pct, descuento_id,
    modifica_tipo, modifica_serie, modifica_numero, tipo_nota,
    monto_pagado: montoPagadoBody, medio_abono, pagos, atribuido_a_id,
  } = req.body || {};

  if (!['factura', 'boleta', 'nota_credito'].includes(tipo_comprobante)) {
    return res.status(400).json({ error: 'tipo_comprobante invalido. Use factura, boleta o nota_credito.' });
  }
  if (!tieneAccion(req.user, 'ventas', tipo_comprobante)) {
    return res.status(403).json({ error: 'No tienes permiso para emitir este tipo de comprobante.' });
  }
  // Emitir una venta (Boleta/Factura) requiere haber abierto el turno de
  // caja del día (pantalla Planillas) — una Nota de Crédito no queda
  // bloqueada, porque es una corrección/reversión de una venta ya hecha, no
  // una venta nueva. Gerencia/Supervisor quedan exentos (ver
  // utils/cajaTurno.js).
  if (['factura', 'boleta'].includes(tipo_comprobante) && !tieneAccionSupervisor(req.user, 'sin_turno_caja') && !tieneTurnoAbierto(req.user.id, req.sucursalId)) {
    return res.status(403).json({ error: 'Debes abrir tu turno de caja (pantalla Planillas) antes de emitir una venta.' });
  }
  if (!client_id) return res.status(400).json({ error: 'client_id es requerido.' });
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Debe incluir al menos un item.' });
  }
  for (const it of items) {
    const cantidad = Number(it.cantidad);
    const precio = Number(it.precio_unitario);
    if (!Number.isFinite(cantidad) || cantidad <= 0) {
      return res.status(400).json({ error: 'La cantidad de cada ítem debe ser mayor a 0.' });
    }
    if (!Number.isFinite(precio) || precio < 0) {
      return res.status(400).json({ error: 'El precio unitario de cada ítem no puede ser negativo.' });
    }
  }
  // Las ventas a crédito (fiado) ya no se registran como Factura/Boleta —
  // solo existen como Nota de Venta Interna (sin IGV), ver routes/notasVenta.js.
  // Se mantienen /deudas y /cobros de más arriba para servir las ventas
  // "abonado" que ya existían antes de este cambio.
  if (forma_pago === 'abonado') {
    return res.status(400).json({ error: 'Las ventas a crédito (fiado) ya no se registran como Factura/Boleta — usa "Nota de Venta Interna".' });
  }
  const esMixto = forma_pago === 'mixto';
  if (forma_pago && forma_pago !== 'mixto' && !esMetodoPagoValido(forma_pago)) {
    return res.status(400).json({ error: 'forma_pago invalida. Debe ser un método de pago activo o "mixto".' });
  }
  // Pago mixto: la venta queda pagada por completo (no es crédito), solo que
  // repartida entre 2+ métodos reales (ej. S/ 50 en efectivo + el resto por
  // Yape) — cada uno se registra como su propio cobro/movimiento de caja.
  let pagosMixto = [];
  if (esMixto) {
    if (!Array.isArray(pagos) || pagos.length < 2) {
      return res.status(400).json({ error: 'Un pago mixto necesita al menos dos métodos de pago.' });
    }
    for (const p of pagos) {
      if (!esMetodoPagoValido(p?.medio)) {
        return res.status(400).json({ error: 'Uno de los métodos de pago del pago mixto no es válido.' });
      }
      if (!(Number(p.monto) > 0)) {
        return res.status(400).json({ error: 'Cada monto del pago mixto debe ser mayor a 0.' });
      }
    }
    pagosMixto = pagos.map((p) => ({ medio: p.medio, monto: round2(Number(p.monto)) }));
  }

  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado.' });

  // atribuido_a_id: quien registra la venta puede elegir que cuente para
  // otro Trainer, Supervisor, Vendedor o Gerencia de su misma sede en vez
  // de para él mismo, solo para el ranking del Tablero de Ventas (ver
  // comentario de la columna en db.js).
  let atribuidoA = null;
  // atribucion_tipo='referido': se eligió a esta persona AQUÍ, al registrar
  // la venta — a diferencia de una reasignación posterior desde la tabla de
  // Ventas (ver PUT /:id/atribuido-a más abajo, que graba 'regalo'). Permite
  // a Gerencia distinguir después cuántas ventas le "regaló" a un
  // entrenador de cuántas el entrenador de verdad refirió.
  let atribucionTipo = null;
  if (atribuido_a_id) {
    const entrenador = usuarioAtribuible(atribuido_a_id, req.sucursalId);
    if (!entrenador) {
      return res.status(400).json({ error: 'La persona seleccionada no existe o no pertenece a esta sede.' });
    }
    atribuidoA = entrenador.id;
    atribucionTipo = 'referido';
  }

  if (tipo_comprobante === 'factura' && client.tipo_documento !== 'RUC') {
    return res.status(400).json({ error: 'Para emitir factura el cliente debe tener RUC.' });
  }

  // Una nota de crédito solo puede emitirse contra un comprobante real, vigente
  // (no anulado) y que no sea a su vez otra nota de crédito — de lo contrario
  // cualquiera podría fabricar una nota de crédito "de la nada" por cualquier
  // monto, sin respaldo, lo cual es fraude contable.
  let notaCreditoOriginal = null;
  if (tipo_comprobante === 'nota_credito') {
    if (!modifica_tipo || !modifica_serie || !modifica_numero) {
      return res.status(400).json({ error: 'Debe indicar el comprobante que esta nota de crédito modifica (tipo, serie y número).' });
    }
    notaCreditoOriginal = db.prepare(
      `SELECT * FROM invoices WHERE tipo_comprobante = ? AND serie = ? AND numero = ? AND sucursal_id = ?`
    ).get(modifica_tipo, modifica_serie, Number(modifica_numero), req.sucursalId);
    if (!notaCreditoOriginal) {
      return res.status(400).json({ error: 'El comprobante que intenta modificar no existe en esta sede.' });
    }
    if (notaCreditoOriginal.tipo_comprobante === 'nota_credito') {
      return res.status(400).json({ error: 'No se puede emitir una nota de crédito sobre otra nota de crédito.' });
    }
    if (notaCreditoOriginal.estado === 'anulado') {
      return res.status(400).json({ error: 'El comprobante que intenta modificar está anulado.' });
    }
    // La nota de crédito hereda la atribución del comprobante que modifica —
    // no tiene sentido que el vendedor que la emite elija a mano a quién
    // "restarle" la venta; debe restarse a quien se la llevó originalmente.
    atribuidoA = notaCreditoOriginal.atribuido_a;
    atribucionTipo = notaCreditoOriginal.atribucion_tipo;
  }

  const esAbonado = forma_pago === 'abonado';
  if (esAbonado && client.numero_documento === CLIENTE_GENERICO_DOCUMENTO) {
    return res.status(400).json({ error: 'Para una venta abonada selecciona un cliente real — no puede quedar a nombre de "Clientes Varios".' });
  }
  let medioAbono = null;
  if (esAbonado && Number(montoPagadoBody || 0) > 0) {
    if (!esMetodoPagoValido(medio_abono)) {
      return res.status(400).json({ error: 'Selecciona un método de pago válido para el abono.' });
    }
    medioAbono = medio_abono;
  }

  // El % de descuento global nunca se acepta a mano — solo se resuelve a
  // partir de un descuento_id vigente (Configuración → Descuentos). Ignora
  // descuento_global_pct si lo mandan: solo existe en el body por
  // compatibilidad con /preview-pdf, que no persiste nada.
  let descuentoGlobalPct;
  try {
    descuentoGlobalPct = resolverDescuentoPct(descuento_id, req.sucursalId);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  const tasaIgv = igvRate();
  let totalBruto = 0;
  let igvBruto = 0;
  // El % de descuento de una línea nunca se acepta a mano (ni de Gerencia):
  // solo puede venir de una Oferta/Combo vigente en Promociones. Se
  // recalcula aquí a partir de promocion_id, ignorando lo que mande el
  // cliente — ver utils/promociones.js::resolverDescuentoItemPct.
  let preparedItems;
  try {
    preparedItems = items.map((it) => {
    const cantidad = Number(it.cantidad || 1);
    const precio_unitario = Number(it.precio_unitario || 0);
    const descuentoPct = resolverDescuentoItemPct(it.promocion_id, req.sucursalId, it.product_id);
    const lineBruta = cantidad * precio_unitario;
    const lineNeta = round2(lineBruta - lineBruta * (descuentoPct / 100));

    const prod = it.product_id ? db.prepare('SELECT afectacion_igv FROM products WHERE id = ?').get(it.product_id) : null;
    const gravado = !prod || prod.afectacion_igv === 'gravado' || prod.afectacion_igv === 'gratuito';
    const subtotalLinea = gravado ? round2(lineNeta / (1 + tasaIgv)) : lineNeta;
    const igvLinea = gravado ? round2(lineNeta - subtotalLinea) : 0;

    totalBruto += lineNeta;
    igvBruto += igvLinea;

    return {
      product_id: it.product_id || null,
      descripcion: it.descripcion || '',
      cantidad,
      precio_unitario,
      descuento_pct: descuentoPct,
      subtotal: lineNeta,
      igv_item: igvLinea,
      promocion_id: it.promocion_id || null,
    };
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  totalBruto = round2(totalBruto);
  igvBruto = round2(igvBruto);
  const total = round2(totalBruto * (1 - descuentoGlobalPct / 100));
  const ratio = totalBruto > 0 ? total / totalBruto : 1;
  const igv = round2(igvBruto * ratio);
  const subtotal = round2(total - igv);

  // El descuento global se aplica proporcionalmente a cada línea, para que la
  // suma de invoice_items (impresa en el PDF y enviada a SUNAT/Nubefact)
  // reconcilie con el total del comprobante en vez de quedar con los importes
  // "brutos" pre-descuento.
  if (descuentoGlobalPct > 0) {
    for (const it of preparedItems) {
      it.subtotal = round2(it.subtotal * ratio);
      it.igv_item = round2(it.igv_item * ratio);
    }
  }

  // El monto de una nota de crédito no puede superar lo que aún queda
  // disponible del comprobante original (su total menos lo ya acreditado por
  // notas de crédito previas vigentes) — evita sobre-acreditar o vaciar el
  // mismo comprobante varias veces.
  if (tipo_comprobante === 'nota_credito') {
    const yaAcreditado = db.prepare(
      `SELECT COALESCE(SUM(total), 0) AS suma FROM invoices
       WHERE tipo_comprobante = 'nota_credito' AND estado = 'emitido'
         AND modifica_tipo = ? AND modifica_serie = ? AND modifica_numero = ? AND sucursal_id = ?`
    ).get(modifica_tipo, modifica_serie, Number(modifica_numero), req.sucursalId).suma;
    const disponible = round2(notaCreditoOriginal.total - yaAcreditado);
    if (total > disponible + 0.01) {
      return res.status(400).json({
        error: `El monto de la nota de crédito (S/ ${total.toFixed(2)}) supera el saldo disponible del comprobante original (S/ ${disponible.toFixed(2)}).`,
      });
    }
  }

  if (esMixto) {
    const sumaPagos = round2(pagosMixto.reduce((s, p) => s + p.monto, 0));
    if (Math.abs(sumaPagos - total) > 0.01) {
      return res.status(400).json({ error: `La suma de los pagos (S/ ${sumaPagos.toFixed(2)}) debe ser igual al total (S/ ${total.toFixed(2)}).` });
    }
  }
  // Para efectivo/tarjeta/banco se asume pagado por completo (igual que
  // siempre). Para "abonado" es lo que el cliente entregó ahora (puede ser
  // 0 hasta el total) — el resto queda como saldo pendiente.
  const montoPagado = esAbonado ? Math.min(total, Math.max(0, round2(Number(montoPagadoBody || 0)))) : total;

  const { serie, numero: numeroSugerido } = siguienteNumero(tipo_comprobante, req.sucursalId);
  const fechaEmisionFinal = fecha_emision || hoyPeru();

  const insertAll = db.transaction(() => {
    const numero = numeroManual ? Number(numeroManual) : numeroSugerido;
    const info = db.prepare(
      `INSERT INTO invoices (
         tipo_comprobante, serie, numero, client_id, created_by, fecha_emision, moneda,
         subtotal, igv, descuento_global_pct, total, estado, observaciones, forma_pago, monto_pagado,
         modifica_tipo, modifica_serie, modifica_numero, tipo_nota, sucursal_id, atribuido_a, descuento_id, atribucion_tipo
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'emitido', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tipo_comprobante,
      serie,
      numero,
      client_id,
      req.user?.id || null,
      fechaEmisionFinal,
      moneda || 'PEN',
      subtotal,
      igv,
      descuentoGlobalPct,
      total,
      observaciones || null,
      forma_pago || 'efectivo',
      montoPagado,
      tipo_comprobante === 'nota_credito' ? (modifica_tipo || null) : null,
      tipo_comprobante === 'nota_credito' ? (modifica_serie || null) : null,
      tipo_comprobante === 'nota_credito' && modifica_numero ? Number(modifica_numero) : null,
      tipo_comprobante === 'nota_credito' ? (tipo_nota || null) : null,
      req.sucursalId,
      atribuidoA,
      descuento_id || null,
      atribucionTipo
    );
    const invoiceId = info.lastInsertRowid;
    const insertItem = db.prepare(
      `INSERT INTO invoice_items (invoice_id, product_id, descripcion, cantidad, precio_unitario, descuento_pct, subtotal, igv_item, promocion_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const referenciaComprobante = `${serie}-${String(numero).padStart(6, '0')}`;

    for (const it of preparedItems) {
      const itemInfo = insertItem.run(
        invoiceId, it.product_id, it.descripcion, it.cantidad, it.precio_unitario, it.descuento_pct, it.subtotal, it.igv_item, it.promocion_id
      );
      const invoiceItemId = itemInfo.lastInsertRowid;

      if (it.product_id) {
        if (tipo_comprobante === 'nota_credito') {
          if (TIPOS_NOTA_DEVUELVEN_STOCK.includes(tipo_nota)) {
            incrementarStock(it.product_id, it.cantidad, {
              tipoMovimiento: 'nota_credito_devolucion',
              motivo: `Nota de crédito - devolución de stock (${tipo_nota})`,
              referencia: referenciaComprobante,
              userId: req.user?.id,
              sucursalId: req.sucursalId,
            });
          }
          // Para notas de crédito puramente financieras (descuentos, corrección,
          // bonificación, etc.) no se mueve stock: la mercadería ya fue entregada.
        } else {
          consumirStock(it.product_id, it.cantidad, {
            tipoMovimiento: 'venta',
            motivo: `Venta - ${tipo_comprobante}`,
            referencia: referenciaComprobante,
            userId: req.user?.id,
            invoiceItemId,
            sucursalId: req.sucursalId,
          });
        }
      }
    }

    // Abono inicial de una venta "abonado": queda registrado en el historial
    // de cobros de esa venta y como ingreso real en Caja (cuentas_cobrar) —
    // el resto del total queda pendiente en /invoices/deudas.
    if (esAbonado && montoPagado > 0) {
      db.prepare(
        `INSERT INTO cobros (invoice_id, monto, medio, observacion, created_by) VALUES (?, ?, ?, ?, ?)`
      ).run(invoiceId, montoPagado, medioAbono, 'Abono al emitir la venta', req.user?.id || null);
      db.prepare(
        `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id, invoice_id)
         VALUES (?, 'ingreso', ?, 'cuentas_cobrar', ?, ?, ?, ?, ?)`
      ).run(fechaEmisionFinal, medioAbono, montoPagado, `Abono - ${referenciaComprobante} - ${client.nombre}`, req.user?.id || null, req.sucursalId, invoiceId);
    }

    // Pago mixto: la venta ya está pagada por completo, pero repartida entre
    // varios métodos — cada tramo queda como su propio cobro y como ingreso
    // de Caja (categoria 'ventas') para que el arqueo por método cuadre.
    if (esMixto) {
      const insertCobro = db.prepare(
        `INSERT INTO cobros (invoice_id, monto, medio, observacion, created_by) VALUES (?, ?, ?, ?, ?)`
      );
      const insertCajaMov = db.prepare(
        `INSERT INTO caja_movimientos (fecha, tipo, medio, categoria, monto, descripcion, created_by, sucursal_id, invoice_id)
         VALUES (?, 'ingreso', ?, 'ventas', ?, ?, ?, ?, ?)`
      );
      for (const p of pagosMixto) {
        insertCobro.run(invoiceId, p.monto, p.medio, 'Pago mixto', req.user?.id || null);
        insertCajaMov.run(fechaEmisionFinal, p.medio, p.monto, `Venta (pago mixto) - ${referenciaComprobante} - ${client.nombre}`, req.user?.id || null, req.sucursalId, invoiceId);
      }
    }
    return invoiceId;
  });

  let invoiceId;
  try {
    invoiceId = insertAll();
  } catch (err) {
    if (err instanceof StockInsuficienteError) {
      return res.status(409).json({ error: err.message });
    }
    throw err;
  }
  let invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  let invoiceItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoiceId);

  // La venta ya quedó confirmada localmente (stock, kardex, numeración) antes
  // de intentar el envío a SUNAT: un fallo del OSE no debe perder la venta,
  // solo queda registrada como no validada (sunat_estado='error').
  if (estaConfigurado()) {
    const itemsConCodigo = invoiceItems.map((it) => {
      const prod = it.product_id ? db.prepare('SELECT codigo, afectacion_igv FROM products WHERE id = ?').get(it.product_id) : null;
      return { ...it, codigo_producto: prod?.codigo || null, afectacion_igv: prod?.afectacion_igv || null };
    });
    const resultado = await emitirComprobante(invoice, itemsConCodigo, client);
    db.prepare(
      `UPDATE invoices SET modo_emision = ?, sunat_estado = ?, sunat_hash = ?, sunat_pdf_url = ?,
       sunat_xml_url = ?, sunat_cdr_url = ?, sunat_mensaje = ? WHERE id = ?`
    ).run(
      resultado.modo_emision || 'real',
      resultado.sunat_estado || null,
      resultado.sunat_hash || null,
      resultado.sunat_pdf_url || null,
      resultado.sunat_xml_url || null,
      resultado.sunat_cdr_url || null,
      resultado.sunat_mensaje || null,
      invoiceId
    );
    invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  }

  res.status(201).json({ ...invoice, items: invoiceItems });
  // Correo al cliente con el PDF adjunto — después de responder, nunca con
  // await: si falla o tarda no debe demorar ni tumbar el registro de venta.
  enviarComprobanteCliente(invoiceId, req.sucursalId).catch(() => {});
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err instanceof StockInsuficienteError) return res.status(409).json({ error: err.message });
    console.error('Error al registrar la venta:', err);
    res.status(500).json({ error: 'No se pudo registrar la venta. Intenta de nuevo.' });
  }
});

// POST /api/invoices/preview-pdf -> genera un PDF de vista previa con el
// diseño real del comprobante, a partir de los datos que el usuario ya tiene
// cargados en el formulario. No guarda nada: no consume numeración, no
// descuenta stock, no registra cobros. Se usa antes de confirmar la emisión.
router.post('/preview-pdf', async (req, res) => {
  const {
    tipo_comprobante, client_id, items, moneda, observaciones, fecha_emision,
    forma_pago, numero, serie, descuento_global_pct, monto_pagado, medio_abono, pagos,
  } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Agrega al menos un producto para previsualizar.' });
  }

  const client = client_id ? db.prepare('SELECT * FROM clients WHERE id = ?').get(client_id) : null;
  const descuentoGlobalPct = Math.min(100, Math.max(0, Number(descuento_global_pct || 0)));

  const tasaIgvPreview = igvRate();
  let totalBruto = 0;
  let igvBruto = 0;
  const preparedItems = items.map((it) => {
    const cantidad = Number(it.cantidad || 1);
    const precio_unitario = Number(it.precio_unitario || 0);
    const descuentoPct = Math.min(100, Math.max(0, Number(it.descuento_pct || 0)));
    const lineBruta = cantidad * precio_unitario;
    const lineNeta = round2(lineBruta - lineBruta * (descuentoPct / 100));
    const prod = it.product_id ? db.prepare('SELECT afectacion_igv, codigo, unidad FROM products WHERE id = ?').get(it.product_id) : null;
    const gravado = !prod || prod.afectacion_igv === 'gravado' || prod.afectacion_igv === 'gratuito';
    const subtotalLinea = gravado ? round2(lineNeta / (1 + tasaIgvPreview)) : lineNeta;
    const igvLinea = gravado ? round2(lineNeta - subtotalLinea) : 0;
    totalBruto += lineNeta;
    igvBruto += igvLinea;
    return {
      descripcion: it.descripcion || '', cantidad, precio_unitario, descuento_pct: descuentoPct,
      subtotal: lineNeta, igv_item: igvLinea, codigo: prod?.codigo || null, unidad: prod?.unidad || 'NIU',
    };
  });
  totalBruto = round2(totalBruto);
  igvBruto = round2(igvBruto);
  const total = round2(totalBruto * (1 - descuentoGlobalPct / 100));
  const ratio = totalBruto > 0 ? total / totalBruto : 1;
  const igv = round2(igvBruto * ratio);
  const subtotal = round2(total - igv);

  const esAbonado = forma_pago === 'abonado';
  const esMixto = forma_pago === 'mixto';
  const montoPagado = esAbonado ? Math.min(total, Math.max(0, round2(Number(monto_pagado || 0)))) : total;

  const sucursal = db.prepare('SELECT nombre, direccion FROM sucursales WHERE id = ?').get(req.sucursalId);
  const fechaFinal = fecha_emision || hoyPeru();

  const invoicePreview = {
    tipo_comprobante: ['factura', 'boleta', 'nota_credito', 'cotizacion'].includes(tipo_comprobante) ? tipo_comprobante : 'boleta',
    serie: serie || siguienteNumero(tipo_comprobante, req.sucursalId)?.serie || 'B001',
    numero: numero || 0,
    fecha_emision: fechaFinal,
    moneda: moneda || 'PEN',
    estado: 'emitido',
    forma_pago: forma_pago || 'efectivo',
    monto_pagado: montoPagado,
    modo_emision: 'simulado',
    sunat_estado: null,
    sunat_hash: null,
    cliente_nombre: client?.nombre || 'CLIENTE DE EJEMPLO',
    cliente_tipo_documento: client?.tipo_documento || '-',
    cliente_documento: client?.numero_documento || '-',
    cliente_direccion: client?.direccion || '',
    cliente_telefono: client?.telefono || '',
    cliente_referencia: client?.referencia || '',
    cliente_contacto: client?.contacto || '',
    vendedor_nombre: req.user?.full_name || '',
    sucursal_nombre: sucursal?.nombre || null,
    sucursal_direccion: sucursal?.direccion || null,
    subtotal, igv, total,
    observaciones: observaciones || '',
  };

  let cobrosPreview = [];
  if (esAbonado && montoPagado > 0) {
    cobrosPreview = [{ monto: montoPagado, medio: medio_abono || 'efectivo', created_at: fechaFinal }];
  } else if (esMixto && Array.isArray(pagos)) {
    cobrosPreview = pagos
      .filter((p) => p && p.medio && Number(p.monto) > 0)
      .map((p) => ({ monto: Number(p.monto), medio: p.medio, created_at: fechaFinal }));
  }

  let doc;
  try {
    doc = await buildInvoicePdf(invoicePreview, preparedItems, cobrosPreview);
  } catch (err) {
    console.error('Error generando la vista previa del PDF:', err);
    return res.status(500).json({ error: 'No se pudo generar la vista previa del comprobante.' });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="vista-previa.pdf"');
  doc.pipe(res);
  doc.end();
});

router.post('/:id/anular', requireAccion('ventas', 'anular_comprobante'), (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  if (invoice.estado === 'anulado') {
    return res.status(400).json({ error: 'El comprobante ya esta anulado.' });
  }
  // A quien anula se le pide por qué, para que quede registrado el motivo
  // real (no solo que "se anuló") — ver columna motivo_anulacion en db.js.
  const motivo = (req.body?.motivo || '').toString().trim();
  if (!motivo) return res.status(400).json({ error: 'Debes indicar el motivo de la anulación.' });

  const referenciaComprobante = `${invoice.serie}-${String(invoice.numero).padStart(6, '0')}`;
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(req.params.id);
  const esNotaCreditoConDevolucion = invoice.tipo_comprobante === 'nota_credito' && TIPOS_NOTA_DEVUELVEN_STOCK.includes(invoice.tipo_nota);
  const esNotaCreditoFinanciera = invoice.tipo_comprobante === 'nota_credito' && !esNotaCreditoConDevolucion;

  // Si la nota de crédito devolvió stock al emitirse, anularla debe revertir esa
  // devolución; para eso hace falta que exista stock suficiente para descontar
  // EN ESTA SEDE. Se acumula por producto (no línea por línea) porque un mismo
  // producto puede aparecer en más de un ítem de la nota — validar cada línea
  // contra la misma lectura de stock sin acumular permitiría vaciar el stock
  // por debajo de cero.
  if (esNotaCreditoConDevolucion) {
    const requeridoPorProducto = new Map();
    for (const it of items) {
      if (!it.product_id) continue;
      requeridoPorProducto.set(it.product_id, (requeridoPorProducto.get(it.product_id) || 0) + it.cantidad);
    }
    for (const [productId, cantidadRequerida] of requeridoPorProducto) {
      const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
      if (!prod || prod.tipo !== 'producto' || prod.stock === null) continue;
      const disponibleSede = getStockSucursal(productId, invoice.sucursal_id);
      if (disponibleSede < cantidadRequerida) {
        return res.status(409).json({
          error: `No se puede anular: ${prod.nombre} ya no tiene stock suficiente en esta sede (parte de esa devolución ya fue vendida o trasladada).`,
        });
      }
    }
  }

  const anular = db.transaction(() => {
    db.prepare("UPDATE invoices SET estado = 'anulado', motivo_anulacion = ? WHERE id = ?").run(motivo, req.params.id);

    for (const it of items) {
      if (!it.product_id) continue;
      const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id);
      if (!prod || prod.tipo !== 'producto' || prod.stock === null) continue;

      if (esNotaCreditoFinanciera) {
        // Ajuste puramente financiero: nunca movió stock, tampoco al anularla.
        continue;
      }

      if (esNotaCreditoConDevolucion) {
        db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(it.cantidad, it.product_id);
        const nuevoStock = db.prepare('SELECT stock FROM products WHERE id = ?').get(it.product_id).stock;
        ajustarStockSucursal(it.product_id, invoice.sucursal_id, -it.cantidad);
        db.prepare(
          `INSERT INTO stock_movements (product_id, tipo, cantidad, stock_resultante, motivo, referencia, created_by, sucursal_id)
           VALUES (?, 'anulacion', ?, ?, 'Anulación de nota de crédito (revierte devolución)', ?, ?, ?)`
        ).run(it.product_id, -it.cantidad, nuevoStock, referenciaComprobante, req.user?.id || null, invoice.sucursal_id);
        continue;
      }

      // Factura/Boleta: restaurar exactamente los lotes/series de donde se descontó esta venta
      const itemLotes = db.prepare('SELECT * FROM invoice_item_lotes WHERE invoice_item_id = ?').all(it.id);
      for (const il of itemLotes) {
        db.prepare('UPDATE lotes SET cantidad_actual = cantidad_actual + ? WHERE id = ?').run(il.cantidad, il.lote_id);
      }
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(it.cantidad, it.product_id);
      const nuevoStock = db.prepare('SELECT stock FROM products WHERE id = ?').get(it.product_id).stock;
      ajustarStockSucursal(it.product_id, invoice.sucursal_id, it.cantidad);
      db.prepare(
        `INSERT INTO stock_movements (product_id, lote_id, tipo, cantidad, stock_resultante, motivo, referencia, created_by, sucursal_id)
         VALUES (?, ?, 'anulacion', ?, ?, 'Anulación de comprobante', ?, ?, ?)`
      ).run(it.product_id, itemLotes[0]?.lote_id || null, it.cantidad, nuevoStock, referenciaComprobante, req.user?.id || null, invoice.sucursal_id);
    }
  });
  anular();

  const updated = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  res.json(updated);
});

// PUT /api/invoices/:id/atribuido-a { atribuido_a_id } — Gerencia o un
// Supervisor puede corregir, después de emitida, a nombre de quién cuenta
// la venta en el Tablero de Ventas (ver el mismo criterio en POST /,
// donde el propio vendedor lo elige al emitir). atribuido_a_id vacío
// revierte la venta al vendedor que la registró (created_by).
router.put('/:id/atribuido-a', requireAccionSupervisor('reatribuir_venta', 'No tienes permiso para reatribuir esta venta.'), (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  if (invoice.estado === 'anulado') {
    return res.status(400).json({ error: 'No se puede reatribuir un comprobante anulado.' });
  }
  const { atribuido_a_id } = req.body || {};
  let atribuidoA = null;
  // A diferencia de POST / (donde el propio vendedor elige el atribuido al
  // emitir — 'referido'), esto es SIEMPRE una reasignación posterior, así
  // que se graba como 'regalo': esta venta no la refirió el entrenador, se
  // hizo en tienda y Gerencia decidió después que cuente para él. Ver el
  // comentario de la columna en db.js.
  let atribucionTipo = null;
  if (atribuido_a_id) {
    const entrenador = usuarioAtribuible(atribuido_a_id, invoice.sucursal_id);
    if (!entrenador) {
      return res.status(400).json({ error: 'La persona seleccionada no existe o no pertenece a esta sede.' });
    }
    atribuidoA = entrenador.id;
    atribucionTipo = 'regalo';
  }
  db.prepare('UPDATE invoices SET atribuido_a = ?, atribucion_tipo = ? WHERE id = ?').run(atribuidoA, atribucionTipo, req.params.id);
  const updated = db.prepare(
    `SELECT i.*, u.full_name AS vendedor_nombre, au.full_name AS atribuido_nombre
     FROM invoices i LEFT JOIN users u ON u.id = i.created_by LEFT JOIN users au ON au.id = i.atribuido_a
     WHERE i.id = ?`
  ).get(req.params.id);
  res.json(updated);
});

// PUT /api/invoices/:id/forma-pago { forma_pago } — corrige, después de
// emitida, la forma de pago de una venta al contado (ej. el cajero marcó
// "POS" por error y en realidad fue "Yape"). Esto también corrige el
// cuadre de caja del día, que suma directo por invoices.forma_pago (ver
// utils/cajaCalculos.js), así que de paso arregla el descuadre que dejó el
// error. Solo entre métodos de pago simples: "abonado" tiene su propio
// flujo (cobros, tope de crédito, Cuentas por Cobrar) y "mixto" su propio
// desglose (tabla pagos) — ninguno de los dos se edita desde acá, hay que
// anular y volver a emitir si se equivocaron con esos.
router.put('/:id/forma-pago', requireAccionSupervisor('editar_forma_pago', 'No tienes permiso para editar la forma de pago de esta venta.'), (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND sucursal_id = ?').get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  if (invoice.estado === 'anulado') {
    return res.status(400).json({ error: 'No se puede editar la forma de pago de un comprobante anulado.' });
  }
  if (invoice.forma_pago === 'abonado' || invoice.forma_pago === 'mixto') {
    return res.status(400).json({ error: 'Esta venta es "abonado" o "mixto" — no se puede corregir desde acá, hay que anularla y volver a emitirla.' });
  }
  const { forma_pago } = req.body || {};
  if (forma_pago === 'abonado' || forma_pago === 'mixto') {
    return res.status(400).json({ error: 'No se puede cambiar a "abonado" o "mixto" desde acá — anula el comprobante y vuelve a emitirlo con la forma de pago correcta.' });
  }
  if (!esMetodoPagoValido(forma_pago)) {
    return res.status(400).json({ error: 'forma_pago inválida. Debe ser un método de pago activo.' });
  }
  db.prepare('UPDATE invoices SET forma_pago = ? WHERE id = ?').run(forma_pago, invoice.id);
  const updated = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id);
  res.json(updated);
});

router.get('/:id/pdf', async (req, res) => {
  const invoice = db.prepare(
    `SELECT i.*, c.nombre AS cliente_nombre, c.numero_documento AS cliente_documento,
            c.tipo_documento AS cliente_tipo_documento, c.direccion AS cliente_direccion,
            c.telefono AS cliente_telefono, c.referencia AS cliente_referencia, c.contacto AS cliente_contacto,
            u.full_name AS vendedor_nombre, s.nombre AS sucursal_nombre, s.direccion AS sucursal_direccion
     FROM invoices i
     JOIN clients c ON c.id = i.client_id
     LEFT JOIN users u ON u.id = i.created_by
     LEFT JOIN sucursales s ON s.id = i.sucursal_id
     WHERE i.id = ? AND i.sucursal_id = ?`
  ).get(req.params.id, req.sucursalId);
  if (!invoice) return res.status(404).json({ error: 'Comprobante no encontrado.' });
  const items = db.prepare(
    `SELECT ii.*, p.codigo AS codigo, p.unidad AS unidad FROM invoice_items ii
     LEFT JOIN products p ON p.id = ii.product_id WHERE ii.invoice_id = ?`
  ).all(req.params.id);
  const cobros = invoice.forma_pago === 'abonado'
    ? db.prepare('SELECT * FROM cobros WHERE invoice_id = ? ORDER BY id ASC').all(invoice.id)
    : [];

  let doc;
  try {
    doc = await buildInvoicePdf(invoice, items, cobros);
  } catch (err) {
    console.error('Error generando el PDF del comprobante:', err);
    return res.status(500).json({ error: 'No se pudo generar el PDF del comprobante.' });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${invoice.serie}-${invoice.numero}.pdf"`);
  doc.pipe(res);
  doc.end();
});

module.exports = router;
