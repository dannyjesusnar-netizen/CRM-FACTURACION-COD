const db = require('../db');

// Algunos módulos todavía no están listos para venderse/mostrarse a todos
// los que usan QORIA — existen en el código (para la instalación que los
// está probando) pero quedan completamente ocultos y bloqueados para
// cualquier otro RUC, tanto en el menú como en el backend (ver
// moduloHabilitadoParaTenant, usado por tienePermiso/permisosDeUsuario más
// abajo). Un módulo que no aparece aquí no tiene esta restricción.
const MODULOS_EXCLUSIVOS_POR_RUC = {
  pedidos_online: ['20608246399'], // Organic and Fit
};

function moduloHabilitadoParaTenant(modulo) {
  const rucsPermitidos = MODULOS_EXCLUSIVOS_POR_RUC[modulo];
  if (!rucsPermitidos) return true;
  const empresa = db.prepare('SELECT ruc FROM empresa_config WHERE id = 1').get();
  return !!empresa?.ruc && rucsPermitidos.includes(empresa.ruc);
}

// Módulos reales del sistema que se pueden habilitar/deshabilitar por rol.
// "dashboard" en sí (la pantalla de Inicio) solo se aplica en el frontend —
// comparte los mismos endpoints de /api/reports que Reportes — pero su
// acción "tablero_ventas" sí tiene candado propio en el backend (ver
// puedeVerTableroVentas más abajo).
const MODULOS = [
  { key: 'dashboard', label: 'Inicio' },
  { key: 'ventas', label: 'Ventas' },
  { key: 'compras', label: 'Compras' },
  { key: 'inventario', label: 'Inventario' },
  { key: 'clientes', label: 'Clientes' },
  { key: 'caja', label: 'Caja y Bancos' },
  { key: 'reportes', label: 'Reportes' },
  { key: 'configuracion', label: 'Configuración' },
  { key: 'pedidos_online', label: 'Pedidos Online' },
];

