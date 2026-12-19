import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import { leerArchivoComoTextoCsv, descargarComoExcel, exportarTabla, parsearLineaCsv } from '../utils/excelImport';
import ExportButton from '../components/ExportButton';

const CARGA_MASIVA_COLUMNAS = ['codigo', 'nombre', 'categoria', 'marca', 'linea', 'proveedor', 'unidad', 'precio_unitario', 'stock', 'precio_compra', 'codigo_barras', 'metodo_trabajo'];

const METODOS_TRABAJO = [
  { value: '', label: 'Sin especificar' },
  { value: 'contado', label: 'Contado' },
  { value: 'credito', label: 'Crédito' },
  { value: 'consignacion', label: 'Consignación' },
];

function parseCsvProductos(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  let start = 0;
  if (/codigo/i.test(lines[0]) && /nombre/i.test(lines[0])) start = 1;
  const rows = [];
  for (let i = start; i < lines.length; i += 1) {
    const cols = parsearLineaCsv(lines[i]);
    if (!cols[0]) continue;
    const row = {};
    CARGA_MASIVA_COLUMNAS.forEach((key, idx) => { row[key] = cols[idx] ?? ''; });
    rows.push(row);
  }
  return rows;
}

const EMPTY_FORM = {
  codigo: '', nombre: '', descripcion: '', categoria: 'General', marca: '', linea: '',
  unidad: 'NIU', afectacion_igv: 'gravado', control: 'ninguno', tipo_inventario: 'MERCADERÍAS',
  tipo_clasificacion: 'Otros', subtipo_clasificacion: 'Otros', peso: '', favorito: false,
  precio_compra: '', precio_unitario: '', stock: '', palabras_clave: '', proveedor_id: '', foto_data_url: '',
  metodo_trabajo: '',
};

function emptySupplier() {
  return { ruc: '', nombre: '', direccion: '', telefono: '', email: '' };
}

const UNIDADES = [
  { value: 'NIU', label: 'UNIDAD' },
  { value: 'ZZ', label: 'SERVICIO' },
  { value: 'KGM', label: 'KILOGRAMO' },
  { value: 'LTR', label: 'LITRO' },
  { value: 'MTR', label: 'METRO' },
  { value: 'GLL', label: 'GALÓN' },
  { value: 'CJA', label: 'CAJA' },
  { value: 'PAR', label: 'PAR' },
  { value: 'DOC', label: 'DOCENA' },
];

const AFECTACIONES_IGV = [
  { value: 'gravado', label: 'Gravado - Operación Onerosa' },
  { value: 'exonerado', label: 'Exonerado - Operación Onerosa' },
  { value: 'inafecto', label: 'Inafecto - Operación Onerosa' },
  { value: 'gratuito', label: 'Gravado - Operación Gratuita' },
];

const CONTROLES = [
  { value: 'ninguno', label: 'Ninguno' },
  { value: 'lote', label: 'Lote' },
  { value: 'serie', label: 'Serie' },
];

