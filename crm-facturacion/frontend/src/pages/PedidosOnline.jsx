import { useEffect, useState } from 'react';
import api from '../api';
import { useToast } from '../context/ToastContext';

const ESTADO_LABEL = { pendiente: 'Pendiente', despachado: 'Despachado', cancelado: 'Cancelado' };
const ESTADO_BADGE = { pendiente: 'badge-warning', despachado: 'badge-good', cancelado: 'badge-critical' };

function formatearFecha(iso) {
  if (!iso) return '-';
  return new Date(iso.replace(' ', 'T') + 'Z').toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' });
}

export default function PedidosOnline() {
  const toast = useToast();
  const [estado, setEstado] = useState('pendiente');
  const [pedidos, setPedidos] = useState([]);
  const [cargando, setCargando] = useState(true);

  function load() {
    setCargando(true);
    api.get('/pedidos-online', { params: { estado } })
      .then((res) => setPedidos(res.data))
      .catch(() => toast.error('No se pudieron cargar los pedidos.'))
      .finally(() => setCargando(false));
  }

  useEffect(() => { load(); }, [estado]);

  async function despachar(id) {
    if (!window.confirm('¿Despachar este pedido? Se descuenta el stock real y se emite la boleta de una vez.')) return;
    try {
      const res = await api.put(`/pedidos-online/${id}/despachar`);
      toast.success(`Pedido despachado. Boleta ${res.data.comprobante}.`);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo despachar el pedido.');
    }
  }

  async function cancelar(id) {
    if (!window.confirm('¿Cancelar este pedido? La persona no recibirá el producto.')) return;
    try {
      await api.put(`/pedidos-online/${id}/cancelar`);
      toast.success('Pedido cancelado.');
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'No se pudo cancelar el pedido.');
    }
  }

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">PEDIDOS ONLINE</h1>
      </div>

      <p style={{ color: 'var(--ink-muted)', fontSize: 13, marginTop: -8, marginBottom: 16 }}>
        Pedidos armados desde el carrito de la tienda web. Todavía no hay pasarela de pago: cada uno llega como
        "Pago contra entrega" hasta que se active Culqi (u otra pasarela).
      </p>

      <div className="filter-panel">
        <div className="filter-field">
          <label>Mostrar</label>
          <select value={estado} onChange={(e) => setEstado(e.target.value)}>
            <option value="pendiente">Pendientes</option>
            <option value="despachado">Despachados</option>
            <option value="cancelado">Cancelados</option>
            <option value="todos">Todos</option>
          </select>
        </div>
      </div>

      <div className="panel">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Código</th>
                <th>Cliente</th>
                <th>Teléfono</th>
                <th>Entrega</th>
                <th>Productos</th>
                <th style={{ textAlign: 'right' }}>Total</th>
                <th>Pago</th>
                <th>Fecha</th>
                <th>Estado</th>
                <th>Comprobante</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {!cargando && pedidos.length === 0 && (
                <tr><td colSpan={11} style={{ textAlign: 'center', color: 'var(--ink-muted)', padding: '24px 0' }}>No hay pedidos en este filtro.</td></tr>
              )}
              {pedidos.map((p) => (
                <tr key={p.id}>
                  <td>{p.codigo}</td>
                  <td>{p.cliente_nombre}</td>
                  <td>{p.cliente_telefono}</td>
                  <td>
                    {p.tipo_entrega === 'delivery' ? 'Delivery' : 'Recojo en tienda'}
                    {p.tipo_entrega === 'delivery' && p.direccion_entrega && (
                      <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{p.direccion_entrega}</div>
                    )}
                  </td>
                  <td>
                    {p.items.map((it, i) => (
                      <div key={i} style={{ fontSize: 13 }}>{it.cantidad}x {it.nombre}</div>
                    ))}
                  </td>
                  <td style={{ textAlign: 'right' }}>S/ {Number(p.total).toFixed(2)}</td>
                  <td>Contra entrega</td>
                  <td>{formatearFecha(p.created_at)}</td>
                  <td><span className={`badge ${ESTADO_BADGE[p.estado] || ''}`}>{ESTADO_LABEL[p.estado] || p.estado}</span></td>
                  <td>
                    {p.comprobante_serie
                      ? `${p.comprobante_tipo === 'factura' ? 'F' : 'B'} ${p.comprobante_serie}-${String(p.comprobante_numero).padStart(6, '0')}`
                      : '-'}
                  </td>
                  <td>
                    {p.estado === 'pendiente' && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button className="btn-secondary" style={{ width: 'auto' }} onClick={() => despachar(p.id)}>Despachar</button>
                        <button className="btn-secondary" style={{ width: 'auto', color: 'var(--danger, #e24444)' }} onClick={() => cancelar(p.id)}>Cancelar</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