// Acciones específicas dentro de cada módulo. Cuando un rol tiene el módulo
// habilitado, estas son las que se muestran como sub-permisos (desglosable).
// Si un módulo está deshabilitado, ninguna de sus acciones aplica sin
// importar lo que diga esta tabla.
const ACCIONES_POR_MODULO = {
  // "tablero_ventas" es la única acción de todo este archivo cuyo "sin fila
  // guardada" significa NO tiene acceso (default: false) en vez del
  // default-true del resto del sistema — es una vista ejecutiva que cruza
  // todas las sedes, así que cada rol debe ganarla explícitamente desde
  // Configuración → Roles → Inicio, nunca solo por tener "Inicio" prendido.
  // Ver puedeVerTableroVentas() más abajo y su uso en routes/roles.js.
  dashboard: [
    { key: 'tablero_ventas', label: 'Tablero de Ventas (rankings, metas y totales entre sedes)', grupo: 'Inicio', default: false },
    { key: 'cambiar_sede', label: 'Cambiar de sede (selector rápido de la barra superior)', grupo: 'Sedes', default: false },
  ],
  ventas: [
    { key: 'factura', label: 'Facturas', grupo: 'Comprobantes' },
    { key: 'boleta', label: 'Boletas', grupo: 'Comprobantes' },
    { key: 'nota_credito', label: 'Notas de crédito', grupo: 'Comprobantes' },
    { key: 'cotizacion', label: 'Cotizaciones', grupo: 'Comprobantes' },
    { key: 'guia_remision', label: 'Guías de remisión', grupo: 'Comprobantes' },
    { key: 'nota_venta', label: 'Notas de venta interna (sin IGV, no fiscal)', grupo: 'Comprobantes' },
    { key: 'abonado', label: 'Venta a crédito (Abonado)', grupo: 'Cuentas por cobrar' },
    { key: 'anular_comprobante', label: 'Anular comprobante', grupo: 'Otros' },
  ],
  compras: [
    { key: 'registrar_compra', label: 'Registrar compra', grupo: 'Compras' },
    { key: 'anular_compra', label: 'Anular compra', grupo: 'Compras' },
    { key: 'proveedores', label: 'Gestionar proveedores', grupo: 'Proveedores' },
    { key: 'tipos_compra', label: 'Gestionar tipos de compra', grupo: 'Configuración' },
  ],
  inventario: [
    { key: 'productos', label: 'Crear / editar productos', grupo: 'Catálogo' },
    { key: 'lotes', label: 'Lotes y vencimientos', grupo: 'Catálogo' },
    { key: 'tipos_inventario', label: 'Gestionar tipos de inventario', grupo: 'Catálogo' },
    { key: 'ajustes', label: 'Ajustes de stock', grupo: 'Movimientos' },
    { key: 'conteo', label: 'Conteo de inventario', grupo: 'Movimientos' },
    { key: 'importacion', label: 'Importación masiva', grupo: 'Movimientos' },
    { key: 'traslados', label: 'Traslados entre sedes', grupo: 'Movimientos' },
  ],
  clientes: [
    { key: 'crear_editar', label: 'Crear / editar clientes', grupo: 'Clientes' },
    { key: 'eliminar', label: 'Eliminar clientes', grupo: 'Clientes' },
  ],
  caja: [
    { key: 'apertura', label: 'Apertura / saldo inicial', grupo: 'Caja' },
    { key: 'movimientos', label: 'Registrar ingresos / egresos', grupo: 'Caja' },
    { key: 'eliminar_movimiento', label: 'Eliminar movimiento', grupo: 'Caja' },
    { key: 'cuentas_por_cobrar', label: 'Ver cuentas por cobrar', grupo: 'Cuentas por cobrar' },
    { key: 'registrar_cobro', label: 'Registrar cobro', grupo: 'Cuentas por cobrar' },
  ],
  reportes: [
    { key: 'tributario', label: 'Reporte tributario', grupo: 'Reportes' },
    { key: 'vendedor', label: 'Reporte por vendedor', grupo: 'Reportes' },
    { key: 'producto', label: 'Reporte por producto', grupo: 'Reportes' },
    { key: 'financieros', label: 'Reportes financieros', grupo: 'Reportes' },
  ],
  // "Roles de usuario", "Respaldos" y "Zona de peligro" NO están acá a
  // propósito — quedan siempre reservadas a Gerencia (ver requireGerencia en
  // routes/roles.js y routes/empresa.js), nunca delegables a un rol
  // personalizado: la primera podría dejar que un rol se dé más permisos a
  // sí mismo, las otras dos pueden borrar datos reales de la empresa.
  configuracion: [
    { key: 'empresa', label: 'Empresa (datos, IGV, vista previa de comprobantes)', grupo: 'General' },
    { key: 'instalar_app', label: 'Instalar App', grupo: 'General' },
    { key: 'comprobantes', label: 'Diseño de comprobantes', grupo: 'General' },
    { key: 'sucursales', label: 'Sucursales', grupo: 'Sedes y numeración' },
    { key: 'series', label: 'Series y Sucursal', grupo: 'Sedes y numeración' },
    { key: 'empleados', label: 'Empleados', grupo: 'Personal' },
    { key: 'metas', label: 'Metas de venta', grupo: 'Personal' },
    { key: 'descuentos', label: 'Descuentos', grupo: 'Ventas' },
    { key: 'metodos_pago', label: 'Métodos de pago', grupo: 'Ventas' },
    { key: 'limite_credito', label: 'Límite de venta al crédito (abonado), por categoría y por persona', grupo: 'Ventas' },
    { key: 'tipos_inventario', label: 'Tipos de Inventario', grupo: 'Inventario' },
    { key: 'importador', label: 'Importador de Datos Masivos', grupo: 'Datos' },
    { key: 'exportador', label: 'Exportador de Datos Masivos', grupo: 'Datos' },
    { key: 'power_bi', label: 'Power BI', grupo: 'Integraciones' },
  ],
  // "supervisor" NO es un módulo real (a propósito no está en MODULOS, así
  // que nunca aparece en la lista de módulos de Configuración → Roles ni
  // pasa por tienePermiso/tieneAccion) — son candados independientes,
  // funciones hoy reservadas a Gerencia, que Configuración → Roles muestra
  // aparte, arriba del todo ("Permisos de Supervisor"). Cada una arranca
  // apagada (sin fila guardada = sin acceso, ver tieneAccionSupervisor) y
  // Gerencia la prende una por una para el rol que quiera.
  supervisor: [
    { key: 'aprobar_traslados', label: 'Aprobar o rechazar traslados de stock entre sedes' },
    { key: 'aprobar_ingresos_stock', label: 'Aprobar o rechazar solicitudes de movimiento de stock, ingreso o salida (Registrar Movimiento)' },
    { key: 'reatribuir_venta', label: 'Reatribuir una venta a otro vendedor/entrenador' },
    { key: 'editar_forma_pago', label: 'Corregir la forma de pago de una venta ya emitida (ej. POS en vez de Yape)' },
    { key: 'cambiar_sede', label: 'Cambiar de sede desde el selector rápido de la barra superior' },
    { key: 'compartir_tablero', label: 'Ver y compartir el Tablero de Ventas de todas las sedes' },
    { key: 'canales_movimiento', label: 'Administrar los canales de movimiento de inventario' },
    { key: 'ver_todos_planilla_caja', label: 'Ver la Planilla y el cierre de caja de todos los empleados (no solo el propio)' },
    { key: 'sin_turno_caja', label: 'Emitir comprobantes sin necesidad de abrir turno de caja' },
  ],
};

