import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, CheckCircle2, Clock, XCircle, AlertTriangle, Minus } from 'lucide-react';
import api from '../api';
import { hoyPeru } from '../utils/fechas';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import ExportButton from '../components/ExportButton';
import { exportarTabla } from '../utils/excelImport';
import { labelStaff } from '../utils/staffLabel';

const TIPO_LABEL = { factura: 'Factura', boleta: 'Boleta', nota_credito: 'Nota de crédito' };

function tipoLabel(inv) {
  if (inv._source === 'nota_venta') return 'Nota de Venta Interna';
  return TIPO_LABEL[inv.tipo_comprobante] || inv.tipo_comprobante;
}

function envioBadgeLabel(inv) {
  if (inv.estado === 'anulado') return 'Anulado';
  if (inv.modo_emision !== 'real') return 'Simulado';
  if (inv.sunat_estado === 'aceptado') return 'Aceptado SUNAT';
  if (inv.sunat_estado === 'rechazado') return 'Rechazado SUNAT';
  if (inv.sunat_estado === 'error') return 'Error de envío';
  return 'Enviado a SUNAT';
}

// Detecta el mensaje que nosotros mismos dejamos (ver
// utils/facturacionElectronica.js:pareceErrorDeInfraestructura) cuando lo
// que llegó de SUNAT no fue un rechazo real sino una caída de su servidor
// (502, timeout, etc.) — para distinguir ese caso del "pendiente" normal
// (boleta recién emitida, SUNAT confirma al día siguiente) y mostrar un
// botón de "Reintentar" más visible en vez del simple ícono de reloj.
function esCaidaMomentaneaSunat(mensaje) {
  return /falla moment.nea|ca.da de su propio servidor/i.test(mensaje || '');
}

// Columna "SUNAT": un símbolo en vez de texto, como en Nubefact/RapiFac — el
// detalle (motivo de rechazo, etc.) sigue disponible al pasar el mouse. El
// reloj (pendiente) es además un botón: sunat_estado solo se graba una vez,
// al emitir, así que si SUNAT no había respondido en ese momento queda
// "pendiente" para siempre a menos que alguien vuelva a preguntar.
function SunatEstadoIcon({ inv, onSincronizar, sincronizando }) {
  if (inv._source === 'nota_venta') {
    return <span className="icon-link muted" title="No aplica — documento sin IGV, no fiscal"><Minus size={16} /></span>;
  }
  if (inv.modo_emision !== 'real') {
    return <span className="icon-link muted" title="Sin conexión real a SUNAT"><Minus size={16} /></span>;
  }
  // Anulado: nunca es un botón, sin importar en qué sunat_estado se haya
  // quedado — reenviar o volver a consultar un comprobante ya anulado no
  // tiene sentido (y el backend lo rechaza, ver /:id/sincronizar-sunat).
  if (inv.estado === 'anulado') {
    const colorAnulado = inv.sunat_estado === 'aceptado' ? 'var(--good)' : 'var(--critical)';
    const Icono = inv.sunat_estado === 'aceptado' ? CheckCircle2 : XCircle;
    return <span className="icon-link" style={{ color: colorAnulado }} title={`${inv.sunat_mensaje || 'Comprobante anulado'} (comprobante anulado)`}><Icono size={18} /></span>;
  }
  if (inv.sunat_estado === 'aceptado') {
    return <span className="icon-link" style={{ color: 'var(--good)' }} title={inv.sunat_mensaje || 'Aceptado por SUNAT'}><CheckCircle2 size={18} /></span>;
  }
  if (inv.sunat_estado === 'rechazado') {
    // Es un botón, no solo un ícono, por el mismo motivo que 'error' y
    // 'pendiente' más abajo: un rechazo que en realidad fue una caída
    // momentánea de SUNAT (ver utils/facturacionElectronica.js) se queda
    // así para siempre si nadie vuelve a consultar — este botón fuerza esa
    // consulta sin esperar al job automático.
    return (
      <button
        type="button"
        className="icon-link"
        style={{ color: 'var(--critical)', background: 'none', border: 'none', padding: 0, cursor: sincronizando ? 'wait' : 'pointer' }}
        onClick={onSincronizar}
        disabled={sincronizando}
        title={`${inv.sunat_mensaje || 'Rechazado por SUNAT'} — clic para volver a consultar con SUNAT (por si en realidad fue una caída momentánea, no un rechazo real).`}
      >
        <XCircle size={18} />
      </button>
    );
  }
  if (inv.sunat_estado === 'error') {
    return (
      <button
        type="button"
        className="icon-link"
        style={{ color: 'var(--critical)', background: 'none', border: 'none', padding: 0, cursor: sincronizando ? 'wait' : 'pointer' }}
        onClick={onSincronizar}
        disabled={sincronizando}
        title={`${inv.sunat_mensaje || 'Error de envío'} — clic para reintentar el envío a SUNAT (no genera un número nuevo, reenvía con el mismo).`}
      >
        <AlertTriangle size={18} />
      </button>
    );
  }
  if (esCaidaMomentaneaSunat(inv.sunat_mensaje)) {
    return (
      <button
        type="button"
        style={{
          color: '#b45309', background: 'rgba(217, 119, 6, 0.1)', border: '1px solid #d97706',
          borderRadius: 6, padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: 4,
          fontSize: 12, fontWeight: 700, cursor: sincronizando ? 'wait' : 'pointer', whiteSpace: 'nowrap',
        }}
        onClick={onSincronizar}
        disabled={sincronizando}
        title={`${inv.sunat_mensaje} — clic para volver a consultar con SUNAT.`}
      >
        <AlertTriangle size={14} /> {sincronizando ? 'Consultando…' : 'Reintentar'}
      </button>
    );
  }
  return (
    <button
      type="button"
      className="icon-link"
      style={{ color: 'var(--brand-blue-dark)', background: 'none', border: 'none', padding: 0, cursor: sincronizando ? 'wait' : 'pointer' }}
      onClick={onSincronizar}
      disabled={sincronizando}
      title={`${inv.sunat_mensaje || 'Enviado a SUNAT — la confirmación final puede tardar hasta el día siguiente (normal, comprobante ya válido)'} — clic para volver a consultar con SUNAT.`}
    >
      <Clock size={18} />
    </button>
  );
}

