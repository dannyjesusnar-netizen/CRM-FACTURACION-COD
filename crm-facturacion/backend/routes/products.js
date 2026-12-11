const express = require('express');
const db = require('../db');
const { requireAuth, resolveSucursal } = require('../middleware/auth');
const { getStockSucursal, setStockSucursal, round2 } = require('../utils/stock');
const { requireAccion, tienePermiso, tieneAccionSupervisor } = require('../utils/permisos');
const { ejecutarTodoONada } = require('../utils/cargaMasiva');
const { coincideProducto } = require('../utils/textMatch');

const router = express.Router();
router.use(requireAuth);
router.use(resolveSucursal);

const FOTO_MAX_BYTES = 900 * 1024; // ~900KB en base64 (foto_data_url)
// Sin el candado de módulo a nivel de router (antes bloqueaba /products
// entero a quien no tuviera Inventario habilitado — incluidos vendedores
// que solo necesitan buscar productos para vender). Cada endpoint que
// modifica algo sigue protegido con su propio requireAccion('inventario',
// 'productos') más abajo; los de solo lectura quedan abiertos a cualquier
// usuario autenticado, pero los datos sensibles de inventario (stock exacto,
// costo de compra, proveedor) se ocultan para quien no tenga acceso al
// módulo de Inventario — ver conStockDeSede. Además, aunque tenga el módulo
// habilitado (p.ej. un Asesor que solo registra movimientos), el stock
// exacto solo se manda a quien puede aprobar ingresos de stock
// (puede_aprobar_ingresos_stock) — un Asesor no debe ver cuánto stock hay
// en ningún lado, ni siquiera mirando la respuesta del API.

// El stock que se muestra siempre es el de la sede activa (no el agregado de
// toda la empresa) — coherente con la separación real por sede: lo que ve el
// usuario es lo que hay físicamente en su sede. mostrarStock=false quita,
// además del stock, el costo de compra y el proveedor — no solo cuánto
// queda, sino de dónde sale y a qué precio son datos de Inventario, no de
// Ventas; quien no tiene ese acceso puede seguir buscando y vendiendo el
// producto igual, solo sin ver esos tres datos.
function conStockDeSede(row, sucursalId, mostrarStock) {
  if (!row) return row;
  if (!mostrarStock) {
    const { stock, precio_compra, proveedor_nombre, canal_origen, metodo_trabajo, ...visible } = row;
    return visible;
  }
  if (row.tipo !== 'producto' || row.stock === null) return row;
  return { ...row, stock_total: row.stock, stock: getStockSucursal(row.id, sucursalId) };
}

// proveedor_nombre: el proveedor asignado directamente al producto
// (products.proveedor_id) si lo tiene; si no, se deriva del proveedor de la
// compra más reciente registrada para ese producto (historial de Compras).
const PROVEEDOR_SUBQUERY = `COALESCE(
  (SELECT s.nombre FROM suppliers s WHERE s.id = p.proveedor_id),
  (
    SELECT s.nombre FROM purchase_items pi
    JOIN purchases pu ON pu.id = pi.purchase_id
    JOIN suppliers s ON s.id = pu.supplier_id
    WHERE pi.product_id = p.id AND pu.estado = 'registrada'
    ORDER BY pu.fecha DESC, pu.id DESC LIMIT 1
  )
) AS proveedor_nombre`;

// canal_origen: el canal (Compras/Canje/Premio/Regalo) del último ingreso de
// stock de este producto en la sede activa — de dónde vino la última vez que
// entró stock, no algo que se edite a mano en el producto.
const CANAL_SUBQUERY = `(
  SELECT m.canal FROM stock_movements m
  WHERE m.product_id = p.id AND m.sucursal_id = ? AND m.cantidad > 0 AND m.canal IS NOT NULL
  ORDER BY m.id DESC LIMIT 1
) AS canal_origen`;