// gerencia = acceso total siempre. Sin rol asignado = compatibilidad (acceso
// total, como antes de que existiera este sistema). Con rol asignado, cada
// módulo depende de su toggle en role_permisos.
//
// "configuracion" es la única excepción a la compatibilidad "sin rol
// asignado = acceso total": un empleado sin rol personalizado NUNCA hereda
// Configuración solo por no tener uno asignado (mismo criterio que
// puedeVerTableroVentas) — hay que dárselo explícitamente creando un rol y
// prendiéndole el módulo. Si no fuera así, cualquier empleado normal (la
// mayoría no tiene rol personalizado) vería Configuración completa de
// golpe apenas se habilitó esta función.
function permisosDeUsuario(user) {
  const mapa = {};
  if (!user) {
    MODULOS.forEach((m) => { mapa[m.key] = false; });
    return mapa;
  }
  if (user.role === 'gerencia' || !user.custom_role_id) {
    MODULOS.forEach((m) => { mapa[m.key] = true; });
    mapa.configuracion = tienePermisoConfiguracion(user);
  } else {
    const filas = db.prepare('SELECT modulo, habilitado FROM role_permisos WHERE role_id = ?').all(user.custom_role_id);
    const porModulo = {};
    filas.forEach((f) => { porModulo[f.modulo] = !!f.habilitado; });
    MODULOS.forEach((m) => { mapa[m.key] = !!porModulo[m.key]; });
  }
  MODULOS.forEach((m) => { if (!moduloHabilitadoParaTenant(m.key)) mapa[m.key] = false; });
  return mapa;
}

function tienePermiso(user, modulo) {
  if (!user) return false;
  if (!moduloHabilitadoParaTenant(modulo)) return false;
  if (user.role === 'gerencia') return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return true;
  const perm = db.prepare('SELECT habilitado FROM role_permisos WHERE role_id = ? AND modulo = ?').get(userRow.custom_role_id, modulo);
  return !!(perm && perm.habilitado);
}

