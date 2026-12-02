import { Fragment, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Building2, Users as UsersIcon, Store, ShieldCheck, FileText, Wallet, Hash, Percent,
  Upload, Download, Boxes, PackagePlus, RefreshCw, UserPlus, Tags, AlertTriangle, DatabaseBackup,
  Cloud, CloudOff, Plug, Copy, Trash2, ArrowLeftRight, ChevronDown, ChevronRight,
} from 'lucide-react';
import api from '../api';
import { hoyPeru } from '../utils/fechas';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { leerArchivoComoTextoCsv, descargarComoExcel, exportarTabla, parsearLineaCsv } from '../utils/excelImport';
import ExportButton from '../components/ExportButton';
import { canInstallPwa, isIosDevice, isRunningStandalone, promptPwaInstall, subscribePwaInstall } from '../utils/pwaInstall';

const DEPARTAMENTOS_PERU = [
  'Amazonas', 'Áncash', 'Apurímac', 'Arequipa', 'Ayacucho', 'Cajamarca', 'Callao', 'Cusco',
  'Huancavelica', 'Huánuco', 'Ica', 'Junín', 'La Libertad', 'Lambayeque', 'Lima', 'Loreto',
  'Madre de Dios', 'Moquegua', 'Pasco', 'Piura', 'Puno', 'San Martín', 'Tacna', 'Tumbes', 'Ucayali',
];

const PASSWORD_PREDETERMINADA = 'Lima2026*';

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

const CATEGORIA_STAFF_LABEL = { vendedor: 'Vendedor', trainer: 'Trainer', supervisor: 'Supervisor' };

// Pestañas de Configuración que un rol personalizado puede tener habilitadas
// (ver utils/permisos.js ACCIONES_POR_MODULO.configuracion en el backend) —
// en el mismo orden en que aparecen en el sidebar, para elegir cuál mostrar
// por defecto. "tipos_inventario" no está acá porque no es una `seccion` de
// esta pantalla (lleva a /productos/tipos-inventario, otra página) — sigue
// controlando solo si el link del sidebar se muestra o no.
const SECCIONES_CONFIG_ORDEN = [
  'empresa', 'instalar_app', 'comprobantes', 'sucursales', 'series', 'empleados',
  'metas', 'descuentos', 'metodos_pago', 'importador', 'exportador', 'power_bi',
];

function emptyUserForm() {
  return { username: '', password: PASSWORD_PREDETERMINADA, nombres: '', apellidos: '', email: '', telefono: '', dni: '', role: 'vendedor', sucursal_id: '', custom_role_id: '', categoria_staff: 'vendedor', turno: '' };
}

function emptyOperativoForm() {
  return { nombres: '', apellidos: '', dni: '', categoria_staff: 'trainer', sucursal_id: '', turno: '' };
}

// Carga masiva de Entrenadores/Supervisores operativos: sin username ni
// password (no se crea usuario real, ver comentario en users.js) ni "nivel"
// (siempre quedan sin acceso al sistema) — solo lo mínimo para el ranking.
const CARGA_MASIVA_OPERATIVOS_COLUMNAS = ['dni', 'nombres', 'apellidos', 'categoria_staff', 'sede', 'turno'];

function parseCsvOperativos(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  let start = 0;
  if (/dni/i.test(lines[0]) && /nombres/i.test(lines[0])) start = 1;
  const rows = [];
  for (let i = start; i < lines.length; i += 1) {
    const cols = parsearLineaCsv(lines[i]);
    if (!cols[0]) continue;
    const row = {};
    CARGA_MASIVA_OPERATIVOS_COLUMNAS.forEach((key, idx) => { row[key] = cols[idx] ?? ''; });
    rows.push(row);
  }
  return rows;
}

// Importador de Datos Masivos (Configuración): 5 flujos de carga por Excel/CSV
// que reutilizan endpoints ya existentes de products.js/clients.js — cada uno
// solo cambia columnas esperadas, endpoint destino y un cuerpo extra opcional.
function parseCsvGenerico(text, columnas) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  let start = 0;
  if (columnas.some((c) => new RegExp(c, 'i').test(lines[0]))) start = 1;
  const rows = [];
  for (let i = start; i < lines.length; i += 1) {
    const cols = parsearLineaCsv(lines[i]);
    if (!cols[0]) continue;
    const row = {};
    columnas.forEach((key, idx) => { row[key] = cols[idx] ?? ''; });
    rows.push(row);
  }
  return rows;
}

// Primer valor de la fila de error que no sea el mensaje — cada endpoint usa
// una llave distinta como identificador (codigo, numero_documento...).
function primerIdentificadorError(errorRow) {
  const entrada = Object.entries(errorRow).find(([k]) => k !== 'error');
  return entrada ? entrada[1] : '';
}

const IMPORTADORES_MASIVOS = [
  {
    key: 'inventario',
    titulo: 'Inventario',
    Icon: Boxes,
    endpoint: '/products/carga-masiva/inventario',
    columnas: ['codigo', 'stock'],
    filaEjemplo: ['PROD001', '25'],
    descripcion: 'Actualiza solo el stock (de tu sede activa) de productos que YA existen, por código. No crea productos nuevos ni cambia nombre o precio.',
    permiteSumarStock: true,
  },
  {
    key: 'productos_nuevos',
    titulo: 'Productos nuevos',
    Icon: PackagePlus,
    endpoint: '/products/carga-masiva',
    columnas: ['codigo', 'nombre', 'categoria', 'marca', 'linea', 'proveedor', 'unidad', 'precio_unitario', 'precio_compra', 'stock', 'metodo_trabajo'],
    filaEjemplo: ['PROD002', 'Proteína Whey 1kg', 'Suplementos', 'Optimum Nutrition', 'fit', 'Distribuidora XYZ', 'NIU', '120', '80', '30', 'contado'],
    descripcion: 'Crea productos nuevos por código. Si el código ya existe, actualiza sus datos (mismo criterio de siempre). "linea" es opcional ("organic" o "fit"; vacío = sin línea). "proveedor" es opcional (nombre; si no existe registrado se crea solo). "metodo_trabajo" es opcional ("contado", "credito" o "consignacion"; vacío = sin especificar).',
    permiteSumarStock: true,
  },
  {
    key: 'actualizacion_datos',
    titulo: 'Actualización de datos',
    Icon: RefreshCw,
    endpoint: '/products/carga-masiva',
    extraBody: { crear_nuevos: false },
    columnas: ['codigo', 'nombre', 'categoria', 'marca', 'linea', 'proveedor', 'unidad', 'precio_unitario', 'precio_compra', 'stock', 'metodo_trabajo'],
    filaEjemplo: ['PROD001', 'Creatina Monohidratada 300g', 'Suplementos', 'Creapure', 'fit', 'Distribuidora XYZ', 'NIU', '89.9', '55', '40', 'credito'],
    descripcion: 'Actualiza productos que YA existen por código. Si un código no existe, esa fila queda en error (a diferencia de "Productos nuevos", esta opción nunca crea productos).',
    permiteSumarStock: true,
  },
  {
    key: 'clientes',
    titulo: 'Clientes',
    Icon: UserPlus,
    endpoint: '/clients/carga-masiva',
    columnas: ['tipo_documento', 'numero_documento', 'nombre', 'direccion', 'telefono', 'email', 'sede', 'turno'],
    filaEjemplo: ['DNI', '87654321', 'Lucía Fernández', 'Av. Larco 123, Miraflores', '987654321', 'lucia@correo.com', '', 'manana'],
    descripcion: 'Crea clientes nuevos o actualiza los existentes por tipo y número de documento. "sede" es el nombre de la sede (déjalo vacío si no aplica).',
  },
  {
    key: 'lista_precios',
    titulo: 'Lista de precios',
    Icon: Tags,
    endpoint: '/products/carga-masiva/precios',
    columnas: ['codigo', 'precio_venta', 'precio_mayorista', 'precio_distribuidor'],
    filaEjemplo: ['PROD001', '89.9', '75', '65'],
    descripcion: 'Actualiza precio de venta, precio de mayorista y precio de distribuidor de productos que YA existen, por código.',
  },
];

// Exportador de Datos Masivos: la contraparte del Importador de arriba —
// descarga en Excel los datos que YA existen en el sistema, con las mismas
// columnas que su importador equivalente (para poder editar el archivo y
// volver a subirlo tal cual). No sube nada, solo lee y genera el .xlsx.
const EXPORTADORES_MASIVOS = [
  {
    key: 'clientes',
    titulo: 'Clientes',
    Icon: UserPlus,
    endpoint: '/clients',
    columnas: ['tipo_documento', 'numero_documento', 'nombre', 'direccion', 'telefono', 'email', 'sucursal_nombre', 'turno'],
    descripcion: 'Todos los clientes registrados, con los mismos datos que pide el importador de Clientes.',
  },
  {
    key: 'productos',
    titulo: 'Productos',
    Icon: Boxes,
    endpoint: '/products',
    // "proveedor_nombre" es como lo devuelve GET /products (ver
    // PROVEEDOR_SUBQUERY en routes/products.js); "headers" lo muestra como
    // "proveedor" para que la columna coincida con la que espera el
    // importador de "Productos nuevos"/"Actualización de datos" de arriba.
    columnas: ['codigo', 'nombre', 'categoria', 'marca', 'linea', 'proveedor_nombre', 'unidad', 'precio_unitario', 'precio_compra', 'stock', 'metodo_trabajo'],
    headers: ['codigo', 'nombre', 'categoria', 'marca', 'linea', 'proveedor', 'unidad', 'precio_unitario', 'precio_compra', 'stock', 'metodo_trabajo'],
    descripcion: 'Todo el catálogo de productos activos, con stock de la sede activa.',
  },
  {
    key: 'empleados',
    titulo: 'Empleados',
    Icon: UsersIcon,
    endpoint: '/users',
    columnas: ['dni', 'nombres', 'apellidos', 'username', 'email', 'telefono', 'sucursal_nombre', 'rol_personalizado_nombre'],
    transformar: (u) => ({ ...u, rol_personalizado_nombre: u.role === 'gerencia' ? 'Administrador (Gerencia)' : (u.rol_personalizado_nombre || '') }),
    descripcion: 'Todos los empleados con acceso al sistema (usuario, sede y rol asignado).',
  },
  {
    key: 'ventas',
    titulo: 'Ventas',
    Icon: FileText,
    // Detalle línea por línea (una fila por producto vendido, no por
    // comprobante): junta Boletas/Facturas/Notas de Crédito con Notas de
    // Venta Interna, con producto, marca (la del producto, ej. "Optimum
    // Nutrition") y proveedor (a quién se le compra, ej. "Comercial XYZ
    // SAC") como columnas separadas, categoría, vendedor y a quién se
    // atribuyó la venta (Entrenador/Supervisor/Vendedor) — sin límite de
    // fecha (a diferencia del botón "Exportar" de Documentos Emitidos, que
    // solo exporta lo filtrado en pantalla). Trae los dos descuentos por
    // separado: "% Descuento" es el del ítem (Oferta/Combo), en %; "Descuento
    // Venta (S/)" es el global de todo el comprobante (un Descuento con
    // nombre), pero en soles — Gerencia lo quiere así para saber cuánto se
    // descontó realmente, no solo el % configurado (ver routes/reports.js).
    endpoint: '/reports/ventas-detalle',
    columnas: ['fecha_emision', 'sede', 'tipo', 'serie', 'numero', 'cliente_documento', 'cliente_nombre', 'producto_codigo', 'producto_nombre', 'categoria', 'marca', 'linea', 'proveedor', 'cantidad', 'precio_unitario', 'descuento_pct', 'subtotal_item', 'forma_pago', 'detalle_pago_mixto', 'descuento_global_pct', 'total_venta', 'estado', 'vendedor_nombre', 'atribuido_nombre', 'atribuido_categoria'],
    headers: ['Fecha', 'Sede', 'Tipo', 'Serie', 'Número', 'Doc. Cliente', 'Cliente', 'Cód. Producto', 'Producto', 'Categoría', 'Marca', 'Línea', 'Proveedor', 'Cantidad', 'Precio Unit.', '% Descuento', 'Subtotal Ítem', 'Forma de Pago', 'Detalle Pago Mixto', 'Descuento Venta (S/)', 'Total Venta', 'Estado', 'Vendedor', 'Atribuido a', 'Categoría Atribuido'],
    descripcion: 'Detalle de cada producto vendido (Boletas, Facturas, Notas de Crédito y Notas de Venta Interna), con marca, línea (Organic/Fit) y proveedor por separado, el % de descuento del ítem, el descuento global de la venta en soles, categoría, vendedor y a quién se atribuyó — sin filtro de fecha salvo que elijas un rango abajo.',
    permiteTodasSedes: true,
    // Rango de fecha opcional (el endpoint ya lo soporta, ver
    // routes/reports.js: GET /ventas-detalle). Sin fechas se comporta igual
    // que antes (todo el historial) — esto es solo para poder comparar este
    // reporte contra un período puntual del Dashboard (ej. "Ventas
    // Totales" de un mes), sin tener que filtrar el Excel a mano.
    permiteFechas: true,
  },
];

// Los tres únicos niveles que se pueden asignar a un empleado desde este
// formulario (reemplaza el antiguo par Nivel + Rol personalizado libre).
// Administrador = Gerencia (acceso total, sin rol personalizado). Supervisor
// y Cajero son roles personalizados con estos módulos habilitados — se crean
// automáticamente la primera vez que se necesitan (ver ensureRolesPredeterminados).
const ROLES_PRESET_MODULOS = {
  Supervisor: ['dashboard', 'ventas', 'compras', 'inventario', 'clientes', 'caja', 'reportes'],
  Cajero: ['ventas', 'caja'],
};

function idRolPorNombre(roles, nombre) {
  const r = roles.find((x) => x.nombre === nombre);
  return r ? String(r.id) : '';
}

// Valor que debe mostrar el select "Rol *": 'gerencia' (Administrador, sin
// rol personalizado) o el id del rol personalizado asignado — cualquiera de
// los que existan en Configuración → Roles, no solo Supervisor/Cajero.
function valorRolDesdeForm(f) {
  if (f.role === 'gerencia') return 'gerencia';
  return f.custom_role_id ? String(f.custom_role_id) : '';
}

function emptySucursalForm() {
  return { nombre: '', direccion: '' };
}

function emptySolicitudSedeForm() {
  return { nombre: '', direccion: '', motivo: '' };
}

const ESTADO_SOLICITUD_LABEL = { pendiente: 'Pendiente', aprobada: 'Aprobada', rechazada: 'Rechazada' };
const ESTADO_SOLICITUD_BADGE = { pendiente: 'badge-warning', aprobada: 'badge-good', rechazada: 'badge-critical' };

function todayStr() {
  return hoyPeru();
}

function emptyDescuentoForm() {
  return { nombre: '', porcentaje: '', sucursal_id: '', fecha_inicio: todayStr(), fecha_fin: todayStr() };
}

const TIPOS_METODO_PAGO = [
  { value: 'efectivo', label: 'Efectivo' },
  { value: 'billetera', label: 'Billetera digital' },
  { value: 'pos', label: 'Tarjeta / POS' },
  { value: 'transferencia', label: 'Transferencia bancaria' },
  { value: 'link', label: 'Link de pago' },
  { value: 'otro', label: 'Otro' },
];

const ICONOS_SUGERIDOS = ['💵', '📲', '📱', '💳', '🏦', '🔗', '🔖', '💰', '🧾', '⭐'];

function emptyMetodoForm() {
  return { nombre: '', tipo: 'otro', color: '#0f4c81', icono: '💳', qr_data_url: '', link_pago: '' };
}

const DOC_LABELS = {
  factura: 'Factura Electrónica',
  boleta: 'Boleta Electrónica',
  nota_credito: 'Nota de Crédito',
  nota_venta: 'Nota de Venta Interna',
  cotizacion: 'Cotización',
  guia_remitente: 'Guía Remitente',
  orden_compra: 'Orden de Compra',
  orden_servicio: 'Orden de Servicio',
};

// Cómo se reparte la tabla de "Series y correlativos" en columnas, igual que
// la pantalla de referencia: Ventas en dos columnas lado a lado, Compras aparte.
const SERIES_VENTAS_COL1 = ['factura', 'nota_credito', 'guia_remitente'];
const SERIES_VENTAS_COL2 = ['boleta', 'cotizacion', 'nota_venta'];
const SERIES_COMPRAS = ['orden_compra', 'orden_servicio'];

function SerieTable({ tipos, series, updateSerieField }) {
  const filas = tipos.map((t) => series.find((s) => s.tipo_documento === t)).filter(Boolean);
  return (
    <div className="table-scroll">
      <table className="data-table">
      <thead>
        <tr><th>Documento</th><th>Serie</th><th>Correlativo</th></tr>
      </thead>
      <tbody>
        {filas.map((s) => (
          <tr key={s.tipo_documento}>
            <td>{DOC_LABELS[s.tipo_documento] || s.tipo_documento}</td>
            <td>
              <input value={s.serie} maxLength={10}
                onChange={(e) => updateSerieField(s.tipo_documento, { serie: e.target.value.toUpperCase() })}
                style={{ width: 90 }} />
            </td>
            <td>
              <input type="number" min="1" value={s.siguiente_numero}
                onChange={(e) => updateSerieField(s.tipo_documento, { siguiente_numero: e.target.value })}
                style={{ width: 100 }} />
            </td>
          </tr>
        ))}
        {filas.length === 0 && (
          <tr><td colSpan={3} className="empty-row">Cargando series...</td></tr>
        )}
      </tbody>
    </table>
    </div>
  );
}