// Sede cuyo stock se muestra en el listado: por defecto la sede activa
// (req.sucursalId), pero se puede pedir una puntual con ?sucursal_id= — a
// pedido, para que el filtro "Sede" de Inventario → Productos deje elegir
// cualquier sede de la empresa, no solo "Mi sede"/"Todas las sedes" (stock
// agregado, ver conStockDeSede/stock_total). Se valida contra `sucursales`
// para no aceptar cualquier número; si no es válida, se ignora y se usa la
// sede activa como siempre.
function resolverSucursalParaStock(req) {
  const pedida = Number(req.query.sucursal_id);
  if (!pedida) return req.sucursalId;
  const existe = db.prepare('SELECT 1 FROM sucursales WHERE id = ? AND activo = 1').get(pedida);
  return existe ? pedida : req.sucursalId;
}

router.get('/', (req, res) => {
  const q = (req.query.q || '').trim();
  const categoria = (req.query.categoria || '').trim();
  const linea = (req.query.linea || '').trim().toLowerCase();
  const proveedorId = (req.query.proveedor_id || '').trim();
  const sucursalParaStock = resolverSucursalParaStock(req);
  let sql = `SELECT p.*, ${PROVEEDOR_SUBQUERY}, ${CANAL_SUBQUERY} FROM products p WHERE p.activo = 1`;
  const params = [sucursalParaStock];
  if (categoria) {
    sql += ' AND p.categoria = ?';
    params.push(categoria);
  }
  if (linea) {
    sql += ' AND p.linea = ?';
    params.push(linea);
  }
  if (proveedorId) {
    sql += ' AND p.proveedor_id = ?';
    params.push(Number(proveedorId));
  }
  sql += ' ORDER BY p.nombre ASC';
  let rows = db.prepare(sql).all(...params);
  // Coincidencia tolerante (sin tildes, sin importar el orden de las
  // palabras, con margen para errores de tipeo chicos) en vez de un solo
  // LIKE exacto — el vendedor rara vez escribe el nombre tal cual está
  // registrado (ver utils/textMatch.js).
  if (q) {
    rows = rows.filter((r) => coincideProducto(q, r.nombre, `${r.codigo || ''} ${r.codigo_barras || ''}`));
  }
  const mostrarStock = tienePermiso(req.user, 'inventario') && tieneAccionSupervisor(req.user, 'aprobar_ingresos_stock');
  res.json(rows.map((r) => conStockDeSede(r, sucursalParaStock, mostrarStock)));
});

router.get('/categorias', (req, res) => {
  const rows = db.prepare(
    "SELECT DISTINCT categoria FROM products WHERE categoria IS NOT NULL AND categoria != '' ORDER BY categoria ASC"
  ).all();
  res.json(rows.map((r) => r.categoria));
});

router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Producto no encontrado.' });
  res.json(conStockDeSede(row, req.sucursalId, tienePermiso(req.user, 'inventario') && tieneAccionSupervisor(req.user, 'aprobar_ingresos_stock')));
});

// La unidad "ZZ" (Servicio) determina si el producto es un servicio (sin stock);
// cualquier otra unidad se trata como un bien físico con stock.
function tipoDesdeUnidad(unidad) {
  return unidad === 'ZZ' ? 'servicio' : 'producto';
}

// Línea propia del producto (Organic / Fit, ver empresa "Organic and Fit")
// — distinta de "categoria" (libre, la define cada empresa) porque acá
// solo hay dos valores fijos, usados también para la métrica de ventas por
// línea en el Dashboard (ver routes/tablero.js:total-por-linea).
const LINEAS_VALIDAS = ['organic', 'fit'];
function normalizarLinea(valor) {
  if (valor === undefined) return undefined; // no vino en el body: no tocar
  if (valor === null || valor === '') return null; // "sin línea", explícito
  const v = String(valor).trim().toLowerCase();
  if (!LINEAS_VALIDAS.includes(v)) return { error: true };
  return v;
}

