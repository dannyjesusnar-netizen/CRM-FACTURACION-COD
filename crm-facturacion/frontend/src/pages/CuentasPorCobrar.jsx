import { Fragment, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import api from '../api';
import { useToast } from '../context/ToastContext';
import MetodoPagoQr from '../components/MetodoPagoQr';
import ExportButton from '../components/ExportButton';
import { exportarTabla } from '../utils/excelImport';
import { hoyPeru } from '../utils/fechas';

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function tipoLabel(d) {
  if (d._source === 'ajuste') return 'Ajuste manual';
  if (d._source === 'nota_venta') return 'Nota de Venta Interna';
  if (d.tipo_comprobante === 'factura') return 'Factura';
  return 'Boleta';
}

// Las filas "ajuste" (ver limites_abonado_ajuste_mes) no tienen un
// comprobante real detrás — no hay serie/número que mostrar.
function comprobanteLabel(d) {
  if (d._source === 'ajuste') return `Ajuste — ${d.mes}`;
  return `${d.serie}-${String(d.numero).padStart(6, '0')}`;
}

function baseCobroDe(d) {
  if (d._source === 'ajuste') return '/limites-abonado/ajustes';
  if (d._source === 'nota_venta') return '/notas-venta';
  return '/invoices';
}

export default function CuentasPorCobrar() {
  const navigate = useNavigate();
  const toast = useToast();
  const [deudas, setDeudas] = useState([]);
  const [cobrando, setCobrando] = useState(null); // deuda seleccionada para registrar cobro
  const [monto, setMonto] = useState('');
  const [medio, setMedio] = useState('efectivo');
  const [observacion, setObservacion] = useState('');
  // Por defecto hoy, pero editable — a pedido, para poder registrar un
  // cobro que en realidad se hizo antes (atrasados con el sistema) y que
  // cuadre en Caja el día que de verdad se cobró, no el día que se registra.
  const [fecha, setFecha] = useState(hoyPeru());
  const [error, setError] = useState('');
  const [metodosPago, setMetodosPago] = useState([]);
  const [q, setQ] = useState('');
  // Por defecto, solo la deuda de ESTE MES (a pedido: una persona con meses
  // sin pagar mostraba de entrada TODO lo que se le ha anotado desde
  // siempre, difícil de leer) — "Desde" se puede borrar a mano, o con el
  // enlace "Ver todo el historial" de abajo, para volver a ver todo.
  const [desde, setDesde] = useState(hoyPeru().slice(0, 8) + '01');
  const [hasta, setHasta] = useState('');
  const [vista, setVista] = useState('detalle'); // 'detalle' | 'resumen'
  const [expandido, setExpandido] = useState(null); // client_id expandido en la vista Resumen
  // Un cliente ("colaborador") suele comprar en varias sedes, así que
  // cualquiera con permiso para ver cuentas por cobrar ve por defecto la
  // deuda de TODAS las sedes juntas (sin filtro = todas), con esta opción
  // para acotar a una sede puntual.
  const [sucursalId, setSucursalId] = useState('');
  const [sucursales, setSucursales] = useState([]);

  const [marcando, setMarcando] = useState(null); // grupo de cliente para "Marcar todo pagado"
  const [medioMarcar, setMedioMarcar] = useState('efectivo');
  const [observacionMarcar, setObservacionMarcar] = useState('');
  const [fechaMarcar, setFechaMarcar] = useState(hoyPeru());
  const [errorMarcar, setErrorMarcar] = useState('');

  useEffect(() => {
    api.get('/metodos-pago').then((res) => setMetodosPago(res.data));
    api.get('/sucursales').then((res) => setSucursales(res.data)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { load(); }, [sucursalId]);

  function load() {
    const params = { sucursal_id: sucursalId || undefined };
    Promise.all([
      api.get('/invoices/deudas', { params }),
      api.get('/notas-venta/deudas', { params }),
      api.get('/limites-abonado/ajustes/deudas', { params }),
    ]).then(([invRes, nvRes, ajusteRes]) => {
      const invRows = invRes.data.map((r) => ({ ...r, _source: 'invoice' }));
      const nvRows = nvRes.data.map((r) => ({ ...r, _source: 'nota_venta' }));
      // Ajuste manual de "Deuda pendiente (este mes)" (ver Configuración →
      // Límite de crédito por persona): no es un comprobante real, pero sí
      // una deuda cobrable — se muestra igual que cualquier otra, con el
      // mismo "molde" de campos (client_id queda null, no hay un Cliente
      // real detrás necesariamente).
      const ajusteRows = ajusteRes.data.map((r) => ({
        _source: 'ajuste',
        id: r.user_id,
        mes: r.mes,
        fecha_emision: `${r.mes}-01`,
        moneda: 'PEN',
        total: r.total,
        monto_pagado: round2(r.total - r.saldo),
        saldo: r.saldo,
        client_id: null,
        cliente_nombre: r.nombre,
        cliente_documento: r.dni,
        cliente_tipo_documento: 'DNI',
        vendedor_nombre: null,
        sede_nombre: r.sede_nombre,
      }));
      const merged = [...invRows, ...nvRows, ...ajusteRows].sort((a, b) => (a.fecha_emision < b.fecha_emision ? -1 : 1));
      setDeudas(merged);
    });
  }

  function openCobro(d) {
    setCobrando(d);
    setMonto(d.saldo.toFixed(2));
    setMedio('efectivo');
    setFecha(hoyPeru());
    setError('');
  }

  async function handleSubmitCobro(e) {
    e.preventDefault();
    setError('');
    try {
      const base = baseCobroDe(cobrando);
      await api.post(`${base}/${cobrando.id}/cobros`, { monto: Number(monto), medio, observacion, fecha });
      toast.success('Cobro registrado.');
      setCobrando(null);
      load();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo registrar el cobro.');
    }
  }

  // Filtro por persona que debe: nombre o número de documento del cliente.
  const qNorm = q.trim().toLowerCase();
  const deudasFiltradas = deudas.filter((d) => {
    if (qNorm) {
      const coincide = (d.cliente_nombre || '').toLowerCase().includes(qNorm) ||
        (d.cliente_documento || '').toLowerCase().includes(qNorm);
      if (!coincide) return false;
    }
    if (desde && d.fecha_emision < desde) return false;
    if (hasta && d.fecha_emision > hasta) return false;
    return true;
  });

  // Nunca sumar soles y dólares como si fueran la misma unidad.
  const totalAdeudadoPEN = round2(deudasFiltradas.filter((d) => d.moneda !== 'USD').reduce((s, d) => s + d.saldo, 0));
  const totalAdeudadoUSD = round2(deudasFiltradas.filter((d) => d.moneda === 'USD').reduce((s, d) => s + d.saldo, 0));

  // Vista Resumen: cuánto debe cada persona en total, agrupando sus
  // comprobantes pendientes (puede tener varias facturas/notas a la vez) —
  // se agrupa por documento, no por client_id: un ajuste manual (ver más
  // arriba) no tiene un client_id real, pero sí el mismo DNI que su Cliente
  // si la persona también compró a crédito como tal, así quedan juntos.
  const resumenPorCliente = [];
  const indicePorCliente = new Map();
  for (const d of deudasFiltradas) {
    const key = d.cliente_documento;
    let g = indicePorCliente.get(key);
    if (!g) {
      g = {
        key, client_id: d.client_id, cliente_nombre: d.cliente_nombre, cliente_documento: d.cliente_documento,
        cliente_tipo_documento: d.cliente_tipo_documento, items: [], totalPEN: 0, totalUSD: 0,
      };
      indicePorCliente.set(key, g);
      resumenPorCliente.push(g);
    }
    if (!g.client_id && d.client_id) g.client_id = d.client_id;
    g.items.push(d);
    if (d.moneda === 'USD') g.totalUSD = round2(g.totalUSD + d.saldo);
    else g.totalPEN = round2(g.totalPEN + d.saldo);
  }
  resumenPorCliente.sort((a, b) => (b.totalPEN + b.totalUSD) - (a.totalPEN + a.totalUSD));

  function abrirMarcarTodo(grupo) {
    setMarcando(grupo);
    setMedioMarcar('efectivo');
    setObservacionMarcar('');
    setFechaMarcar(hoyPeru());
    setErrorMarcar('');
  }

  async function handleMarcarTodoPagado(e) {
    e.preventDefault();
    setErrorMarcar('');
    try {
      for (const d of marcando.items) {
        const base = baseCobroDe(d);
        await api.post(`${base}/${d.id}/cobros`, { monto: d.saldo, medio: medioMarcar, observacion: observacionMarcar || 'Pago de fin de mes', fecha: fechaMarcar });
      }
      toast.success(`Se marcó como pagado ${marcando.items.length} comprobante(s) de ${marcando.cliente_nombre}.`);
      setMarcando(null);
      load();
    } catch (err) {
      setErrorMarcar(err.response?.data?.error || 'No se pudo completar el pago de todos los comprobantes.');
    }
  }

  async function handleExportar(formato) {
    const header = ['Fecha', 'Comprobante', 'Tipo', 'Sede', 'Cliente', 'Documento', 'Vendedor', 'Total', 'Pagado', 'Saldo'];
    const rows = deudasFiltradas.map((d) => [
      d.fecha_emision,
      comprobanteLabel(d),
      tipoLabel(d),
      d.sede_nombre || '',
      d.cliente_nombre,
      `${d.cliente_tipo_documento || ''} ${d.cliente_documento || ''}`.trim(),
      d.vendedor_nombre || '',
      d.total,
      d.monto_pagado,
      d.saldo,
    ]);
    await exportarTabla('cuentas_por_cobrar', header, rows, formato);
    toast.success(`Archivo ${formato === 'excel' ? 'Excel' : 'CSV'} exportado.`);
  }

  return (
    <div>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className="icon-link" title="Volver a Caja y Bancos" onClick={() => navigate('/caja')} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
          <ArrowLeft size={20} />
        </button>
        CUENTAS POR COBRAR
      </h1>
      <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: -8 }}>
        Ventas y notas de venta interna emitidas como "Abonado" (crédito) con saldo pendiente, más los ajustes manuales de deuda (ver Configuración → Límite de crédito por persona). Por defecto, solo lo de este mes —{' '}
        {(desde || hasta) ? (
          <button type="button" className="btn-link" style={{ fontSize: 12, padding: 0 }} onClick={() => { setDesde(''); setHasta(''); }}>
            ver todo el historial
          </button>
        ) : (
          <strong>viendo todo el historial</strong>
        )}
        . Total adeudado: <strong>S/ {totalAdeudadoPEN.toFixed(2)}</strong>
        {totalAdeudadoUSD > 0 && <> + <strong>$ {totalAdeudadoUSD.toFixed(2)}</strong></>}
      </p>

      <div className="filter-panel" style={{ marginBottom: 12 }}>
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
          <label>Sede</label>
          <select value={sucursalId} onChange={(e) => setSucursalId(e.target.value)}>
            <option value="">Todas las sedes</option>
            {sucursales.map((s) => (
              <option key={s.id} value={s.id}>{s.nombre}</option>
            ))}
          </select>
        </div>
        <ExportButton onExport={handleExportar} className="btn-primary" />
      </div>

      <div className="view-tabs">
        <button type="button" className={'view-tab-btn' + (vista === 'detalle' ? ' active' : '')} onClick={() => setVista('detalle')}>
          Detalle
        </button>
        <button type="button" className={'view-tab-btn' + (vista === 'resumen' ? ' active' : '')} onClick={() => setVista('resumen')}>
          Resumen por cliente
        </button>
      </div>

      {vista === 'detalle' && (
        <table className="data-table">
          <thead>
            <tr>
              <th>Fecha</th><th>Comprobante</th><th>Tipo</th>
              <th>Sede</th>
              <th>Cliente</th><th>Documento</th><th>Vendedor</th><th>Total</th><th>Pagado</th><th>Saldo</th><th></th>
            </tr>
          </thead>
          <tbody>
            {deudasFiltradas.map((d) => (
              <tr key={`${d._source}-${d.id}`}>
                <td>{d.fecha_emision}</td>
                <td>{comprobanteLabel(d)}</td>
                <td>{tipoLabel(d)}</td>
                <td>{d.sede_nombre}</td>
                <td>{d.cliente_nombre}</td>
                <td>{d.cliente_tipo_documento} {d.cliente_documento}</td>
                <td>{d.vendedor_nombre || '—'}</td>
                <td>S/ {d.total.toFixed(2)}</td>
                <td>S/ {d.monto_pagado.toFixed(2)}</td>
                <td><strong>S/ {d.saldo.toFixed(2)}</strong></td>
                <td className="row-actions">
                  <button className="btn-link" onClick={() => openCobro(d)}>Registrar cobro</button>
                </td>
              </tr>
            ))}
            {deudasFiltradas.length === 0 && (
              <tr><td colSpan={11} className="empty-row">
                {deudas.length === 0 ? 'No hay cuentas por cobrar pendientes.' : 'Ningún comprobante coincide con el filtro.'}
              </td></tr>
            )}
          </tbody>
        </table>
      )}

      {vista === 'resumen' && (
        <table className="data-table">
          <thead>
            <tr><th>Cliente</th><th>Documento</th><th style={{ textAlign: 'right' }}>Comprobantes</th><th style={{ textAlign: 'right' }}>Total adeudado</th><th></th></tr>
          </thead>
          <tbody>
            {resumenPorCliente.map((g) => (
              <Fragment key={g.key}>
                <tr>
                  <td>{g.cliente_nombre}</td>
                  <td>{g.cliente_tipo_documento} {g.cliente_documento}</td>
                  <td style={{ textAlign: 'right' }}>{g.items.length}</td>
                  <td style={{ textAlign: 'right' }}>
                    <strong>S/ {g.totalPEN.toFixed(2)}</strong>
                    {g.totalUSD > 0 && <> + <strong>$ {g.totalUSD.toFixed(2)}</strong></>}
                  </td>
                  <td className="row-actions">
                    <button className="btn-link" onClick={() => setExpandido(expandido === g.key ? null : g.key)}>
                      {expandido === g.key ? 'Ocultar' : 'Ver detalle'}
                    </button>
                    <button className="btn-link" onClick={() => abrirMarcarTodo(g)}>Marcar todo pagado</button>
                  </td>
                </tr>
                {expandido === g.key && g.items.map((d) => (
                  <tr key={`${d._source}-${d.id}`} className="caja-row-auto">
                    <td colSpan={2} style={{ paddingLeft: 28 }}>
                      {d.fecha_emision} · {comprobanteLabel(d)} · {tipoLabel(d)}
                      {d.sede_nombre ? ` · ${d.sede_nombre}` : ''}
                    </td>
                    <td></td>
                    <td style={{ textAlign: 'right' }}>S/ {d.saldo.toFixed(2)}</td>
                    <td className="row-actions">
                      <button className="btn-link" onClick={() => openCobro(d)}>Registrar cobro</button>
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
            {resumenPorCliente.length === 0 && (
              <tr><td colSpan={5} className="empty-row">
                {deudas.length === 0 ? 'No hay cuentas por cobrar pendientes.' : 'Ningún cliente coincide con el filtro.'}
              </td></tr>
            )}
          </tbody>
        </table>
      )}

      {cobrando && (
        <div className="modal-overlay" onClick={() => setCobrando(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Registrar cobro — {cobrando.cliente_nombre}</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {cobrando._source === 'ajuste' ? comprobanteLabel(cobrando) : `Comprobante ${comprobanteLabel(cobrando)}`} · Saldo pendiente: S/ {cobrando.saldo.toFixed(2)}
            </p>
            <form onSubmit={handleSubmitCobro}>
              <label>Monto a cobrar</label>
              <input required type="number" min="0.01" step="0.01" max={cobrando.saldo} value={monto} onChange={(e) => setMonto(e.target.value)} />
              <label>Fecha del cobro</label>
              <input required type="date" max={hoyPeru()} value={fecha} onChange={(e) => setFecha(e.target.value)} />
              <label>Medio</label>
              <select value={medio} onChange={(e) => setMedio(e.target.value)}>
                {metodosPago.map((m) => (
                  <option key={m.codigo} value={m.codigo}>{m.icono} {m.nombre}</option>
                ))}
              </select>
              <div style={{ marginTop: -8, marginBottom: 12 }}>
                <MetodoPagoQr metodo={metodosPago.find((m) => m.codigo === medio)} monto={Number(monto || 0)} />
              </div>
              <label>Observación (opcional)</label>
              <input value={observacion} onChange={(e) => setObservacion(e.target.value)} />
              {error && <div className="form-error">{error}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setCobrando(null)}>Cancelar</button>
                <button type="submit" className="btn-primary">Registrar cobro</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {marcando && (
        <div className="modal-overlay" onClick={() => setMarcando(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Marcar todo pagado — {marcando.cliente_nombre}</h2>
            <p style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {marcando.items.length} comprobante{marcando.items.length !== 1 ? 's' : ''} pendiente{marcando.items.length !== 1 ? 's' : ''} · Total: S/ {marcando.totalPEN.toFixed(2)}
              {marcando.totalUSD > 0 && <> + $ {marcando.totalUSD.toFixed(2)}</>}
            </p>
            <form onSubmit={handleMarcarTodoPagado}>
              <label>Medio de pago</label>
              <select value={medioMarcar} onChange={(e) => setMedioMarcar(e.target.value)}>
                {metodosPago.map((m) => (
                  <option key={m.codigo} value={m.codigo}>{m.icono} {m.nombre}</option>
                ))}
              </select>
              <label>Fecha del cobro</label>
              <input required type="date" max={hoyPeru()} value={fechaMarcar} onChange={(e) => setFechaMarcar(e.target.value)} />
              <label>Observación (opcional)</label>
              <input value={observacionMarcar} onChange={(e) => setObservacionMarcar(e.target.value)} placeholder="Ej: Pago de fin de mes" />
              {errorMarcar && <div className="form-error">{errorMarcar}</div>}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setMarcando(null)}>Cancelar</button>
                <button type="submit" className="btn-primary">
                  Marcar {marcando.items.length} como pagado{marcando.items.length !== 1 ? 's' : ''}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