export default function Configuracion() {
  const { user, refreshEmpresa, sucursal: sucursalActiva, setSucursal: setSucursalActiva } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  // Gerencia siempre arranca en "Empresa"; un rol personalizado arranca en la
  // primera pestaña de Configuración que su rol sí tenga habilitada (puede
  // que "Empresa" no sea una de ellas) — ver SECCIONES_CONFIG_ORDEN arriba.
  const [seccion, setSeccion] = useState(() => {
    if (!user || user.role === 'gerencia') return 'empresa';
    const primera = SECCIONES_CONFIG_ORDEN.find((k) => user.configuracion_acciones?.[k]);
    return primera || 'empresa';
  });

  // --- Candado de contraseña para Sucursales / Series y Sucursal ---
  // Ya están detrás de requireGerencia, pero tocar la serie o el correlativo
  // equivocado puede romper la numeración SUNAT de un comprobante real — se
  // pide reconfirmar la contraseña propia antes de entrar. Una vez
  // desbloqueado no se vuelve a pedir mientras la pantalla siga abierta.
  const [seriesSucursalesDesbloqueado, setSeriesSucursalesDesbloqueado] = useState(false);
  const [mostrarPasswordGate, setMostrarPasswordGate] = useState(false);
  const [passwordGateDestino, setPasswordGateDestino] = useState(null);
  const [passwordGateInput, setPasswordGateInput] = useState('');
  const [passwordGateError, setPasswordGateError] = useState('');
  const [verificandoPasswordGate, setVerificandoPasswordGate] = useState(false);

  function irASeccionProtegida(destino) {
    if (seriesSucursalesDesbloqueado) { setSeccion(destino); return; }
    setPasswordGateDestino(destino);
    setPasswordGateInput('');
    setPasswordGateError('');
    setMostrarPasswordGate(true);
  }

  async function handleSubmitPasswordGate(e) {
    e.preventDefault();
    setPasswordGateError('');
    setVerificandoPasswordGate(true);
    try {
      await api.post('/auth/verificar-password', { password: passwordGateInput });
      setSeriesSucursalesDesbloqueado(true);
      setMostrarPasswordGate(false);
      setSeccion(passwordGateDestino);
    } catch (err) {
      setPasswordGateError(err.response?.data?.error || 'No se pudo verificar la contraseña.');
    } finally {
      setVerificandoPasswordGate(false);
    }
  }

  // --- Instalar App (PWA) ---
  // pwaReady: el navegador ya disparó "beforeinstallprompt" (Chrome/Edge en
  // Windows y Android) — se puede abrir el diálogo nativo directo. Si no,
  // (Safari/iOS, o Chrome antes de que dispare el evento) se muestran los
  // pasos manuales en vez del botón directo.
  const [pwaReady, setPwaReady] = useState(canInstallPwa());
  const [pwaInstalada, setPwaInstalada] = useState(isRunningStandalone());
  useEffect(() => subscribePwaInstall(() => {
    setPwaReady(canInstallPwa());
    setPwaInstalada(isRunningStandalone());
  }), []);

  async function handleInstalarEnEstaComputadora() {
    if (pwaReady) {
      const choice = await promptPwaInstall();
      if (choice?.outcome === 'accepted') {
        toast.success('¡Listo! QORIA quedó instalado en esta computadora.');
        setPwaInstalada(true);
      }
    }
  }

  // --- Power BI (tokens de solo lectura para /api/bi/*) ---
  const [biTokens, setBiTokens] = useState([]);
  const [biTokenNombre, setBiTokenNombre] = useState('');
  const [biTokenNuevo, setBiTokenNuevo] = useState(null); // { id, nombre, token } — solo se ve una vez
  const [creandoBiToken, setCreandoBiToken] = useState(false);

  function loadBiTokens() {
    api.get('/bi-tokens').then((res) => setBiTokens(res.data)).catch(() => {});
  }

  async function handleCrearBiToken(e) {
    e.preventDefault();
    if (!biTokenNombre.trim()) return;
    setCreandoBiToken(true);
    try {
      const res = await api.post('/bi-tokens', { nombre: biTokenNombre.trim() });
      setBiTokenNuevo(res.data);
      setBiTokenNombre('');
      loadBiTokens();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo crear el token.');
    } finally {
      setCreandoBiToken(false);
    }
  }

  async function handleRevocarBiToken(id) {
    if (!window.confirm('¿Revocar este token? Cualquier reporte de Power BI que lo use dejará de poder actualizarse hasta que generes uno nuevo.')) return;
    try {
      await api.delete(`/bi-tokens/${id}`);
      loadBiTokens();
      toast.success('Token revocado.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo revocar el token.');
    }
  }

  function copiarAlPortapapeles(texto) {
    navigator.clipboard?.writeText(texto).then(() => toast.success('Copiado.')).catch(() => {});
  }

  useEffect(() => {
    if (user?.role === 'gerencia') loadBiTokens();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Datos de la empresa ---
  const [empresa, setEmpresa] = useState(null);
  const [errorEmpresa, setErrorEmpresa] = useState('');
  const [savingEmpresa, setSavingEmpresa] = useState(false);
  const [miIp, setMiIp] = useState('');
  const [cargandoMiIp, setCargandoMiIp] = useState(false);

  // --- Cuenta de Nubefact (OSE) de esta empresa ---
  // Separado de "empresa" porque el token nunca viaja en claro una vez
  // guardado (ver GET/PUT /empresa/nubefact) — este estado solo guarda lo
  // enmascarado para mostrar, más los inputs del formulario (que sí viajan
  // en claro al guardar, nunca al cargar).
  const [nubefactInfo, setNubefactInfo] = useState(null);
  const [nubefactRutaInput, setNubefactRutaInput] = useState('');
  const [nubefactTokenInput, setNubefactTokenInput] = useState('');
  const [guardandoNubefact, setGuardandoNubefact] = useState(false);
  const [errorNubefact, setErrorNubefact] = useState('');

  function loadNubefact() {
    api.get('/empresa/nubefact').then((res) => {
      setNubefactInfo(res.data);
      setNubefactRutaInput(res.data.nubefact_ruta || '');
    });
  }

  // --- Comprobantes (diseño del PDF) ---
  const [errorComprobantes, setErrorComprobantes] = useState('');
  const [savingComprobantes, setSavingComprobantes] = useState(false);
  const [previewUrl, setPreviewUrl] = useState(null);
  const previewUrlRef = useRef(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  // --- Empleados ---
  const [usuarios, setUsuarios] = useState([]);
  const [q, setQ] = useState('');
  const [estadoUsuarios, setEstadoUsuarios] = useState('activo');
  const [categoriaFiltroUsuarios, setCategoriaFiltroUsuarios] = useState('');
  const [sedeFiltroUsuarios, setSedeFiltroUsuarios] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyUserForm());
  const [errorForm, setErrorForm] = useState('');

  // --- Zona de peligro: borrar datos de prueba ---
  const [borrandoDatos, setBorrandoDatos] = useState(false);
  const [sedeABorrarInventario, setSedeABorrarInventario] = useState('');
  const [borrandoInventarioSede, setBorrandoInventarioSede] = useState(false);
  const [viendoDetalleInventarioSede, setViendoDetalleInventarioSede] = useState(false);

  // --- Entrenadores y Supervisores operativos (registro sin usuario) ---
  // Solo alimentan el Tablero de Ventas (ranking + "Atribuir venta a") — no
  // inician sesión ni facturan, así que no llevan usuario/contraseña.
  const [operativos, setOperativos] = useState([]);
  const [qOperativos, setQOperativos] = useState('');
  const [categoriaFiltroOperativos, setCategoriaFiltroOperativos] = useState('');
  const [sedeFiltroOperativos, setSedeFiltroOperativos] = useState('');
  const [estadoFiltroOperativos, setEstadoFiltroOperativos] = useState('todos');
  const [showOperativoForm, setShowOperativoForm] = useState(false);
  const [editingOperativoId, setEditingOperativoId] = useState(null);
  const [operativoForm, setOperativoForm] = useState(emptyOperativoForm());
  const [errorOperativoForm, setErrorOperativoForm] = useState('');
  const [showCargaMasivaOperativos, setShowCargaMasivaOperativos] = useState(false);
  const [cargaOperativosFileName, setCargaOperativosFileName] = useState('');
  const [cargaOperativosRows, setCargaOperativosRows] = useState([]);
  const [cargaOperativosResult, setCargaOperativosResult] = useState(null);
  const [errorCargaOperativos, setErrorCargaOperativos] = useState('');

  // --- Respaldos de la base de datos ---
  const [respaldos, setRespaldos] = useState([]);
  const [creandoRespaldo, setCreandoRespaldo] = useState(false);
  const [nubeConfigurada, setNubeConfigurada] = useState(false);

  // --- Importador de Datos Masivos ---
  const [importadorActivo, setImportadorActivo] = useState(null); // key de IMPORTADORES_MASIVOS o null
  const [exportandoKey, setExportandoKey] = useState(null); // key de EXPORTADORES_MASIVOS en curso o null
  // Rango de fecha opcional, solo para los exportadores con permiteFechas
  // (hoy: Ventas) — vacíos = sin filtro, todo el historial, igual que antes.
  const [exportDesde, setExportDesde] = useState('');
  const [exportHasta, setExportHasta] = useState('');
  const [corrigiendoSubtotales, setCorrigiendoSubtotales] = useState(false);
  const [importFileName, setImportFileName] = useState('');
  const [importRows, setImportRows] = useState([]);
  const [importResult, setImportResult] = useState(null);
  const [errorImport, setErrorImport] = useState('');
  const [savingImport, setSavingImport] = useState(false);
  const [importSumarStock, setImportSumarStock] = useState(false);

  // --- Metas de venta (Tablero de Ventas) ---
  // Gerencia asigna un monto "pool" por sede y categoría (Vendedores /
  // Trainers) cada mes; el backend lo reparte entre la dotación asignada a
  // mano para ese equipo (o entre los empleados activos si no se asignó
  // ninguna dotación). filasMetas: [{ sucursal_id, sede_nombre,
  // categoria_staff, cantidad_empleados, monto_meta, dotacion }] — una fila
  // por sede x categoría.
  const hoy = new Date();
  const [metasAnio, setMetasAnio] = useState(hoy.getFullYear());
  const [metasMes, setMetasMes] = useState(hoy.getMonth() + 1);
  const [filasMetas, setFilasMetas] = useState([]);
  const [metasGuardando, setMetasGuardando] = useState(null);
  const [filasVendedores, setFilasVendedores] = useState([]);
  const [vendedorGuardando, setVendedorGuardando] = useState(null);
  // Sedes con el desglose de vendedores abierto (fila "Vendedores" de la
  // tabla de metas) — un Set en vez de un solo id para poder comparar dos
  // sedes abiertas a la vez.
  const [sedesConVendedoresAbiertos, setSedesConVendedoresAbiertos] = useState(() => new Set());
  function toggleVendedoresSede(sucursalId) {
    setSedesConVendedoresAbiertos((prev) => {
      const next = new Set(prev);
      if (next.has(sucursalId)) next.delete(sucursalId); else next.add(sucursalId);
      return next;
    });
  }

  // --- Descuentos (Registrar Venta) ---
  // Un % con nombre y vigencia que el vendedor elige de una lista al
  // registrar una venta, en vez de escribir el % a mano (ver
  // routes/descuentos.js y el selector en RegistroVenta.jsx). A diferencia
  // de las Promociones de Inventario, este descuento aplica sobre el total
  // de toda la venta, no sobre un producto puntual.
  const [descuentos, setDescuentos] = useState([]);
  const [showDescuentoForm, setShowDescuentoForm] = useState(false);
  const [editingDescuentoId, setEditingDescuentoId] = useState(null);
  const [descuentoForm, setDescuentoForm] = useState(emptyDescuentoForm());
  const [errorDescuentoForm, setErrorDescuentoForm] = useState('');

  // --- Sucursales ---
  const [sucursales, setSucursales] = useState([]);
  const [limiteSucursales, setLimiteSucursales] = useState(null);
  const [showSucursalForm, setShowSucursalForm] = useState(false);
  const [editingSucursalId, setEditingSucursalId] = useState(null);
  const [sucursalForm, setSucursalForm] = useState(emptySucursalForm());
  const [errorSucursal, setErrorSucursal] = useState('');
  const [solicitudesSede, setSolicitudesSede] = useState([]);
  const [showSolicitudSedeForm, setShowSolicitudSedeForm] = useState(false);
  const [solicitudSedeForm, setSolicitudSedeForm] = useState(emptySolicitudSedeForm());
  const [errorSolicitudSede, setErrorSolicitudSede] = useState('');

  // --- Roles de usuario ---
  const [roles, setRoles] = useState([]);

  // --- Métodos de pago ---
  const [metodosPago, setMetodosPago] = useState([]);
  // Tope de deuda pendiente (ventas "abonado" sin cobrar del todo) por
  // categoría de personal — ver backend/utils/limitesAbonado.js.
  const [limitesAbonado, setLimitesAbonado] = useState([]);
  const [savingLimiteAbonado, setSavingLimiteAbonado] = useState('');
  const [limiteAbonadoDrafts, setLimiteAbonadoDrafts] = useState({});
  // Excepción individual al tope de categoría (ver limites_abonado_usuario).
  const [personasLimiteAbonado, setPersonasLimiteAbonado] = useState([]);
  const [busquedaPersonaLimite, setBusquedaPersonaLimite] = useState('');
  const [savingLimitePersonal, setSavingLimitePersonal] = useState(null);
  const [limitePersonalDrafts, setLimitePersonalDrafts] = useState({});
  // Ajuste manual de "Deuda pendiente (este mes)" (ver limites_abonado_ajuste_mes).
  const [savingDeudaMes, setSavingDeudaMes] = useState(null);
  const [deudaMesDrafts, setDeudaMesDrafts] = useState({});
  const [editandoDeudaMesId, setEditandoDeudaMesId] = useState(null);
  const [showMetodoForm, setShowMetodoForm] = useState(false);
  const [editingMetodoId, setEditingMetodoId] = useState(null);
  const [metodoForm, setMetodoForm] = useState(emptyMetodoForm());
  const [errorMetodo, setErrorMetodo] = useState('');

  // --- Canales de movimiento (Compras/Canje/Premio/Regalo, etc.) ---
  const [canalesMovimiento, setCanalesMovimiento] = useState([]);
  const [nuevoCanalNombre, setNuevoCanalNombre] = useState('');
  const [errorCanalMovimiento, setErrorCanalMovimiento] = useState('');
  const [guardandoCanalMovimiento, setGuardandoCanalMovimiento] = useState(false);

  // --- Series y Sucursal ---
  const [series, setSeries] = useState([]);
  const [errorSeries, setErrorSeries] = useState('');
  const [savingSeriesVentas, setSavingSeriesVentas] = useState(false);
  const [savingSeriesCompras, setSavingSeriesCompras] = useState(false);
  const [direccionPrincipal, setDireccionPrincipal] = useState('');
  const [savingDireccion, setSavingDireccion] = useState(false);
  const [sucursalSeleccionadaId, setSucursalSeleccionadaId] = useState('');
  const [sucursalEditNombre, setSucursalEditNombre] = useState('');
  const [sucursalEditDireccion, setSucursalEditDireccion] = useState('');
  const [savingSucursalSerie, setSavingSucursalSerie] = useState(false);
  const [igvPct, setIgvPct] = useState(18);
  const [savingIgv, setSavingIgv] = useState(false);

  useEffect(() => {
    api.get('/empresa').then((res) => setEmpresa(res.data));
    if (user?.role === 'gerencia' || user?.configuracion_acciones?.empresa) loadNubefact();
    loadSucursales();
    loadLimiteSucursales();
    loadMetodosPago();
    loadLimitesAbonado();
    if (user?.role === 'gerencia') loadPersonasLimiteAbonado();
    // /users, /users/operativos, /sucursales/solicitudes y /roles son
    // estrictamente de Gerencia en el backend (requireGerencia) — ni
    // Supervisor tiene acceso — así que pedirlos para cualquier otro rol
    // solo generaría 403 sin datos que mostrar.
    // Empleados y Sucursales ya no son estrictamente de Gerencia en el
    // backend (ver routes/users.js y routes/sucursales.js: requireAccionConfiguracion) —
    // un rol personalizado con esa acción habilitada en Configuración → Roles
    // también puede pedir estos datos. "Roles de usuario" y "Respaldos" sí
    // siguen exigiendo Gerencia sin excepción.
    if (user?.role === 'gerencia' || user?.configuracion_acciones?.empleados) {
      loadUsuarios();
      loadOperativos();
    }
    if (user?.role === 'gerencia' || user?.configuracion_acciones?.sucursales) {
      loadSolicitudesSede();
    }
    if (user?.role === 'gerencia') {
      loadRoles();
      loadRespaldos();
    }
    loadCanalesMovimiento();
  }, []);

  useEffect(() => {
    if (!empresa) return;
    setDireccionPrincipal(empresa.direccion_fiscal || '');
    setIgvPct(empresa.igv_rate ? Math.round(Number(empresa.igv_rate) * 1000) / 10 : 18);
  }, [empresa]);

  // Carga el valor guardado en el input de cada categoría solo la primera
  // vez que llega (no sobrescribe lo que Gerencia esté escribiendo si
  // loadLimitesAbonado() se repite después de guardar).
  useEffect(() => {
    setLimiteAbonadoDrafts((prev) => {
      const next = { ...prev };
      limitesAbonado.forEach((l) => {
        if (!(l.categoria_staff in next)) next[l.categoria_staff] = l.monto_maximo ?? '';
      });
      return next;
    });
  }, [limitesAbonado]);

  // Mismo criterio, para la excepción individual por persona.
  useEffect(() => {
    setLimitePersonalDrafts((prev) => {
      const next = { ...prev };
      personasLimiteAbonado.forEach((p) => {
        if (!(p.id in next)) next[p.id] = p.limite_personal ?? '';
      });
      return next;
    });
  }, [personasLimiteAbonado]);

  useEffect(() => {
    if (sucursales.length && !sucursalSeleccionadaId) {
      const activa = sucursalActiva && sucursales.find((s) => String(s.id) === String(sucursalActiva.id));
      const inicial = activa || sucursales.find((s) => s.es_principal) || sucursales[0];
      setSucursalSeleccionadaId(String(inicial.id));
    }
  }, [sucursales, sucursalSeleccionadaId, sucursalActiva]);

  useEffect(() => {
    const s = sucursales.find((x) => String(x.id) === String(sucursalSeleccionadaId));
    if (s) {
      setSucursalEditNombre(s.nombre);
      setSucursalEditDireccion(s.direccion || '');
    }
  }, [sucursalSeleccionadaId, sucursales]);

  // Las series son por sede (SUNAT exige una serie distinta por punto de
  // emisión) — cada vez que se cambia la sede seleccionada arriba, se
  // recargan sus propias series. /api/series es de Gerencia únicamente.
  useEffect(() => {
    if (sucursalSeleccionadaId && user?.role === 'gerencia') loadSeries(sucursalSeleccionadaId);
  }, [sucursalSeleccionadaId, user]);

  // No se manda el filtro de Estado al backend: siempre se trae el set
  // completo (activos + inactivos) que cumpla categoría/sede, para poder
  // mostrar el conteo de ambos sin depender de qué estado esté filtrado en
  // pantalla — el filtro de Estado se aplica del lado del cliente (ver
  // usuariosFiltrados), igual que en Entrenadores y Supervisores.
  function loadUsuarios(overrides) {
    const categoria = overrides?.categoria !== undefined ? overrides.categoria : categoriaFiltroUsuarios;
    const sede = overrides?.sede !== undefined ? overrides.sede : sedeFiltroUsuarios;
    const params = {};
    if (q) params.q = q;
    if (categoria) params.categoria_staff = categoria;
    if (sede) params.sucursal_id = sede;
    api.get('/users', { params }).then((res) => setUsuarios(res.data));
  }

  // No se manda el filtro de Estado al backend (a diferencia de Empleados):
  // acá siempre se trae el set completo (activos + inactivos) para poder
  // mostrar el conteo de ambos sin depender de qué estado esté filtrado en
  // pantalla; el filtro de Estado se aplica del lado del cliente sobre ese
  // mismo set (ver operativosFiltrados).
  function loadOperativos(overrides) {
    const categoria = overrides?.categoria !== undefined ? overrides.categoria : categoriaFiltroOperativos;
    const sede = overrides?.sede !== undefined ? overrides.sede : sedeFiltroOperativos;
    const params = {};
    if (qOperativos) params.q = qOperativos;
    if (categoria) params.categoria_staff = categoria;
    if (sede) params.sucursal_id = sede;
    api.get('/users/operativos', { params }).then((res) => setOperativos(res.data));
  }

  function loadMetas() {
    api.get('/metas-venta', { params: { anio: metasAnio, mes: metasMes } }).then((res) => setFilasMetas(res.data));
  }

  function loadVendedores() {
    api.get('/metas-venta/vendedores', { params: { anio: metasAnio, mes: metasMes } }).then((res) => setFilasVendedores(res.data));
  }

  async function exportarMetasCsv(formato) {
    const header = [
      'Sede', 'Categoría', 'Empleados activos', 'Dotación',
      'Meta total del pool (S/)', 'Cuota individual manual (S/)', 'Meta individual (S/)',
    ];
    const rows = filasMetas.map((f) => {
      const esVendedor = f.categoria_staff === 'vendedor';
      const tieneManual = esVendedor && f.monto_individual !== null && f.monto_individual !== undefined;
      const dotacionEfectiva = f.dotacion > 0 ? f.dotacion : f.cantidad_empleados;
      const individual = tieneManual ? f.monto_individual : (dotacionEfectiva > 0 ? f.monto_meta / dotacionEfectiva : 0);
      return [
        f.sede_nombre,
        CATEGORIA_STAFF_LABEL[f.categoria_staff] || f.categoria_staff,
        f.cantidad_empleados,
        f.dotacion || '',
        f.monto_meta,
        esVendedor && f.monto_individual != null ? f.monto_individual : '',
        tieneManual || dotacionEfectiva > 0 ? Math.round(individual * 100) / 100 : '',
      ];
    });
    await exportarTabla(`metas_venta_${metasAnio}_${String(metasMes).padStart(2, '0')}`, header, rows, formato);
  }

  useEffect(() => {
    if (seccion === 'metas') { loadMetas(); loadVendedores(); }
  }, [seccion, metasAnio, metasMes]);

  async function guardarMetaPool(sucursalId, categoriaStaff, montoMeta) {
    const key = `${sucursalId}:${categoriaStaff}`;
    setMetasGuardando(key);
    try {
      await api.put('/metas-venta', { sucursal_id: sucursalId, categoria_staff: categoriaStaff, anio: metasAnio, mes: metasMes, monto_meta: montoMeta });
      setFilasMetas((filas) => filas.map((f) => (
        f.sucursal_id === sucursalId && f.categoria_staff === categoriaStaff ? { ...f, monto_meta: montoMeta } : f
      )));
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo guardar la meta.');
    } finally {
      setMetasGuardando(null);
    }
  }

  async function guardarDotacion(sucursalId, categoriaStaff, dotacion) {
    const key = `${sucursalId}:${categoriaStaff}`;
    setMetasGuardando(key);
    try {
      await api.put('/metas-venta', { sucursal_id: sucursalId, categoria_staff: categoriaStaff, anio: metasAnio, mes: metasMes, dotacion });
      setFilasMetas((filas) => filas.map((f) => (
        f.sucursal_id === sucursalId && f.categoria_staff === categoriaStaff ? { ...f, dotacion } : f
      )));
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo guardar la dotación.');
    } finally {
      setMetasGuardando(null);
    }
  }

  // Cuota individual manual (solo vendedor): reemplaza por completo el
  // cálculo pool/dotación para esa sede+mes. montoIndividual === null borra
  // la asignación manual y vuelve al cálculo automático.
  async function guardarMontoIndividual(sucursalId, categoriaStaff, montoIndividual) {
    const key = `${sucursalId}:${categoriaStaff}`;
    setMetasGuardando(key);
    try {
      await api.put('/metas-venta', { sucursal_id: sucursalId, categoria_staff: categoriaStaff, anio: metasAnio, mes: metasMes, monto_individual: montoIndividual });
      setFilasMetas((filas) => filas.map((f) => (
        f.sucursal_id === sucursalId && f.categoria_staff === categoriaStaff ? { ...f, monto_individual: montoIndividual } : f
      )));
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo guardar la cuota individual.');
    } finally {
      setMetasGuardando(null);
    }
  }

  // Cuota manual de UN vendedor puntual: tiene prioridad sobre la cuota de
  // sede y sobre el cálculo pool/dotación (ver tablero.js). montoMeta null
  // borra la asignación y ese vendedor vuelve a la cuota de su sede.
  async function guardarMontoVendedor(userId, montoMeta) {
    setVendedorGuardando(userId);
    try {
      await api.put('/metas-venta/vendedor', { user_id: userId, anio: metasAnio, mes: metasMes, monto_meta: montoMeta });
      setFilasVendedores((filas) => filas.map((f) => (f.user_id === userId ? { ...f, monto_meta: montoMeta } : f)));
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo guardar la cuota del vendedor.');
    } finally {
      setVendedorGuardando(null);
    }
  }

  function loadDescuentos() {
    api.get('/descuentos').then((res) => setDescuentos(res.data));
  }

  useEffect(() => {
    if (seccion === 'descuentos') loadDescuentos();
  }, [seccion]);

  function openNuevoDescuento() {
    setEditingDescuentoId(null);
    setDescuentoForm(emptyDescuentoForm());
    setErrorDescuentoForm('');
    setShowDescuentoForm(true);
  }

  function openEditDescuento(d) {
    setEditingDescuentoId(d.id);
    setDescuentoForm({
      nombre: d.nombre, porcentaje: d.porcentaje, sucursal_id: d.sucursal_id || '',
      fecha_inicio: d.fecha_inicio, fecha_fin: d.fecha_fin,
    });
    setErrorDescuentoForm('');
    setShowDescuentoForm(true);
  }

  async function handleSubmitDescuento(e) {
    e.preventDefault();
    setErrorDescuentoForm('');
    try {
      const payload = {
        nombre: descuentoForm.nombre, porcentaje: Number(descuentoForm.porcentaje),
        sucursal_id: descuentoForm.sucursal_id || null,
        fecha_inicio: descuentoForm.fecha_inicio, fecha_fin: descuentoForm.fecha_fin,
      };
      if (editingDescuentoId) await api.put(`/descuentos/${editingDescuentoId}`, payload);
      else await api.post('/descuentos', payload);
      toast.success(editingDescuentoId ? 'Descuento actualizado.' : 'Descuento creado.');
      setShowDescuentoForm(false);
      loadDescuentos();
    } catch (err) {
      setErrorDescuentoForm(err.response?.data?.error || 'No se pudo guardar el descuento.');
    }
  }

  async function handleToggleEstadoDescuento(d) {
    try {
      await api.put(`/descuentos/${d.id}/estado`, { activo: !d.activo });
      toast.success(d.activo ? 'Descuento desactivado.' : 'Descuento activado.');
      loadDescuentos();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  function loadSucursales() {
    api.get('/sucursales', { params: { todas: 1 } }).then((res) => setSucursales(res.data));
  }

  function loadLimiteSucursales() {
    api.get('/sucursales/limite').then((res) => setLimiteSucursales(res.data));
  }

  function loadSolicitudesSede() {
    api.get('/sucursales/solicitudes').then((res) => setSolicitudesSede(res.data));
  }

  function openNuevaSolicitudSede() {
    setSolicitudSedeForm(emptySolicitudSedeForm());
    setErrorSolicitudSede('');
    setShowSolicitudSedeForm(true);
  }

  async function handleSubmitSolicitudSede(e) {
    e.preventDefault();
    setErrorSolicitudSede('');
    try {
      await api.post('/sucursales/solicitudes', solicitudSedeForm);
      toast.success('Solicitud enviada — tu proveedor la revisará.');
      setShowSolicitudSedeForm(false);
      loadSolicitudesSede();
    } catch (err) {
      setErrorSolicitudSede(err.response?.data?.error || 'No se pudo enviar la solicitud.');
    }
  }

  async function ensureRolesPredeterminados(rolesActuales) {
    const faltantes = Object.entries(ROLES_PRESET_MODULOS).filter(
      ([nombre]) => !rolesActuales.some((r) => r.nombre === nombre)
    );
    if (faltantes.length === 0) return rolesActuales;
    for (const [nombre, modulos] of faltantes) {
      const permisos = {};
      modulos.forEach((m) => { permisos[m] = true; });
      // El rol "Supervisor" predeterminado arranca con las 7 acciones de
      // Permisos de Supervisor prendidas (Configuración → Roles → editar
      // rol) — mismo criterio que antes tenía por su nombre, pero ahora
      // explícito y editable como cualquier otro rol.
      const acciones = nombre === 'Supervisor'
        ? {
          supervisor: {
            aprobar_traslados: true, reatribuir_venta: true, cambiar_sede: true, compartir_tablero: true,
            canales_movimiento: true, ver_todos_planilla_caja: true, sin_turno_caja: true,
          },
        }
        : undefined;
      await api.post('/roles', { nombre, descripcion: `Rol predeterminado: ${nombre}.`, permisos, acciones });
    }
    const res = await api.get('/roles');
    return res.data;
  }

  function loadRoles() {
    api.get('/roles').then(async (res) => {
      const asegurados = await ensureRolesPredeterminados(res.data);
      setRoles(asegurados);
    });
  }

  function loadMetodosPago() {
    api.get('/metodos-pago', { params: { todos: 1 } }).then((res) => setMetodosPago(res.data));
  }

  function loadLimitesAbonado() {
    api.get('/limites-abonado').then((res) => setLimitesAbonado(res.data));
  }

  async function handleGuardarLimiteAbonado(categoria_staff, monto_maximo) {
    setSavingLimiteAbonado(categoria_staff);
    try {
      await api.put('/limites-abonado', { categoria_staff, monto_maximo: monto_maximo === '' ? null : Number(monto_maximo) });
      loadLimitesAbonado();
      toast.success('Límite de venta al crédito actualizado.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo actualizar el límite.');
    } finally {
      setSavingLimiteAbonado('');
    }
  }

  function loadPersonasLimiteAbonado() {
    api.get('/limites-abonado/personas').then((res) => setPersonasLimiteAbonado(res.data)).catch(() => {});
  }

  async function handleGuardarLimitePersonal(userId, monto_maximo) {
    setSavingLimitePersonal(userId);
    try {
      await api.put(`/limites-abonado/personas/${userId}`, { monto_maximo: monto_maximo === '' ? null : Number(monto_maximo) });
      loadPersonasLimiteAbonado();
      toast.success('Límite de crédito de esta persona actualizado.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo actualizar el límite.');
    } finally {
      setSavingLimitePersonal(null);
    }
  }

  async function handleGuardarDeudaMes(userId, monto) {
    setSavingDeudaMes(userId);
    try {
      await api.put(`/limites-abonado/personas/${userId}/deuda-mes`, { monto: monto === '' ? null : Number(monto) });
      loadPersonasLimiteAbonado();
      setEditandoDeudaMesId(null);
      toast.success('Deuda pendiente de este mes actualizada.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo actualizar la deuda pendiente.');
    } finally {
      setSavingDeudaMes(null);
    }
  }

  function loadCanalesMovimiento() {
    api.get('/movements/canales').then((res) => setCanalesMovimiento(res.data));
  }

  async function handleCrearCanalMovimiento(e) {
    e.preventDefault();
    setErrorCanalMovimiento('');
    if (!nuevoCanalNombre.trim()) { setErrorCanalMovimiento('El nombre es requerido.'); return; }
    setGuardandoCanalMovimiento(true);
    try {
      await api.post('/movements/canales', { nombre: nuevoCanalNombre.trim() });
      setNuevoCanalNombre('');
      toast.success('Canal creado.');
      loadCanalesMovimiento();
    } catch (err) {
      setErrorCanalMovimiento(err.response?.data?.error || 'No se pudo crear el canal.');
    } finally {
      setGuardandoCanalMovimiento(false);
    }
  }

  async function handleEliminarCanalMovimiento(c) {
    if (!window.confirm(`¿Eliminar el canal "${c.nombre}"? Los movimientos ya registrados con este canal conservan el nombre tal cual quedó guardado — solo deja de aparecer como opción para movimientos nuevos.`)) return;
    try {
      await api.delete(`/movements/canales/${c.id}`);
      toast.success('Canal eliminado.');
      loadCanalesMovimiento();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo eliminar el canal.');
    }
  }

  function loadRespaldos() {
    api.get('/empresa/respaldos').then((res) => setRespaldos(res.data));
    api.get('/empresa/respaldos-nube').then((res) => setNubeConfigurada(res.data.configurado));
  }

  async function handleCrearRespaldo() {
    setCreandoRespaldo(true);
    try {
      await api.post('/empresa/respaldos');
      toast.success('Respaldo creado.');
      loadRespaldos();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo crear el respaldo.');
    } finally {
      setCreandoRespaldo(false);
    }
  }

  async function handleDescargarRespaldo(nombre) {
    try {
      const res = await api.get(`/empresa/respaldos/${nombre}/descargar`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = nombre;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      toast.error('No se pudo descargar el respaldo.');
    }
  }

  async function handleBorrarDatosPrueba() {
    const primeraConfirmacion = window.confirm(
      '¿Borrar TODOS los datos de prueba?\n\n' +
      'Esto elimina para siempre: clientes, productos, ventas, boletas/facturas, notas de venta, ' +
      'compras, proveedores, movimientos de stock, lotes, traslados, producción, cotizaciones, ' +
      'guías de remisión, promociones, mensajes al soporte, pagos QR y todo lo registrado en Caja.\n\n' +
      'Se mantienen tus empleados, sedes, roles, métodos de pago y demás configuración.\n\n' +
      'Esta acción NO se puede deshacer.'
    );
    if (!primeraConfirmacion) return;
    const texto = window.prompt('Para confirmar, escribe BORRAR en mayúsculas:');
    if (texto !== 'BORRAR') {
      if (texto !== null) toast.error('Texto de confirmación incorrecto. No se borró nada.');
      return;
    }
    setBorrandoDatos(true);
    try {
      await api.post('/empresa/borrar-datos-prueba', { confirmar: 'BORRAR' });
      toast.success('Datos de prueba eliminados. El CRM quedó listo para operar con datos reales.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo completar el borrado.');
    } finally {
      setBorrandoDatos(false);
    }
  }

  async function handleVerDetalleInventarioSede() {
    if (!sedeABorrarInventario) { toast.error('Selecciona una sede.'); return; }
    setViendoDetalleInventarioSede(true);
    try {
      const res = await api.get('/empresa/inventario-sede-preview', { params: { sucursal_id: sedeABorrarInventario } });
      const filas = res.data.detalle.map((d) => [
        d.codigo, d.nombre, d.stock_en_sede, d.stock_global,
        d.accion === 'eliminar' ? 'Se borraría del catálogo' : 'Se conservaría (solo stock en 0)',
        d.motivos.join(' | '),
      ]);
      await descargarComoExcel(
        `vista_previa_borrado_${res.data.sede}.xlsx`,
        ['Código', 'Nombre', 'Stock en esta sede', 'Stock global', 'Acción', 'Motivo(s) para conservarlo'],
        filas
      );
      toast.success(`${res.data.total} producto(s) revisados: ${res.data.a_eliminar} se borrarían, ${res.data.a_conservar} se conservarían.`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo generar la vista previa.');
    } finally {
      setViendoDetalleInventarioSede(false);
    }
  }

  async function handleBorrarInventarioSede() {
    if (!sedeABorrarInventario) { toast.error('Selecciona una sede.'); return; }
    const sede = sucursales.find((s) => String(s.id) === String(sedeABorrarInventario));
    const nombreSede = sede?.nombre || 'la sede seleccionada';
    const primeraConfirmacion = window.confirm(
      `¿Borrar el inventario de ${nombreSede}?\n\n` +
      'Los productos que solo existen en esa sede y nunca se usaron en una venta, compra, ' +
      'cotización, guía, traslado, receta o promoción se BORRAN POR COMPLETO del catálogo ' +
      '(típicamente los que cargaste de prueba). Los que sí están compartidos con otra sede o ' +
      'tienen algún historial real se conservan, pero su stock y kardex en esa sede quedan en 0.\n\n' +
      'Esta acción NO se puede deshacer.'
    );
    if (!primeraConfirmacion) return;
    const texto = window.prompt('Para confirmar, escribe BORRAR en mayúsculas:');
    if (texto !== 'BORRAR') {
      if (texto !== null) toast.error('Texto de confirmación incorrecto. No se borró nada.');
      return;
    }
    setBorrandoInventarioSede(true);
    try {
      const res = await api.post('/empresa/borrar-inventario-sede', { sucursal_id: sedeABorrarInventario, confirmar: 'BORRAR' });
      toast.success(
        `Inventario de ${res.data.sede} borrado: ${res.data.productos_eliminados} producto(s) eliminados del catálogo, ` +
        `${res.data.productos_solo_reseteados} solo reseteados (compartidos o con historial).`
      );
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo completar el borrado.');
    } finally {
      setBorrandoInventarioSede(false);
    }
  }

  function loadSeries(sucursalId) {
    // El correlativo editable arranca en el número real que se va a usar
    // (ya combinado con lo que se emitió), no en el valor crudo guardado —
    // así el admin ve y edita el número que de verdad importa.
    api.get('/series', { params: { sucursal_id: sucursalId } })
      .then((res) => setSeries(res.data.map((s) => ({ ...s, siguiente_numero: s.siguiente_numero_real }))));
  }

  async function handleModificarDireccion() {
    setErrorSeries('');
    setSavingDireccion(true);
    try {
      const res = await api.put('/empresa/direccion', { direccion_fiscal: direccionPrincipal });
      setEmpresa(res.data);
      refreshEmpresa();
      toast.success('Dirección principal actualizada.');
    } catch (err) {
      setErrorSeries(err.response?.data?.error || 'No se pudo actualizar la dirección.');
    } finally {
      setSavingDireccion(false);
    }
  }

  async function handleModificarSucursalSerie() {
    if (!sucursalSeleccionadaId) return;
    setErrorSeries('');
    setSavingSucursalSerie(true);
    try {
      await api.put(`/sucursales/${sucursalSeleccionadaId}`, { nombre: sucursalEditNombre, direccion: sucursalEditDireccion });
      await loadSucursales();
      // Si la sede que se acaba de renombrar es la sede activa de esta sesión,
      // el encabezado (que guarda el nombre por separado) también se actualiza.
      if (sucursalActiva && String(sucursalActiva.id) === String(sucursalSeleccionadaId)) {
        setSucursalActiva(sucursalSeleccionadaId, sucursalEditNombre);
      }
      toast.success('Nombre y dirección de la sede actualizados.');
    } catch (err) {
      setErrorSeries(err.response?.data?.error || 'No se pudo actualizar la sede.');
    } finally {
      setSavingSucursalSerie(false);
    }
  }

  async function handleModificarIgv() {
    setErrorSeries('');
    setSavingIgv(true);
    try {
      const res = await api.put('/empresa/igv-rate', { igv_rate_pct: Number(igvPct) });
      setEmpresa(res.data);
      refreshEmpresa();
      toast.success('Tasa de IGV actualizada.');
    } catch (err) {
      setErrorSeries(err.response?.data?.error || 'No se pudo actualizar la tasa de IGV.');
    } finally {
      setSavingIgv(false);
    }
  }

  function updateSerieField(tipo, patch) {
    setSeries((prev) => prev.map((s) => (s.tipo_documento === tipo ? { ...s, ...patch } : s)));
  }

  async function handleModificarSeries(tipos, setSaving) {
    if (!sucursalSeleccionadaId) return;
    setErrorSeries('');
    setSaving(true);
    try {
      const payload = series
        .filter((s) => tipos.includes(s.tipo_documento))
        .map((s) => ({ tipo_documento: s.tipo_documento, serie: s.serie, siguiente_numero: s.siguiente_numero }));
      const res = await api.put('/series', { sucursal_id: sucursalSeleccionadaId, series: payload });
      setSeries(res.data.map((s) => ({ ...s, siguiente_numero: s.siguiente_numero_real })));
      toast.success('Series actualizadas.');
    } catch (err) {
      setErrorSeries(err.response?.data?.error || 'No se pudieron actualizar las series.');
    } finally {
      setSaving(false);
    }
  }

  // Gerencia entra siempre; cualquier otro rol solo si Configuración → Roles
  // le habilitó el módulo "Configuración" (ver utils/permisos.js) — qué
  // pestañas ve exactamente dentro depende de puedeVerSeccionConfig, más
  // abajo, calculado con las acciones que vinieron en el login
  // (user.configuracion_acciones).
  if (!user || (user.role !== 'gerencia' && !user.permisos?.configuracion)) {
    return (
      <div className="panel">
        <h3>Acceso restringido</h3>
        <p className="empty-row">No tienes permiso para acceder a Configuración.</p>
        <button className="btn-secondary" onClick={() => navigate('/menu')}>Volver al menú</button>
      </div>
    );
  }

  const puedeVerSeccionConfig = (key) => user.role === 'gerencia' || !!user.configuracion_acciones?.[key];

  async function handleGuardarEmpresa(e) {
    e.preventDefault();
    setErrorEmpresa('');
    setSavingEmpresa(true);
    try {
      const res = await api.put('/empresa', empresa);
      setEmpresa(res.data);
      refreshEmpresa();
      toast.success('Datos de la empresa actualizados. Ya aparecen en el encabezado y en los comprobantes.');
    } catch (err) {
      setErrorEmpresa(err.response?.data?.error || 'No se pudo guardar.');
    } finally {
      setSavingEmpresa(false);
    }
  }

  async function handleGuardarNubefact(e) {
    e.preventDefault();
    setErrorNubefact('');
    setGuardandoNubefact(true);
    try {
      const res = await api.put('/empresa/nubefact', {
        nubefact_ruta: nubefactRutaInput,
        nubefact_token: nubefactTokenInput,
      });
      setNubefactInfo({ ...res.data, usando_variable_de_entorno: false });
      setNubefactTokenInput('');
      toast.success('Cuenta de Nubefact guardada.');
    } catch (err) {
      setErrorNubefact(err.response?.data?.error || 'No se pudo guardar.');
    } finally {
      setGuardandoNubefact(false);
    }
  }

  async function handleVerMiIp() {
    setCargandoMiIp(true);
    try {
      const res = await api.get('/empresa/mi-ip');
      setMiIp(res.data.ip);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo consultar la IP.');
    } finally {
      setCargandoMiIp(false);
    }
  }

  async function handleGuardarComprobantes(e) {
    e.preventDefault();
    setErrorComprobantes('');
    setSavingComprobantes(true);
    try {
      const res = await api.put('/empresa', empresa);
      setEmpresa(res.data);
      refreshEmpresa();
      toast.success('Diseño del comprobante actualizado.');
      loadPreview();
    } catch (err) {
      setErrorComprobantes(err.response?.data?.error || 'No se pudo guardar.');
    } finally {
      setSavingComprobantes(false);
    }
  }

  function loadPreview() {
    setLoadingPreview(true);
    api.get('/empresa/comprobante-preview', { responseType: 'blob' })
      .then((res) => {
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        const url = URL.createObjectURL(res.data);
        previewUrlRef.current = url;
        setPreviewUrl(url);
      })
      .finally(() => setLoadingPreview(false));
  }

  useEffect(() => {
    if (seccion === 'comprobantes' && !previewUrl) loadPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seccion]);

  useEffect(() => {
    return () => { if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current); };
  }, []);

  function handleLogoChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1.3 * 1024 * 1024) {
      toast.error('La imagen es muy pesada. Usa una de menos de 1MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setEmpresa({ ...empresa, logo_data_url: reader.result });
    reader.readAsDataURL(file);
  }

  function openNewUser() {
    setEditingId(null);
    setForm({ ...emptyUserForm(), custom_role_id: idRolPorNombre(roles, 'Cajero') });
    setErrorForm('');
    setShowForm(true);
  }

  function handleRolChange(valor) {
    if (valor === 'gerencia') {
      setForm((f) => ({ ...f, role: 'gerencia', custom_role_id: '' }));
    } else {
      setForm((f) => ({ ...f, role: 'vendedor', custom_role_id: valor }));
    }
  }

  function openEditUser(u) {
    setEditingId(u.id);
    setForm({
      username: u.username, password: '', nombres: u.nombres || '', apellidos: u.apellidos || '',
      email: u.email || '', telefono: u.telefono || '', dni: u.dni || '', role: u.role,
      sucursal_id: u.sucursal_id || '', custom_role_id: u.custom_role_id || '',
      categoria_staff: u.categoria_staff || 'vendedor', turno: u.turno || '',
    });
    setErrorForm('');
    setShowForm(true);
  }

  async function handleSubmitUser(e) {
    e.preventDefault();
    setErrorForm('');
    const payloadComun = {
      nombres: form.nombres, apellidos: form.apellidos, email: form.email || null, telefono: form.telefono || null,
      dni: form.dni, role: form.role, sucursal_id: form.sucursal_id || null, custom_role_id: form.custom_role_id || null,
      categoria_staff: form.categoria_staff || 'vendedor', turno: form.turno || null,
    };
    try {
      if (editingId) {
        const payload = { ...payloadComun };
        if (form.password) payload.password = form.password;
        await api.put(`/users/${editingId}`, payload);
        toast.success('Empleado actualizado.');
      } else {
        await api.post('/users', { ...payloadComun, username: form.username, password: form.password });
        toast.success('Empleado creado. Ya puede iniciar sesión con esas credenciales.');
      }
      setShowForm(false);
      loadUsuarios();
    } catch (err) {
      setErrorForm(err.response?.data?.error || 'No se pudo guardar el empleado.');
    }
  }

  async function handleToggleEstado(u) {
    const accion = u.activo ? 'desactivar' : 'activar';
    if (!window.confirm(`¿Seguro que quieres ${accion} a ${u.full_name}?`)) return;
    try {
      await api.put(`/users/${u.id}/estado`, { activo: !u.activo });
      toast.success(`Empleado ${u.activo ? 'desactivado' : 'activado'}.`);
      loadUsuarios();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  async function handleRestablecerContrasena(u) {
    if (!window.confirm(`¿Restablecer la contraseña de ${u.full_name} a la predeterminada (${PASSWORD_PREDETERMINADA})?`)) return;
    try {
      await api.put(`/users/${u.id}`, { password: PASSWORD_PREDETERMINADA });
      toast.success(`Contraseña de ${u.full_name} restablecida a ${PASSWORD_PREDETERMINADA}.`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo restablecer la contraseña.');
    }
  }

  async function exportarEmpleadosCsv(formato) {
    const header = ['Nombres', 'Apellidos', 'Rol', 'Sede', 'DNI', 'Correo', 'Teléfono', 'Estado'];
    const rows = usuariosFiltrados.map((u) => [
      u.nombres || '', u.apellidos || '',
      u.role === 'gerencia' ? 'Gerencia' : (u.rol_personalizado_nombre || 'Sin rol asignado'),
      u.sucursal_nombre || 'Todas las sedes',
      u.dni || '', u.email || '', u.telefono || '', u.activo ? 'Habilitado' : 'Deshabilitado',
    ]);
    await exportarTabla('empleados', header, rows, formato);
  }

  async function exportarOperativosCsv(formato) {
    const header = ['Nombres', 'Apellidos', 'Categoría', 'Sede', 'N° documento', 'Turno', 'Estado'];
    const rows = operativosFiltrados.map((o) => [
      o.nombres || o.full_name || '', o.apellidos || '',
      CATEGORIA_STAFF_LABEL[o.categoria_staff] || o.categoria_staff || '',
      o.sucursal_nombre || 'Todas las sedes',
      o.dni || '',
      o.turno === 'manana' ? 'Mañana' : o.turno === 'tarde' ? 'Tarde' : '',
      o.activo ? 'Habilitado' : 'Deshabilitado',
    ]);
    await exportarTabla('entrenadores-supervisores', header, rows, formato);
  }

  function openNewOperativo() {
    setEditingOperativoId(null);
    setOperativoForm(emptyOperativoForm());
    setErrorOperativoForm('');
    setShowOperativoForm(true);
  }

  function openEditOperativo(o) {
    setEditingOperativoId(o.id);
    setOperativoForm({
      nombres: o.nombres || '', apellidos: o.apellidos || '', dni: o.dni || '',
      categoria_staff: o.categoria_staff || 'trainer', sucursal_id: o.sucursal_id || '', turno: o.turno || '',
    });
    setErrorOperativoForm('');
    setShowOperativoForm(true);
  }

  async function handleSubmitOperativo(e) {
    e.preventDefault();
    setErrorOperativoForm('');
    const payload = {
      nombres: operativoForm.nombres, apellidos: operativoForm.apellidos, dni: operativoForm.dni,
      categoria_staff: operativoForm.categoria_staff, sucursal_id: operativoForm.sucursal_id || null,
      turno: operativoForm.turno || null,
    };
    try {
      if (editingOperativoId) {
        await api.put(`/users/${editingOperativoId}`, payload);
        toast.success('Registro actualizado.');
      } else {
        await api.post('/users/operativos', payload);
        toast.success('Registro creado — no tiene usuario ni contraseña, no puede iniciar sesión.');
      }
      setShowOperativoForm(false);
      loadOperativos();
    } catch (err) {
      setErrorOperativoForm(err.response?.data?.error || 'No se pudo guardar el registro.');
    }
  }

  async function handleToggleEstadoOperativo(o) {
    const accion = o.activo ? 'desactivar' : 'activar';
    if (!window.confirm(`¿Seguro que quieres ${accion} a ${o.full_name}?`)) return;
    try {
      await api.put(`/users/${o.id}/estado`, { activo: !o.activo });
      toast.success(`Registro ${o.activo ? 'desactivado' : 'activado'}.`);
      loadOperativos();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  async function handleEliminarOperativo(o) {
    if (!window.confirm(`¿Eliminar a ${o.full_name} por completo? Esta acción no se puede deshacer.`)) return;
    try {
      await api.delete(`/users/operativos/${o.id}`);
      toast.success('Registro eliminado.');
      loadOperativos();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo eliminar el registro.');
    }
  }

  function openCargaMasivaOperativos() {
    setCargaOperativosFileName('');
    setCargaOperativosRows([]);
    setCargaOperativosResult(null);
    setErrorCargaOperativos('');
    setShowCargaMasivaOperativos(true);
  }

  async function handleCargaOperativosFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setCargaOperativosFileName(file.name);
    setCargaOperativosResult(null);
    setErrorCargaOperativos('');
    try {
      const texto = await leerArchivoComoTextoCsv(file);
      const rows = parseCsvOperativos(texto);
      setCargaOperativosRows(rows);
      if (rows.length === 0) setErrorCargaOperativos('No se encontraron filas válidas (columnas esperadas: dni, nombres, apellidos, categoria_staff, sede, turno).');
    } catch {
      setErrorCargaOperativos('No se pudo leer el archivo. Verifica que sea un CSV o Excel (.xlsx) válido.');
    }
  }

  async function handleCargaMasivaOperativosSubmit(e) {
    e.preventDefault();
    setErrorCargaOperativos('');
    if (cargaOperativosRows.length === 0) { setErrorCargaOperativos('Selecciona un archivo CSV con al menos una fila.'); return; }
    try {
      const res = await api.post('/users/operativos/carga-masiva', { rows: cargaOperativosRows });
      setCargaOperativosResult(res.data);
      if (res.data.creados.length > 0) toast.success(`${res.data.creados.length} registro(s) creados.`);
      if (res.data.actualizados.length > 0) toast.success(`${res.data.actualizados.length} registro(s) actualizados.`);
      if (res.data.errores.length > 0) toast.error(`${res.data.errores.length} fila(s) con errores. Revisa el detalle.`);
      loadOperativos();
    } catch (err) {
      setErrorCargaOperativos(err.response?.data?.error || 'No se pudo procesar el archivo.');
    }
  }

  function descargarPlantillaCargaMasivaOperativos() {
    const header = CARGA_MASIVA_OPERATIVOS_COLUMNAS;
    const ejemplo = ['87654321', 'Lucía', 'Fernández', 'Trainer', sucursales[0]?.nombre || '', 'Mañana'];
    const csv = [header, ejemplo].map((r) => r.join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'plantilla_carga_masiva_operativos.csv';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }

  function descargarPlantillaCargaMasivaOperativosExcel() {
    const ejemplo = ['87654321', 'Lucía', 'Fernández', 'Trainer', sucursales[0]?.nombre || '', 'Mañana'];
    descargarComoExcel('plantilla_carga_masiva_operativos.xlsx', CARGA_MASIVA_OPERATIVOS_COLUMNAS, [ejemplo]);
  }

  // Corrección única de datos históricos (ver routes/notasVenta.js: POST
  // /corregir-subtotales-descuento): notas de venta ya registradas con
  // descuento, cuyos ítems se guardaron sin ese descuento aplicado — por
  // eso el reporte "Ventas" sumaba más de lo real. Solo toca el subtotal de
  // los ítems, nunca el total ni lo ya cobrado; segura de correr más de
  // una vez (lo que ya está corregido no vuelve a cambiar).
  async function corregirSubtotalesDescuento() {
    if (!window.confirm(
      'Esto recalcula el subtotal de cada producto en las notas de venta ya registradas que tengan un Descuento con nombre aplicado, para que vuelva a coincidir con el total real de la venta. No cambia el total ni lo ya cobrado. ¿Continuar?'
    )) return;
    setCorrigiendoSubtotales(true);
    try {
      const res = await api.post('/notas-venta/corregir-subtotales-descuento');
      toast.success(`Revisadas ${res.data.notasRevisadas}, corregidas ${res.data.notasCorregidas} nota(s) de venta (${res.data.itemsCorregidos} producto(s)).`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo hacer la corrección.');
    } finally {
      setCorrigiendoSubtotales(false);
    }
  }

  async function exportarDatos(config, todasSedes = false) {
    setExportandoKey(todasSedes ? `${config.key}:todas` : config.key);
    try {
      const params = new URLSearchParams();
      if (todasSedes) params.set('todas_sedes', '1');
      if (config.permiteFechas) {
        if (exportDesde) params.set('desde', exportDesde);
        if (exportHasta) params.set('hasta', exportHasta);
      }
      const query = params.toString();
      const endpoint = query ? `${config.endpoint}?${query}` : config.endpoint;
      const datos = config.fetchAll ? await config.fetchAll() : (await api.get(endpoint)).data;
      const filas = datos.map((fila) => {
        const f = config.transformar ? config.transformar(fila) : fila;
        return config.columnas.map((c) => f[c] ?? '');
      });
      const nombreArchivo = todasSedes ? `${config.key}_todas_sedes.xlsx` : `${config.key}.xlsx`;
      await descargarComoExcel(nombreArchivo, config.headers || config.columnas, filas);
      toast.success(`${config.titulo}: Excel generado con ${filas.length} fila${filas.length === 1 ? '' : 's'}.`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo generar el Excel.');
    } finally {
      setExportandoKey(null);
    }
  }

  function openImportador(key) {
    setImportFileName('');
    setImportRows([]);
    setImportResult(null);
    setErrorImport('');
    setImportSumarStock(false);
    setImportadorActivo(key);
  }

  async function handleImportFileChange(e) {
    const file = e.target.files?.[0];
    const config = IMPORTADORES_MASIVOS.find((i) => i.key === importadorActivo);
    if (!file || !config) return;
    setImportFileName(file.name);
    setImportResult(null);
    setErrorImport('');
    try {
      const texto = await leerArchivoComoTextoCsv(file);
      const rows = parseCsvGenerico(texto, config.columnas);
      setImportRows(rows);
      if (rows.length === 0) setErrorImport(`No se encontraron filas válidas (columnas esperadas: ${config.columnas.join(', ')}).`);
    } catch {
      setErrorImport('No se pudo leer el archivo. Verifica que sea un CSV o Excel (.xlsx) válido.');
    }
  }

  async function handleImportSubmit(e) {
    e.preventDefault();
    const config = IMPORTADORES_MASIVOS.find((i) => i.key === importadorActivo);
    if (!config) return;
    setErrorImport('');
    if (importRows.length === 0) { setErrorImport('Selecciona un archivo CSV o Excel con al menos una fila.'); return; }
    setSavingImport(true);
    try {
      const res = await api.post(config.endpoint, {
        rows: importRows,
        ...(config.permiteSumarStock ? { sumar_stock: importSumarStock } : {}),
        ...(config.extraBody || {}),
      });
      setImportResult(res.data);
      if (res.data.aplicado === false) {
        toast.error(`No se cargó nada: ${res.data.errores.length} fila(s) con errores. Corrige tu archivo y vuelve a subirlo.`);
      } else {
        if (res.data.creados?.length > 0) toast.success(`${res.data.creados.length} registro(s) creados.`);
        if (res.data.actualizados?.length > 0) toast.success(`${res.data.actualizados.length} registro(s) actualizados.`);
        if (res.data.errores?.length > 0) toast.error(`${res.data.errores.length} fila(s) con errores. Revisa el detalle.`);
      }
    } catch (err) {
      setErrorImport(err.response?.data?.error || 'No se pudo procesar el archivo.');
    } finally {
      setSavingImport(false);
    }
  }

  function descargarPlantillaImportador(config) {
    const csv = [config.columnas, config.filaEjemplo].map((r) => r.join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `plantilla_${config.key}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }

  function descargarPlantillaImportadorExcel(config) {
    descargarComoExcel(`plantilla_${config.key}.xlsx`, config.columnas, [config.filaEjemplo]);
  }

  function openNewSucursal() {
    setEditingSucursalId(null);
    setSucursalForm(emptySucursalForm());
    setErrorSucursal('');
    setShowSucursalForm(true);
  }

  function openEditSucursal(s) {
    setEditingSucursalId(s.id);
    setSucursalForm({ nombre: s.nombre, direccion: s.direccion || '' });
    setErrorSucursal('');
    setShowSucursalForm(true);
  }

  async function handleSubmitSucursal(e) {
    e.preventDefault();
    setErrorSucursal('');
    try {
      if (editingSucursalId) {
        await api.put(`/sucursales/${editingSucursalId}`, sucursalForm);
        toast.success('Sede actualizada.');
      } else {
        await api.post('/sucursales', sucursalForm);
        toast.success('Sede creada.');
      }
      setShowSucursalForm(false);
      loadSucursales();
      loadLimiteSucursales();
    } catch (err) {
      setErrorSucursal(err.response?.data?.error || 'No se pudo guardar la sede.');
    }
  }

  async function handleToggleSucursalEstado(s) {
    const accion = s.activo ? 'desactivar' : 'activar';
    if (!window.confirm(`¿Seguro que quieres ${accion} la sede "${s.nombre}"?`)) return;
    try {
      await api.put(`/sucursales/${s.id}/estado`, { activo: !s.activo });
      toast.success(`Sede ${s.activo ? 'desactivada' : 'activada'}.`);
      loadSucursales();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  async function handleToggleRoleEstado(r) {
    const accion = r.activo ? 'desactivar' : 'activar';
    if (!window.confirm(`¿Seguro que quieres ${accion} el rol "${r.nombre}"?`)) return;
    try {
      await api.put(`/roles/${r.id}/estado`, { activo: !r.activo });
      toast.success(`Rol ${r.activo ? 'desactivado' : 'activado'}.`);
      loadRoles();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  function openNewMetodo() {
    setEditingMetodoId(null);
    setMetodoForm(emptyMetodoForm());
    setErrorMetodo('');
    setShowMetodoForm(true);
  }

  function openEditMetodo(m) {
    setEditingMetodoId(m.id);
    setMetodoForm({ nombre: m.nombre, tipo: m.tipo, color: m.color, icono: m.icono, qr_data_url: m.qr_data_url || '', link_pago: m.link_pago || '' });
    setErrorMetodo('');
    setShowMetodoForm(true);
  }

  function handleMetodoQrChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1.3 * 1024 * 1024) {
      toast.error('La imagen es muy pesada. Usa una de menos de 1MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setMetodoForm((prev) => ({ ...prev, qr_data_url: reader.result }));
    reader.readAsDataURL(file);
  }

  async function handleSubmitMetodo(e) {
    e.preventDefault();
    setErrorMetodo('');
    try {
      if (editingMetodoId) {
        await api.put(`/metodos-pago/${editingMetodoId}`, metodoForm);
        toast.success('Método de pago actualizado.');
      } else {
        await api.post('/metodos-pago', metodoForm);
        toast.success('Método de pago creado.');
      }
      setShowMetodoForm(false);
      loadMetodosPago();
    } catch (err) {
      setErrorMetodo(err.response?.data?.error || 'No se pudo guardar el método de pago.');
    }
  }

  async function handleToggleMetodoEstado(m) {
    const accion = m.activo ? 'desactivar' : 'activar';
    if (!window.confirm(`¿Seguro que quieres ${accion} "${m.nombre}"?`)) return;
    try {
      await api.put(`/metodos-pago/${m.id}/estado`, { activo: !m.activo });
      toast.success(`"${m.nombre}" ${m.activo ? 'desactivado' : 'activado'}.`);
      loadMetodosPago();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cambiar el estado.');
    }
  }

  // Conteo de activos/inactivos sobre el set ya filtrado por búsqueda,
  // categoría y sede (pero no por estado) — así el conteo no cambia según
  // qué estado esté seleccionado en el filtro. operativosFiltrados es lo que
  // realmente se pinta en la tabla, aplicando el filtro de Estado en cliente.
  const operativosActivosCount = operativos.filter((o) => o.activo).length;
  const operativosInactivosCount = operativos.length - operativosActivosCount;
  const operativosFiltrados = operativos.filter((o) => (
    estadoFiltroOperativos === 'todos'
    || (estadoFiltroOperativos === 'activo' && o.activo)
    || (estadoFiltroOperativos === 'inactivo' && !o.activo)
  ));

  // Mismo criterio que operativos: el conteo refleja categoría/sede sin
  // importar el Estado elegido; usuariosFiltrados es lo que se pinta.
  const usuariosActivosCount = usuarios.filter((u) => u.activo).length;
  const usuariosInactivosCount = usuarios.length - usuariosActivosCount;
  const usuariosFiltrados = usuarios.filter((u) => (
    estadoUsuarios === 'todos'
    || (estadoUsuarios === 'activo' && u.activo)
    || (estadoUsuarios === 'inactivo' && !u.activo)
  ));

  // Para el resumen de "Límite de crédito por persona" — quiénes tienen una
  // excepción individual puesta (distinto de null, que es "sin excepción,
  // sigue el de su categoría"), para verlos de un vistazo sin tener que
  // buscarlos uno por uno en la tabla de abajo.
  const excepcionesLimiteAbonado = personasLimiteAbonado.filter((p) => p.limite_personal != null);

  return (
    <div>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className="icon-link" title="Volver al menú" onClick={() => navigate('/menu')} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
          <ArrowLeft size={20} />
        </button>
        CONFIGURACIÓN
      </h1>

      <div className="reports-shell">
        <div className="reports-sidebar">
          {puedeVerSeccionConfig('empresa') && (
            <div className={'reports-sidebar-item' + (seccion === 'empresa' ? ' active' : '')} onClick={() => setSeccion('empresa')} role="button" tabIndex={0}>
              <Building2 size={16} /><span>Empresa</span>
            </div>
          )}
          {puedeVerSeccionConfig('instalar_app') && (
            <div className={'reports-sidebar-item' + (seccion === 'instalar_app' ? ' active' : '')} onClick={() => setSeccion('instalar_app')} role="button" tabIndex={0}>
              <Download size={16} /><span>Instalar App</span>
            </div>
          )}
          {puedeVerSeccionConfig('comprobantes') && (
            <div className={'reports-sidebar-item' + (seccion === 'comprobantes' ? ' active' : '')} onClick={() => setSeccion('comprobantes')} role="button" tabIndex={0}>
              <FileText size={16} /><span>Comprobantes</span>
            </div>
          )}
          {puedeVerSeccionConfig('sucursales') && (
            <div className={'reports-sidebar-item' + (seccion === 'sucursales' ? ' active' : '')} onClick={() => irASeccionProtegida('sucursales')} role="button" tabIndex={0}>
              <Store size={16} /><span>Sucursales</span>
            </div>
          )}
          {puedeVerSeccionConfig('series') && (
            <div className={'reports-sidebar-item' + (seccion === 'series' ? ' active' : '')} onClick={() => irASeccionProtegida('series')} role="button" tabIndex={0}>
              <Hash size={16} /><span>Series y Sucursal</span>
            </div>
          )}
          {puedeVerSeccionConfig('empleados') && (
            <div className={'reports-sidebar-item' + (seccion === 'empleados' ? ' active' : '')} onClick={() => setSeccion('empleados')} role="button" tabIndex={0}>
              <UsersIcon size={16} /><span>Empleados</span>
            </div>
          )}
          {puedeVerSeccionConfig('metas') && (
            <div className={'reports-sidebar-item' + (seccion === 'metas' ? ' active' : '')} onClick={() => setSeccion('metas')} role="button" tabIndex={0}>
              <Wallet size={16} /><span>Metas de venta</span>
            </div>
          )}
          {puedeVerSeccionConfig('descuentos') && (
            <div className={'reports-sidebar-item' + (seccion === 'descuentos' ? ' active' : '')} onClick={() => setSeccion('descuentos')} role="button" tabIndex={0}>
              <Percent size={16} /><span>Descuentos</span>
            </div>
          )}
          {user?.role === 'gerencia' && (
            <div className={'reports-sidebar-item' + (seccion === 'roles' ? ' active' : '')} onClick={() => setSeccion('roles')} role="button" tabIndex={0}>
              <ShieldCheck size={16} /><span>Roles de usuario</span>
            </div>
          )}
          {puedeVerSeccionConfig('metodos_pago') && (
            <div className={'reports-sidebar-item' + (seccion === 'metodos_pago' ? ' active' : '')} onClick={() => setSeccion('metodos_pago')} role="button" tabIndex={0}>
              <Wallet size={16} /><span>Métodos de pago</span>
            </div>
          )}
          {user?.puede_administrar_canales && (
            <div className={'reports-sidebar-item' + (seccion === 'canales_movimiento' ? ' active' : '')} onClick={() => setSeccion('canales_movimiento')} role="button" tabIndex={0}>
              <ArrowLeftRight size={16} /><span>Canales de movimiento</span>
            </div>
          )}
          {puedeVerSeccionConfig('tipos_inventario') && (
            <div className="reports-sidebar-item" onClick={() => navigate('/productos/tipos-inventario')} role="button" tabIndex={0}>
              <Boxes size={16} /><span>Tipos de Inventario</span>
            </div>
          )}
          {puedeVerSeccionConfig('importador') && (
            <div className={'reports-sidebar-item' + (seccion === 'importador' ? ' active' : '')} onClick={() => setSeccion('importador')} role="button" tabIndex={0}>
              <Upload size={16} /><span>Importador de Datos Masivos</span>
            </div>
          )}
          {puedeVerSeccionConfig('exportador') && (
            <div className={'reports-sidebar-item' + (seccion === 'exportador' ? ' active' : '')} onClick={() => setSeccion('exportador')} role="button" tabIndex={0}>
              <Download size={16} /><span>Exportador de Datos Masivos</span>
            </div>
          )}
          {user?.role === 'gerencia' && (
            <div className={'reports-sidebar-item' + (seccion === 'respaldos' ? ' active' : '')} onClick={() => setSeccion('respaldos')} role="button" tabIndex={0}>
              <DatabaseBackup size={16} /><span>Respaldos</span>
            </div>
          )}
          {user?.role === 'gerencia' && (
            <div className={'reports-sidebar-item' + (seccion === 'zona_peligro' ? ' active' : '')} onClick={() => setSeccion('zona_peligro')} role="button" tabIndex={0} style={{ color: 'var(--critical, #dc2626)' }}>
              <AlertTriangle size={16} /><span>Zona de peligro</span>
            </div>
          )}
          {puedeVerSeccionConfig('power_bi') && (
            <div className={'reports-sidebar-item' + (seccion === 'power_bi' ? ' active' : '')} onClick={() => setSeccion('power_bi')} role="button" tabIndex={0}>
              <Plug size={16} /><span>Power BI</span>
            </div>
          )}
        </div>

        <div className="reports-content">
          {seccion === 'instalar_app' && (
            <>
              <h3 style={{ marginTop: 0 }}>Instalar QORIA en esta computadora</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8, maxWidth: 560 }}>
                Queda como una app de escritorio: un ícono propio, su propia ventana (sin la barra del navegador), sin
                tener que escribir la dirección cada vez. Es la misma QORIA de siempre — solo cambia cómo se abre.
              </p>
              {pwaInstalada ? (
                <p style={{ fontSize: 14, marginTop: 16 }}>✅ Ya está instalado en esta computadora.</p>
              ) : pwaReady ? (
                <button type="button" className="btn-primary" style={{ width: 'auto', marginTop: 8 }} onClick={handleInstalarEnEstaComputadora}>
                  <Download size={16} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} />
                  Instalar en esta computadora
                </button>
              ) : (
                <div style={{ maxWidth: 560, marginTop: 8 }}>
                  <p style={{ fontSize: 13 }}>
                    Tu navegador no ofrece el botón directo ahora — lo más probable es que <strong>ya lo hayas
                    instalado antes en esta computadora</strong> (Chrome no vuelve a ofrecerlo una vez instalado):
                    busca el ícono de QORIA en tu escritorio o menú de inicio de Windows.
                  </p>
                  <p style={{ fontSize: 13 }}>Si nunca lo instalaste en esta computadora, hazlo así:</p>
                  {isIosDevice() ? (
                    <ol style={{ paddingLeft: 20, fontSize: 13, lineHeight: 1.7 }}>
                      <li>Abre esta página en Safari (no en Chrome).</li>
                      <li>Toca el botón <strong>Compartir</strong> (el cuadrado con la flecha hacia arriba).</li>
                      <li>Elige <strong>"Agregar a pantalla de inicio"</strong> y confirma.</li>
                    </ol>
                  ) : (
                    <ol style={{ paddingLeft: 20, fontSize: 13, lineHeight: 1.7 }}>
                      <li>En Chrome o Edge, mira el ícono de instalar en la barra de direcciones (junto a los favoritos) — o abre el menú ⋮ de arriba a la derecha.</li>
                      <li>Elige <strong>"Instalar QORIA..."</strong> (o "Agregar a pantalla de inicio").</li>
                      <li>Confirma. Queda un ícono en el escritorio/menú de inicio.</li>
                    </ol>
                  )}
                </div>
              )}
            </>
          )}
          {seccion === 'power_bi' && (
            <>
              <h3 style={{ marginTop: 0 }}>Conectar Power BI</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8, maxWidth: 640 }}>
                En vez de descargar un archivo y subirlo a mano, Power BI puede conectarse directo a QORIA y
                actualizarse solo (programado). Genera un token acá, y úsalo en Power BI como se explica más abajo.
                Este token solo da acceso de lectura a los reportes de BI — nunca al resto del sistema.
              </p>

              <form onSubmit={handleCrearBiToken} style={{ display: 'flex', gap: 8, alignItems: 'flex-end', maxWidth: 500, marginTop: 16 }}>
                <div style={{ flex: 1 }}>
                  <label>Nombre del token</label>
                  <input
                    placeholder="Ej. Power BI - Ventas Entrenadores"
                    value={biTokenNombre}
                    onChange={(e) => setBiTokenNombre(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary" style={{ width: 'auto' }} disabled={creandoBiToken || !biTokenNombre.trim()}>
                  Generar token
                </button>
              </form>

              {biTokenNuevo && (
                <div className="panel" style={{ marginTop: 16, maxWidth: 640, borderColor: 'var(--brand-blue-dark)' }}>
                  <p style={{ fontSize: 13, fontWeight: 700, marginTop: 0 }}>
                    ⚠️ Cópialo ahora — no se vuelve a mostrar (ni Gerencia lo puede ver de nuevo después de esto).
                  </p>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <code style={{ flex: 1, wordBreak: 'break-all', fontSize: 12, background: 'var(--surface-hover)', padding: '6px 10px', borderRadius: 6 }}>
                      {biTokenNuevo.token}
                    </code>
                    <button type="button" className="icon-btn" title="Copiar" onClick={() => copiarAlPortapapeles(biTokenNuevo.token)}>
                      <Copy size={16} />
                    </button>
                  </div>
                  <button type="button" className="btn-secondary" style={{ width: 'auto', marginTop: 10 }} onClick={() => setBiTokenNuevo(null)}>
                    Ya lo copié
                  </button>
                </div>
              )}

              <h4 style={{ marginTop: 24 }}>Tokens existentes</h4>
              <div className="table-scroll">
                <table className="data-table" style={{ maxWidth: 640 }}>
                <thead>
                  <tr><th>Nombre</th><th>Creado</th><th>Último uso</th><th></th></tr>
                </thead>
                <tbody>
                  {biTokens.map((t) => (
                    <tr key={t.id}>
                      <td>{t.nombre}</td>
                      <td>{t.created_at?.slice(0, 10)}</td>
                      <td>{t.ultimo_uso_at ? t.ultimo_uso_at.slice(0, 16).replace('T', ' ') : 'Nunca'}</td>
                      <td>
                        <button type="button" className="btn-link danger" onClick={() => handleRevocarBiToken(t.id)}>
                          <Trash2 size={14} style={{ marginRight: 4, verticalAlign: 'text-bottom' }} />Revocar
                        </button>
                      </td>
                    </tr>
                  ))}
                  {biTokens.length === 0 && (
                    <tr><td colSpan={4} className="empty-row">Todavía no generaste ningún token.</td></tr>
                  )}
                </tbody>
              </table>
              </div>

              <h4 style={{ marginTop: 24 }}>Cómo conectarlo en Power BI Desktop</h4>
              <ol style={{ paddingLeft: 20, fontSize: 13, lineHeight: 1.8, maxWidth: 640 }}>
                <li><strong>Obtener datos → Web</strong>.</li>
                <li>Elige <strong>Avanzado</strong> e ingresa esta URL (trae ventas de Entrenadores y Supervisores, todo el historial):
                  <div style={{ marginTop: 4 }}>
                    <code style={{ display: 'block', wordBreak: 'break-all', fontSize: 12, background: 'var(--surface-hover)', padding: '6px 10px', borderRadius: 6 }}>
                      {window.location.origin}/api/bi/{empresa?.ruc || ''}/ventas-staff
                    </code>
                  </div>
                </li>
                <li>En la sección de <strong>encabezados de solicitud HTTP</strong>, agrega uno con nombre <code>Authorization</code> y
                  valor <code>Bearer &lt;tu token&gt;</code> (con el token que copiaste arriba, pegado justo después de "Bearer ").
                </li>
                <li>Power BI te va a traer una tabla con: empleado, categoría, sede, fecha, tipo de comprobante, serie, número, cliente y total.</li>
                <li>Para que se actualice solo (sin que nadie lo suba a mano), publica el reporte a Power BI Service y configura
                  un <strong>refresco programado</strong> — como la conexión usa este token en vez de tu usuario de Power BI, no hace
                  falta puerta de enlace (gateway) ni volver a iniciar sesión cada vez.
                </li>
              </ol>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', maxWidth: 640 }}>
                Si algún día necesitas cortar el acceso (se filtró el token, cambia de proveedor, etc.), revócalo arriba —
                el reporte de Power BI deja de poder actualizarse de inmediato, sin afectar nada más del sistema.
              </p>
            </>
          )}
          {seccion === 'empresa' && empresa && (
            <>
              <h3 style={{ marginTop: 0 }}>Información de tu empresa</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Estos datos aparecen como emisor en el encabezado de la app y en los comprobantes (PDF). Son los datos
                legales del negocio que usa este CRM — deben coincidir con los registrados ante SUNAT.
              </p>
              <form onSubmit={handleGuardarEmpresa} style={{ maxWidth: 560 }}>
                <label>Nombre de mi empresa *</label>
                <input required value={empresa.razon_social || ''} onChange={(e) => setEmpresa({ ...empresa, razon_social: e.target.value })} />
                <label>RUC * (11 dígitos)</label>
                <input required value={empresa.ruc || ''} onChange={(e) => setEmpresa({ ...empresa, ruc: e.target.value })} maxLength={11} />
                <label>Nombre Comercial</label>
                <input value={empresa.nombre_comercial || ''} onChange={(e) => setEmpresa({ ...empresa, nombre_comercial: e.target.value })} placeholder="Si es distinto al Nombre de mi empresa" />

                <div className="form-row">
                  <div>
                    <label>Actividad económica (CIIU)</label>
                    <input value={empresa.actividad_ciiu || ''} onChange={(e) => setEmpresa({ ...empresa, actividad_ciiu: e.target.value })} placeholder="Código/descripción según tu ficha RUC" />
                  </div>
                  <div>
                    <label>Actividad comercial (MCC)</label>
                    <input value={empresa.actividad_mcc || ''} onChange={(e) => setEmpresa({ ...empresa, actividad_mcc: e.target.value })} placeholder="Opcional" />
                  </div>
                </div>
                <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -10 }}>
                  Texto libre: escribe el código/descripción tal como aparece en tu ficha RUC (no validamos contra el catálogo oficial de SUNAT).
                </p>

                <div className="form-row">
                  <div>
                    <label>Departamento *</label>
                    <select required value={empresa.departamento || ''} onChange={(e) => setEmpresa({ ...empresa, departamento: e.target.value })}>
                      <option value="">Selecciona un departamento</option>
                      {DEPARTAMENTOS_PERU.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                  <div>
                    <label>Provincia *</label>
                    <input required value={empresa.provincia || ''} onChange={(e) => setEmpresa({ ...empresa, provincia: e.target.value })} />
                  </div>
                  <div>
                    <label>Distrito *</label>
                    <input required value={empresa.distrito || ''} onChange={(e) => setEmpresa({ ...empresa, distrito: e.target.value })} />
                  </div>
                </div>
                <label>Dirección de facturación *</label>
                <input required value={empresa.direccion_fiscal || ''} onChange={(e) => setEmpresa({ ...empresa, direccion_fiscal: e.target.value })} />
                <div className="form-row">
                  <div>
                    <label>Teléfono</label>
                    <input value={empresa.telefono || ''} onChange={(e) => setEmpresa({ ...empresa, telefono: e.target.value })} />
                  </div>
                  <div>
                    <label>Email</label>
                    <input value={empresa.email || ''} onChange={(e) => setEmpresa({ ...empresa, email: e.target.value })} />
                  </div>
                </div>
                {errorEmpresa && <div className="form-error">{errorEmpresa}</div>}
                <button type="submit" className="btn-primary" style={{ width: 'auto', marginTop: 16 }} disabled={savingEmpresa}>
                  {savingEmpresa ? 'Guardando…' : 'Guardar'}
                </button>
              </form>

              <div className="panel" style={{ maxWidth: 560, marginTop: 20 }}>
                <h3 style={{ marginTop: 0 }}>Logotipo de tu empresa</h3>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Medidas recomendadas: 320 px de ancho x 160 px de alto, en formato .PNG o .JPG.</p>
                <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
                  <div style={{ width: 160, height: 90, border: '1px dashed var(--border)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', background: 'var(--surface)' }}>
                    {empresa.logo_data_url ? (
                      <img src={empresa.logo_data_url} alt="Logo" style={{ maxWidth: '100%', maxHeight: '100%' }} />
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Sin logo</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <label className="btn-secondary" style={{ width: 'auto', textAlign: 'center', cursor: 'pointer' }}>
                      Subir logo
                      <input type="file" accept="image/png,image/jpeg" onChange={handleLogoChange} style={{ display: 'none' }} />
                    </label>
                    {empresa.logo_data_url && (
                      <button type="button" className="btn-secondary" onClick={async () => {
                        const res = await api.put('/empresa', { ...empresa, logo_data_url: null });
                        setEmpresa(res.data);
                        refreshEmpresa();
                        toast.success('Logo eliminado.');
                      }}>Quitar logo</button>
                    )}
                  </div>
                </div>
              </div>

              <div className="panel" style={{ maxWidth: 560, marginTop: 20 }}>
                <h3 style={{ marginTop: 0 }}>Cuenta de Nubefact (facturación electrónica real)</h3>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  La RUTA y el TOKEN que te da Nubefact al contratar tu cuenta (panel de Nubefact → "API - Integración").
                  Cada empresa factura bajo su propio RUC, así que necesita su propia cuenta — esto NO se comparte con
                  otras empresas que usen este mismo sistema. Sin esto configurado (ni aquí ni por variable de entorno
                  del servidor), el sistema sigue en modo simulado: nunca se marca nada como aceptado por SUNAT sin una
                  confirmación real de Nubefact.
                </p>
                {nubefactInfo?.usando_variable_de_entorno && (
                  <p style={{ fontSize: 12, color: 'var(--brand-blue-dark)' }}>
                    Por ahora estás usando la cuenta configurada por variable de entorno del servidor (NUBEFACT_RUTA/TOKEN).
                    Si guardas una cuenta propia acá, esta la reemplaza.
                  </p>
                )}
                {nubefactInfo?.token_configurado && (
                  <p style={{ fontSize: 12, color: 'var(--good)' }}>
                    Token guardado: {nubefactInfo.token_enmascarado}
                  </p>
                )}
                <form onSubmit={handleGuardarNubefact}>
                  <label>Ruta (URL) de Nubefact</label>
                  <input
                    value={nubefactRutaInput}
                    onChange={(e) => setNubefactRutaInput(e.target.value)}
                    placeholder="https://api.nubefact.com/api/v1/tu-id-de-cuenta"
                  />
                  <label>Token</label>
                  <input
                    type="password"
                    value={nubefactTokenInput}
                    onChange={(e) => setNubefactTokenInput(e.target.value)}
                    placeholder={nubefactInfo?.token_configurado ? 'Déjalo en blanco para no cambiarlo' : 'Pégalo tal cual lo da Nubefact'}
                  />
                  {errorNubefact && <div className="form-error">{errorNubefact}</div>}
                  <button type="submit" className="btn-primary" style={{ width: 'auto', marginTop: 12 }} disabled={guardandoNubefact}>
                    {guardandoNubefact ? 'Guardando…' : 'Guardar cuenta de Nubefact'}
                  </button>
                </form>
              </div>

              <div className="panel" style={{ maxWidth: 560, marginTop: 20 }}>
                <h3 style={{ marginTop: 0 }}>IP de salida del servidor</h3>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  Úsala para autorizar este backend en un proveedor externo que exija lista blanca de IPs (por ejemplo,
                  el proveedor de verificación de RUC/DNI, si su plan lo requiere).
                </p>
                <button type="button" className="btn-secondary" onClick={handleVerMiIp} disabled={cargandoMiIp} style={{ width: 'auto' }}>
                  {cargandoMiIp ? 'Consultando...' : 'Ver IP de salida'}
                </button>
                {miIp && <p className="caja-row-auto" style={{ marginTop: 10 }}><strong>{miIp}</strong></p>}
              </div>
            </>
          )}

          {seccion === 'comprobantes' && empresa && (
            <>
              <h3 style={{ marginTop: 0 }}>Diseño de comprobantes</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Personaliza cómo se ven las facturas, boletas, notas de crédito, cotizaciones y guías en PDF. La vista
                previa de la derecha usa un comprobante de ejemplo con los ajustes actuales.
              </p>
              {(!empresa.razon_social || !empresa.ruc) ? (
                <p className="form-error">
                  Antes de personalizar el comprobante, completa el RUC de tu empresa en la pestaña{' '}
                  <a href="#" onClick={(e) => { e.preventDefault(); setSeccion('empresa'); }}>Empresa</a> — se imprime en cada comprobante.
                </p>
              ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 420px', gap: 20, alignItems: 'flex-start' }}>
                <form onSubmit={handleGuardarComprobantes}>
                  <label>Color de acento</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="color"
                      value={empresa.color_acento || '#0f4c81'}
                      onChange={(e) => setEmpresa({ ...empresa, color_acento: e.target.value })}
                      style={{ width: 44, height: 34, padding: 2, cursor: 'pointer' }}
                    />
                    <input
                      value={empresa.color_acento || '#0f4c81'}
                      onChange={(e) => setEmpresa({ ...empresa, color_acento: e.target.value })}
                      style={{ maxWidth: 120 }}
                    />
                  </div>
                  <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -6 }}>
                    Se usa en los títulos, el recuadro del tipo de comprobante y los totales del PDF.
                  </p>

                  <label>Tamaño de papel</label>
                  <select value={empresa.tamano_pdf || 'A4'} onChange={(e) => setEmpresa({ ...empresa, tamano_pdf: e.target.value })} style={{ maxWidth: 260 }}>
                    <option value="A4">Hoja A4</option>
                    <option value="ticket_80mm">Ticket / rollo térmico (80mm)</option>
                    <option value="ticket_58mm">Ticket / rollo térmico (58mm)</option>
                  </select>

                  <div className="role-permiso-row" style={{ marginTop: 16 }}>
                    <span>Mostrar el logo de la empresa en el PDF</span>
                    <button
                      type="button"
                      className={'toggle-switch' + (empresa.mostrar_logo_pdf ? ' on' : '')}
                      onClick={() => setEmpresa({ ...empresa, mostrar_logo_pdf: empresa.mostrar_logo_pdf ? 0 : 1 })}
                      aria-pressed={!!empresa.mostrar_logo_pdf}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>
                  {!empresa.logo_data_url && (
                    <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -6 }}>
                      Todavía no subiste un logo — hazlo en la pestaña "Empresa" para que aparezca aquí.
                    </p>
                  )}
                  <div className="role-permiso-row">
                    <span>Mostrar teléfono / email en el encabezado</span>
                    <button
                      type="button"
                      className={'toggle-switch' + (empresa.mostrar_datos_contacto_pdf ? ' on' : '')}
                      onClick={() => setEmpresa({ ...empresa, mostrar_datos_contacto_pdf: empresa.mostrar_datos_contacto_pdf ? 0 : 1 })}
                      aria-pressed={!!empresa.mostrar_datos_contacto_pdf}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <label style={{ marginTop: 16 }}>Términos y condiciones / pie de página</label>
                  <textarea
                    rows={3}
                    placeholder="Ej. Cambios y devoluciones solo con comprobante, dentro de los 7 días."
                    value={empresa.terminos_condiciones_pdf || ''}
                    onChange={(e) => setEmpresa({ ...empresa, terminos_condiciones_pdf: e.target.value })}
                  />

                  {errorComprobantes && <div className="form-error">{errorComprobantes}</div>}
                  <button type="submit" className="btn-primary" style={{ width: 'auto', marginTop: 16 }} disabled={savingComprobantes}>
                    {savingComprobantes ? 'Guardando…' : 'Guardar'}
                  </button>
                </form>

                <div className="panel" style={{ padding: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 6px 10px' }}>
                    <strong style={{ fontSize: 12 }}>Vista previa</strong>
                    <button type="button" className="btn-link" onClick={loadPreview} disabled={loadingPreview}>
                      {loadingPreview ? 'Actualizando…' : 'Actualizar vista previa'}
                    </button>
                  </div>
                  {previewUrl ? (
                    <iframe title="Vista previa del comprobante" src={previewUrl} style={{ width: '100%', height: 560, border: '1px solid var(--border)', borderRadius: 6, background: '#fff' }} />
                  ) : (
                    <p className="empty-row">Generando vista previa…</p>
                  )}
                </div>
              </div>
              )}
            </>
          )}

          {seccion === 'sucursales' && (() => {
            const alcanzoLibres = limiteSucursales?.libres != null && limiteSucursales.actual >= limiteSucursales.libres;
            return (
              <>
                <div className="report-toolbar">
                  <h3 style={{ margin: 0 }}>Sucursales</h3>
                  {alcanzoLibres ? (
                    <button className="btn-primary" style={{ width: 'auto' }} onClick={openNuevaSolicitudSede}>
                      Solicitar nueva sede
                    </button>
                  ) : (
                    <button className="btn-primary" style={{ width: 'auto' }} onClick={openNewSucursal}>
                      + Nueva sede
                    </button>
                  )}
                </div>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                  Cada sede tiene su propio stock, ventas, compras y caja — como negocios independientes bajo la misma
                  empresa. Al iniciar sesión, quien tenga acceso a más de una elige con cuál trabajar.
                  {limiteSucursales?.libres != null && (
                    <> Puedes crear hasta <strong>{limiteSucursales.libres}</strong> sede(s) sin aprobación — llevas{' '}
                      <strong>{limiteSucursales.actual}</strong> de {limiteSucursales.libres}.</>
                  )}
                </p>
                {alcanzoLibres && (
                  <p style={{ fontSize: 12, color: 'var(--danger, #c0392b)', marginTop: -6 }}>
                    Ya usaste tus sedes libres. Para crear una sede adicional, envía una solicitud — la aprueba tu proveedor.
                  </p>
                )}
                <div className="table-scroll">
                  <table className="data-table">
                  <thead>
                    <tr><th>Nombre</th><th>Dirección</th><th>Estado</th><th></th></tr>
                  </thead>
                  <tbody>
                    {sucursales.map((s) => (
                      <tr key={s.id}>
                        <td>{s.nombre}{s.es_principal ? ' (principal)' : ''}</td>
                        <td>{s.direccion || '—'}</td>
                        <td>
                          <span className={'badge ' + (s.activo ? 'badge-good' : 'badge-critical')}>
                            {s.activo ? 'Activa' : 'Desactivada'}
                          </span>
                        </td>
                        <td className="row-actions">
                          <button className="btn-link" onClick={() => openEditSucursal(s)}>Editar</button>
                          {s.es_principal ? (
                            <span className="icon-link muted" title="No puedes desactivar la sede principal">—</span>
                          ) : (
                            <button className={'btn-link' + (s.activo ? ' danger' : '')} onClick={() => handleToggleSucursalEstado(s)}>
                              {s.activo ? 'Desactivar' : 'Activar'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {sucursales.length === 0 && (
                      <tr><td colSpan={4} className="empty-row">No hay sedes registradas.</td></tr>
                    )}
                  </tbody>
                </table>
                </div>

                {solicitudesSede.length > 0 && (
                  <>
                    <h4 style={{ marginTop: 24 }}>Mis solicitudes de sede</h4>
                    <div className="table-scroll">
                      <table className="data-table">
                      <thead>
                        <tr><th>Fecha</th><th>Sede solicitada</th><th>Dirección</th><th>Estado</th><th>Respuesta</th></tr>
                      </thead>
                      <tbody>
                        {solicitudesSede.map((s) => (
                          <tr key={s.id}>
                            <td>{(s.created_at || '').slice(0, 10)}</td>
                            <td>{s.nombre}</td>
                            <td>{s.direccion || '—'}</td>
                            <td>
                              <span className={'badge ' + (ESTADO_SOLICITUD_BADGE[s.estado] || 'badge-neutral')}>
                                {ESTADO_SOLICITUD_LABEL[s.estado] || s.estado}
                              </span>
                            </td>
                            <td style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{s.respuesta || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </>
                )}
              </>
            );
          })()}

          {seccion === 'series' && (
            <>
              <h3 style={{ marginTop: 0 }}>Series y Sucursal</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Dirección principal, datos de cada sede, la tasa de IGV con la que se calculan tus ventas y compras,
                y la serie + correlativo de cada documento que emite el sistema.
              </p>

              <div className="filter-panel" style={{ alignItems: 'flex-end' }}>
                <div className="filter-field grow">
                  <label>Editar Dirección Principal</label>
                  <input value={direccionPrincipal} onChange={(e) => setDireccionPrincipal(e.target.value)} />
                </div>
                <div className="filter-actions">
                  <button type="button" className="btn-primary" style={{ width: 'auto' }} onClick={handleModificarDireccion} disabled={savingDireccion}>
                    {savingDireccion ? 'Guardando...' : 'Modificar Dirección'}
                  </button>
                </div>
              </div>

              <div className="filter-panel" style={{ alignItems: 'flex-end' }}>
                <div className="filter-field">
                  <label>Editar Series de la Sucursal</label>
                  <select value={sucursalSeleccionadaId} onChange={(e) => setSucursalSeleccionadaId(e.target.value)}>
                    {sucursales.map((s) => (
                      <option key={s.id} value={s.id}>{s.nombre}{s.es_principal ? ' (principal)' : ''}</option>
                    ))}
                  </select>
                </div>
                <div className="filter-field">
                  <label>Nombre</label>
                  <input value={sucursalEditNombre} onChange={(e) => setSucursalEditNombre(e.target.value)} />
                </div>
                <div className="filter-field grow">
                  <label>Dirección</label>
                  <input value={sucursalEditDireccion} onChange={(e) => setSucursalEditDireccion(e.target.value)} />
                </div>
                <div className="filter-actions">
                  <button type="button" className="btn-primary" style={{ width: 'auto' }} onClick={handleModificarSucursalSerie} disabled={savingSucursalSerie || !sucursalSeleccionadaId}>
                    {savingSucursalSerie ? 'Guardando...' : 'Modificar Nombre y Dirección'}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: 'auto' }}
                    onClick={() => {
                      const alcanzoLibres = limiteSucursales?.libres != null && limiteSucursales.actual >= limiteSucursales.libres;
                      if (alcanzoLibres) openNuevaSolicitudSede();
                      else openNewSucursal();
                    }}
                  >
                    + Agregar sede
                  </button>
                </div>
              </div>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Cada sede emite documentos con su propia serie — actualiza aquí su dirección apenas cambie de local,
                para que salga correctamente impresa en boletas, facturas y notas.
              </p>

              <div className="filter-panel" style={{ alignItems: 'flex-end' }}>
                <div className="filter-field">
                  <label>Tasas IGV</label>
                  <select value={igvPct} onChange={(e) => setIgvPct(Number(e.target.value))}>
                    <option value={18}>18%</option>
                    <option value={10}>10%</option>
                    <option value={0}>0% (exonerado)</option>
                  </select>
                </div>
                <div className="filter-actions">
                  <button type="button" className="btn-primary" style={{ width: 'auto' }} onClick={handleModificarIgv} disabled={savingIgv}>
                    {savingIgv ? 'Guardando...' : 'Modificar Tasa'}
                  </button>
                </div>
              </div>

              {errorSeries && <div className="form-error">{errorSeries}</div>}

              <h3>Series y correlativos {sucursalEditNombre && `— ${sucursalEditNombre}`}</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Estas series son solo de la sede elegida arriba en "Editar Series de la Sucursal" — SUNAT exige que
                cada sede (punto de emisión) tenga su propia serie por tipo de documento, nunca compartida con otra.
                El correlativo es el siguiente número que se va a usar al emitir; nunca puede quedar por debajo de lo
                que ya se emitió — subirlo es seguro (por ejemplo, para retomar una numeración física ya usada).
              </p>

              <h4 style={{ marginBottom: 6 }}>VENTAS</h4>
              <div className="series-columns">
                <SerieTable tipos={SERIES_VENTAS_COL1} series={series} updateSerieField={updateSerieField} />
                <SerieTable tipos={SERIES_VENTAS_COL2} series={series} updateSerieField={updateSerieField} />
              </div>
              <div className="report-toolbar" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn-primary" style={{ width: 'auto' }}
                  onClick={() => handleModificarSeries([...SERIES_VENTAS_COL1, ...SERIES_VENTAS_COL2], setSavingSeriesVentas)}
                  disabled={savingSeriesVentas || series.length === 0}>
                  {savingSeriesVentas ? 'Guardando...' : 'Modificar Series'}
                </button>
              </div>

              <h4 style={{ marginBottom: 6, marginTop: 24 }}>COMPRAS</h4>
              <div className="series-columns">
                <SerieTable tipos={SERIES_COMPRAS} series={series} updateSerieField={updateSerieField} />
              </div>
              <div className="report-toolbar" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn-primary" style={{ width: 'auto' }}
                  onClick={() => handleModificarSeries(SERIES_COMPRAS, setSavingSeriesCompras)}
                  disabled={savingSeriesCompras || series.length === 0}>
                  {savingSeriesCompras ? 'Guardando...' : 'Modificar Series'}
                </button>
              </div>
            </>
          )}

          {seccion === 'empleados' && (
            <>
              <div className="report-toolbar">
                <h3 style={{ margin: 0 }}>Empleados</h3>
                <div style={{ display: 'flex', gap: 10 }}>
                  <ExportButton onExport={exportarEmpleadosCsv} />
                  <button className="btn-primary" style={{ width: 'auto' }} onClick={openNewUser}>Nuevo Empleado</button>
                </div>
              </div>

              <form className="filter-panel" onSubmit={(e) => { e.preventDefault(); loadUsuarios(); }}>
                <div className="filter-field grow">
                  <label>Buscar por nombre, apellido, DNI o correo</label>
                  <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar.." />
                </div>
                <div className="filter-field">
                  <label>Categoría</label>
                  <select
                    value={categoriaFiltroUsuarios}
                    onChange={(e) => { setCategoriaFiltroUsuarios(e.target.value); loadUsuarios({ categoria: e.target.value }); }}
                  >
                    <option value="">Todos</option>
                    <option value="vendedor">Vendedor</option>
                    <option value="trainer">Trainer</option>
                    <option value="supervisor">Supervisor</option>
                  </select>
                </div>
                <div className="filter-field">
                  <label>Sede</label>
                  <select
                    value={sedeFiltroUsuarios}
                    onChange={(e) => { setSedeFiltroUsuarios(e.target.value); loadUsuarios({ sede: e.target.value }); }}
                  >
                    <option value="">Todas las sedes</option>
                    {sucursales.filter((s) => s.activo).map((s) => (
                      <option key={s.id} value={s.id}>{s.nombre}</option>
                    ))}
                  </select>
                </div>
                <div className="filter-field">
                  <label>Estado</label>
                  <select value={estadoUsuarios} onChange={(e) => setEstadoUsuarios(e.target.value)}>
                    <option value="activo">Activos</option>
                    <option value="inactivo">Inactivos</option>
                    <option value="todos">Todos</option>
                  </select>
                </div>
                <div className="filter-actions">
                  <button type="submit" className="btn-secondary">Buscar</button>
                </div>
              </form>

              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                {usuariosActivosCount} activo{usuariosActivosCount === 1 ? '' : 's'} · {usuariosInactivosCount} inactivo{usuariosInactivosCount === 1 ? '' : 's'}
                {(categoriaFiltroUsuarios || sedeFiltroUsuarios) ? ' (con los filtros de categoría/sede aplicados)' : ''}
              </p>

              <div className="table-scroll">
                <table className="data-table">
                <thead>
                  <tr>
                    <th>Nombres</th><th>Apellidos</th><th>Rol</th><th>Sede</th><th>N° documento</th><th>Correo</th><th>Teléfono</th><th>Estado</th><th></th>
                  </tr>
                </thead>
                <tbody>
                  {usuariosFiltrados.map((u) => (
                    <tr key={u.id}>
                      <td>{u.nombres || u.full_name}</td>
                      <td>{u.apellidos || ''}</td>
                      <td>{u.role === 'gerencia' ? 'Gerencia (administrador)' : (u.rol_personalizado_nombre || 'Sin rol asignado')}</td>
                      <td>{u.sucursal_nombre || 'Todas las sedes'}</td>
                      <td>{u.dni ? `Doc: ${u.dni}` : '—'}</td>
                      <td>{u.email || '—'}</td>
                      <td>{u.telefono || '—'}</td>
                      <td>
                        <span className={'badge ' + (u.activo ? 'badge-good' : 'badge-critical')}>
                          {u.activo ? 'Habilitado' : 'Deshabilitado'}
                        </span>
                      </td>
                      <td className="row-actions">
                        <button className="btn-link" onClick={() => openEditUser(u)}>Editar</button>
                        <button className="btn-link" onClick={() => handleRestablecerContrasena(u)}>Restablecer contraseña</button>
                        {u.id === user.id ? (
                          <span className="icon-link muted" title="No puedes desactivar tu propia cuenta">—</span>
                        ) : (
                          <button className={'btn-link' + (u.activo ? ' danger' : '')} onClick={() => handleToggleEstado(u)}>
                            {u.activo ? 'Desactivar' : 'Activar'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {usuariosFiltrados.length === 0 && (
                    <tr><td colSpan={9} className="empty-row">No hay empleados que coincidan con los filtros.</td></tr>
                  )}
                </tbody>
              </table>
              </div>

              <div className="report-toolbar" style={{ marginTop: 28 }}>
                <h3 style={{ margin: 0 }}>Entrenadores y Supervisores operativos</h3>
                <div style={{ display: 'flex', gap: 10 }}>
                  <ExportButton onExport={exportarOperativosCsv} />
                  <button className="btn-secondary" style={{ width: 'auto' }} onClick={openCargaMasivaOperativos}>Carga masiva</button>
                  <button className="btn-primary" style={{ width: 'auto' }} onClick={openNewOperativo}>Nuevo registro</button>
                </div>
              </div>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Solo alimentan el Ranking Trainers/Supervisores y el selector "Atribuir venta a" del Tablero de Ventas —
                no tienen usuario ni contraseña, no pueden iniciar sesión ni facturar.
              </p>

              <form className="filter-panel" onSubmit={(e) => { e.preventDefault(); loadOperativos(); }}>
                <div className="filter-field grow">
                  <label>Buscar por nombre, apellido o DNI</label>
                  <input value={qOperativos} onChange={(e) => setQOperativos(e.target.value)} placeholder="Buscar.." />
                </div>
                <div className="filter-field">
                  <label>Categoría</label>
                  <select
                    value={categoriaFiltroOperativos}
                    onChange={(e) => { setCategoriaFiltroOperativos(e.target.value); loadOperativos({ categoria: e.target.value }); }}
                  >
                    <option value="">Todos</option>
                    <option value="trainer">Trainer</option>
                    <option value="supervisor">Supervisor</option>
                  </select>
                </div>
                <div className="filter-field">
                  <label>Sede</label>
                  <select
                    value={sedeFiltroOperativos}
                    onChange={(e) => { setSedeFiltroOperativos(e.target.value); loadOperativos({ sede: e.target.value }); }}
                  >
                    <option value="">Todas las sedes</option>
                    {sucursales.filter((s) => s.activo).map((s) => (
                      <option key={s.id} value={s.id}>{s.nombre}</option>
                    ))}
                  </select>
                </div>
                <div className="filter-field">
                  <label>Estado</label>
                  <select value={estadoFiltroOperativos} onChange={(e) => setEstadoFiltroOperativos(e.target.value)}>
                    <option value="todos">Todos</option>
                    <option value="activo">Activos</option>
                    <option value="inactivo">Inactivos</option>
                  </select>
                </div>
                <div className="filter-actions">
                  <button type="submit" className="btn-secondary">Buscar</button>
                </div>
              </form>

              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                {operativosActivosCount} activo{operativosActivosCount === 1 ? '' : 's'} · {operativosInactivosCount} inactivo{operativosInactivosCount === 1 ? '' : 's'}
                {(categoriaFiltroOperativos || sedeFiltroOperativos) ? ' (con los filtros de categoría/sede aplicados)' : ''}
              </p>

              <div className="table-scroll">
                <table className="data-table">
                <thead>
                  <tr>
                    <th>Nombres</th><th>Apellidos</th><th>Categoría</th><th>Sede</th><th>N° documento</th><th>Turno</th><th>Estado</th><th></th>
                  </tr>
                </thead>
                <tbody>
                  {operativosFiltrados.map((o) => (
                    <tr key={o.id}>
                      <td>{o.nombres || o.full_name}</td>
                      <td>{o.apellidos || ''}</td>
                      <td>{CATEGORIA_STAFF_LABEL[o.categoria_staff] || o.categoria_staff}</td>
                      <td>{o.sucursal_nombre || 'Todas las sedes'}</td>
                      <td>{o.dni ? `Doc: ${o.dni}` : '—'}</td>
                      <td>{o.turno === 'manana' ? 'Mañana' : o.turno === 'tarde' ? 'Tarde' : '—'}</td>
                      <td>
                        <span className={'badge ' + (o.activo ? 'badge-good' : 'badge-critical')}>
                          {o.activo ? 'Habilitado' : 'Deshabilitado'}
                        </span>
                      </td>
                      <td className="row-actions">
                        <button className="btn-link" onClick={() => openEditOperativo(o)}>Editar</button>
                        <button className={'btn-link' + (o.activo ? ' danger' : '')} onClick={() => handleToggleEstadoOperativo(o)}>
                          {o.activo ? 'Desactivar' : 'Activar'}
                        </button>
                        <button className="btn-link danger" onClick={() => handleEliminarOperativo(o)}>Eliminar</button>
                      </td>
                    </tr>
                  ))}
                  {operativosFiltrados.length === 0 && (
                    <tr><td colSpan={8} className="empty-row">No hay entrenadores ni supervisores operativos que coincidan con los filtros.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'metas' && (
            <>
              <div className="report-toolbar">
                <h3 style={{ margin: 0 }}>Metas de venta</h3>
                {filasMetas.length > 0 && <ExportButton onExport={exportarMetasCsv} />}
              </div>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Asigna una meta mensual (S/) por sede para Vendedores y Trainers, y opcionalmente la dotación
                de ese equipo (cuántas personas la reparten) — si no la asignas, se reparte entre los empleados
                activos de esa categoría en esa sede. Para Vendedores, además puedes asignar una cuota individual
                manual por sede (reemplaza ese cálculo para todos los vendedores de esa sede) y, haciendo clic en
                el nombre de la sede, desglosarla por vendedor puntual (tiene prioridad sobre la de su sede).
                Supervisor no se asigna acá: cada supervisor recibe un 50% fijo de la cuota de los Trainers de
                su sede, sin importar cuántos trainers tenga en su turno. El Resumen de sedes del Dashboard solo
                suma la cuota de Trainers (la de Vendedores no cuenta ahí). Alimenta el Ranking
                Trainers/Vendedores/Supervisores y el Resumen de sedes del Dashboard.
              </p>
              <div className="filter-panel">
                <div className="filter-field">
                  <label>Año</label>
                  <input type="number" value={metasAnio} onChange={(e) => setMetasAnio(Number(e.target.value))} style={{ width: 100 }} />
                </div>
                <div className="filter-field">
                  <label>Mes</label>
                  <select value={metasMes} onChange={(e) => setMetasMes(Number(e.target.value))}>
                    {MESES.map((nombre, idx) => (
                      <option key={idx} value={idx + 1}>{nombre}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="table-scroll">
                <table className="data-table">
                <thead>
                  <tr>
                    <th>Sede</th><th>Categoría</th><th style={{ textAlign: 'right' }}>Empleados activos</th>
                    <th style={{ textAlign: 'right' }}>Dotación</th>
                    <th style={{ textAlign: 'right' }}>Meta total del pool (S/)</th>
                    <th style={{ textAlign: 'right' }}>Cuota individual manual (S/)</th>
                    <th style={{ textAlign: 'right' }}>Meta individual</th>
                  </tr>
                </thead>
                <tbody>
                  {filasMetas.map((f) => {
                    const key = `${f.sucursal_id}:${f.categoria_staff}`;
                    const esVendedor = f.categoria_staff === 'vendedor';
                    const tieneManual = esVendedor && f.monto_individual !== null && f.monto_individual !== undefined;
                    const dotacionEfectiva = f.dotacion > 0 ? f.dotacion : f.cantidad_empleados;
                    const individual = tieneManual ? f.monto_individual : (dotacionEfectiva > 0 ? f.monto_meta / dotacionEfectiva : 0);
                    const abierto = sedesConVendedoresAbiertos.has(f.sucursal_id);
                    const vendedoresDeSede = filasVendedores.filter((v) => v.sucursal_id === f.sucursal_id);
                    return (
                      <Fragment key={key}>
                      <tr>
                        <td>
                          {esVendedor ? (
                            <button
                              type="button"
                              className="btn-link"
                              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600 }}
                              onClick={() => toggleVendedoresSede(f.sucursal_id)}
                              title="Ver vendedores de esta sede"
                            >
                              {abierto ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              {f.sede_nombre}
                            </button>
                          ) : f.sede_nombre}
                        </td>
                        <td>{CATEGORIA_STAFF_LABEL[f.categoria_staff] || f.categoria_staff}</td>
                        <td style={{ textAlign: 'right' }}>{f.cantidad_empleados}</td>
                        <td style={{ textAlign: 'right' }}>
                          <input
                            type="number"
                            min="0"
                            step="1"
                            style={{ width: 80, textAlign: 'right' }}
                            disabled={metasGuardando === key}
                            placeholder={String(f.cantidad_empleados)}
                            value={f.dotacion || ''}
                            onChange={(e) => {
                              const valor = e.target.value;
                              setFilasMetas((filas) => filas.map((fila) => (
                                fila.sucursal_id === f.sucursal_id && fila.categoria_staff === f.categoria_staff
                                  ? { ...fila, dotacion: valor === '' ? '' : Number(valor) }
                                  : fila
                              )));
                            }}
                            onBlur={(e) => guardarDotacion(f.sucursal_id, f.categoria_staff, Number(e.target.value) || 0)}
                          />
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            style={{ width: 130, textAlign: 'right' }}
                            disabled={metasGuardando === key}
                            value={f.monto_meta ?? ''}
                            onChange={(e) => {
                              const valor = e.target.value;
                              setFilasMetas((filas) => filas.map((fila) => (
                                fila.sucursal_id === f.sucursal_id && fila.categoria_staff === f.categoria_staff
                                  ? { ...fila, monto_meta: valor === '' ? '' : Number(valor) }
                                  : fila
                              )));
                            }}
                            onBlur={(e) => guardarMetaPool(f.sucursal_id, f.categoria_staff, Number(e.target.value) || 0)}
                          />
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {esVendedor ? (
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              style={{ width: 130, textAlign: 'right' }}
                              disabled={metasGuardando === key}
                              placeholder="Sin asignar"
                              value={f.monto_individual ?? ''}
                              onChange={(e) => {
                                const valor = e.target.value;
                                setFilasMetas((filas) => filas.map((fila) => (
                                  fila.sucursal_id === f.sucursal_id && fila.categoria_staff === f.categoria_staff
                                    ? { ...fila, monto_individual: valor === '' ? null : Number(valor) }
                                    : fila
                                )));
                              }}
                              onBlur={(e) => {
                                const valor = e.target.value;
                                guardarMontoIndividual(f.sucursal_id, f.categoria_staff, valor === '' ? null : Number(valor));
                              }}
                            />
                          ) : (
                            <span style={{ color: 'var(--ink-muted)' }} title="Solo disponible para Vendedores — Trainer sigue por dotación.">—</span>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', color: 'var(--ink-muted)' }}>
                          {tieneManual || dotacionEfectiva > 0 ? `S/ ${individual.toFixed(2)}` : '—'}
                        </td>
                      </tr>
                      {esVendedor && abierto && (
                        <tr key={`${key}-desglose`} className="metas-desglose-fila">
                          <td colSpan={7} style={{ padding: '10px 14px 14px 34px', background: 'var(--surface-hover)' }}>
                            <p style={{ fontSize: 12, color: 'var(--ink-muted)', margin: '0 0 8px' }}>
                              Cuota individual de cada vendedor de {f.sede_nombre} — tiene prioridad sobre la
                              cuota individual de la sede y sobre el cálculo por pool/dotación de arriba. Déjala
                              en blanco para que ese vendedor vuelva a la cuota de su sede.
                            </p>
                            <div className="table-scroll">
                            <table className="data-table compact">
                              <thead>
                                <tr>
                                  <th>Vendedor</th><th>Turno</th>
                                  <th style={{ textAlign: 'right' }}>Cuota individual (S/)</th>
                                </tr>
                              </thead>
                              <tbody>
                                {vendedoresDeSede.map((v) => (
                                  <tr key={v.user_id}>
                                    <td>{v.nombre}</td>
                                    <td>{v.turno === 'manana' ? 'Mañana' : v.turno === 'tarde' ? 'Tarde' : '—'}</td>
                                    <td style={{ textAlign: 'right' }}>
                                      <input
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        style={{ width: 130, textAlign: 'right' }}
                                        disabled={vendedorGuardando === v.user_id}
                                        placeholder="Sin asignar"
                                        value={v.monto_meta ?? ''}
                                        onChange={(e) => {
                                          const valor = e.target.value;
                                          setFilasVendedores((filas) => filas.map((fila) => (
                                            fila.user_id === v.user_id ? { ...fila, monto_meta: valor === '' ? null : Number(valor) } : fila
                                          )));
                                        }}
                                        onBlur={(e) => {
                                          const valor = e.target.value;
                                          guardarMontoVendedor(v.user_id, valor === '' ? null : Number(valor));
                                        }}
                                      />
                                    </td>
                                  </tr>
                                ))}
                                {vendedoresDeSede.length === 0 && (
                                  <tr><td colSpan={3} className="empty-row">No hay vendedores activos en esta sede.</td></tr>
                                )}
                              </tbody>
                            </table>
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    );
                  })}
                  {filasMetas.length === 0 && (
                    <tr><td colSpan={7} className="empty-row">No hay sedes activas.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'descuentos' && (
            <>
              <div className="report-toolbar">
                <h3 style={{ margin: 0 }}>Descuentos</h3>
                <button className="btn-primary" style={{ width: 'auto' }} onClick={openNuevoDescuento}>Nuevo descuento</button>
              </div>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Un % con nombre y vigencia (ej. "Descuento Gimnasio" 10%) que el vendedor elige de una lista al
                registrar una venta, en vez de escribir el % a mano. Aplica sobre el total de toda la venta.
              </p>
              <div className="table-scroll">
                <table className="data-table">
                <thead>
                  <tr>
                    <th>Nombre</th><th style={{ textAlign: 'right' }}>Porcentaje</th><th>Sede</th>
                    <th>Vigencia</th><th>Estado</th><th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {descuentos.map((d) => (
                    <tr key={d.id}>
                      <td>{d.nombre}</td>
                      <td style={{ textAlign: 'right' }}>{d.porcentaje}%</td>
                      <td>{d.sede_nombre || 'Todas las sedes'}</td>
                      <td>{d.fecha_inicio} → {d.fecha_fin}</td>
                      <td><span className={`badge ${d.activo ? 'badge-good' : 'badge-neutral'}`}>{d.activo ? 'Activo' : 'Desactivado'}</span></td>
                      <td>
                        <button className="btn-link" onClick={() => openEditDescuento(d)}>Editar</button>{' '}
                        <button className="btn-link danger" onClick={() => handleToggleEstadoDescuento(d)}>
                          {d.activo ? 'Desactivar' : 'Activar'}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {descuentos.length === 0 && (
                    <tr><td colSpan={6} className="empty-row">No hay descuentos creados todavía.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'roles' && (
            <>
              <div className="report-toolbar">
                <h3 style={{ margin: 0 }}>Roles de usuario</h3>
                <button className="btn-primary" style={{ width: 'auto' }} onClick={() => navigate('/configuracion/roles/nuevo')}>Nuevo Rol de usuario</button>
              </div>
              <div className="table-scroll">
                <table className="data-table">
                <thead>
                  <tr><th>Nombre</th><th>Descripción</th><th>Estado</th><th></th></tr>
                </thead>
                <tbody>
                  {roles.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.nombre}
                        {r.es_supervisor && (
                          <span className="badge badge-good" style={{ marginLeft: 8 }} title="Tiene permisos de Supervisor">
                            Supervisor
                          </span>
                        )}
                      </td>
                      <td>{r.descripcion || '—'}</td>
                      <td>
                        <span className={'badge ' + (r.activo ? 'badge-good' : 'badge-critical')}>
                          {r.activo ? 'Habilitado' : 'Deshabilitado'}
                        </span>
                      </td>
                      <td className="row-actions">
                        <button className="btn-link" onClick={() => navigate(`/configuracion/roles/${r.id}`)}>Editar</button>
                        <button className={'btn-link' + (r.activo ? ' danger' : '')} onClick={() => handleToggleRoleEstado(r)}>
                          {r.activo ? 'Desactivar' : 'Activar'}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {roles.length === 0 && (
                    <tr><td colSpan={4} className="empty-row">No hay roles creados todavía.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'metodos_pago' && (
            <>
              <div className="report-toolbar">
                <h3 style={{ margin: 0 }}>Métodos de pago</h3>
                <button className="btn-primary" style={{ width: 'auto' }} onClick={openNewMetodo}>+ Nuevo método de pago</button>
              </div>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Estos son los métodos que tus vendedores pueden elegir al cobrar una venta, y con los que Caja y Bancos
                arma el detalle de "con qué se pagó" cada día.
              </p>
              <div className="metodos-pago-grid">
                {metodosPago.map((m) => (
                  <div key={m.id} className={'metodo-pago-card' + (m.activo ? '' : ' inactivo')} style={{ '--metodo-color': m.color }}>
                    <div className="metodo-pago-icon" style={{ background: m.color }}>{m.icono}</div>
                    <div className="metodo-pago-info">
                      <strong>{m.nombre}</strong>
                      <span className="metodo-pago-tipo">{TIPOS_METODO_PAGO.find((t) => t.value === m.tipo)?.label || m.tipo}</span>
                      {(m.qr_data_url || m.link_pago) && (
                        <span style={{ fontSize: 11, color: 'var(--good, #16a34a)' }}>✓ Tiene QR / link de pago</span>
                      )}
                    </div>
                    <span className={'badge ' + (m.activo ? 'badge-good' : 'badge-critical')}>
                      {m.activo ? 'Activo' : 'Inactivo'}
                    </span>
                    <div className="metodo-pago-actions">
                      <button className="btn-link" onClick={() => openEditMetodo(m)}>Editar</button>
                      <button className={'btn-link' + (m.activo ? ' danger' : '')} onClick={() => handleToggleMetodoEstado(m)}>
                        {m.activo ? 'Desactivar' : 'Activar'}
                      </button>
                    </div>
                  </div>
                ))}
                {metodosPago.length === 0 && (
                  <p className="empty-row">No hay métodos de pago creados todavía.</p>
                )}
              </div>

              {user?.role === 'gerencia' && (
                <div className="panel" style={{ marginTop: 24, maxWidth: 620 }}>
                  <h3 style={{ marginTop: 0 }}>Límite de venta al crédito (abonado)</h3>
                  <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                    Monto máximo de deuda pendiente <strong>de este mes</strong> (ventas "abonado" emitidas este mes, sin
                    cobrar del todo) que se le permite acumular a cada categoría de personal — el tope se reinicia cada
                    mes. Lo que debe de un mes anterior se sigue cobrando aparte (ver Cuentas por Cobrar) y no se da por
                    pagado, pero si esa deuda vieja supera el tope, el sobrante se le descuenta a su tope disponible
                    este mes (ver la columna "Disponible este mes" en "Límite de crédito por persona" más abajo) — no
                    queda totalmente bloqueado, pero tampoco con el tope completo. Solo cuenta cuando la venta es para
                    esa persona misma — o sea, cuando ella es el Cliente de la Nota de Venta (compra algo para sí misma
                    a crédito), no cuando atiende o registra una venta normal para un cliente cualquiera. Si una nueva
                    compra propia hace que supere su tope disponible de este mes, el sistema no deja grabarla. Déjalo
                    vacío para no poner límite a esa categoría.
                  </p>
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Categoría</th>
                          <th style={{ textAlign: 'right' }}>Deuda pendiente (este mes)</th>
                          <th>Límite máximo (S/)</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {limitesAbonado.map((l) => (
                          <tr key={l.categoria_staff}>
                            <td>{l.categoria_staff === 'trainer' ? 'Trainer' : l.categoria_staff === 'supervisor' ? 'Supervisor' : 'Vendedor'}</td>
                            <td style={{ textAlign: 'right' }}>S/ {Number(l.deuda_pendiente || 0).toFixed(2)}</td>
                            <td>
                              <input
                                type="number" min="0" step="0.01" placeholder="Sin límite"
                                value={limiteAbonadoDrafts[l.categoria_staff] ?? ''}
                                onChange={(e) => setLimiteAbonadoDrafts({ ...limiteAbonadoDrafts, [l.categoria_staff]: e.target.value })}
                                style={{ maxWidth: 140 }}
                              />
                            </td>
                            <td className="row-actions">
                              <button
                                type="button" className="btn-link"
                                disabled={savingLimiteAbonado === l.categoria_staff}
                                onClick={() => handleGuardarLimiteAbonado(l.categoria_staff, limiteAbonadoDrafts[l.categoria_staff])}
                              >
                                {savingLimiteAbonado === l.categoria_staff ? 'Guardando...' : 'Guardar'}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {user?.role === 'gerencia' && (
                <div className="panel" style={{ marginTop: 24, maxWidth: 820 }}>
                  <h3 style={{ marginTop: 0 }}>Límite de crédito por persona</h3>
                  <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                    "Tope de su categoría" y "Disponible este mes" las calcula el sistema solo y no se editan
                    directamente — pero "Excepción individual" y "Deuda pendiente (este mes)" sí los puedes ajustar tú,
                    con el botón "Editar"/"Guardar" de cada uno. <strong>Excepción individual</strong> es una excepción
                    al límite de arriba para alguien en particular — por ejemplo, un Vendedor de confianza al que le
                    quieres permitir más crédito que al resto de Vendedores. Mientras le pongas un monto acá, ese es el
                    que se usa para esa persona en vez del de su categoría (el tope sobre el que se calcula su
                    "Disponible este mes", incluyendo el descuento por sobrante de deuda vieja si lo tiene). Igual que
                    el límite por categoría, solo cuenta cuando ella misma es el Cliente de la venta (compra propia a
                    crédito). Pon <strong>0</strong> para que esa persona no pueda comprarse nada a crédito a su propio
                    nombre, sin importar su cargo (Trainer, Supervisor o Vendedor) ni si paga su deuda — queda
                    bloqueada hasta que le cambies el número. Déjalo vacío para quitar la excepción y que vuelva a
                    seguir el de su categoría. <strong>Deuda pendiente (este mes)</strong> normalmente la calcula el
                    sistema solo (sumando sus compras propias al crédito de este mes sin cobrar del todo), pero si ya
                    sabes que debe un monto puntual que el cálculo automático no refleja, puedes corregirlo a mano —
                    esto NO toca ningún comprobante real (no marca nada como pagado ni anulado), pero SÍ aparece como
                    una deuda cobrable más en Cuentas por Cobrar, bajo el nombre de esa persona ("Ajuste manual");
                    cuando le registres un cobro ahí, se descuenta tanto de Cuentas por Cobrar como de este número. Se
                    reinicia solo (vuelve a calcularse automático) en cuanto empiece el siguiente mes.
                  </p>
                  {excepcionesLimiteAbonado.length > 0 && (
                    <div className="panel" style={{ background: 'var(--surface-hover)', marginBottom: 16 }}>
                      <h4 style={{ margin: '0 0 8px' }}>
                        Excepciones activas ({excepcionesLimiteAbonado.length})
                      </h4>
                      <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -4, marginBottom: 10 }}>
                        A quiénes se les ha modificado el límite de crédito respecto al de su categoría — de un
                        vistazo, sin tener que buscarlos uno por uno abajo.
                      </p>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {excepcionesLimiteAbonado.map((p) => (
                          <span key={p.id} className={'badge ' + (Number(p.limite_personal) === 0 ? 'badge-critical' : 'badge-good')}>
                            {p.full_name} ({p.categoria_staff === 'trainer' ? 'Trainer' : p.categoria_staff === 'supervisor' ? 'Supervisor' : 'Vendedor'}) —{' '}
                            {Number(p.limite_personal) === 0 ? 'Sin crédito' : `S/ ${Number(p.limite_personal).toFixed(2)}`}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <input
                    type="text" placeholder="Buscar por nombre..." value={busquedaPersonaLimite}
                    onChange={(e) => setBusquedaPersonaLimite(e.target.value)}
                    style={{ maxWidth: 280, marginBottom: 12 }}
                  />
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Nombre</th>
                          <th>Categoría</th>
                          <th>Sede</th>
                          <th style={{ textAlign: 'right' }}>Deuda pendiente (este mes)</th>
                          <th style={{ textAlign: 'right' }}>Tope de su categoría</th>
                          <th style={{ textAlign: 'right' }}>Disponible este mes</th>
                          <th>Excepción individual (S/)</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {personasLimiteAbonado
                          .filter((p) => p.full_name.toLowerCase().includes(busquedaPersonaLimite.trim().toLowerCase()))
                          .map((p) => (
                            <tr key={p.id}>
                              <td>{p.full_name}</td>
                              <td>{p.categoria_staff === 'trainer' ? 'Trainer' : p.categoria_staff === 'supervisor' ? 'Supervisor' : 'Vendedor'}</td>
                              <td>{p.sucursal_nombre || '—'}</td>
                              <td style={{ textAlign: 'right' }}>
                                {editandoDeudaMesId === p.id ? (
                                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', alignItems: 'center' }}>
                                    <input
                                      type="number" min="0" step="0.01" autoFocus
                                      placeholder="Calculado automático"
                                      value={deudaMesDrafts[p.id] ?? (p.deuda_pendiente_ajustada ? p.deuda_pendiente : '')}
                                      onChange={(e) => setDeudaMesDrafts({ ...deudaMesDrafts, [p.id]: e.target.value })}
                                      style={{
                                        width: 140, minWidth: 140, fontSize: 14, padding: '6px 10px',
                                        border: '2px solid var(--brand-blue, #0f4c81)', borderRadius: 6,
                                        background: 'var(--surface, #fff)',
                                      }}
                                    />
                                    <button
                                      type="button" className="btn-link"
                                      disabled={savingDeudaMes === p.id}
                                      onClick={() => handleGuardarDeudaMes(p.id, deudaMesDrafts[p.id] ?? '')}
                                    >
                                      {savingDeudaMes === p.id ? '...' : 'Guardar'}
                                    </button>
                                    <button type="button" className="btn-link" onClick={() => setEditandoDeudaMesId(null)}>Cancelar</button>
                                  </div>
                                ) : (
                                  <>
                                    S/ {Number(p.deuda_pendiente || 0).toFixed(2)}{' '}
                                    <button
                                      type="button" className="btn-link"
                                      style={{ fontSize: 11 }}
                                      onClick={() => { setEditandoDeudaMesId(p.id); setDeudaMesDrafts({ ...deudaMesDrafts, [p.id]: p.deuda_pendiente_ajustada ? p.deuda_pendiente : '' }); }}
                                    >
                                      Editar
                                    </button>
                                    {p.deuda_pendiente_ajustada && (
                                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>(ajustado a mano)</div>
                                    )}
                                  </>
                                )}
                              </td>
                              <td style={{ textAlign: 'right' }}>{p.limite_categoria != null ? `S/ ${Number(p.limite_categoria).toFixed(2)}` : 'Sin límite'}</td>
                              <td style={{ textAlign: 'right' }}>
                                {p.limite_disponible_mes != null ? `S/ ${Number(p.limite_disponible_mes).toFixed(2)}` : 'Sin límite'}
                                {Number(p.sobrante_mes_anterior) > 0 && (
                                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                                    (−S/ {Number(p.sobrante_mes_anterior).toFixed(2)} por deuda de antes)
                                  </div>
                                )}
                              </td>
                              <td>
                                <input
                                  type="number" min="0" step="0.01" placeholder="Usa el de su categoría"
                                  value={limitePersonalDrafts[p.id] ?? ''}
                                  onChange={(e) => setLimitePersonalDrafts({ ...limitePersonalDrafts, [p.id]: e.target.value })}
                                  style={{ maxWidth: 160 }}
                                />
                              </td>
                              <td className="row-actions">
                                <button
                                  type="button" className="btn-link"
                                  disabled={savingLimitePersonal === p.id}
                                  onClick={() => handleGuardarLimitePersonal(p.id, limitePersonalDrafts[p.id])}
                                >
                                  {savingLimitePersonal === p.id ? 'Guardando...' : 'Guardar'}
                                </button>
                              </td>
                            </tr>
                          ))}
                        {personasLimiteAbonado.length === 0 && (
                          <tr><td colSpan={8} className="empty-row">No hay Trainers, Supervisores o Vendedores activos todavía.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}

          {seccion === 'canales_movimiento' && (
            <>
              <h3 style={{ marginTop: 0 }}>Canales de movimiento</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                El "Canal" que se elige al registrar un movimiento de inventario (Compras, Canje, Premio, Regalo, etc.) —
                úsalo para poder filtrar después en Movimientos cuánto salió o entró por cada motivo. Eliminar un canal no
                afecta los movimientos ya registrados con él, solo deja de aparecer como opción para movimientos nuevos.
              </p>
              <form onSubmit={handleCrearCanalMovimiento} style={{ display: 'flex', gap: 10, alignItems: 'flex-end', maxWidth: 460 }}>
                <div style={{ flex: 1 }}>
                  <label>Nombre del canal</label>
                  <input value={nuevoCanalNombre} onChange={(e) => setNuevoCanalNombre(e.target.value)} placeholder="Ej: Merma" />
                </div>
                <button type="submit" className="btn-primary" style={{ width: 'auto' }} disabled={guardandoCanalMovimiento}>
                  {guardandoCanalMovimiento ? 'Creando...' : '+ Agregar canal'}
                </button>
              </form>
              {errorCanalMovimiento && <div className="form-error" style={{ maxWidth: 460 }}>{errorCanalMovimiento}</div>}

              <div className="table-scroll">
                <table className="data-table" style={{ marginTop: 16, maxWidth: 460 }}>
                <thead>
                  <tr><th>Nombre</th><th></th></tr>
                </thead>
                <tbody>
                  {canalesMovimiento.map((c) => (
                    <tr key={c.id}>
                      <td>{c.nombre}</td>
                      <td className="row-actions">
                        <button className="btn-link danger" onClick={() => handleEliminarCanalMovimiento(c)}>Eliminar</button>
                      </td>
                    </tr>
                  ))}
                  {canalesMovimiento.length === 0 && (
                    <tr><td colSpan={2} className="empty-row">No hay canales creados todavía.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'importador' && (
            <>
              <h3 style={{ marginTop: 0 }}>Importador de Datos Masivos</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Sube un CSV o Excel (.xlsx) para cargar muchos registros de una sola vez. Cada tarjeta tiene su propia
                plantilla — descárgala, complétala y súbela de vuelta.
              </p>
              <div className="metodos-pago-grid">
                {IMPORTADORES_MASIVOS.map((config) => (
                  <div key={config.key} className="metodo-pago-card">
                    <div className="metodo-pago-icon" style={{ background: 'var(--brand-blue, #0f4c81)' }}>
                      <config.Icon size={18} color="#fff" />
                    </div>
                    <div className="metodo-pago-info">
                      <strong>{config.titulo}</strong>
                      <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{config.descripcion}</span>
                    </div>
                    <div className="metodo-pago-actions">
                      <button type="button" className="btn-primary" style={{ width: 'auto' }} onClick={() => openImportador(config.key)}>
                        Cargar
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {seccion === 'exportador' && (
            <>
              <h3 style={{ marginTop: 0 }}>Exportador de Datos Masivos</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Descarga en Excel (.xlsx) los datos que ya tienes registrados. Cada tarjeta usa las mismas
                columnas que su importador equivalente, para poder editar el archivo y volver a subirlo.
              </p>
              <div className="metodos-pago-grid">
                {EXPORTADORES_MASIVOS.map((config) => (
                  <div key={config.key} className="metodo-pago-card">
                    <div className="metodo-pago-icon" style={{ background: 'var(--brand-blue, #0f4c81)' }}>
                      <config.Icon size={18} color="#fff" />
                    </div>
                    <div className="metodo-pago-info">
                      <strong>{config.titulo}</strong>
                      <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{config.descripcion}</span>
                      {config.permiteFechas && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                          <label style={{ fontSize: 11.5, color: 'var(--ink-muted)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                            Desde
                            <input type="date" value={exportDesde} onChange={(e) => setExportDesde(e.target.value)} style={{ fontSize: 12 }} />
                          </label>
                          <label style={{ fontSize: 11.5, color: 'var(--ink-muted)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                            Hasta
                            <input type="date" value={exportHasta} onChange={(e) => setExportHasta(e.target.value)} style={{ fontSize: 12 }} />
                          </label>
                        </div>
                      )}
                    </div>
                    <div className="metodo-pago-actions" style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ width: 'auto' }}
                        disabled={!!exportandoKey}
                        onClick={() => exportarDatos(config)}
                      >
                        {exportandoKey === config.key ? 'Generando...' : 'Descargar'}
                      </button>
                      {config.permiteTodasSedes && user?.puede_cambiar_sede && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ width: 'auto', fontSize: 12 }}
                          disabled={!!exportandoKey}
                          onClick={() => exportarDatos(config, true)}
                          title="Descarga en un solo Excel las ventas de las 11 sedes, en vez de solo la sede activa."
                        >
                          {exportandoKey === `${config.key}:todas` ? 'Generando...' : 'Descargar todas las sedes'}
                        </button>
                      )}
                      {config.key === 'ventas' && user?.role === 'gerencia' && (
                        <button
                          type="button"
                          className="btn-link"
                          style={{ width: 'auto', fontSize: 11.5 }}
                          disabled={corrigiendoSubtotales}
                          onClick={corregirSubtotalesDescuento}
                          title="Corrige, una sola vez, el subtotal de los productos en notas de venta ya registradas que tengan descuento — no toca el total ni lo ya cobrado."
                        >
                          {corrigiendoSubtotales ? 'Corrigiendo...' : 'Corregir subtotales con descuento (notas de venta ya registradas)'}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {seccion === 'respaldos' && user?.role === 'gerencia' && (
            <>
              <h3 style={{ marginTop: 0 }}>Respaldos de la base de datos</h3>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
                Todos los días se guarda automáticamente una copia completa de tu base de datos (se conservan las
                últimas 7). También puedes crear una copia al instante y descargarla cuando quieras.
              </p>
              <div
                style={{
                  display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 16,
                  color: nubeConfigurada ? 'var(--good)' : 'var(--ink-muted)',
                }}
              >
                {nubeConfigurada ? <Cloud size={15} /> : <CloudOff size={15} />}
                {nubeConfigurada
                  ? 'Copia automática en la nube (Backblaze B2): activa.'
                  : 'Copia automática en la nube: no configurada (ver README, sección "Copia de seguridad en la nube").'}
              </div>
              <button
                type="button"
                className="btn-primary"
                style={{ width: 'auto' }}
                disabled={creandoRespaldo}
                onClick={handleCrearRespaldo}
              >
                {creandoRespaldo ? 'Creando...' : '+ Crear respaldo ahora'}
              </button>
              <div className="table-scroll">
                <table className="data-table" style={{ maxWidth: 560, marginTop: 16 }}>
                <thead>
                  <tr><th>Fecha</th><th>Tamaño</th><th></th></tr>
                </thead>
                <tbody>
                  {respaldos.map((r) => (
                    <tr key={r.nombre}>
                      <td>{new Date(r.creado_en).toLocaleString('es-PE')}</td>
                      <td>{(r.tamano_bytes / 1024 / 1024).toFixed(2)} MB</td>
                      <td className="row-actions">
                        <button className="btn-link" onClick={() => handleDescargarRespaldo(r.nombre)}>Descargar</button>
                      </td>
                    </tr>
                  ))}
                  {respaldos.length === 0 && (
                    <tr><td colSpan={3} className="empty-row">Todavía no hay respaldos creados.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}

          {seccion === 'zona_peligro' && user?.role === 'gerencia' && (
            <>
              <h3 style={{ marginTop: 0, color: 'var(--critical, #dc2626)' }}>Zona de peligro</h3>
              <div style={{ border: '1px solid var(--critical, #dc2626)', borderRadius: 8, padding: 16, background: 'rgba(220,38,38,0.06)' }}>
                <strong>Borrar datos de prueba</strong>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  Elimina todos los clientes, productos, ventas, compras, proveedores, movimientos de stock, caja,
                  cotizaciones, guías, promociones y demás datos de ejemplo con los que arrancó el CRM, para dejarlo
                  listo con datos reales. Tus empleados, sedes, roles y configuración se mantienen intactos. Esta
                  acción no se puede deshacer.
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: 'auto', background: 'var(--critical, #dc2626)' }}
                  disabled={borrandoDatos}
                  onClick={handleBorrarDatosPrueba}
                >
                  {borrandoDatos ? 'Borrando...' : 'Borrar datos de prueba'}
                </button>
              </div>

              <div style={{ border: '1px solid var(--critical, #dc2626)', borderRadius: 8, padding: 16, background: 'rgba(220,38,38,0.06)', marginTop: 16 }}>
                <strong>Borrar inventario de una sede</strong>
                <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  Pensado para limpiar lo que cargaste de prueba antes de subir el archivo real. Los productos
                  que solo existen en la sede que elijas y nunca se usaron en una venta, compra, cotización,
                  guía, traslado, receta o promoción se borran por completo del catálogo (con sus lotes y
                  vencimientos). Los que están compartidos con otra sede o sí tienen algún historial real se
                  conservan, pero su stock y kardex en esa sede quedan en 0. Las demás sedes no se tocan.
                  Esta acción no se puede deshacer.
                </p>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <select
                    value={sedeABorrarInventario}
                    onChange={(e) => setSedeABorrarInventario(e.target.value)}
                    style={{ maxWidth: 260 }}
                  >
                    <option value="">Selecciona una sede...</option>
                    {sucursales.map((s) => (
                      <option key={s.id} value={s.id}>{s.nombre}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: 'auto' }}
                    disabled={viendoDetalleInventarioSede || !sedeABorrarInventario}
                    onClick={handleVerDetalleInventarioSede}
                    title="Descarga en Excel qué haría el botón con cada producto, sin borrar nada todavía"
                  >
                    {viendoDetalleInventarioSede ? 'Generando...' : 'Ver detalle (Excel, no borra nada)'}
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ width: 'auto', background: 'var(--critical, #dc2626)' }}
                    disabled={borrandoInventarioSede || !sedeABorrarInventario}
                    onClick={handleBorrarInventarioSede}
                  >
                    {borrandoInventarioSede ? 'Borrando...' : 'Borrar inventario de esta sede'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {mostrarPasswordGate && (
        <div className="modal-overlay" onClick={() => setMostrarPasswordGate(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Confirma tu contraseña</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
              {passwordGateDestino === 'series' ? 'Series y Sucursal' : 'Sucursales'} afecta la numeración de
              tus comprobantes ante SUNAT — por seguridad, vuelve a escribir tu contraseña para entrar.
            </p>
            <form onSubmit={handleSubmitPasswordGate}>
              <label>Contraseña</label>
              <input
                required
                type="password"
                autoFocus
                value={passwordGateInput}
                onChange={(e) => setPasswordGateInput(e.target.value)}
              />
              {passwordGateError && <div className="form-error">{passwordGateError}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setMostrarPasswordGate(false)}>Cancelar</button>
                <button type="submit" className="btn-primary" disabled={verificandoPasswordGate}>
                  {verificandoPasswordGate ? 'Verificando...' : 'Entrar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showForm && (
        <div className="modal-overlay" onClick={() => setShowForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingId ? 'Editar empleado' : 'Nuevo empleado'}</h2>
            <form onSubmit={handleSubmitUser}>
              <div className="form-row">
                <div>
                  <label>Nombre *</label>
                  <input required value={form.nombres} onChange={(e) => setForm({ ...form, nombres: e.target.value })} />
                </div>
                <div>
                  <label>Apellidos *</label>
                  <input required value={form.apellidos} onChange={(e) => setForm({ ...form, apellidos: e.target.value })} />
                </div>
              </div>
              <label>Usuario (identificador interno) *</label>
              <input required disabled={!!editingId} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
              <label>DNI / Carnet de Extranjería * (8 o 9 dígitos) — se usa para iniciar sesión junto con el RUC de la empresa</label>
              <input required value={form.dni} onChange={(e) => setForm({ ...form, dni: e.target.value })} maxLength={9} />
              <div className="form-row">
                <div>
                  <label>Teléfono</label>
                  <input value={form.telefono} onChange={(e) => setForm({ ...form, telefono: e.target.value })} />
                </div>
                <div>
                  <label>Correo electrónico</label>
                  <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
                </div>
              </div>
              <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -10 }}>
                El correo es solo para tenerlo como contacto — no enviamos ningún email automático (esta instancia no tiene un proveedor de correo configurado). El empleado inicia sesión con RUC + DNI + contraseña.
              </p>
              <label>Rol *</label>
              <select required value={valorRolDesdeForm(form)} onChange={(e) => handleRolChange(e.target.value)}>
                <option value="gerencia">Administrador (acceso total)</option>
                {roles.filter((r) => r.activo || String(r.id) === String(form.custom_role_id)).map((r) => (
                  <option key={r.id} value={r.id}>{r.nombre}{!r.activo ? ' (desactivado)' : ''}</option>
                ))}
              </select>
              <label>Sede</label>
              <select value={form.sucursal_id} onChange={(e) => setForm({ ...form, sucursal_id: e.target.value })}>
                <option value="">Todas las sedes (puede elegir al ingresar)</option>
                {sucursales.filter((s) => s.activo).map((s) => (
                  <option key={s.id} value={s.id}>{s.nombre}</option>
                ))}
              </select>
              <div className="form-row">
                <div>
                  <label>Categoría (Tablero de Ventas)</label>
                  <select value={form.categoria_staff} onChange={(e) => setForm({ ...form, categoria_staff: e.target.value })}>
                    <option value="vendedor">Vendedor</option>
                    <option value="trainer">Trainer</option>
                    <option value="supervisor">Supervisor</option>
                  </select>
                </div>
                <div>
                  <label>Turno</label>
                  <select value={form.turno} onChange={(e) => setForm({ ...form, turno: e.target.value })}>
                    <option value="">Sin turno</option>
                    <option value="manana">Mañana</option>
                    <option value="tarde">Tarde</option>
                  </select>
                </div>
              </div>
              <label>{editingId ? 'Nueva contraseña (dejar en blanco para no cambiarla)' : 'Contraseña * (mínimo 8 caracteres, mayúscula, minúscula, número y carácter especial)'}</label>
              <input required={!editingId} type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              {!editingId && (
                <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -10 }}>
                  Contraseña predeterminada — puedes dejarla así o cambiarla antes de guardar.
                </p>
              )}
              {errorForm && <div className="form-error">{errorForm}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingId ? 'Guardar cambios' : 'Guardar empleado'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showOperativoForm && (
        <div className="modal-overlay" onClick={() => setShowOperativoForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingOperativoId ? 'Editar registro' : 'Nuevo Entrenador o Supervisor operativo'}</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
              No crea un usuario del sistema — esta persona no puede iniciar sesión ni facturar, solo queda
              disponible para el Ranking del Tablero de Ventas y para atribuirle ventas desde Ventas.
            </p>
            <form onSubmit={handleSubmitOperativo}>
              <div className="form-row">
                <div>
                  <label>Nombre *</label>
                  <input required value={operativoForm.nombres} onChange={(e) => setOperativoForm({ ...operativoForm, nombres: e.target.value })} />
                </div>
                <div>
                  <label>Apellidos *</label>
                  <input required value={operativoForm.apellidos} onChange={(e) => setOperativoForm({ ...operativoForm, apellidos: e.target.value })} />
                </div>
              </div>
              <label>DNI / Carnet de Extranjería * (8 o 9 dígitos)</label>
              <input required value={operativoForm.dni} onChange={(e) => setOperativoForm({ ...operativoForm, dni: e.target.value })} maxLength={9} />
              <div className="form-row">
                <div>
                  <label>Categoría *</label>
                  <select required value={operativoForm.categoria_staff} onChange={(e) => setOperativoForm({ ...operativoForm, categoria_staff: e.target.value })}>
                    <option value="trainer">Trainer</option>
                    <option value="supervisor">Supervisor operativo</option>
                  </select>
                </div>
                <div>
                  <label>Turno</label>
                  <select value={operativoForm.turno} onChange={(e) => setOperativoForm({ ...operativoForm, turno: e.target.value })}>
                    <option value="">Sin turno</option>
                    <option value="manana">Mañana</option>
                    <option value="tarde">Tarde</option>
                  </select>
                </div>
              </div>
              <label>Sede</label>
              <select value={operativoForm.sucursal_id} onChange={(e) => setOperativoForm({ ...operativoForm, sucursal_id: e.target.value })}>
                <option value="">Todas las sedes</option>
                {sucursales.filter((s) => s.activo).map((s) => (
                  <option key={s.id} value={s.id}>{s.nombre}</option>
                ))}
              </select>
              {errorOperativoForm && <div className="form-error">{errorOperativoForm}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowOperativoForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingOperativoId ? 'Guardar cambios' : 'Guardar registro'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showCargaMasivaOperativos && (
        <div className="modal-overlay" onClick={() => setShowCargaMasivaOperativos(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Carga masiva de Entrenadores/Supervisores operativos</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
              Sube un CSV o Excel (.xlsx) con columnas: dni, nombres, apellidos, categoria_staff, sede, turno.
              "categoria_staff" es Trainer o Supervisor; "turno" es Mañana o Tarde — no importa si los escribes
              con mayúscula, minúscula o con o sin tilde. Si el DNI ya existe como registro operativo, lo
              actualiza; si no, lo crea. Ninguno de estos registros tiene usuario ni contraseña — no pueden
              iniciar sesión.
            </p>
            <div style={{ display: 'flex', gap: 12, marginBottom: 10 }}>
              <button type="button" className="btn-link" onClick={descargarPlantillaCargaMasivaOperativos}>
                Descargar plantilla (CSV)
              </button>
              <button type="button" className="btn-link" onClick={descargarPlantillaCargaMasivaOperativosExcel}>
                Descargar plantilla (Excel)
              </button>
            </div>
            <form onSubmit={handleCargaMasivaOperativosSubmit}>
              <label>Archivo CSV o Excel</label>
              <input required type="file" accept=".csv,text/csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" onChange={handleCargaOperativosFileChange} />
              {cargaOperativosFileName && (
                <p className="caja-row-auto">{cargaOperativosFileName} — {cargaOperativosRows.length} fila(s) detectadas.</p>
              )}
              {cargaOperativosResult && (
                <div style={{ marginTop: 10 }}>
                  <p>
                    <strong>{cargaOperativosResult.creados.length}</strong> creados, <strong>{cargaOperativosResult.actualizados.length}</strong> actualizados,{' '}
                    <strong>{cargaOperativosResult.errores.length}</strong> con error.
                  </p>
                  {cargaOperativosResult.errores.length > 0 && (
                    <ul style={{ fontSize: 12, color: 'var(--critical)', maxHeight: 120, overflowY: 'auto' }}>
                      {cargaOperativosResult.errores.map((e, i) => <li key={i}>{e.dni}: {e.error}</li>)}
                    </ul>
                  )}
                </div>
              )}
              {errorCargaOperativos && <div className="form-error">{errorCargaOperativos}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowCargaMasivaOperativos(false)}>Cerrar</button>
                <button type="submit" className="btn-primary">Cargar</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {importadorActivo && (() => {
        const config = IMPORTADORES_MASIVOS.find((i) => i.key === importadorActivo);
        if (!config) return null;
        return (
          <div className="modal-overlay" onClick={() => setImportadorActivo(null)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <h2>Importar — {config.titulo}</h2>
              <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
                Sube un CSV o Excel (.xlsx) con columnas: {config.columnas.join(', ')}. {config.descripcion}
              </p>
              <div style={{ display: 'flex', gap: 12, marginBottom: 10 }}>
                <button type="button" className="btn-link" onClick={() => descargarPlantillaImportador(config)}>
                  Descargar plantilla (CSV)
                </button>
                <button type="button" className="btn-link" onClick={() => descargarPlantillaImportadorExcel(config)}>
                  Descargar plantilla (Excel)
                </button>
              </div>
              <form onSubmit={handleImportSubmit}>
                <label>Archivo CSV o Excel</label>
                <input required type="file" accept=".csv,text/csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" onChange={handleImportFileChange} />
                {importFileName && (
                  <p className="caja-row-auto">{importFileName} — {importRows.length} fila(s) detectadas.</p>
                )}
                {config.permiteSumarStock && (
                  <label className="caja-row-auto" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                    <input type="checkbox" checked={importSumarStock} onChange={(e) => setImportSumarStock(e.target.checked)} />
                    Sumar el stock de la fila al que ya existe (en vez de reemplazarlo) — para productos que ya tienen stock.
                  </label>
                )}
                {importResult && (
                  <div style={{ marginTop: 10 }}>
                    {importResult.aplicado !== false ? (
                      <p>
                        <strong>{importResult.creados?.length || 0}</strong> creados, <strong>{importResult.actualizados?.length || 0}</strong> actualizados.
                      </p>
                    ) : (
                      <p style={{ color: 'var(--critical, #dc2626)', fontWeight: 600 }}>
                        ❌ No se cargó nada — el archivo tiene {importResult.errores?.length || 0} fila(s) con errores. Corrige
                        tu archivo (abajo tienes el detalle de cada una) y vuelve a subirlo; mientras tenga algún
                        error, no se guarda nada, ni siquiera las filas que estaban bien.
                      </p>
                    )}
                    {importResult.errores?.length > 0 && (
                      <ul style={{ fontSize: 12, color: 'var(--critical)', maxHeight: 120, overflowY: 'auto' }}>
                        {importResult.errores.map((e, i) => <li key={i}>{primerIdentificadorError(e)}: {e.error}</li>)}
                      </ul>
                    )}
                  </div>
                )}
                {errorImport && <div className="form-error">{errorImport}</div>}
                <div className="modal-actions">
                  <button type="button" className="btn-secondary" onClick={() => setImportadorActivo(null)}>Cerrar</button>
                  <button type="submit" className="btn-primary" disabled={savingImport}>{savingImport ? 'Cargando...' : 'Cargar'}</button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

      {showOperativoForm && (
        <div className="modal-overlay" onClick={() => setShowOperativoForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingOperativoId ? 'Editar registro' : 'Nuevo Entrenador o Supervisor operativo'}</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
              No crea un usuario del sistema — esta persona no puede iniciar sesión ni facturar, solo queda
              disponible para el Ranking del Tablero de Ventas y para atribuirle ventas desde Ventas.
            </p>
            <form onSubmit={handleSubmitOperativo}>
              <div className="form-row">
                <div>
                  <label>Nombre *</label>
                  <input required value={operativoForm.nombres} onChange={(e) => setOperativoForm({ ...operativoForm, nombres: e.target.value })} />
                </div>
                <div>
                  <label>Apellidos *</label>
                  <input required value={operativoForm.apellidos} onChange={(e) => setOperativoForm({ ...operativoForm, apellidos: e.target.value })} />
                </div>
              </div>
              <label>DNI / Carnet de Extranjería * (8 o 9 dígitos)</label>
              <input required value={operativoForm.dni} onChange={(e) => setOperativoForm({ ...operativoForm, dni: e.target.value })} maxLength={9} />
              <div className="form-row">
                <div>
                  <label>Categoría *</label>
                  <select required value={operativoForm.categoria_staff} onChange={(e) => setOperativoForm({ ...operativoForm, categoria_staff: e.target.value })}>
                    <option value="trainer">Trainer</option>
                    <option value="supervisor">Supervisor operativo</option>
                  </select>
                </div>
                <div>
                  <label>Turno</label>
                  <select value={operativoForm.turno} onChange={(e) => setOperativoForm({ ...operativoForm, turno: e.target.value })}>
                    <option value="">Sin turno</option>
                    <option value="manana">Mañana</option>
                    <option value="tarde">Tarde</option>
                  </select>
                </div>
              </div>
              <label>Sede</label>
              <select value={operativoForm.sucursal_id} onChange={(e) => setOperativoForm({ ...operativoForm, sucursal_id: e.target.value })}>
                <option value="">Todas las sedes</option>
                {sucursales.filter((s) => s.activo).map((s) => (
                  <option key={s.id} value={s.id}>{s.nombre}</option>
                ))}
              </select>
              {errorOperativoForm && <div className="form-error">{errorOperativoForm}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowOperativoForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingOperativoId ? 'Guardar cambios' : 'Guardar registro'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showDescuentoForm && (
        <div className="modal-overlay" onClick={() => setShowDescuentoForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingDescuentoId ? 'Editar descuento' : 'Nuevo descuento'}</h2>
            <form onSubmit={handleSubmitDescuento}>
              <label>Nombre *</label>
              <input required value={descuentoForm.nombre} onChange={(e) => setDescuentoForm({ ...descuentoForm, nombre: e.target.value })} placeholder="Ej. Descuento Gimnasio" />

              <label>Porcentaje (%) *</label>
              <input required type="number" min="0.01" max="100" step="0.01" value={descuentoForm.porcentaje}
                onChange={(e) => setDescuentoForm({ ...descuentoForm, porcentaje: e.target.value })} />

              <label>Sede</label>
              <select value={descuentoForm.sucursal_id} onChange={(e) => setDescuentoForm({ ...descuentoForm, sucursal_id: e.target.value })}>
                <option value="">Todas las sedes</option>
                {sucursales.filter((s) => s.activo).map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
              </select>

              <div className="form-row">
                <div>
                  <label>Vigencia desde *</label>
                  <input required type="date" value={descuentoForm.fecha_inicio} onChange={(e) => setDescuentoForm({ ...descuentoForm, fecha_inicio: e.target.value })} />
                </div>
                <div>
                  <label>Vigencia hasta *</label>
                  <input required type="date" value={descuentoForm.fecha_fin} min={descuentoForm.fecha_inicio} onChange={(e) => setDescuentoForm({ ...descuentoForm, fecha_fin: e.target.value })} />
                </div>
              </div>

              {errorDescuentoForm && <div className="form-error">{errorDescuentoForm}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowDescuentoForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingDescuentoId ? 'Guardar cambios' : 'Crear descuento'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showSucursalForm && (
        <div className="modal-overlay" onClick={() => setShowSucursalForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingSucursalId ? 'Editar sede' : 'Nueva sede'}</h2>
            <form onSubmit={handleSubmitSucursal}>
              <label>Nombre</label>
              <input required value={sucursalForm.nombre} onChange={(e) => setSucursalForm({ ...sucursalForm, nombre: e.target.value })} />
              <label>Dirección</label>
              <input value={sucursalForm.direccion} onChange={(e) => setSucursalForm({ ...sucursalForm, direccion: e.target.value })} />
              {errorSucursal && <div className="form-error">{errorSucursal}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowSucursalForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingSucursalId ? 'Guardar cambios' : 'Crear sede'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showSolicitudSedeForm && (
        <div className="modal-overlay" onClick={() => setShowSolicitudSedeForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Solicitar nueva sede</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Ya usaste tus sedes libres. Esta solicitud la revisa tu proveedor — te avisamos cuando quede lista.
            </p>
            <form onSubmit={handleSubmitSolicitudSede}>
              <label>Nombre</label>
              <input required value={solicitudSedeForm.nombre} onChange={(e) => setSolicitudSedeForm({ ...solicitudSedeForm, nombre: e.target.value })} />
              <label>Dirección</label>
              <input value={solicitudSedeForm.direccion} onChange={(e) => setSolicitudSedeForm({ ...solicitudSedeForm, direccion: e.target.value })} />
              <label>Motivo (opcional)</label>
              <input value={solicitudSedeForm.motivo} onChange={(e) => setSolicitudSedeForm({ ...solicitudSedeForm, motivo: e.target.value })} placeholder="Ej. Abrimos un local nuevo en..." />
              {errorSolicitudSede && <div className="form-error">{errorSolicitudSede}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowSolicitudSedeForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">Enviar solicitud</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showMetodoForm && (
        <div className="modal-overlay" onClick={() => setShowMetodoForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{editingMetodoId ? 'Editar método de pago' : 'Nuevo método de pago'}</h2>
            <form onSubmit={handleSubmitMetodo}>
              <label>Nombre *</label>
              <input required value={metodoForm.nombre} onChange={(e) => setMetodoForm({ ...metodoForm, nombre: e.target.value })} placeholder="Ej. Yape, Plin, Transferencia BCP..." />
              <label>Tipo</label>
              <select value={metodoForm.tipo} onChange={(e) => setMetodoForm({ ...metodoForm, tipo: e.target.value })}>
                {TIPOS_METODO_PAGO.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              <div className="form-row">
                <div>
                  <label>Color</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="color"
                      value={metodoForm.color}
                      onChange={(e) => setMetodoForm({ ...metodoForm, color: e.target.value })}
                      style={{ width: 44, height: 34, padding: 2, cursor: 'pointer' }}
                    />
                    <input value={metodoForm.color} onChange={(e) => setMetodoForm({ ...metodoForm, color: e.target.value })} style={{ maxWidth: 110 }} />
                  </div>
                </div>
                <div>
                  <label>Ícono</label>
                  <input value={metodoForm.icono} onChange={(e) => setMetodoForm({ ...metodoForm, icono: e.target.value })} style={{ maxWidth: 80, fontSize: 18, textAlign: 'center' }} maxLength={2} />
                </div>
              </div>
              <div className="metodo-icono-picker">
                {ICONOS_SUGERIDOS.map((ic) => (
                  <button type="button" key={ic} className={'metodo-icono-opcion' + (metodoForm.icono === ic ? ' selected' : '')} onClick={() => setMetodoForm({ ...metodoForm, icono: ic })}>
                    {ic}
                  </button>
                ))}
              </div>
              <div className="metodo-pago-preview" style={{ '--metodo-color': metodoForm.color }}>
                <div className="metodo-pago-icon" style={{ background: metodoForm.color }}>{metodoForm.icono}</div>
                <strong>{metodoForm.nombre || 'Nombre del método'}</strong>
              </div>

              <label style={{ marginTop: 16 }}>QR de pago (opcional)</label>
              <p style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: -6 }}>
                Sube una foto o captura de tu QR real de Yape, Plin, etc. Se va a mostrar al vendedor durante el
                cobro para que el cliente lo escanee con su app y pague el monto — no queda enlazado a tu cuenta,
                solo se muestra la imagen.
              </p>
              <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
                <div style={{ width: 90, height: 90, border: '1px dashed var(--border)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', background: 'var(--surface)' }}>
                  {metodoForm.qr_data_url ? (
                    <img src={metodoForm.qr_data_url} alt="QR" style={{ maxWidth: '100%', maxHeight: '100%' }} />
                  ) : (
                    <span style={{ fontSize: 10, color: 'var(--ink-muted)', textAlign: 'center' }}>Sin QR</span>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <label className="btn-secondary" style={{ width: 'auto', textAlign: 'center', cursor: 'pointer' }}>
                    Subir QR
                    <input type="file" accept="image/png,image/jpeg" onChange={handleMetodoQrChange} style={{ display: 'none' }} />
                  </label>
                  {metodoForm.qr_data_url && (
                    <button type="button" className="btn-secondary" onClick={() => setMetodoForm({ ...metodoForm, qr_data_url: '' })}>
                      Quitar QR
                    </button>
                  )}
                </div>
              </div>

              <label style={{ marginTop: 16 }}>Link de pago (opcional)</label>
              <input
                type="url"
                value={metodoForm.link_pago}
                onChange={(e) => setMetodoForm({ ...metodoForm, link_pago: e.target.value })}
                placeholder="https://yape.me/tu-negocio o el link de tu pasarela"
              />

              {errorMetodo && <div className="form-error">{errorMetodo}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowMetodoForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">{editingMetodoId ? 'Guardar cambios' : 'Crear método'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