// Cómo se maneja este producto con su proveedor — informativo, no cambia
// ningún cálculo de Compras/Caja todavía (eso queda para cuando se use en
// Compras). Mismo criterio que normalizarLinea: sin la columna no se toca,
// vacía explícita la borra, cualquier otro valor debe ser uno de los tres.
const METODOS_TRABAJO_VALIDOS = ['contado', 'credito', 'consignacion'];
function normalizarMetodoTrabajo(valor) {
  if (valor === undefined) return undefined;
  if (valor === null || valor === '') return null;
  const v = String(valor).trim().toLowerCase();
  if (!METODOS_TRABAJO_VALIDOS.includes(v)) return { error: true };
  return v;
}

// Identifica el proveedor de un producto por su NOMBRE (a diferencia de
// utils/rucLookup + identificarOCrearProveedor en routes/movements.js, que
// resuelven por RUC vía SUNAT) — pensado para la carga masiva de productos,
// donde el archivo de origen suele traer solo el nombre del proveedor
// (ej. "QNT", "Muscleshop"), sin RUC. Búsqueda sin distinguir mayúsculas
// para no crear duplicados por variantes de tipeo ("QNT" vs "Qnt"); si no
// existe, se da de alta con ese nombre (sin RUC, editable después desde
// Compras -> Proveedores).
function idProveedorPorNombre(nombre) {
  const existente = db.prepare('SELECT id FROM suppliers WHERE nombre = ? COLLATE NOCASE').get(nombre);
  if (existente) return existente.id;
  const info = db.prepare('INSERT INTO suppliers (nombre) VALUES (?)').run(nombre);
  return info.lastInsertRowid;
}