// Acción específica dentro de un módulo (p.ej. ventas -> "abonado"). Si el
// módulo en sí está apagado, la acción tampoco aplica. Si el módulo está
// prendido pero no hay fila para esa acción todavía (rol creado antes de que
// existiera esta tabla, o acción nueva agregada después), se permite por
// defecto — así no se le quita acceso a nadie de golpe.
function tieneAccion(user, modulo, accion) {
  if (!user) return false;
  if (user.role === 'gerencia') return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return true;
  if (!tienePermiso(user, modulo)) return false;
  const fila = db.prepare(
    'SELECT habilitado FROM role_acciones WHERE role_id = ? AND modulo = ? AND accion = ?'
  ).get(userRow.custom_role_id, modulo, accion);
  if (!fila) return true;
  return !!fila.habilitado;
}

// El módulo "configuracion" (pestañas de Configuración habilitadas por rol,
// ver Configuración → Roles) es, junto con el Tablero de Ventas, el único
// que no sigue la compatibilidad "sin rol personalizado = acceso total" del
// resto de tienePermiso/tieneAccion — un empleado sin rol asignado no debe
// heredar Configuración solo por no tener uno; hay que dárselo explícito.
function tienePermisoConfiguracion(user) {
  if (!user) return false;
  if (user.role === 'gerencia') return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return false;
  const perm = db.prepare('SELECT habilitado FROM role_permisos WHERE role_id = ? AND modulo = ?').get(userRow.custom_role_id, 'configuracion');
  return !!(perm && perm.habilitado);
}

function tieneAccionConfiguracion(user, accion) {
  if (!user) return false;
  if (user.role === 'gerencia') return true;
  if (!tienePermisoConfiguracion(user)) return false;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  const fila = db.prepare(
    'SELECT habilitado FROM role_acciones WHERE role_id = ? AND modulo = ? AND accion = ?'
  ).get(userRow.custom_role_id, 'configuracion', accion);
  if (!fila) return true;
  return !!fila.habilitado;
}

function requireAccionConfiguracion(accion) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
    if (tieneAccionConfiguracion(req.user, accion)) return next();
    return res.status(403).json({ error: 'No tienes permiso para esta acción.' });
  };
}

// "Permisos de Supervisor" (Configuración → Roles → editar rol, arriba del
// todo): cada función de esta lista es un candado independiente, prendido
// por Gerencia para el rol que quiera (ver ACCIONES_POR_MODULO.supervisor
// más arriba) — ya no depende de que el rol se llame literalmente
// "Supervisor" ni es todo-o-nada. Reutiliza role_acciones bajo el "módulo"
// reservado 'supervisor', pero SIN pasar por tienePermiso (que exigiría un
// módulo real habilitado): sin fila guardada = sin acceso, siempre.
function tieneAccionSupervisor(user, accion) {
  if (!user) return false;
  if (user.role === 'gerencia') return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return false;
  const fila = db.prepare(
    'SELECT habilitado FROM role_acciones WHERE role_id = ? AND modulo = ? AND accion = ?'
  ).get(userRow.custom_role_id, 'supervisor', accion);
  return !!(fila && fila.habilitado);
}

function requireAccionSupervisor(accion, mensajeError) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
    if (tieneAccionSupervisor(req.user, accion)) return next();
    return res.status(403).json({ error: mensajeError || 'No tienes permiso para esta acción.' });
  };
}

// Acceso al Tablero de Ventas ejecutivo (cross-sede, en Dashboard): Gerencia
// siempre; cualquier otro rol solo si Configuración → Roles → Inicio →
// "Tablero de Ventas" está prendido explícitamente para ese rol
// (role_acciones), sin el default-true ni la compatibilidad "sin
// custom_role_id = acceso total" que sí aplican al resto de tienePermiso/
// tieneAccion — un Cajero (o cualquier otro rol sin ese toggle) no debe ver
// las cifras de todas las sedes solo por tener "Inicio" prendido.
function puedeVerTableroVentas(user) {
  if (!user) return false;
  if (user.role === 'gerencia') return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return false;
  if (!tienePermiso(user, 'dashboard')) return false;
  const fila = db.prepare(
    'SELECT habilitado FROM role_acciones WHERE role_id = ? AND modulo = ? AND accion = ?'
  ).get(userRow.custom_role_id, 'dashboard', 'tablero_ventas');
  return !!(fila && fila.habilitado);
}

