import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import api from '../api';
import { hoyPeru } from '../utils/fechas';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import ExportButton from '../components/ExportButton';
import { exportarTabla } from '../utils/excelImport';

const ESTADO_LABEL = { pendiente: 'Pendiente', aprobado: 'Aprobado', rechazado: 'Rechazado' };
const ESTADO_BADGE = { pendiente: 'badge-warning', aprobado: 'badge-good', rechazado: 'badge-critical' };

function todayStr() {
  return hoyPeru();
}

// "Solicitudes de ingreso" — ingresos de stock (Registrar Movimiento con
// cantidad positiva) que alguien sin permiso para aprobar quedó a la
// espera de que Gerencia o un Supervisor los apruebe o rechace (ver
// routes/movements.js: POST / y /ingresos-pendientes/:id/aprobar|rechazar).
// Mismo patrón que Traslados.
export default function IngresosPendientes() {
  const toast = useToast();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [solicitudes, setSolicitudes] = useState([]);
  const [q, setQ] = useState('');
  const [desde, setDesde] = useState(todayStr().slice(0, 8) + '01');
  const [hasta, setHasta] = useState(todayStr());
  const [estado, setEstado] = useState('pendiente');

  function load() {
    const params = {};
    if (q) params.q = q;
    if (desde) params.from = desde;
    if (hasta) params.to = hasta;
    if (estado) params.estado = estado;
    api.get('/movements/ingresos-pendientes', { params }).then((res) => setSolicitudes(res.data));
  }

  useEffect(() => { load(); }, []);

  function handleBuscar(e) {
    e.preventDefault();
    load();
  }

  async function handleAprobar(id) {
    if (!window.confirm('¿Aprobar este ingreso? El stock se sumará de inmediato.')) return;
    try {
      await api.post(`/movements/ingresos-pendientes/${id}/aprobar`);
      toast.success('Ingreso aprobado. El stock ya se sumó.');
      // Misma constancia que se genera al registrar un movimiento directo
      // (ver RegistrarMovimiento.jsx) — acá se arma con los datos de la
      // solicitud recién aprobada, ya con los nombres de producto que
      // vinieron en el listado.
      const s = solicitudes.find((x) => x.id === id);
      if (s) {
        navigate('/movimientos/constancia', {
          state: {
            filas: [{
              id: s.id,
              codigo: s.producto_codigo,
              producto_nombre: s.producto_nombre,
              unidad: s.producto_unidad,
              cantidad: s.cantidad,
              codigo_lote: s.codigo_lote,
              proveedor_nombre: s.proveedor_nombre,
              motivo: s.motivo,
            }],
          },
        });
        return;
      }
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo aprobar el ingreso.');
    }
  }

  async function handleRechazar(id) {
    const motivo = window.prompt('¿Por qué rechazas este ingreso? (opcional)');
    if (motivo === null) return;
    try {
      await api.post(`/movements/ingresos-pendientes/${id}/rechazar`, { motivo });
      toast.success('Ingreso rechazado.');
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo rechazar el ingreso.');
    }
  }

  async function handleExportar(formato) {
    const header = ['Fecha', 'Producto', 'Cantidad', 'Lote', 'Canal', 'Proveedor', 'Solicitante', 'Motivo', 'Estado'];
    const rows = solicitudes.map((s) => [
      s.created_at, `${s.producto_codigo} — ${s.producto_nombre}`, s.cantidad, s.codigo_lote || '',
      s.canal || '', s.proveedor_nombre || '', s.solicitante_nombre || '', s.motivo || '',
      ESTADO_LABEL[s.estado] || s.estado,
    ]);
    await exportarTabla(`ingresos_pendientes_${desde}_a_${hasta}`, header, rows, formato);
    toast.success(`Archivo ${formato === 'excel' ? 'Excel' : 'CSV'} exportado.`);
  }

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
          <button className="icon-link" title="Volver a Movimientos" onClick={() => navigate('/movimientos')} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
            <ArrowLeft size={20} />
          </button>
          SOLICITUDES DE INGRESO
        </h1>
      </div>
      <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
        Ingresos de stock (Registrar Movimiento, cantidad positiva) registrados por alguien sin permiso para
        aprobarlos — el stock no se suma hasta que Gerencia o un Supervisor lo apruebe.
      </p>

      <form className="filter-panel" onSubmit={handleBuscar}>
        <div className="filter-field grow">
          <label>Buscar producto por nombre o código</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar producto.." />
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
          <label>Estado</label>
          <select value={estado} onChange={(e) => setEstado(e.target.value)}>
            <option value="">Todos</option>
            <option value="pendiente">Pendiente</option>
            <option value="aprobado">Aprobado</option>
            <option value="rechazado">Rechazado</option>
          </select>
        </div>
        <div className="filter-actions">
          <button type="submit" className="btn-secondary">Buscar</button>
          <ExportButton onExport={handleExportar} />
        </div>
      </form>

      <div className="panel">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Fecha</th><th>Producto</th><th style={{ textAlign: 'right' }}>Cantidad</th>
                <th>Lote</th><th>Canal</th><th>Proveedor</th><th>Solicitante</th><th>Motivo</th>
                <th>Estado</th><th></th>
              </tr>
            </thead>
            <tbody>
              {solicitudes.map((s) => (
                <tr key={s.id}>
                  <td>{s.created_at}</td>
                  <td>{s.producto_codigo} — {s.producto_nombre}</td>
                  <td style={{ textAlign: 'right' }}>+{s.cantidad} {s.producto_unidad}</td>
                  <td>{s.codigo_lote || '—'}</td>
                  <td>{s.canal || '—'}</td>
                  <td>{s.proveedor_nombre || '—'}</td>
                  <td>{s.solicitante_nombre || '—'}</td>
                  <td>
                    {s.motivo || '—'}
                    {s.estado === 'rechazado' && s.motivo_rechazo && (
                      <div style={{ fontSize: 11, color: 'var(--critical)' }}>Motivo del rechazo: {s.motivo_rechazo}</div>
                    )}
                  </td>
                  <td><span className={'badge ' + (ESTADO_BADGE[s.estado] || 'badge-neutral')}>{ESTADO_LABEL[s.estado] || s.estado}</span></td>
                  <td>
                    {s.estado === 'pendiente' && user?.puede_aprobar_ingresos_stock ? (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn-link" onClick={() => handleAprobar(s.id)}>Aprobar</button>
                        <button className="btn-link danger" onClick={() => handleRechazar(s.id)}>Rechazar</button>
                      </div>
                    ) : s.estado === 'pendiente' ? (
                      <span className="icon-link muted" title="Solo Gerencia o un Supervisor pueden aprobar ingresos de stock.">Esperando aprobación</span>
                    ) : (
                      <span className="icon-link muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
              {solicitudes.length === 0 && (
                <tr><td colSpan={10} className="empty-row">No hay solicitudes de ingreso en el rango seleccionado.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