router.post('/', requireAccion('inventario', 'productos'), (req, res) => {
  const {
    codigo, codigo_barras, nombre, descripcion, categoria, marca, linea, unidad,
    afectacion_igv, control, tipo_inventario, tipo_clasificacion, subtipo_clasificacion,
    peso, favorito, precio_compra, precio_unitario, stock, palabras_clave, proveedor_id, foto_data_url,
    metodo_trabajo,
  } = req.body || {};
  if (!codigo || !nombre || precio_unitario === undefined) {
    return res.status(400).json({ error: 'codigo, nombre y precio_unitario son requeridos.' });
  }
  const lineaNormalizada = normalizarLinea(linea);
  if (lineaNormalizada && lineaNormalizada.error) {
    return res.status(400).json({ error: 'linea inválida — use "organic" o "fit" (o déjelo vacío).' });
  }
  const metodoTrabajoNormalizado = normalizarMetodoTrabajo(metodo_trabajo);
  if (metodoTrabajoNormalizado && metodoTrabajoNormalizado.error) {
    return res.status(400).json({ error: 'metodo_trabajo inválido — use "contado", "credito" o "consignacion" (o déjelo vacío).' });
  }
  if (foto_data_url && foto_data_url.length > FOTO_MAX_BYTES) {
    return res.status(400).json({ error: 'La foto es muy pesada. Usa una de menos de 900KB.' });
  }
  const tipo = tipoDesdeUnidad(unidad || 'NIU');
  try {
    const info = db.prepare(
      `INSERT INTO products (
         codigo, codigo_barras, nombre, descripcion, tipo, categoria, marca, linea, unidad,
         afectacion_igv, control, tipo_inventario, tipo_clasificacion, subtipo_clasificacion,
         peso, favorito, precio_compra, precio_unitario, stock, palabras_clave, proveedor_id, foto_data_url,
         metodo_trabajo
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      codigo,
      codigo_barras || null,
      nombre,
      descripcion || null,
      tipo,
      categoria || 'General',
      marca || null,
      lineaNormalizada || null,
      unidad || 'NIU',
      afectacion_igv || 'gravado',
      control || 'ninguno',
      tipo_inventario || 'MERCADERÍAS',
      tipo_clasificacion || 'Otros',
      subtipo_clasificacion || 'Otros',
      peso === undefined || peso === '' ? null : Number(peso),
      favorito ? 1 : 0,
      precio_compra === undefined || precio_compra === '' ? null : Number(precio_compra),
      Number(precio_unitario),
      tipo === 'servicio' ? null : Number(stock || 0),
      palabras_clave || null,
      proveedor_id === undefined || proveedor_id === '' ? null : Number(proveedor_id),
      foto_data_url || null,
      metodoTrabajoNormalizado || null
    );
    const newId = info.lastInsertRowid;
    // El "Stock inicial" del formulario es el stock en la sede donde se está
    // creando el producto, no un total mágico repartido entre todas las sedes.
    if (tipo === 'producto' && Number(stock || 0) > 0) {
      setStockSucursal(newId, req.sucursalId, Number(stock || 0));
    }
    const row = db.prepare('SELECT * FROM products WHERE id = ?').get(newId);
    // Ya pasó por requireAccion('inventario', 'productos') arriba: quien
    // llega hasta acá siempre tiene permiso de ver el stock que acaba de fijar.
    res.status(201).json(conStockDeSede(row, req.sucursalId, true));
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Ya existe un producto con ese codigo.' });
    }
    res.status(500).json({ error: 'Error al crear producto.' });
  }
});

// POST /api/products/carga-masiva { rows: [{ codigo, nombre, categoria, marca,
// linea, proveedor, unidad, precio_unitario, stock, precio_compra,
// codigo_barras }], crear_nuevos }
// Crea productos nuevos (por código) o actualiza los que ya existen. El
// stock de cada fila es el de la sede activa, igual que en el alta/edición
// individual. Con crear_nuevos:false (usado por "Actualización de datos" en
// el Importador de Datos Masivos) un código que no existe cae en error en
// vez de crear un producto nuevo por error de tipeo.
//
// Todo o nada (ver utils/cargaMasiva.js): si CUALQUIER fila tiene un error,
// no se guarda NADA — ni los productos de las filas válidas — para que el
// usuario nunca se encuentre con una carga a medias. La respuesta trae
// `aplicado: false` en ese caso, junto con el detalle de errores para
// corregir el archivo y volver a intentar.
// sumarStock: false (default) = el stock de la fila REEMPLAZA el de la sede
// activa (comportamiento de siempre, necesario para migraciones/conteos
// exactos). true = el stock de la fila se SUMA al que ya había en la sede
// (para cargas de mercadería nueva sin tener que calcular el total a mano).
router.post('/carga-masiva', requireAccion('inventario', 'productos'), (req, res) => {
  const { rows, crear_nuevos: crearNuevos = true, sumar_stock: sumarStock = false } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows es requerido y debe tener al menos una fila.' });
  }

  const resultado = ejecutarTodoONada(() => {
    const creados = [];
    const actualizados = [];
    const errores = [];

    for (const r of rows) {
      const codigo = (r.codigo || '').toString().trim();
      const nombre = (r.nombre || '').toString().trim();
      const precioUnitario = Number(r.precio_unitario);
      if (!codigo || !nombre || Number.isNaN(precioUnitario)) {
        errores.push({ codigo: codigo || '(vacío)', error: 'codigo, nombre y precio_unitario son requeridos (precio_unitario debe ser numérico).' });
        continue;
      }
      const unidad = (r.unidad || 'NIU').toString().trim() || 'NIU';
      const tipo = tipoDesdeUnidad(unidad);
      // stock: igual criterio que linea/proveedor — una celda vacía o la
      // columna ausente NO toca el stock que ya tenía el producto (antes
      // una celda vacía se leía como 0 y lo borraba sin querer, p.ej. al
      // usar "Actualización de datos" solo para cambiar precios). Para
      // poner el stock en 0 a propósito, hay que escribir 0 explícito.
      const stockProvisto = r.stock !== undefined && r.stock !== null && String(r.stock).trim() !== '';
      if (stockProvisto && Number.isNaN(Number(r.stock))) {
        errores.push({ codigo, error: 'stock debe ser numérico (o déjalo vacío para no tocarlo).' });
        continue;
      }
      const stock = tipo === 'servicio' ? null : (stockProvisto ? Number(r.stock) : undefined);
      const precioCompra = r.precio_compra === undefined || r.precio_compra === '' ? null : Number(r.precio_compra);
      const categoria = (r.categoria || 'General').toString().trim() || 'General';
      const marca = (r.marca || '').toString().trim() || null;
      const codigoBarras = (r.codigo_barras || '').toString().trim() || null;
      // linea (organic/fit): igual criterio que el alta/edición individual —
      // sin la columna en el archivo (undefined) no se toca; vacía explícita
      // borra la línea; cualquier otro valor debe ser "organic" o "fit".
      const lineaResultado = normalizarLinea(r.linea);
      if (lineaResultado !== null && typeof lineaResultado === 'object' && lineaResultado.error) {
        errores.push({ codigo, error: 'linea inválida — use "organic" o "fit" (o déjelo vacío).' });
        continue;
      }
      // metodo_trabajo (contado/credito/consignacion, opcional): mismo
      // criterio que linea.
      const metodoTrabajoResultado = normalizarMetodoTrabajo(r.metodo_trabajo);
      if (metodoTrabajoResultado !== null && typeof metodoTrabajoResultado === 'object' && metodoTrabajoResultado.error) {
        errores.push({ codigo, error: 'metodo_trabajo inválido — use "contado", "credito" o "consignacion" (o déjelo vacío).' });
        continue;
      }
      // proveedor (por nombre, opcional): mismo criterio que linea — sin la
      // columna no se toca, vacía explícita quita el proveedor asignado.
      const proveedorNombre = (r.proveedor || '').toString().trim();
      const proveedorIdResultado = r.proveedor === undefined ? undefined
        : (proveedorNombre ? idProveedorPorNombre(proveedorNombre) : null);

      const existing = db.prepare('SELECT * FROM products WHERE codigo = ?').get(codigo);
      if (!existing && !crearNuevos) {
        errores.push({ codigo, error: 'No existe un producto con este código — usa "Productos nuevos" para crearlo.' });
        continue;
      }
      try {
        if (existing) {
          let nuevoAgregado = existing.stock;
          let sedeStockNuevo = stock;
          const tocaStock = tipo !== 'servicio' && stock !== null && stock !== undefined;
          if (tocaStock) {
            if (sumarStock) {
              sedeStockNuevo = round2(getStockSucursal(existing.id, req.sucursalId) + stock);
              nuevoAgregado = round2(existing.stock + stock);
            } else {
              nuevoAgregado = round2(existing.stock + (stock - getStockSucursal(existing.id, req.sucursalId)));
            }
          }
          const lineaFinal = lineaResultado === undefined ? existing.linea : lineaResultado;
          const metodoTrabajoFinal = metodoTrabajoResultado === undefined ? existing.metodo_trabajo : metodoTrabajoResultado;
          const proveedorIdFinal = proveedorIdResultado === undefined ? existing.proveedor_id : proveedorIdResultado;
          db.prepare(
            `UPDATE products SET nombre = ?, categoria = ?, marca = ?, unidad = ?, tipo = ?, precio_unitario = ?, precio_compra = ?,
             codigo_barras = ?, stock = ?, linea = ?, proveedor_id = ?, metodo_trabajo = ? WHERE id = ?`
          ).run(nombre, categoria, marca, unidad, tipo, precioUnitario, precioCompra, codigoBarras, nuevoAgregado, lineaFinal, proveedorIdFinal, metodoTrabajoFinal, existing.id);
          if (tocaStock) setStockSucursal(existing.id, req.sucursalId, sedeStockNuevo);
          actualizados.push({ codigo, nombre });
        } else {
          const lineaFinal = lineaResultado === undefined ? null : lineaResultado;
          const metodoTrabajoFinal = metodoTrabajoResultado === undefined ? null : metodoTrabajoResultado;
          const proveedorIdFinal = proveedorIdResultado === undefined ? null : proveedorIdResultado;
          // Producto nuevo sin columna/celda de stock: arranca en 0 (no hay
          // stock previo que proteger, a diferencia de uno que ya existía).
          const stockInicial = stock === undefined ? 0 : stock;
          const info = db.prepare(
            `INSERT INTO products (codigo, codigo_barras, nombre, tipo, categoria, marca, unidad, precio_compra, precio_unitario, stock, linea, proveedor_id, metodo_trabajo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(codigo, codigoBarras, nombre, tipo, categoria, marca, unidad, precioCompra, precioUnitario, stockInicial, lineaFinal, proveedorIdFinal, metodoTrabajoFinal);
          if (tipo !== 'servicio' && stockInicial > 0) setStockSucursal(info.lastInsertRowid, req.sucursalId, stockInicial);
          creados.push({ codigo, nombre });
        }
      } catch (err) {
        errores.push({ codigo, error: 'No se pudo guardar esta fila.' });
      }
    }

    return { creados, actualizados, errores };
  });

  res.json(resultado);
});