export default function Products() {
  const toast = useToast();
  const navigate = useNavigate();
  const { user, empresa } = useAuth();
  // Qué botones de Inventario mostrar (ver routes/auth.js:
  // inventario_acciones) — si no vino (sesión vieja cacheada antes de este
  // cambio, antes de refrescarse), se asume todo permitido por compatibilidad,
  // igual que el backend antes de pedir la acción puntual.
  const accionesInventario = user?.inventario_acciones || {
    productos: true, lotes: true, tipos_inventario: true, ajustes: true, conteo: true, importacion: true, traslados: true,
  };
  // Quién no puede aprobar ingresos de stock (asesores/vendedores) tampoco ve
  // cuánto stock hay, en ningún lado de Inventario.
  const mostrarStock = !!user?.puede_aprobar_ingresos_stock;
  const esRestaurante = empresa?.tipo_negocio === 'restaurante';
  const [products, setProducts] = useState([]);
  const [categorias, setCategorias] = useState([]);
  const [q, setQ] = useState('');
  const [categoriaFiltro, setCategoriaFiltro] = useState('');
  const [lineaFiltro, setLineaFiltro] = useState('');
  const [proveedorFiltro, setProveedorFiltro] = useState('');
  // Filtro "Sede" del stock mostrado — solo Gerencia/Supervisor (mismo
  // criterio que el Tablero de Ventas, user.puede_ver_tablero): '' = mi sede
  // (la activa), 'todas' = suma de todas las sedes (stock_total, que el
  // backend ya manda en cada fila sin pedirlo aparte), o el id de una sede
  // puntual — a pedido, para poder ver el stock de cualquier sede de la
  // empresa sin tener que cambiar la sede activa primero (ver load(), que
  // manda sucursal_id al backend en ese caso).
  const [sedeFiltro, setSedeFiltro] = useState('');
  const [sucursales, setSucursales] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [error, setError] = useState('');

  const [equivalencias, setEquivalencias] = useState([]);
  const [equivNombre, setEquivNombre] = useState('');
  const [equivFactor, setEquivFactor] = useState('');
  const [equivPrecio, setEquivPrecio] = useState('');
  const [equivMinimo, setEquivMinimo] = useState('');
  const [equivMaximo, setEquivMaximo] = useState('');

  const [showCargaMasiva, setShowCargaMasiva] = useState(false);
  const [cargaFileName, setCargaFileName] = useState('');
  const [cargaRows, setCargaRows] = useState([]);
  const [cargaResult, setCargaResult] = useState(null);
  const [errorCarga, setErrorCarga] = useState('');
  const [cargaSumarStock, setCargaSumarStock] = useState(false);

  const [suppliers, setSuppliers] = useState([]);
  const [showSupplierForm, setShowSupplierForm] = useState(false);
  const [newSupplier, setNewSupplier] = useState(emptySupplier());
  const [tiposInventario, setTiposInventario] = useState([]);

  function load() {
    const params = {};
    if (q) params.q = q;
    if (categoriaFiltro) params.categoria = categoriaFiltro;
    if (lineaFiltro) params.linea = lineaFiltro;
    if (proveedorFiltro) params.proveedor_id = proveedorFiltro;
    if (sedeFiltro && sedeFiltro !== 'todas') params.sucursal_id = sedeFiltro;
    api.get('/products', { params }).then((res) => setProducts(res.data));
  }

  function loadSuppliers() {
    return api.get('/suppliers').then((res) => setSuppliers(res.data));
  }

  useEffect(() => { api.get('/products/categorias').then((res) => setCategorias(res.data)); }, []);
  useEffect(() => { loadSuppliers(); }, []);
  useEffect(() => { api.get('/tipos-inventario', { params: { estado: 'activo' } }).then((res) => setTiposInventario(res.data)); }, []);
  useEffect(() => { api.get('/sucursales').then((res) => setSucursales(res.data)).catch(() => {}); }, []);
  // El stock mostrado depende de sedeFiltro (ver load()) — a diferencia de
  // categoría/línea/proveedor, que solo se aplican al apretar "Buscar", este
  // filtro recarga al toque: es un simple cambio de "qué sede mirar", no una
  // búsqueda nueva. También cubre la carga inicial (sedeFiltro arranca en '').
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [sedeFiltro]);

  function handleSearch(e) {
    e.preventDefault();
    load();
  }

  async function handleExportar(formato) {
    const header = ['Código', 'Producto', 'Categoría', 'U.M.', 'Stock', 'Precio'];
    const rows = products.map((p) => [p.codigo, p.nombre, p.categoria, p.unidad, p.stock ?? '', p.precio_unitario]);
    await exportarTabla('lista_de_precios', header, rows, formato);
    toast.success('Lista de precios exportada.');
  }

  function openNew() {
    setForm(EMPTY_FORM);
    setEditingId(null);
    setError('');
    setShowMore(false);
    setShowForm(true);
  }

  function openEdit(p) {
    setForm({
      codigo: p.codigo,
      nombre: p.nombre,
      descripcion: p.descripcion || '',
      categoria: p.categoria || 'General',
      marca: p.marca || '',
      linea: p.linea || '',
      unidad: p.unidad,
      afectacion_igv: p.afectacion_igv || 'gravado',
      control: p.control || 'ninguno',
      tipo_inventario: p.tipo_inventario || 'MERCADERÍAS',
      tipo_clasificacion: p.tipo_clasificacion || 'Otros',
      subtipo_clasificacion: p.subtipo_clasificacion || 'Otros',
      peso: p.peso ?? '',
      favorito: !!p.favorito,
      precio_compra: p.precio_compra ?? '',
      precio_unitario: p.precio_unitario,
      stock: p.stock ?? '',
      palabras_clave: p.palabras_clave || '',
      proveedor_id: p.proveedor_id ?? '',
      foto_data_url: p.foto_data_url || '',
      metodo_trabajo: p.metodo_trabajo || '',
    });
    setEditingId(p.id);
    setError('');
    setShowMore(false);
    loadEquivalencias(p.id);
    resetEquivForm();
    setShowForm(true);
  }

  function resetEquivForm() {
    setEquivNombre('');
    setEquivFactor('');
    setEquivPrecio('');
    setEquivMinimo('');
    setEquivMaximo('');
  }

  function loadEquivalencias(productId) {
    api.get('/equivalencias', { params: { product_id: productId } }).then((res) => setEquivalencias(res.data));
  }

  async function handleAddEquivalencia() {
    if (!equivNombre || !equivFactor) {
      toast.error('Nombre y factor de conversión son requeridos.');
      return;
    }
    try {
      await api.post('/equivalencias', {
        product_id: editingId,
        nombre: equivNombre,
        factor: Number(equivFactor),
        precio: equivPrecio || null,
        stock_minimo: equivMinimo || null,
        stock_maximo: equivMaximo || null,
      });
      toast.success('Equivalencia agregada.');
      resetEquivForm();
      loadEquivalencias(editingId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo agregar la equivalencia.');
    }
  }

  async function handleDeleteEquivalencia(id) {
    try {
      await api.delete(`/equivalencias/${id}`);
      toast.success('Equivalencia eliminada.');
      loadEquivalencias(editingId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo eliminar la equivalencia.');
    }
  }

  async function handleNewSupplier(e) {
    e.preventDefault();
    if (!newSupplier.nombre) { toast.error('El nombre del proveedor es requerido.'); return; }
    try {
      const res = await api.post('/suppliers', newSupplier);
      await loadSuppliers();
      setForm((f) => ({ ...f, proveedor_id: res.data.id }));
      setNewSupplier(emptySupplier());
      setShowSupplierForm(false);
      toast.success('Proveedor creado.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo crear el proveedor.');
    }
  }

  // Recorta la foto al cuadrado central (igual sea vertical, horizontal o ya
  // cuadrada) y la reduce a como mucho 640x640, antes de guardarla — así
  // queda bien cuadrada donde se muestre (no solo en el preview de 64x64 de
  // este formulario, que antes "cuadraba" la imagen solo con CSS).
  function handleFotoChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const lado = Math.min(img.width, img.height);
        const sx = (img.width - lado) / 2;
        const sy = (img.height - lado) / 2;
        const destino = Math.min(lado, 640);
        const canvas = document.createElement('canvas');
        canvas.width = destino;
        canvas.height = destino;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sx, sy, lado, lado, 0, 0, destino, destino);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
        if (dataUrl.length > 900 * 1024) {
          toast.error('La foto sigue siendo muy pesada después de recortarla. Prueba con otra imagen.');
          return;
        }
        setForm((f) => ({ ...f, foto_data_url: dataUrl }));
      };
      img.onerror = () => toast.error('No se pudo leer esa imagen.');
      img.src = reader.result;
    };
    reader.onerror = () => toast.error('No se pudo leer ese archivo.');
    reader.readAsDataURL(file);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    try {
      // Si no se muestra el stock (sin permiso de aprobar ingresos), el campo
      // "Stock inicial" del formulario quedó vacío por no tener el dato real
      // — se manda undefined (no '') para que el backend conserve el stock
      // actual tal cual, en vez de interpretarlo como "poner el stock en 0".
      const payload = mostrarStock ? form : { ...form, stock: undefined };
      if (editingId) {
        await api.put(`/products/${editingId}`, payload);
        toast.success('Producto actualizado correctamente.');
      } else {
        await api.post('/products', payload);
        toast.success('Producto creado correctamente.');
      }
      setShowForm(false);
      load();
    } catch (err) {
      setError(err.response?.data?.error || 'Error al guardar el producto.');
    }
  }

  async function aplicarStockMinimoMasivo() {
    const texto = window.prompt('Stock mínimo a asignar a TODOS los productos (reemplaza el valor actual de cada uno):', '2');
    if (texto === null) return;
    const valor = Number(texto);
    if (!Number.isFinite(valor) || valor < 0) {
      toast.error('Ingresa un número válido, mayor o igual a 0.');
      return;
    }
    if (!window.confirm(`¿Asignar stock mínimo ${valor} a todos los productos? Esto reemplaza el mínimo que tenga cada uno ahora.`)) return;
    try {
      const res = await api.post('/products/stock-minimo-bulk', { valor });
      toast.success(`Stock mínimo ${valor} asignado a ${res.data.actualizados} producto(s).`);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo asignar el stock mínimo.');
    }
  }

  function openCargaMasiva() {
    setCargaFileName('');
    setCargaRows([]);
    setCargaResult(null);
    setErrorCarga('');
    setCargaSumarStock(false);
    setShowCargaMasiva(true);
  }

  async function handleCargaFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setCargaFileName(file.name);
    setCargaResult(null);
    setErrorCarga('');
    try {
      const texto = await leerArchivoComoTextoCsv(file);
      const rows = parseCsvProductos(texto);
      setCargaRows(rows);
      if (rows.length === 0) setErrorCarga('No se encontraron filas válidas (columnas esperadas: código, nombre, categoría, marca, línea, proveedor, unidad, precio_unitario, stock, precio_compra, código_barras, método de trabajo).');
    } catch {
      setErrorCarga('No se pudo leer el archivo. Verifica que sea un CSV o Excel (.xlsx) válido.');
    }
  }

  async function handleCargaMasivaSubmit(e) {
    e.preventDefault();
    setErrorCarga('');
    if (cargaRows.length === 0) { setErrorCarga('Selecciona un archivo CSV con al menos una fila.'); return; }
    try {
      const res = await api.post('/products/carga-masiva', { rows: cargaRows, sumar_stock: cargaSumarStock });
      setCargaResult(res.data);
      if (res.data.aplicado) {
        if (res.data.creados.length > 0) toast.success(`${res.data.creados.length} producto(s) creados.`);
        if (res.data.actualizados.length > 0) toast.success(`${res.data.actualizados.length} producto(s) actualizados.`);
        load();
      } else {
        toast.error(`No se cargó nada: ${res.data.errores.length} fila(s) con errores. Corrige tu archivo y vuelve a subirlo.`);
      }
    } catch (err) {
      setErrorCarga(err.response?.data?.error || 'No se pudo procesar el archivo.');
    }
  }

  function descargarPlantillaCargaMasiva() {
    const header = CARGA_MASIVA_COLUMNAS;
    const ejemplo = ['P100', 'Producto de ejemplo', 'General', 'Optimum Nutrition', 'fit', 'Distribuidora XYZ', 'NIU', '19.90', '10', '12.00', '7501234567890', 'contado'];
    const csv = [header, ejemplo].map((r) => r.join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'plantilla_carga_masiva_productos.csv';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }

  function descargarPlantillaCargaMasivaExcel() {
    const ejemplo = ['P100', 'Producto de ejemplo', 'General', 'Optimum Nutrition', 'fit', 'Distribuidora XYZ', 'NIU', 19.90, 10, 12.00, '7501234567890', 'contado'];
    descargarComoExcel('plantilla_carga_masiva_productos.xlsx', CARGA_MASIVA_COLUMNAS, [ejemplo]);
  }

  async function handleDelete(id) {
    if (!window.confirm('¿Desactivar este producto?')) return;
    try {
      await api.delete(`/products/${id}`);
      toast.success('Producto desactivado.');
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo desactivar el producto.');
    }
  }

  const esServicio = form.unidad === 'ZZ';

  return (
    <div>
      <h1 className="page-title">{mostrarStock ? 'Inventario' : 'Solicitud'}</h1>

      <div className="ventas-actions">
        <button className="ventas-action-btn">Productos</button>
        {mostrarStock && accionesInventario.productos && (
          <button className="ventas-action-btn" onClick={() => navigate('/promociones')}>Promociones</button>
        )}
        {(accionesInventario.ajustes || accionesInventario.conteo || accionesInventario.importacion || accionesInventario.traslados) && (
          <button className="ventas-action-btn" onClick={() => navigate('/movimientos')}>Movimientos</button>
        )}
        {mostrarStock && accionesInventario.lotes && (
          <button className="ventas-action-btn" onClick={() => navigate('/lotes')}>Lotes y Series</button>
        )}
        {mostrarStock && accionesInventario.traslados && (
          <button className="ventas-action-btn" onClick={() => navigate('/traslados')}>Traslados</button>
        )}
      </div>

      <form className="filter-panel" onSubmit={handleSearch}>
        <div className="filter-field grow">
          <label>Buscar producto por nombre o código</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar producto por nombre o codigo.." />
        </div>
        {user?.puede_ver_tablero && (
          <div className="filter-field">
            <label>Sede</label>
            <select value={sedeFiltro} onChange={(e) => setSedeFiltro(e.target.value)}>
              <option value="">Mi sede</option>
              <option value="todas">Todas las sedes</option>
              {sucursales.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          </div>
        )}
        <div className="filter-field">
          <label>IGV</label>
          <select value={categoriaFiltro} onChange={(e) => setCategoriaFiltro(e.target.value)}>
            <option value="">Todos</option>
            {categorias.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="filter-field">
          <label>Línea</label>
          <select value={lineaFiltro} onChange={(e) => setLineaFiltro(e.target.value)}>
            <option value="">Todas</option>
            <option value="organic">Organic</option>
            <option value="fit">Fit</option>
          </select>
        </div>
        <div className="filter-field">
          <label>Proveedor</label>
          <select value={proveedorFiltro} onChange={(e) => setProveedorFiltro(e.target.value)}>
            <option value="">Todos</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
          </select>
        </div>
        <div className="filter-actions">
          <button type="submit" className="btn-secondary">Buscar</button>
          <ExportButton onExport={handleExportar} />
        </div>
      </form>

      {accionesInventario.productos && (
        <div className="page-header">
          <span />
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn-secondary" style={{ width: 'auto' }} onClick={aplicarStockMinimoMasivo}>Stock mínimo masivo</button>
            <button className="btn-secondary" style={{ width: 'auto' }} onClick={openCargaMasiva}>Carga masiva</button>
            <button className="btn-primary" style={{ width: 'auto' }} onClick={openNew}>+ Nuevo producto</button>
          </div>
        </div>
      )}

      <div className="panel">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Código</th>
                <th>Producto</th>
                <th>Categoría</th>
                <th>Línea</th>
                <th>Marca</th>
                <th>U.M.</th>
                <th>Afectación IGV</th>
                <th>Proveedor</th>
                <th>Método</th>
                <th>Canal</th>
                <th style={{ textAlign: 'right' }}>
                  {!mostrarStock
                    ? 'Stock'
                    : sedeFiltro === 'todas'
                      ? 'Stock (todas las sedes)'
                      : sedeFiltro
                        ? `Stock (${sucursales.find((s) => String(s.id) === String(sedeFiltro))?.nombre || 'sede'})`
                        : 'Stock'}
                </th>
                <th style={{ textAlign: 'right' }}>Precio</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {products.map((p) => {
                const stockMostrado = sedeFiltro === 'todas' ? p.stock_total : p.stock;
                const afectacionLabel = AFECTACIONES_IGV.find((o) => o.value === p.afectacion_igv)?.label || '—';
                return (
                  <tr key={p.id}>
                    <td>{p.codigo}</td>
                    <td>{p.nombre}</td>
                    <td>{p.categoria || '—'}</td>
                    <td>{p.linea === 'organic' ? 'Organic' : p.linea === 'fit' ? 'Fit' : '—'}</td>
                    <td>{p.marca || '—'}</td>
                    <td>{p.unidad}</td>
                    <td>{afectacionLabel}</td>
                    <td>{p.proveedor_nombre || '—'}</td>
                    <td>{p.metodo_trabajo === 'contado' ? 'Contado' : p.metodo_trabajo === 'credito' ? 'Crédito' : p.metodo_trabajo === 'consignacion' ? 'Consignación' : '—'}</td>
                    <td>{p.canal_origen || '—'}</td>
                    <td style={{ textAlign: 'right' }}>{mostrarStock ? (stockMostrado ?? '—') : '—'}</td>
                    <td style={{ textAlign: 'right' }}>S/ {Number(p.precio_unitario).toFixed(2)}</td>
                    <td className="row-actions">
                      {accionesInventario.productos ? (
                        <>
                          <button className="btn-link" onClick={() => openEdit(p)}>Editar</button>
                          <button className="btn-link danger" onClick={() => handleDelete(p.id)}>Desactivar</button>
                        </>
                      ) : (
                        <span className="icon-link muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {products.length === 0 && (
                <tr><td colSpan={14} className="empty-row">No hay productos registrados.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showForm && (
        <div className="modal-overlay" onClick={() => setShowForm(false)}>
          <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-row">
              <h2>Producto</h2>
              <button type="button" className="btn-link" onClick={() => setShowMore((v) => !v)}>
                {showMore ? 'Mostrar menos' : 'Mostrar Más'}
              </button>
            </div>
            <form onSubmit={handleSubmit}>
              <div className="form-row">
                <div>
                  <label>{esRestaurante ? 'Foto del plato' : 'Foto del producto'}</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div className="producto-foto-preview">
                      {form.foto_data_url ? (
                        <img src={form.foto_data_url} alt={form.nombre || 'Producto'} />
                      ) : (
                        <span className="producto-foto-preview-vacia">{esRestaurante ? '🍽️' : '📦'}</span>
                      )}
                    </div>
                    <div>
                      <label className="btn-secondary" style={{ width: 'auto', display: 'inline-block', cursor: 'pointer' }}>
                        {form.foto_data_url ? 'Cambiar foto' : 'Subir foto'}
                        <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleFotoChange} style={{ display: 'none' }} />
                      </label>
                      {form.foto_data_url && (
                        <button type="button" className="btn-link danger" style={{ marginLeft: 10 }} onClick={() => setForm({ ...form, foto_data_url: '' })}>
                          Quitar
                        </button>
                      )}
                      <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--ink-muted)' }}>
                        Se recorta al centro en cuadrado automáticamente.
                      </p>
                    </div>
                  </div>
                </div>
              </div>
              <div className="form-row">
                <div>
                  <label>Código producto</label>
                  <input required value={form.codigo} onChange={(e) => setForm({ ...form, codigo: e.target.value })} />
                </div>
                <div>
                  <label>Categoria</label>
                  <input value={form.categoria} onChange={(e) => setForm({ ...form, categoria: e.target.value })} list="categorias-list" />
                  <datalist id="categorias-list">
                    {categorias.map((c) => <option key={c} value={c} />)}
                  </datalist>
                </div>
                <div>
                  <label>Línea</label>
                  <select value={form.linea} onChange={(e) => setForm({ ...form, linea: e.target.value })}>
                    <option value="">— Sin línea —</option>
                    <option value="organic">Organic</option>
                    <option value="fit">Fit</option>
                  </select>
                </div>
              </div>

              <div className="form-row">
                <div>
                  <label>Unidad medida</label>
                  <select value={form.unidad} onChange={(e) => setForm({ ...form, unidad: e.target.value })}>
                    {UNIDADES.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
                  </select>
                </div>
                <div>
                  <label>Afectación IGV</label>
                  <select value={form.afectacion_igv} onChange={(e) => setForm({ ...form, afectacion_igv: e.target.value })}>
                    {AFECTACIONES_IGV.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              <div className="form-row">
                <div>
                  <label>Tipo</label>
                  <input value={form.tipo_clasificacion} onChange={(e) => setForm({ ...form, tipo_clasificacion: e.target.value })} />
                </div>
                <div>
                  <label>Control</label>
                  <select value={form.control} onChange={(e) => setForm({ ...form, control: e.target.value })}>
                    {CONTROLES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              <div className="form-row">
                <div>
                  <label>Subtipo</label>
                  <input value={form.subtipo_clasificacion} onChange={(e) => setForm({ ...form, subtipo_clasificacion: e.target.value })} />
                </div>
                <div>
                  <label>Tipo inventario</label>
                  <select value={form.tipo_inventario} onChange={(e) => setForm({ ...form, tipo_inventario: e.target.value })}>
                    {form.tipo_inventario && !tiposInventario.some((t) => t.nombre === form.tipo_inventario) && (
                      <option value={form.tipo_inventario}>{form.tipo_inventario}</option>
                    )}
                    {tiposInventario.map((t) => <option key={t.id} value={t.nombre}>{t.nombre}</option>)}
                  </select>
                </div>
              </div>

              <div className="form-row">
                <div>
                  <label>Peso</label>
                  <input type="number" step="0.01" value={form.peso} onChange={(e) => setForm({ ...form, peso: e.target.value })} />
                </div>
                <div>
                  <label>Favorito</label>
                  <select value={form.favorito ? '1' : '0'} onChange={(e) => setForm({ ...form, favorito: e.target.value === '1' })}>
                    <option value="0">No</option>
                    <option value="1">Sí</option>
                  </select>
                </div>
              </div>

              <div className="form-row">
                {esServicio || !mostrarStock ? <div /> : (
                  <div>
                    <label>Stock inicial</label>
                    <input type="number" step="1" value={form.stock} onChange={(e) => setForm({ ...form, stock: e.target.value })} />
                  </div>
                )}
                <div>
                  <label>Precio Compra S/</label>
                  <input type="number" step="0.01" value={form.precio_compra} onChange={(e) => setForm({ ...form, precio_compra: e.target.value })} />
                </div>
              </div>

              <div className="form-row">
                <div>
                  <label>Precio venta S/</label>
                  <input required type="number" step="0.01" value={form.precio_unitario} onChange={(e) => setForm({ ...form, precio_unitario: e.target.value })} />
                </div>
              </div>

              <label>Proveedor</label>
              <select value={form.proveedor_id} onChange={(e) => setForm({ ...form, proveedor_id: e.target.value })}>
                <option value="">Sin proveedor</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.nombre}{s.ruc ? ` (${s.ruc})` : ''}</option>
                ))}
              </select>
              <button type="button" className="btn-link" style={{ marginTop: 4 }} onClick={() => setShowSupplierForm(true)}>
                + Nuevo proveedor
              </button>

              <label>Método de trabajo</label>
              <select value={form.metodo_trabajo} onChange={(e) => setForm({ ...form, metodo_trabajo: e.target.value })}>
                {METODOS_TRABAJO.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>

              <label>Marca</label>
              <input
                value={form.marca}
                onChange={(e) => setForm({ ...form, marca: e.target.value })}
                placeholder="Ej. Optimum Nutrition (distinta del proveedor)"
              />

              <label>Producto</label>
              <input required value={form.nombre} onChange={(e) => setForm({ ...form, nombre: e.target.value })} />

              <label>Palabra clave</label>
              <input
                value={form.palabras_clave}
                onChange={(e) => setForm({ ...form, palabras_clave: e.target.value })}
                placeholder="Agrega tags o palabras con las que deseas buscar el producto"
              />

              {showMore && (
                <>
                  <label>Descripción</label>
                  <textarea rows={2} value={form.descripcion} onChange={(e) => setForm({ ...form, descripcion: e.target.value })} />
                </>
              )}

              {error && <div className="form-error">{error}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">Guardar</button>
              </div>
            </form>

            {editingId && !esServicio && (
              <div className="equiv-section">
                <h3>Equivalencias</h3>
                {equivalencias.length > 0 && (
                  <table className="items-table" style={{ marginBottom: 10 }}>
                    <thead>
                      <tr><th>Nombre</th><th>Factor</th><th>Precio</th><th>Mínimo</th><th>Máximo</th><th>Stock (equiv.)</th><th></th></tr>
                    </thead>
                    <tbody>
                      {equivalencias.map((eq) => (
                        <tr key={eq.id}>
                          <td>{eq.nombre}</td>
                          <td>x{eq.factor}</td>
                          <td>{eq.precio != null ? `S/ ${Number(eq.precio).toFixed(2)}` : '—'}</td>
                          <td>{eq.stock_minimo ?? '—'}</td>
                          <td>{eq.stock_maximo ?? '—'}</td>
                          <td>{Math.floor((form.stock || 0) / eq.factor)}</td>
                          <td><button type="button" className="btn-link danger" onClick={() => handleDeleteEquivalencia(eq.id)}>x</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <div className="form-row">
                  <div>
                    <label>Nombre (ej: Caja x12)</label>
                    <input value={equivNombre} onChange={(e) => setEquivNombre(e.target.value)} />
                  </div>
                  <div>
                    <label>Factor (unidades base por equivalencia)</label>
                    <input type="number" step="0.01" min="0.01" value={equivFactor} onChange={(e) => setEquivFactor(e.target.value)} />
                  </div>
                </div>
                <div className="form-row">
                  <div>
                    <label>Precio de venta (opcional)</label>
                    <input type="number" step="0.01" value={equivPrecio} onChange={(e) => setEquivPrecio(e.target.value)} />
                  </div>
                  <div>
                    <label>Mínimo</label>
                    <input type="number" step="1" value={equivMinimo} onChange={(e) => setEquivMinimo(e.target.value)} />
                  </div>
                  <div>
                    <label>Máximo</label>
                    <input type="number" step="1" value={equivMaximo} onChange={(e) => setEquivMaximo(e.target.value)} />
                  </div>
                </div>
                <button type="button" className="btn-secondary" onClick={handleAddEquivalencia}>+ Agregar Equivalencia</button>
              </div>
            )}
          </div>
        </div>
      )}

      {showSupplierForm && (
        <div className="modal-overlay" onClick={() => setShowSupplierForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Nuevo proveedor</h2>
            <form onSubmit={handleNewSupplier}>
              <label>Nombre / Razón social</label>
              <input required value={newSupplier.nombre} onChange={(e) => setNewSupplier((s) => ({ ...s, nombre: e.target.value }))} />
              <label>RUC</label>
              <input value={newSupplier.ruc} onChange={(e) => setNewSupplier((s) => ({ ...s, ruc: e.target.value }))} />
              <label>Dirección</label>
              <input value={newSupplier.direccion} onChange={(e) => setNewSupplier((s) => ({ ...s, direccion: e.target.value }))} />
              <label>Teléfono</label>
              <input value={newSupplier.telefono} onChange={(e) => setNewSupplier((s) => ({ ...s, telefono: e.target.value }))} />
              <label>Email</label>
              <input value={newSupplier.email} onChange={(e) => setNewSupplier((s) => ({ ...s, email: e.target.value }))} />
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowSupplierForm(false)}>Cancelar</button>
                <button type="submit" className="btn-primary">Crear proveedor</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showCargaMasiva && (
        <div className="modal-overlay" onClick={() => setShowCargaMasiva(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Carga masiva de productos</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -6 }}>
              Sube un CSV o Excel (.xlsx) con columnas: código, nombre, categoría, marca, línea, proveedor, unidad, precio_unitario, stock, precio_compra, código_barras, método de trabajo
              ("contado", "credito" o "consignacion" — opcional).
              "línea" es opcional ("organic" o "fit"; vacío = sin línea). "proveedor" es opcional (nombre del proveedor; si no existe registrado se crea solo). Si el código ya existe, actualiza ese producto; si no, lo crea. El stock que subas es el de esta sede.
            </p>
            <div style={{ display: 'flex', gap: 12, marginBottom: 10 }}>
              <button type="button" className="btn-link" onClick={descargarPlantillaCargaMasiva}>
                Descargar plantilla (CSV)
              </button>
              <button type="button" className="btn-link" onClick={descargarPlantillaCargaMasivaExcel}>
                Descargar plantilla (Excel)
              </button>
            </div>
            <form onSubmit={handleCargaMasivaSubmit}>
              <label>Archivo CSV o Excel</label>
              <input required type="file" accept=".csv,text/csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" onChange={handleCargaFileChange} />
              {cargaFileName && (
                <p className="caja-row-auto">{cargaFileName} — {cargaRows.length} fila(s) detectadas.</p>
              )}
              <label className="caja-row-auto" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                <input type="checkbox" checked={cargaSumarStock} onChange={(e) => setCargaSumarStock(e.target.checked)} />
                Sumar el stock de la fila al que ya existe (en vez de reemplazarlo) — para productos que ya tienen stock.
              </label>
              {cargaResult && (
                <div style={{ marginTop: 10 }}>
                  {cargaResult.aplicado ? (
                    <p>
                      <strong>{cargaResult.creados.length}</strong> creados, <strong>{cargaResult.actualizados.length}</strong> actualizados.
                    </p>
                  ) : (
                    <p style={{ color: 'var(--critical, #dc2626)', fontWeight: 600 }}>
                      ❌ No se cargó nada — el archivo tiene {cargaResult.errores.length} fila(s) con errores. Corrige
                      tu archivo (abajo tienes el detalle de cada una) y vuelve a subirlo; mientras tenga algún
                      error, ningún producto se guarda, ni siquiera los que estaban bien.
                    </p>
                  )}
                  {cargaResult.errores.length > 0 && (
                    <ul style={{ fontSize: 12, color: 'var(--critical)', maxHeight: 120, overflowY: 'auto' }}>
                      {cargaResult.errores.map((e, i) => <li key={i}>{e.codigo}: {e.error}</li>)}
                    </ul>
                  )}
                </div>
              )}
              {errorCarga && <div className="form-error">{errorCarga}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowCargaMasiva(false)}>Cerrar</button>
                <button type="submit" className="btn-primary">Cargar</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
