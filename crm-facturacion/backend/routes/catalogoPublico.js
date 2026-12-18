// Endpoint público de solo lectura para que una página web externa (fuera
// de este dominio) pueda mostrar catálogo y stock por sede sin sesión ni
// permisos. No hay ningún INSERT/UPDATE/DELETE en este archivo: solo SELECT.
const express = require('express');
const db = require('../db');
const tenantRegistry = require('../tenantRegistry');
const { resolveTenantDb } = require('../utils/tenant');

const router = express.Router();

router.get('/:ruc', (req, res) => {
  const { ruc } = req.params;
  const tenant = tenantRegistry.findTenant(ruc);
  if (!tenant) {
    // Misma excepción que en pagoPublico.js: la instalación base de este
    // despliegue nunca pasó por el registro de tenants hasta que Gerencia
    // guarda su RUC en Configuración.
    const empresaBase = db.runWithDb(db.openTenantDb(db.DEFAULT_DB_PATH), () =>
      db.prepare('SELECT ruc FROM empresa_config WHERE id = 1').get()
    );
    if (!empresaBase?.ruc || empresaBase.ruc !== ruc) {
      return res.status(404).json({ error: 'No se encontró ningún comercio con ese código.' });
    }
  } else if (tenant.estado !== 'aprobado') {
    return res.status(404).json({ error: 'No se encontró ningún comercio con ese código.' });
  }

  const tenantDb = resolveTenantDb(ruc);
  db.runWithDb(tenantDb, () => {
    const empresa = db.prepare('SELECT nombre_comercial, razon_social FROM empresa_config WHERE id = 1').get();

    const sedes = db.prepare('SELECT id, nombre FROM sucursales WHERE activo = 1 ORDER BY id').all();

    const productos = db.prepare(
      `SELECT id, codigo, nombre, categoria, marca, precio_unitario, foto_data_url
       FROM products
       WHERE activo = 1 AND tipo = 'producto'
       ORDER BY categoria, nombre`
    ).all();

    const stockRows = db.prepare(
      `SELECT ss.product_id, ss.sucursal_id, ss.stock
       FROM sucursal_stock ss
       JOIN sucursales s ON s.id = ss.sucursal_id
       WHERE s.activo = 1`
    ).all();

    const stockPorProducto = new Map();
    for (const row of stockRows) {
      if (!stockPorProducto.has(row.product_id)) stockPorProducto.set(row.product_id, {});
      stockPorProducto.get(row.product_id)[row.sucursal_id] = row.stock;
    }

    res.json({
      nombre_comercio: empresa?.nombre_comercial || empresa?.razon_social || 'Comercio',
      sedes,
      productos: productos.map((p) => ({
        codigo: p.codigo,
        nombre: p.nombre,
        categoria: p.categoria,
        marca: p.marca,
        precio: p.precio_unitario,
        foto: p.foto_data_url || null,
        stock_por_sede: stockPorProducto.get(p.id) || {},
      })),
    });
  });
});

module.exports = router;