// POST /api/products/carga-masiva/inventario { rows: [{ codigo, stock }] }
// Solo toca el stock (sede activa) de productos YA existentes, por código —
// no crea productos ni modifica nombre/precio/categoría. Pensado para el
// Importador de Datos Masivos, cuando lo que llega es un conteo de
// inventario y no un catálogo de productos.
//
// Todo o nada (ver utils/cargaMasiva.js): si CUALQUIER fila tiene un error,
// no se guarda NADA.
// sumar_stock: false (default) = el stock de la fila REEMPLAZA el de la
// sede activa. true = se SUMA al que ya había (para ingresos de mercadería
// nueva sin calcular el total a mano).
router.post('/carga-masiva/inventario', requireAccion('inventario', 'productos'), (req, res) => {
  const { rows, sumar_stock: sumarStock = false } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows es requerido y debe tener al menos una fila.' });
  }

  const resultado = ejecutarTodoONada(() => {
    const actualizados = [];
    const errores = [];

    for (const r of rows) {
      const codigo = (r.codigo || '').toString().trim();
      const stock = Number(r.stock);
      if (!codigo || Number.isNaN(stock)) {
        errores.push({ codigo: codigo || '(vacío)', error: 'codigo y stock son requeridos (stock debe ser numérico).' });
        continue;
      }
      const existing = db.prepare('SELECT * FROM products WHERE codigo = ?').get(codigo);
      if (!existing) {
        errores.push({ codigo, error: 'No existe un producto con este código.' });
        continue;
      }
      if (existing.tipo === 'servicio' || existing.stock === null) {
        errores.push({ codigo, error: 'Este producto es un servicio, no maneja stock.' });
        continue;
      }
      try {
        const sedeStockActual = getStockSucursal(existing.id, req.sucursalId);
        const sedeStockNuevo = sumarStock ? round2(sedeStockActual + stock) : stock;
        const nuevoAgregado = sumarStock
          ? round2(existing.stock + stock)
          : round2(existing.stock + (stock - sedeStockActual));
        db.prepare('UPDATE products SET stock = ? WHERE id = ?').run(nuevoAgregado, existing.id);
        setStockSucursal(existing.id, req.sucursalId, sedeStockNuevo);
        actualizados.push({ codigo, nombre: existing.nombre });
      } catch (err) {
        errores.push({ codigo, error: 'No se pudo guardar esta fila.' });
      }
    }

    return { creados: [], actualizados, errores };
  });

  res.json(resultado);
});