// Columna "Enviado": el detalle fino (aceptado/pendiente/rechazado/error) ya
// vive en la columna SUNAT de al lado — acá solo interesa si el comprobante
// se registró/envió o si está anulado, como un check simple estilo Nubefact.
function EnviadoIcon({ inv }) {
  if (inv._source === 'nota_venta') {
    return <span className="icon-link muted" title="Documento sin efectos tributarios, no se envía a SUNAT"><Minus size={16} /></span>;
  }
  if (inv.estado === 'anulado') {
    return <span className="icon-link" style={{ color: 'var(--critical)' }} title="Comprobante anulado"><XCircle size={18} /></span>;
  }
  return <span className="icon-link" style={{ color: 'var(--good)' }} title={envioBadgeLabel(inv)}><Check size={18} /></span>;
}

function todayStr() {
  return hoyPeru();
}

export default function Invoices() {
  const toast = useToast();
  const navigate = useNavigate();
  const { user } = useAuth();
  const puedeReatribuir = !!user?.puede_reatribuir_venta;
  const puedeEditarFormaPago = !!user?.puede_editar_forma_pago;
  const [invoices, setInvoices] = useState([]);
  const [metodosPago, setMetodosPago] = useState([]);
  const [entrenadores, setEntrenadores] = useState([]);

  // filtros de busqueda (panel tipo RapiFac)
  const [q, setQ] = useState('');
  const [desde, setDesde] = useState(todayStr().slice(0, 8) + '01');
  const [hasta, setHasta] = useState(todayStr());
  const [documento, setDocumento] = useState('');
  const [formaPago, setFormaPago] = useState('');
  // 'referido' = el entrenador/vendedor fue elegido al registrar la venta
  // (la refirió de verdad). 'regalo' = se reasignó después desde esta misma
  // tabla (Gerencia se la "regaló" a alguien que no la refirió). Filtro en
  // el propio cliente -- no hace falta ir y volver al backend, ya se tiene
  // todo el rango de fechas cargado (ver "invoices" más abajo).
  const [filtroAtribucion, setFiltroAtribucion] = useState('');

  // Las Notas de Venta (sin IGV) viven en una tabla/endpoint aparte de las
  // facturas/boletas/notas de crédito — se traen en paralelo y se mezclan
  // en una sola lista para que "Documentos Emitidos" muestre todo junto.
  // Si el filtro Documento pide específicamente uno de los dos grupos, se
  // omite la llamada al otro endpoint (evita traer datos que se van a
  // descartar igual).
  function load() {
    const commonParams = {};
    if (desde) commonParams.from = desde;
    if (hasta) commonParams.to = hasta;
    if (q) commonParams.q = q;

    const wantInvoices = documento !== 'nota_venta';
    const wantNotasVenta = !documento || documento === 'nota_venta';

    const invoiceParams = { ...commonParams };
    if (documento) invoiceParams.tipo = documento;
    if (formaPago) invoiceParams.forma_pago = formaPago;

    const nvParams = { ...commonParams };
    if (formaPago) nvParams.forma_pago = formaPago;

    Promise.all([
      wantInvoices ? api.get('/invoices', { params: invoiceParams }) : Promise.resolve({ data: [] }),
      wantNotasVenta ? api.get('/notas-venta', { params: nvParams }) : Promise.resolve({ data: [] }),
    ]).then(([invRes, nvRes]) => {
      const invRows = invRes.data.map((r) => ({ ...r, _source: 'invoice' }));
      const nvRows = nvRes.data.map((r) => ({ ...r, _source: 'nota_venta', tipo_comprobante: 'nota_venta' }));
      const merged = [...invRows, ...nvRows].sort((a, b) => {
        if (a.fecha_emision !== b.fecha_emision) return a.fecha_emision < b.fecha_emision ? 1 : -1;
        return b.id - a.id;
      });
      setInvoices(merged);
    });
  }

  useEffect(() => {
    load();
    api.get('/metodos-pago', { params: { todos: 1 } }).then((res) => setMetodosPago(res.data));
    if (puedeReatribuir) {
      api.get('/invoices/entrenadores').then((res) => setEntrenadores(res.data)).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function formaPagoLabel(codigo) {
    if (!codigo) return 'Efectivo';
    if (codigo === 'abonado') return '🧾 Abonado (crédito)';
    const metodo = metodosPago.find((m) => m.codigo === codigo);
    return metodo ? `${metodo.icono} ${metodo.nombre}` : codigo;
  }

  function handleBuscar(e) {
    e.preventDefault();
    load();
  }

  async function handleExportar(formato) {
    const header = ['Fecha', 'Serie', 'Nro', 'Comprobante', 'Nro Doc', 'Nombre o Razon Social', 'Observaciones', 'Atribuido a', 'Atribucion', 'Asesor de tienda que vendio', 'Importe', 'Total', 'Estado'];
    const rows = invoicesFiltrados.map((inv) => [
      inv.fecha_emision,
      inv.serie,
      String(inv.numero).padStart(6, '0'),
      tipoLabel(inv),
      inv.cliente_documento,
      inv.cliente_nombre,
      inv.observaciones || '',
      inv.atribuido_nombre || inv.vendedor_nombre || '',
      inv.atribucion_tipo === 'regalo' ? 'Asignada por tienda' : inv.atribucion_tipo === 'referido' ? 'Referido real' : '',
      inv.atribucion_tipo === 'regalo' ? (inv.vendedor_nombre || '') : '',
      inv.subtotal,
      inv.total,
      inv.estado,
    ]);
    await exportarTabla(`ventas_${desde}_a_${hasta}`, header, rows, formato);
    toast.success(`Archivo ${formato === 'excel' ? 'Excel' : 'CSV'} exportado.`);
  }

  const [sincronizandoId, setSincronizandoId] = useState(null);

  // Botón manual sobre el reloj "pendiente": sunat_estado solo se guarda al
  // emitir, así que una boleta que quedó pendiente porque SUNAT todavía no
  // había respondido (normal, se confirma al día siguiente) se queda así
  // para siempre si nadie vuelve a preguntar (ver
  // backend/routes/invoices.js:sincronizar-sunat).
  async function handleSincronizarSunat(inv) {
    setSincronizandoId(inv.id);
    try {
      const res = await api.post(`/invoices/${inv.id}/sincronizar-sunat`);
      setInvoices((rows) => rows.map((r) => (
        r._source === 'invoice' && r.id === inv.id ? { ...r, ...res.data } : r
      )));
      if (res.data.sunat_estado === 'aceptado') {
        toast.success('SUNAT ya aceptó este comprobante.');
      } else if (res.data.sunat_estado === 'pendiente') {
        toast.info('Sigue pendiente — SUNAT aún no responde.');
      } else if (res.data.sunat_estado === 'error') {
        toast.error('Sigue sin poder enviarse — probablemente Nubefact/SUNAT sigue caído. Se reintentará solo más tarde.');
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo consultar el estado con SUNAT.');
    } finally {
      setSincronizandoId(null);
    }
  }

  async function handleReatribuir(inv, atribuidoAId) {
    try {
      const base = inv._source === 'nota_venta' ? '/notas-venta' : '/invoices';
      const res = await api.put(`${base}/${inv.id}/atribuido-a`, { atribuido_a_id: atribuidoAId || null });
      setInvoices((rows) => rows.map((r) => (
        r._source === inv._source && r.id === inv.id
          ? { ...r, atribuido_a: res.data.atribuido_a, atribuido_nombre: res.data.atribuido_nombre, atribucion_tipo: res.data.atribucion_tipo }
          : r
      )));
      toast.success('Venta reatribuida.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo reatribuir la venta.');
    }
  }

  async function handleEditarFormaPago(inv, nuevaFormaPago) {
    if (nuevaFormaPago === inv.forma_pago) return;
    try {
      const base = inv._source === 'nota_venta' ? '/notas-venta' : '/invoices';
      const res = await api.put(`${base}/${inv.id}/forma-pago`, { forma_pago: nuevaFormaPago });
      setInvoices((rows) => rows.map((r) => (
        r._source === inv._source && r.id === inv.id ? { ...r, forma_pago: res.data.forma_pago } : r
      )));
      toast.success('Forma de pago corregida.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo corregir la forma de pago.');
    }
  }

  async function handleAnular(inv) {
    const motivo = (window.prompt('¿Por qué vas a anular este comprobante? Esta acción no se puede revertir.') || '').trim();
    if (!motivo) return;
    try {
      const base = inv._source === 'nota_venta' ? '/notas-venta' : '/invoices';
      await api.post(`${base}/${inv.id}/anular`, { motivo });
      toast.success('Comprobante anulado.');
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo anular el comprobante.');
    }
  }

  // El endpoint del PDF exige el token de sesión (Authorization: Bearer) y a
  // veces la sede activa (X-Sucursal-Id) — un <a href> normal no puede
  // mandar esos headers, así que se pide con el cliente `api` (que sí los
  // agrega) y se abre el PDF resultante como blob. La pestaña se abre ANTES
  // del await, en el mismo gesto del click, para que el navegador no la
  // bloquee como popup.
  async function abrirPdf(inv) {
    const ventana = window.open('', '_blank');
    const base = inv._source === 'nota_venta' ? '/notas-venta' : '/invoices';
    try {
      const res = await api.get(`${base}/${inv.id}/pdf`, { responseType: 'blob' });
      const blobUrl = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      if (ventana) ventana.location.href = blobUrl;
    } catch (err) {
      if (ventana) ventana.close();
      toast.error(err.response?.data?.error || 'No se pudo abrir el PDF.');
    }
  }

  const invoicesFiltrados = filtroAtribucion
    ? invoices.filter((i) => i.atribucion_tipo === filtroAtribucion)
    : invoices;
  const vigentes = invoicesFiltrados.filter((i) => i.estado === 'emitido');
  const sumaSoles = vigentes.filter((i) => i.moneda !== 'USD').reduce((s, i) => s + i.total, 0);
  const sumaDolares = vigentes.filter((i) => i.moneda === 'USD').reduce((s, i) => s + i.total, 0);

  return (
    <div>
      <h1 className="page-title">Ventas</h1>

      <div className="ventas-actions">
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/nuevo/factura')}>Factura</button>
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/nuevo/boleta')}>Boleta</button>
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/nota-credito/nueva')}>Nota de Crédito</button>
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/guia-remitente/nueva')}>Guía Remitente</button>
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/nuevo/cotizacion')}>Cotización</button>
        <button className="ventas-action-btn" onClick={() => navigate('/ventas/nota-venta/nueva')}>Nota de Venta Interna</button>
      </div>

      <form className="filter-panel" onSubmit={handleBuscar}>
        <div className="filter-field grow">
          <label>Buscar por nombre o número doc.</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nro. doc/nombre.." />
        </div>
        <div className="filter-field">
          <label>Desde</label>
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} />
        </div>
        <div className="filter-field">
          <label>Hasta</label>
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} />
        </div>
        <div className="filter-field">
          <label>Documento</label>
          <select value={documento} onChange={(e) => setDocumento(e.target.value)}>
            <option value="">Comprobantes</option>
            <option value="factura">Factura</option>
            <option value="boleta">Boleta</option>
            <option value="nota_venta">Nota de Venta Interna</option>
            <option value="nota_credito">Nota de crédito</option>
          </select>
        </div>
        <div className="filter-field">
          <label>Forma de pago</label>
          <select value={formaPago} onChange={(e) => setFormaPago(e.target.value)}>
            <option value="">Todas</option>
            <option value="abonado">🧾 Abonado (crédito)</option>
            <option value="mixto">🔀 Pago mixto</option>
            {metodosPago.map((m) => <option key={m.codigo} value={m.codigo}>{m.icono} {m.nombre}</option>)}
          </select>
        </div>
        <div className="filter-field">
          <label>Atribución</label>
          <select value={filtroAtribucion} onChange={(e) => setFiltroAtribucion(e.target.value)}>
            <option value="">Todas</option>
            <option value="referido">🤝 Referido real</option>
            <option value="regalo">🎁 Asignada por tienda</option>
          </select>
        </div>
        <div className="filter-actions">
          <button type="submit" className="btn-secondary">Buscar</button>
          <ExportButton onExport={handleExportar} />
        </div>
      </form>

      <div className="panel">
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Serie</th>
                <th>Nro</th>
                <th>Comprobante</th>
                <th>Nro Doc</th>
                <th>Nombre o Razón Social</th>
                <th>Observaciones</th>
                <th>Atribuido a</th>
                <th style={{ textAlign: 'right' }}>Importe</th>
                <th style={{ textAlign: 'right' }}>Total</th>
                <th>Forma de pago</th>
                <th>Enviado</th>
                <th>Print</th>
                <th>PDF</th>
                <th>XML</th>
                <th>CDR</th>
                <th>SUNAT</th>
                <th>Baja</th>
              </tr>
            </thead>
            <tbody>
              {invoicesFiltrados.map((inv) => (
                <tr key={`${inv._source}-${inv.id}`}>
                  <td>{inv.fecha_emision}</td>
                  <td>{inv.serie}</td>
                  <td>{String(inv.numero).padStart(6, '0')}</td>
                  <td>{tipoLabel(inv)}</td>
                  <td>{inv.cliente_documento}</td>
                  <td>{inv.cliente_nombre}</td>
                  <td style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={inv.observaciones || ''}>
                    {inv.observaciones || '—'}
                  </td>
                  <td>
                    {puedeReatribuir && entrenadores.length > 0 && inv.estado !== 'anulado' ? (
                      <select
                        value={inv.atribuido_a || ''}
                        onChange={(e) => handleReatribuir(inv, e.target.value)}
                        title="Cambiar a nombre de quién cuenta esta venta"
                      >
                        <option value="">{inv.vendedor_nombre || 'Vendedor'}</option>
                        {entrenadores.map((e) => (
                          <option key={e.id} value={e.id}>{e.full_name} ({labelStaff(e)})</option>
                        ))}
                      </select>
                    ) : (
                      inv.atribuido_nombre || inv.vendedor_nombre || '—'
                    )}
                    {inv.atribucion_tipo === 'regalo' && (
                      <span title="Asignada por tienda: reasignada después de emitida, no la refirió el entrenador" style={{ marginLeft: 6, fontSize: 13 }}>🎁</span>
                    )}
                    {inv.atribucion_tipo === 'referido' && (
                      <span title="Referido real: se eligió al registrar la venta" style={{ marginLeft: 6, fontSize: 13 }}>🤝</span>
                    )}
                    {inv.atribucion_tipo === 'regalo' && inv.vendedor_nombre && (
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Vendió: {inv.vendedor_nombre}</div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>S/ {Number(inv.subtotal).toFixed(2)}</td>
                  <td style={{ textAlign: 'right' }}>S/ {Number(inv.total).toFixed(2)}</td>
                  <td>
                    {puedeEditarFormaPago && inv.estado !== 'anulado' && inv.forma_pago !== 'abonado' && inv.forma_pago !== 'mixto' ? (
                      <select
                        value={inv.forma_pago || ''}
                        onChange={(e) => handleEditarFormaPago(inv, e.target.value)}
                        title="Corregir la forma de pago (ej. se marcó POS en vez de Yape)"
                      >
                        {!inv.forma_pago && <option value="">Efectivo</option>}
                        {metodosPago.map((m) => <option key={m.codigo} value={m.codigo}>{m.icono} {m.nombre}</option>)}
                      </select>
                    ) : (
                      formaPagoLabel(inv.forma_pago)
                    )}
                  </td>
                  <td>
                    <EnviadoIcon inv={inv} />
                  </td>
                  <td>
                    <button type="button" className="icon-link" onClick={() => abrirPdf(inv)} title="Imprimir" style={{ background: 'none', border: 'none', padding: 0, font: 'inherit' }}>🖨️</button>
                  </td>
                  <td>
                    <button type="button" className="icon-link" onClick={() => abrirPdf(inv)} title="Ver PDF" style={{ background: 'none', border: 'none', padding: 0, font: 'inherit' }}>📄</button>
                  </td>
                  <td>
                    {inv._source === 'nota_venta' ? (
                      <span className="icon-link muted" title="No aplica — documento sin IGV, no fiscal">—</span>
                    ) : inv.sunat_xml_url ? (
                      <a className="icon-link" href={inv.sunat_xml_url} target="_blank" rel="noreferrer">XML</a>
                    ) : (
                      <span className="icon-link muted" title="No disponible en modo simulado">XML</span>
                    )}
                  </td>
                  <td>
                    {inv._source === 'nota_venta' ? (
                      <span className="icon-link muted" title="No aplica — documento sin IGV, no fiscal">—</span>
                    ) : inv.sunat_cdr_url ? (
                      <a className="icon-link" href={inv.sunat_cdr_url} target="_blank" rel="noreferrer">CDR</a>
                    ) : (
                      <span className="icon-link muted" title="No disponible en modo simulado">CDR</span>
                    )}
                  </td>
                  <td>
                    <SunatEstadoIcon
                      inv={inv}
                      sincronizando={sincronizandoId === inv.id}
                      onSincronizar={() => handleSincronizarSunat(inv)}
                    />
                  </td>
                  <td>
                    {inv.estado === 'emitido' ? (
                      <button className="btn-link danger" onClick={() => handleAnular(inv)}>Anular</button>
                    ) : (
                      <span className="icon-link muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
              {invoices.length === 0 && (
                <tr><td colSpan={16} className="empty-row">No hay comprobantes en el rango seleccionado.</td></tr>
              )}
            </tbody>
            <tfoot>
              <tr className="totals-footer">
                <td colSpan={8}>Cantidad: {vigentes.length}</td>
                <td colSpan={2}>
                  Suma S/ <input readOnly value={sumaSoles.toFixed(2)} />
                </td>
                <td colSpan={3}>
                  Suma $ <input readOnly value={sumaDolares.toFixed(2)} />
                </td>
                <td colSpan={3}>
                  Gran Total <input readOnly value={(sumaSoles + sumaDolares).toFixed(2)} />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}