function requireTableroVentas(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
  if (puedeVerTableroVentas(req.user)) return next();
  return res.status(403).json({ error: 'No tienes permiso para ver el Tablero de Ventas.' });
}

// Cambiar de sede desde el selector rápido de la barra superior (ver
// middleware/auth.js: resolveSucursal). Gerencia y cualquier rol con la
// acción de Supervisor "Cambiar de sede" prendida lo tienen automático;
// cualquier OTRO rol lo gana explícitamente desde
// Configuración → Roles → Inicio → "Cambiar de sede", mismo criterio de
// "sin rol = sin acceso, sin fila guardada = sin acceso" que el Tablero de
// Ventas — no es algo que un empleado deba heredar solo por tener "Inicio"
// prendido.
function puedeCambiarSede(user) {
  if (!user) return false;
  if (tieneAccionSupervisor(user, 'cambiar_sede')) return true;
  const userRow = db.prepare('SELECT custom_role_id FROM users WHERE id = ?').get(user.id);
  if (!userRow || !userRow.custom_role_id) return false;
  if (!tienePermiso(user, 'dashboard')) return false;
  const fila = db.prepare(
    'SELECT habilitado FROM role_acciones WHERE role_id = ? AND modulo = ? AND accion = ?'
  ).get(userRow.custom_role_id, 'dashboard', 'cambiar_sede');
  return !!(fila && fila.habilitado);
}

function requirePermiso(modulo) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
    if (tienePermiso(req.user, modulo)) return next();
    return res.status(403).json({ error: 'No tienes permiso para acceder a este módulo.' });
  };
}

// Para endpoints compartidos por dos pantallas (p.ej. Inicio y Reportes usan
// los mismos endpoints de /api/reports): basta con tener acceso a cualquiera
// de los módulos indicados.
function requireAlgunPermiso(modulos) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
    if (modulos.some((m) => tienePermiso(req.user, m))) return next();
    return res.status(403).json({ error: 'No tienes permiso para acceder a este módulo.' });
  };
}

// requireAccion('ventas', 'abonado') como middleware de ruta completa.
// Para casos donde la acción depende del body (p.ej. tipo_comprobante),
// usar tieneAccion(...) directamente dentro del handler.
function requireAccion(modulo, accion) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
    if (tieneAccion(req.user, modulo, accion)) return next();
    return res.status(403).json({ error: 'No tienes permiso para esta acción.' });
  };
}

// Mapa { [accionKey]: boolean } de todas las acciones de un módulo para un
// usuario — usado para mandarle al frontend, en el login, qué opciones de
// Configuración le corresponde ver a su rol (ver routes/auth.js emitirToken).
// "configuracion" usa tieneAccionConfiguracion (sin la compatibilidad
// "sin rol = acceso total"); cualquier otro módulo usa tieneAccion normal.
function accionesDeModulo(user, modulo) {
  const mapa = {};
  const chequear = modulo === 'configuracion'
    ? (a) => tieneAccionConfiguracion(user, a)
    : (a) => tieneAccion(user, modulo, a);
  (ACCIONES_POR_MODULO[modulo] || []).forEach((a) => { mapa[a.key] = chequear(a.key); });
  return mapa;
}

module.exports = {
  MODULOS,
  ACCIONES_POR_MODULO,
  moduloHabilitadoParaTenant,
  permisosDeUsuario,
  tienePermiso,
  requirePermiso,
  requireAlgunPermiso,
  tieneAccion,
  requireAccion,
  accionesDeModulo,
  tienePermisoConfiguracion,
  tieneAccionConfiguracion,
  requireAccionConfiguracion,
  tieneAccionSupervisor,
  requireAccionSupervisor,
  puedeVerTableroVentas,
  requireTableroVentas,
  puedeCambiarSede,
};