// POST /api/products/carga-masiva/precios { rows: [{ codigo, precio_unitario,
// precio_mayorista, precio_distribuidor }] }
// Solo toca los 3 precios de productos YA existentes, por código.
// Todo o nada (ver utils/cargaMasiva.js): si CUALQUIER fila tiene un error,
// no se guarda NADA.
router.post('/carga-masiva/precios', requireAccion('inventario', 'productos'), (req, res) => {
  const { rows } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows es requerido y debe tener al menos una fila.' });
  }

  const resultado = ejecutarTodoONada(() => {
    const actualizados = [];
    const errores = [];

    for (const r of rows) {
      const codigo = (r.codigo || '').toString().trim();
      if (!codigo) {
        errores.push({ codigo: '(vacío)', error: 'codigo es requerido.' });
        continue;
      }
      const existing = db.prepare('SELECT * FROM products WHERE codigo = ?').get(codigo);
      if (!existing) {
        errores.push({ codigo, error: 'No existe un producto con este código.' });
        continue;
      }
      const precioVenta = r.precio_venta === undefined || r.precio_venta === '' ? existing.precio_unitario : Number(r.precio_venta);
      const precioMayorista = r.precio_mayorista === undefined || r.precio_mayorista === '' ? null : Number(r.precio_mayorista);
      const precioDistribuidor = r.precio_distribuidor === undefined || r.precio_distribuidor === '' ? null : Number(r.precio_distribuidor);
      if (Number.isNaN(precioVenta) || (precioMayorista !== null && Number.isNaN(precioMayorista)) || (precioDistribuidor !== null && Number.isNaN(precioDistribuidor))) {
        errores.push({ codigo, error: 'precio_venta, precio_mayorista y precio_distribuidor deben ser numéricos.' });
        continue;
      }
      try {
        db.prepare('UPDATE products SET precio_unitario = ?, precio_mayorista = ?, precio_distribuidor = ? WHERE id = ?')
          .run(precioVenta, precioMayorista, precioDistribuidor, existing.id);
        actualizados.push({ codigo, nombre: existing.nombre });
      } catch (err) {
        errores.push({ codigo, error: 'No se pudo guardar esta fila.' });
      }
    }

    return { creados: [], actualizados, errores };
  });

  res.json(resultado);
});

// POST /api/products/stock-minimo-bulk { valor } — asigna el mismo stock
// mínimo a TODOS los productos activos (no servicios), de una sola vez.
// Pensado para darle un valor base a todo el catálogo cuando ningún
// producto tiene uno configurado todavía (sin stock_minimo, "stock bajo" y
// las compras sugeridas de ODIN no tienen de dónde salir) — no reemplaza
// poder ajustarlo más fino producto por producto si hace falta después.
router.post('/stock-minimo-bulk', requireAccion('inventario', 'productos'), (req, res) => {
  const valor = Number(req.body?.valor);
  if (!Number.isFinite(valor) || valor < 0) {
    return res.status(400).json({ error: 'valor debe ser un número mayor o igual a 0.' });
  }
  const resultado = db.prepare(
    "UPDATE products SET stock_minimo = ? WHERE activo = 1 AND tipo = 'producto'"
  ).run(valor);
  res.json({ actualizados: resultado.changes });
});

router.put('/:id', requireAccion('inventario', 'productos'), (req, res) => {
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado.' });
  const {
    codigo, codigo_barras, nombre, descripcion, categoria, marca, linea, unidad,
    afectacion_igv, control, tipo_inventario, tipo_clasificacion, subtipo_clasificacion,
    peso, favorito, precio_compra, precio_unitario, stock, palabras_clave, activo, proveedor_id, foto_data_url,
    metodo_trabajo,
  } = req.body || {};
  const lineaNormalizada = normalizarLinea(linea);
  if (lineaNormalizada && lineaNormalizada.error) {
    return res.status(400).json({ error: 'linea inválida — use "organic" o "fit" (o déjelo vacío).' });
  }
  const metodoTrabajoNormalizado = normalizarMetodoTrabajo(metodo_trabajo);
  if (metodoTrabajoNormalizado && metodoTrabajoNormalizado.error) {
    return res.status(400).json({ error: 'metodo_trabajo inválido — use "contado", "credito" o "consignacion" (o déjelo vacío).' });
  }
  if (foto_data_url && foto_data_url.length > FOTO_MAX_BYTES) {
    return res.status(400).json({ error: 'La foto es muy pesada. Usa una de menos de 900KB.' });
  }
  const unidadFinal = unidad ?? existing.unidad;
  const tipo = tipoDesdeUnidad(unidadFinal);

  // El campo "stock" del formulario es el stock de la sede activa (igual que
  // se muestra en la lista); el agregado se ajusta por la diferencia para no
  // perder de vista lo que hay en las demás sedes.
  let nuevoAgregado = existing.stock;
  if (tipo !== 'servicio' && stock !== undefined && existing.stock !== null) {
    const actualSede = getStockSucursal(req.params.id, req.sucursalId);
    const diferencia = Number(stock) - actualSede;
    nuevoAgregado = round2(existing.stock + diferencia);
  }

  db.prepare(
    `UPDATE products SET codigo = ?, codigo_barras = ?, nombre = ?, descripcion = ?, tipo = ?, categoria = ?, marca = ?, linea = ?, unidad = ?,
     afectacion_igv = ?, control = ?, tipo_inventario = ?, tipo_clasificacion = ?, subtipo_clasificacion = ?,
     peso = ?, favorito = ?, precio_compra = ?, precio_unitario = ?, stock = ?, palabras_clave = ?, activo = ?, proveedor_id = ?, foto_data_url = ?,
     metodo_trabajo = ?
     WHERE id = ?`
  ).run(
    codigo ?? existing.codigo,
    codigo_barras ?? existing.codigo_barras,
    nombre ?? existing.nombre,
    descripcion ?? existing.descripcion,
    tipo,
    categoria ?? existing.categoria,
    marca === undefined ? existing.marca : (marca === '' ? null : marca),
    lineaNormalizada === undefined ? existing.linea : lineaNormalizada,
    unidadFinal,
    afectacion_igv ?? existing.afectacion_igv,
    control ?? existing.control,
    tipo_inventario ?? existing.tipo_inventario,
    tipo_clasificacion ?? existing.tipo_clasificacion,
    subtipo_clasificacion ?? existing.subtipo_clasificacion,
    peso === undefined ? existing.peso : (peso === '' ? null : Number(peso)),
    favorito === undefined ? existing.favorito : (favorito ? 1 : 0),
    precio_compra === undefined ? existing.precio_compra : (precio_compra === '' ? null : Number(precio_compra)),
    precio_unitario !== undefined ? Number(precio_unitario) : existing.precio_unitario,
    tipo === 'servicio' ? null : nuevoAgregado,
    palabras_clave ?? existing.palabras_clave,
    activo !== undefined ? Number(activo) : existing.activo,
    proveedor_id === undefined ? existing.proveedor_id : (proveedor_id === '' ? null : Number(proveedor_id)),
    foto_data_url === undefined ? existing.foto_data_url : (foto_data_url === '' ? null : foto_data_url),
    metodoTrabajoNormalizado === undefined ? existing.metodo_trabajo : metodoTrabajoNormalizado,
    req.params.id
  );
  if (tipo !== 'servicio' && stock !== undefined) {
    setStockSucursal(req.params.id, req.sucursalId, Number(stock));
  }
  const row = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  res.json(conStockDeSede(row, req.sucursalId, true));
});

router.delete('/:id', requireAccion('inventario', 'productos'), (req, res) => {
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Producto no encontrado.' });
  // Soft delete para no romper historicos de facturas
  db.prepare('UPDATE products SET activo = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
