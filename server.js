const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const { db, initDB } = require('./database');
const { parseWhatsAppChat } = require('./whatsapp-parser');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'gascontrol-secret-key-cambiar-en-produccion';

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// File upload for WhatsApp chats
const upload = multer({ dest: 'uploads/', limits: { fileSize: 100 * 1024 * 1024 } }); // 100MB max

// Initialize database
initDB();

// ========== AUTH & ROLES ==========
// Role hierarchy: owner > manager > administrative > driver
const ROLE_LEVELS = { owner: 4, manager: 3, administrative: 2, driver: 1 };
// Legacy mapping for existing 'admin' role in DB
function normalizeRole(role) {
  if (role === 'admin') return 'owner'; // backward compat
  return role;
}

function auth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token requerido' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    req.user.role = normalizeRole(req.user.role);
    next();
  } catch (e) {
    res.status(401).json({ error: 'Token inválido' });
  }
}

// Middleware: require minimum role level
function requireRole(...roles) {
  return (req, res, next) => {
    const userLevel = ROLE_LEVELS[req.user.role] || 0;
    const minLevel = Math.min(...roles.map(r => ROLE_LEVELS[r] || 0));
    if (userLevel >= minLevel) return next();
    res.status(403).json({ error: 'No tienes permisos para esta acción' });
  };
}

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }
  const role = normalizeRole(user.role);
  const token = jwt.sign({ id: user.id, role, name: user.name, truck_id: user.truck_id }, JWT_SECRET, { expiresIn: '24h' });
  res.json({ token, user: { id: user.id, name: user.name, role, truck_id: user.truck_id } });
});

// ========== FILTROS DE FECHA ==========
// Los endpoints de consulta aceptan:
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD  rango de fechas (inclusivo)
//   ?date=YYYY-MM-DD                un solo día (compatibilidad)
//   ?all=1                          sin filtro de fecha
//   ?tz=<minutos>                   Date.getTimezoneOffset() del navegador, para
//                                   que el día se corte a medianoche local y no UTC
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function tzMinutes(query) {
  const n = parseInt(query.tz, 10);
  return Number.isInteger(n) && Math.abs(n) <= 840 ? n : 0;
}

// Expresión SQL del día calendario de una columna de timestamp, en la zona del cliente.
function dayExpr(col, tz) {
  if (!tz) return `DATE(${col})`;
  const m = -tz;
  return `DATE(${col}, '${m > 0 ? '+' : ''}${m} minutes')`;
}

function localToday(tz) {
  return new Date(Date.now() - tz * 60000).toISOString().slice(0, 10);
}

// Resuelve los parámetros de fecha en { from, to, tz, day } donde day(col)
// construye la expresión SQL del día. from/to en null = sin filtro.
function dateFilter(query = {}, { fallbackToday = false } = {}) {
  const tz = tzMinutes(query);
  const day = col => dayExpr(col, tz);
  const valid = v => (ISO_DATE.test(v || '') ? v : null);

  if (query.all === '1' || query.all === 'true') return { from: null, to: null, tz, day };

  let from = valid(query.from) || valid(query.date);
  let to = valid(query.to) || valid(query.date);
  if (!from && !to && fallbackToday) from = to = localToday(tz);
  from = from || to;
  to = to || from;
  if (from && to && from > to) [from, to] = [to, from];
  return { from: from || null, to: to || null, tz, day };
}

// ========== PRODUCTS ==========
app.get('/api/products', auth, (req, res) => {
  res.json(db.prepare('SELECT * FROM products WHERE active = 1').all());
});

app.put('/api/products/:id', auth, requireRole('administrative'), (req, res) => {
  const { purchase_price, sale_price, min_stock, avg_consumption_days } = req.body;
  db.prepare('UPDATE products SET purchase_price = ?, sale_price = ?, price = ?, min_stock = ?, avg_consumption_days = ? WHERE id = ?')
    .run(purchase_price, sale_price, sale_price, min_stock, avg_consumption_days, req.params.id);
  res.json({ ok: true });
});

// ========== PURCHASE INVOICES (FACTURAS DE COMPRA) ==========
app.get('/api/invoices', auth, (req, res) => {
  const f = dateFilter(req.query);
  const params = [];
  // pi.date ya es 'YYYY-MM-DD', se compara directo (sin ajuste de zona horaria)
  let where = '';
  if (f.from) { where = 'AND pi.date BETWEEN ? AND ?'; params.push(f.from, f.to); }

  const invoices = db.prepare(`
    SELECT pi.*, u.name as registered_by_name, w.name as warehouse_name
    FROM purchase_invoices pi
    LEFT JOIN users u ON u.id = pi.registered_by
    LEFT JOIN warehouses w ON w.id = pi.warehouse_id
    WHERE 1=1 ${where}
    ORDER BY pi.date DESC, pi.created_at DESC
  `).all(...params);
  // Get items for each invoice
  invoices.forEach(inv => {
    inv.items = db.prepare(`
      SELECT pii.*, p.name as product_name, p.icon, p.code
      FROM purchase_invoice_items pii
      JOIN products p ON p.id = pii.product_id
      WHERE pii.invoice_id = ?
    `).all(inv.id);
  });
  res.json(invoices);
});

app.post('/api/invoices', auth, requireRole('administrative'), (req, res) => {
  const { invoice_number, supplier, date, tax = 0, notes, warehouse_id = 1, items } = req.body;
  // items: [{product_id, quantity, unit_price}]

  if (!items || items.length === 0) return res.status(400).json({ error: 'La factura debe tener al menos un producto' });
  if (!invoice_number || !supplier) return res.status(400).json({ error: 'Número de factura y proveedor son requeridos' });

  const transaction = db.transaction(() => {
    // Calculate totals
    let subtotal = 0;
    items.forEach(item => { subtotal += item.quantity * item.unit_price; });
    const total = subtotal + tax;

    // Insert invoice
    const result = db.prepare(`
      INSERT INTO purchase_invoices (invoice_number, supplier, date, subtotal, tax, total, notes, warehouse_id, registered_by)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(invoice_number, supplier, date, subtotal, tax, total, notes, warehouse_id, req.user.id);

    const invoiceId = result.lastInsertRowid;

    // Insert items and update warehouse stock
    items.forEach(item => {
      if (item.quantity <= 0) return;
      const itemTotal = item.quantity * item.unit_price;

      // Insert invoice item
      db.prepare('INSERT INTO purchase_invoice_items (invoice_id, product_id, quantity, unit_price, total) VALUES (?,?,?,?,?)')
        .run(invoiceId, item.product_id, item.quantity, item.unit_price, itemTotal);

      // Add to warehouse stock
      db.prepare(`
        INSERT INTO warehouse_stock (warehouse_id, product_id, quantity) VALUES (?, ?, ?)
        ON CONFLICT(warehouse_id, product_id) DO UPDATE SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP
      `).run(warehouse_id, item.product_id, item.quantity, item.quantity);

      // Record movement
      const product = db.prepare('SELECT name FROM products WHERE id = ?').get(item.product_id);
      db.prepare('INSERT INTO warehouse_movements (warehouse_id, product_id, type, quantity, detail, user_id) VALUES (?,?,?,?,?,?)')
        .run(warehouse_id, item.product_id, 'ingreso', item.quantity, `Factura #${invoice_number} - ${supplier}`, req.user.id);

      // Update product purchase price if different
      db.prepare('UPDATE products SET purchase_price = ? WHERE id = ? AND purchase_price != ?')
        .run(item.unit_price, item.product_id, item.unit_price);
    });

    return { id: invoiceId, total };
  });

  try {
    const result = transaction();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/invoices/:id', auth, (req, res) => {
  const invoice = db.prepare('SELECT * FROM purchase_invoices WHERE id = ?').get(req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Factura no encontrada' });
  invoice.items = db.prepare(`
    SELECT pii.*, p.name as product_name, p.icon
    FROM purchase_invoice_items pii
    JOIN products p ON p.id = pii.product_id
    WHERE pii.invoice_id = ?
  `).all(invoice.id);
  res.json(invoice);
});

// ========== WAREHOUSE ==========
app.get('/api/warehouse/stock', auth, (req, res) => {
  const warehouseId = req.query.warehouse_id || 1;
  const stock = db.prepare(`
    SELECT ws.*, p.code, p.name, p.icon, p.price, p.min_stock
    FROM warehouse_stock ws
    JOIN products p ON p.id = ws.product_id
    WHERE ws.warehouse_id = ?
  `).all(warehouseId);
  res.json(stock);
});

app.post('/api/warehouse/stock/add', auth, (req, res) => {
  const { warehouse_id = 1, product_id, quantity, detail } = req.body;
  // Update stock
  db.prepare(`
    INSERT INTO warehouse_stock (warehouse_id, product_id, quantity) VALUES (?, ?, ?)
    ON CONFLICT(warehouse_id, product_id) DO UPDATE SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP
  `).run(warehouse_id, product_id, quantity, quantity);
  // Record movement
  db.prepare('INSERT INTO warehouse_movements (warehouse_id, product_id, type, quantity, detail, user_id) VALUES (?,?,?,?,?,?)')
    .run(warehouse_id, product_id, 'ingreso', quantity, detail || 'Ingreso manual', req.user.id);
  res.json({ ok: true });
});

app.get('/api/warehouse/movements', auth, (req, res) => {
  const warehouseId = req.query.warehouse_id || 1;
  const f = dateFilter(req.query, { fallbackToday: true });
  const params = [warehouseId];
  let where = '';
  if (f.from) { where = `AND ${f.day('wm.created_at')} BETWEEN ? AND ?`; params.push(f.from, f.to); }

  const movements = db.prepare(`
    SELECT wm.*, p.name as product_name, p.icon, u.name as user_name
    FROM warehouse_movements wm
    JOIN products p ON p.id = wm.product_id
    LEFT JOIN users u ON u.id = wm.user_id
    WHERE wm.warehouse_id = ? ${where}
    ORDER BY wm.created_at DESC
  `).all(...params);
  res.json(movements);
});

// ========== TRUCKS ==========
app.get('/api/trucks', auth, (req, res) => {
  const trucks = db.prepare(`
    SELECT t.*, u.name as driver_name, u.id as driver_id
    FROM trucks t
    LEFT JOIN users u ON u.truck_id = t.id AND u.role = 'driver'
  `).all();

  const today = new Date().toISOString().slice(0, 10);
  trucks.forEach(t => {
    t.stock = db.prepare('SELECT ts.*, p.name as product_name, p.icon, p.code FROM truck_stock ts JOIN products p ON p.id = ts.product_id WHERE ts.truck_id = ? AND ts.date = ?').all(t.id, today);
    // Calculate today's sales
    const salesData = db.prepare(`
      SELECT COALESCE(SUM(total), 0) as total_sales, COALESCE(SUM(quantity), 0) as total_qty,
      COALESCE(SUM(CASE WHEN payment_method='efectivo' THEN total ELSE 0 END), 0) as cash,
      COALESCE(SUM(CASE WHEN payment_method='tarjeta' THEN total ELSE 0 END), 0) as card,
      COALESCE(SUM(CASE WHEN payment_method='transferencia' THEN total ELSE 0 END), 0) as transfer,
      COALESCE(SUM(CASE WHEN payment_method='credito' THEN total ELSE 0 END), 0) as credit
      FROM sales WHERE truck_id = ? AND DATE(sold_at) = ?
    `).get(t.id, today);
    t.sales = salesData;
  });

  res.json(trucks);
});

app.post('/api/trucks/:id/load', auth, (req, res) => {
  const truckId = req.params.id;
  const { items, warehouse_id = 1 } = req.body; // items: [{product_id, quantity}]
  const today = new Date().toISOString().slice(0, 10);

  const loadStmt = db.prepare('INSERT INTO truck_loads (truck_id, product_id, quantity, loaded_by) VALUES (?,?,?,?)');
  const stockStmt = db.prepare(`
    INSERT INTO truck_stock (truck_id, product_id, loaded, sold, date) VALUES (?,?,?,0,?)
    ON CONFLICT DO NOTHING
  `);
  const updateStockStmt = db.prepare('UPDATE truck_stock SET loaded = loaded + ? WHERE truck_id = ? AND product_id = ? AND date = ?');
  const whStmt = db.prepare('UPDATE warehouse_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE warehouse_id = ? AND product_id = ?');
  const movStmt = db.prepare('INSERT INTO warehouse_movements (warehouse_id, product_id, type, quantity, detail, user_id) VALUES (?,?,?,?,?,?)');

  const transaction = db.transaction(() => {
    const truck = db.prepare('SELECT name FROM trucks WHERE id = ?').get(truckId);
    items.forEach(item => {
      if (item.quantity <= 0) return;
      // Check warehouse stock
      const ws = db.prepare('SELECT quantity FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?').get(warehouse_id, item.product_id);
      if (!ws || ws.quantity < item.quantity) throw new Error(`Stock insuficiente para producto ${item.product_id}`);

      loadStmt.run(truckId, item.product_id, item.quantity, req.user.id);
      stockStmt.run(truckId, item.product_id, 0, today);
      updateStockStmt.run(item.quantity, truckId, item.product_id, today);
      whStmt.run(item.quantity, warehouse_id, item.product_id);
      movStmt.run(warehouse_id, item.product_id, 'salida', item.quantity, `Carga ${truck.name}`, req.user.id);
    });
    db.prepare('UPDATE trucks SET status = ? WHERE id = ?').run('en_ruta', truckId);
  });

  try {
    transaction();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ========== SALES ==========
app.post('/api/sales', auth, (req, res) => {
  const { truck_id, product_id, quantity, discount = 0, payment_method, location, latitude, longitude, note, customer_id, customer_name, customer_phone } = req.body;
  const today = new Date().toISOString().slice(0, 10);

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(product_id);
  if (!product) return res.status(400).json({ error: 'Producto no encontrado' });

  let total = product.price * quantity - discount;
  if (payment_method === 'beneficio') total = 0;

  const transaction = db.transaction(() => {
    // Check truck stock
    const ts = db.prepare('SELECT * FROM truck_stock WHERE truck_id = ? AND product_id = ? AND date = ?').get(truck_id, product_id, today);
    const available = ts ? ts.loaded - ts.sold : 0;
    if (quantity > available) throw new Error('Stock insuficiente en camioneta');

    // Handle customer
    let custId = customer_id;
    if (!custId && customer_name) {
      // Try to find existing customer
      const existing = db.prepare('SELECT id FROM customers WHERE LOWER(name) = LOWER(?)').get(customer_name);
      if (existing) {
        custId = existing.id;
      } else {
        const result = db.prepare('INSERT INTO customers (name, phone, preferred_product_id, type) VALUES (?,?,?,?)').run(customer_name, customer_phone || '', product_id, payment_method === 'beneficio' ? 'comunidad' : 'regular');
        custId = result.lastInsertRowid;
      }
    }

    // Insert sale
    const saleResult = db.prepare(`
      INSERT INTO sales (truck_id, user_id, customer_id, product_id, quantity, unit_price, discount, total, payment_method, location, latitude, longitude, note, credit_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(truck_id, req.user.id, custId, product_id, quantity, product.price, discount, total, payment_method, location, latitude, longitude, note, (payment_method === 'credito' ? 'pendiente' : null));

    // Update truck stock
    db.prepare('UPDATE truck_stock SET sold = sold + ? WHERE truck_id = ? AND product_id = ? AND date = ?').run(quantity, truck_id, product_id, today);

    // Update customer stats
    if (custId) {
      db.prepare('UPDATE customers SET total_purchases = total_purchases + 1, last_purchase_date = ?, preferred_product_id = ? WHERE id = ?').run(today, product_id, custId);
    }

    // If credit or benefit, create credit record with issued_by
    if (payment_method === 'credito' || payment_method === 'beneficio') {
      db.prepare('INSERT INTO credits (sale_id, customer_id, amount, type, status, issued_by) VALUES (?,?,?,?,?,?)').run(saleResult.lastInsertRowid, custId, total, payment_method, payment_method === 'beneficio' ? 'beneficio' : 'pendiente', req.user.id);
    }

    return saleResult.lastInsertRowid;
  });

  try {
    const saleId = transaction();
    res.json({ ok: true, sale_id: saleId, total });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/sales', auth, (req, res) => {
  const f = dateFilter(req.query, { fallbackToday: true });
  let query = `
    SELECT s.*, p.name as product_name, p.icon, p.code, t.name as truck_name, u.name as user_name, c.name as customer_name
    FROM sales s
    JOIN products p ON p.id = s.product_id
    JOIN trucks t ON t.id = s.truck_id
    JOIN users u ON u.id = s.user_id
    LEFT JOIN customers c ON c.id = s.customer_id
    WHERE 1=1
  `;
  const params = [];
  if (f.from) { query += ` AND ${f.day('s.sold_at')} BETWEEN ? AND ?`; params.push(f.from, f.to); }
  if (req.query.truck_id) { query += ' AND s.truck_id = ?'; params.push(req.query.truck_id); }
  if (req.query.payment_method) { query += ' AND s.payment_method = ?'; params.push(req.query.payment_method); }
  query += ' ORDER BY s.sold_at DESC';
  res.json(db.prepare(query).all(...params));
});

// ========== CUSTOMERS / TRAFFIC LIGHT ==========
app.get('/api/customers', auth, (req, res) => {
  const customers = db.prepare(`
    SELECT c.*, p.name as product_name, p.icon as product_icon, p.code as product_code
    FROM customers c
    LEFT JOIN products p ON p.id = c.preferred_product_id
    WHERE c.active = 1
    ORDER BY c.last_purchase_date ASC
  `).all();

  // Calculate traffic light
  const today = new Date();
  customers.forEach(c => {
    if (c.last_purchase_date) {
      const last = new Date(c.last_purchase_date);
      const daysSince = Math.floor((today - last) / (1000 * 60 * 60 * 24));
      const remaining = (c.avg_purchase_days || 25) - daysSince;
      const pct = daysSince / (c.avg_purchase_days || 25);

      if (pct >= 1) {
        c.traffic_light = 'red';
        c.traffic_label = 'SIN GAS';
        c.traffic_desc = `Venció hace ${Math.abs(remaining)} días`;
        c.urgency = 3;
      } else if (pct >= 0.75) {
        c.traffic_light = 'yellow';
        c.traffic_label = 'POR ACABARSE';
        c.traffic_desc = `~${remaining} días restantes`;
        c.urgency = 2;
      } else {
        c.traffic_light = 'green';
        c.traffic_label = 'OK';
        c.traffic_desc = `~${remaining} días restantes`;
        c.urgency = 1;
      }
      c.days_since = daysSince;
      c.days_remaining = remaining;
    } else {
      c.traffic_light = 'gray';
      c.traffic_label = 'SIN DATOS';
      c.traffic_desc = 'Sin historial';
      c.urgency = 0;
    }
  });

  // Sort by urgency (most urgent first)
  customers.sort((a, b) => b.urgency - a.urgency || (a.days_remaining || 999) - (b.days_remaining || 999));
  res.json(customers);
});

app.post('/api/customers', auth, (req, res) => {
  const { name, phone, address, zone, preferred_product_id, avg_purchase_days, type, notes } = req.body;
  const result = db.prepare('INSERT INTO customers (name, phone, address, zone, preferred_product_id, avg_purchase_days, type, notes) VALUES (?,?,?,?,?,?,?,?)')
    .run(name, phone, address, zone, preferred_product_id, avg_purchase_days || 25, type || 'regular', notes);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.put('/api/customers/:id', auth, (req, res) => {
  const { name, phone, address, zone, preferred_product_id, avg_purchase_days, type, notes } = req.body;
  db.prepare('UPDATE customers SET name=?, phone=?, address=?, zone=?, preferred_product_id=?, avg_purchase_days=?, type=?, notes=? WHERE id=?')
    .run(name, phone, address, zone, preferred_product_id, avg_purchase_days, type, notes, req.params.id);
  res.json({ ok: true });
});

// ========== CREDITS ==========
app.get('/api/credits', auth, (req, res) => {
  const status = req.query.status; // optional filter: pendiente, pagado, all
  const f = dateFilter(req.query);
  const params = [];
  let where = '';
  if (status && status !== 'all') { where += ' AND cr.status = ?'; params.push(status); }
  if (f.from) { where += ` AND ${f.day('cr.created_at')} BETWEEN ? AND ?`; params.push(f.from, f.to); }

  const credits = db.prepare(`
    SELECT cr.*, c.name as customer_name, c.phone as customer_phone, p.name as product_name, p.icon as product_icon,
      iu.name as issued_by_name, cu.name as collected_by_name,
      t.name as truck_name, s.sold_at as sale_date
    FROM credits cr
    LEFT JOIN customers c ON c.id = cr.customer_id
    LEFT JOIN sales s ON s.id = cr.sale_id
    LEFT JOIN products p ON p.id = s.product_id
    LEFT JOIN trucks t ON t.id = s.truck_id
    LEFT JOIN users iu ON iu.id = cr.issued_by
    LEFT JOIN users cu ON cu.id = cr.collected_by
    WHERE 1=1 ${where}
    ORDER BY CASE cr.status WHEN 'pendiente' THEN 0 ELSE 1 END, cr.created_at DESC
  `).all(...params);
  res.json(credits);
});

app.get('/api/credits/:id/history', auth, (req, res) => {
  const history = db.prepare(`
    SELECT ch.*, u.name as performed_by_name
    FROM credit_history ch
    LEFT JOIN users u ON u.id = ch.performed_by
    WHERE ch.credit_id = ?
    ORDER BY ch.created_at DESC
  `).all(req.params.id);
  res.json(history);
});

app.put('/api/credits/:id/pay', auth, (req, res) => {
  const { note } = req.body || {};
  const credit = db.prepare('SELECT * FROM credits WHERE id = ?').get(req.params.id);
  if (!credit) return res.status(404).json({ error: 'Crédito no encontrado' });
  if (credit.status === 'pagado') return res.status(400).json({ error: 'Este crédito ya fue cobrado' });

  // Drivers can only collect credits they issued; administrative+ can collect any
  const userLevel = ROLE_LEVELS[req.user.role] || 0;
  if (userLevel < ROLE_LEVELS['administrative'] && credit.issued_by !== req.user.id) {
    return res.status(403).json({ error: 'Solo puedes cobrar créditos que tú otorgaste. Un administrador puede cobrar cualquier crédito.' });
  }

  const transaction = db.transaction(() => {
    db.prepare('UPDATE credits SET status = ?, paid_at = CURRENT_TIMESTAMP, collected_by = ?, collection_note = ? WHERE id = ?')
      .run('pagado', req.user.id, note || null, req.params.id);

    // Record in audit history
    db.prepare('INSERT INTO credit_history (credit_id, action, performed_by, detail) VALUES (?,?,?,?)')
      .run(req.params.id, 'cobro', req.user.id, note || `Cobrado por ${req.user.name}`);

    // Update sale credit_status
    if (credit.sale_id) {
      db.prepare('UPDATE sales SET credit_status = ? WHERE id = ?').run('pagado', credit.sale_id);
    }
  });

  try {
    transaction();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/credits/:id/cancel', auth, requireRole('administrative'), (req, res) => {
  const { note } = req.body || {};
  const credit = db.prepare('SELECT * FROM credits WHERE id = ?').get(req.params.id);
  if (!credit) return res.status(404).json({ error: 'Crédito no encontrado' });

  const transaction = db.transaction(() => {
    db.prepare('UPDATE credits SET status = ?, collection_note = ? WHERE id = ?')
      .run('anulado', note || 'Anulado', req.params.id);
    db.prepare('INSERT INTO credit_history (credit_id, action, performed_by, detail) VALUES (?,?,?,?)')
      .run(req.params.id, 'anulacion', req.user.id, note || `Anulado por ${req.user.name}`);
  });

  try {
    transaction();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ========== USER MANAGEMENT ==========
app.get('/api/users', auth, requireRole('administrative'), (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.username, u.name, u.role, u.truck_id, u.phone, u.active, u.created_at, t.name as truck_name
    FROM users u
    LEFT JOIN trucks t ON t.id = u.truck_id
    ORDER BY CASE u.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'administrative' THEN 2 WHEN 'admin' THEN 0 ELSE 3 END, u.name
  `).all();
  // Normalize roles for frontend
  users.forEach(u => { u.role = normalizeRole(u.role); });
  res.json(users);
});

app.post('/api/users', auth, requireRole('manager'), (req, res) => {
  const { username, password, name, role, truck_id, phone } = req.body;
  if (!username || !password || !name || !role) return res.status(400).json({ error: 'Campos requeridos: usuario, contraseña, nombre, rol' });

  // Can't create users with higher role than yourself
  const userLevel = ROLE_LEVELS[req.user.role] || 0;
  const newLevel = ROLE_LEVELS[role] || 0;
  if (newLevel >= userLevel) return res.status(403).json({ error: 'No puedes crear usuarios con un rol igual o superior al tuyo' });

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) return res.status(400).json({ error: 'Ese nombre de usuario ya existe' });

  const hash = bcrypt.hashSync(password, 10);
  const result = db.prepare('INSERT INTO users (username, password, name, role, truck_id, phone) VALUES (?,?,?,?,?,?)')
    .run(username, hash, name, role, truck_id || null, phone || '');
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.put('/api/users/:id', auth, requireRole('manager'), (req, res) => {
  const { name, role, truck_id, phone, active, password } = req.body;
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Usuario no encontrado' });

  // Can't edit users with same or higher role (except yourself)
  const userLevel = ROLE_LEVELS[req.user.role] || 0;
  const targetLevel = ROLE_LEVELS[normalizeRole(target.role)] || 0;
  if (targetLevel >= userLevel && target.id !== req.user.id) {
    return res.status(403).json({ error: 'No puedes editar usuarios con rol igual o superior al tuyo' });
  }

  if (name) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, req.params.id);
  if (role) {
    const newLevel = ROLE_LEVELS[role] || 0;
    if (newLevel >= userLevel) return res.status(403).json({ error: 'No puedes asignar un rol igual o superior al tuyo' });
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  }
  if (truck_id !== undefined) db.prepare('UPDATE users SET truck_id = ? WHERE id = ?').run(truck_id || null, req.params.id);
  if (phone !== undefined) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.params.id);
  if (active !== undefined) db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, req.params.id);
  if (password) {
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, req.params.id);
  }
  res.json({ ok: true });
});

// ========== WHATSAPP IMPORT ==========
app.post('/api/whatsapp/parse', upload.single('file'), (req, res) => {
  let text;
  if (req.file) {
    text = fs.readFileSync(req.file.path, 'utf-8');
    fs.unlinkSync(req.file.path); // Clean up
  } else if (req.body.text) {
    text = req.body.text;
  } else {
    return res.status(400).json({ error: 'Se requiere un archivo o texto' });
  }

  const result = parseWhatsAppChat(text);
  res.json(result);
});

app.post('/api/whatsapp/import', auth, (req, res) => {
  const { customers: newCustomers } = req.body;
  let added = 0, updated = 0;

  const transaction = db.transaction(() => {
    for (const c of newCustomers) {
      // Check if customer exists
      const existing = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(c.name);
      // Get product ID
      const product = db.prepare('SELECT id FROM products WHERE code = ?').get(c.product || 'gas11');
      const productId = product ? product.id : 2;

      if (existing) {
        // Update if we have newer data
        if (c.lastPurchaseDate && (!existing.last_purchase_date || c.lastPurchaseDate > existing.last_purchase_date)) {
          db.prepare('UPDATE customers SET last_purchase_date = ?, total_purchases = total_purchases + ?, avg_purchase_days = ?, phone = COALESCE(NULLIF(?, ""), phone) WHERE id = ?')
            .run(c.lastPurchaseDate, c.totalPurchases || 0, c.avgDays || existing.avg_purchase_days, c.phone, existing.id);
          updated++;
        }
      } else {
        db.prepare('INSERT INTO customers (name, phone, preferred_product_id, avg_purchase_days, total_purchases, last_purchase_date, type) VALUES (?,?,?,?,?,?,?)')
          .run(c.name, c.phone || '', productId, c.avgDays || 25, c.totalPurchases || 1, c.lastPurchaseDate || null, 'regular');
        added++;
      }
    }

    // Record import
    db.prepare('INSERT INTO whatsapp_imports (total_lines, customers_found) VALUES (?,?)')
      .run(0, newCustomers.length);
  });

  transaction();
  res.json({ ok: true, added, updated });
});

// ========== DAILY CLOSING ==========
app.post('/api/closing', auth, (req, res) => {
  const { truck_id } = req.body;
  const today = new Date().toISOString().slice(0, 10);

  const transaction = db.transaction(() => {
    // Get truck stock
    const stock = db.prepare('SELECT * FROM truck_stock WHERE truck_id = ? AND date = ?').all(truck_id, today);
    let totalLoaded = 0, totalSold = 0, totalReturned = 0;
    stock.forEach(s => { totalLoaded += s.loaded; totalSold += s.sold; totalReturned += (s.loaded - s.sold); });

    // Get sales breakdown
    const salesData = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN payment_method='efectivo' THEN total ELSE 0 END), 0) as cash,
        COALESCE(SUM(CASE WHEN payment_method='tarjeta' THEN total ELSE 0 END), 0) as card,
        COALESCE(SUM(CASE WHEN payment_method='transferencia' THEN total ELSE 0 END), 0) as transfer,
        COALESCE(SUM(CASE WHEN payment_method='credito' THEN total ELSE 0 END), 0) as credit,
        COALESCE(SUM(CASE WHEN payment_method='cupon' THEN total ELSE 0 END), 0) as coupon,
        COALESCE(SUM(CASE WHEN payment_method='beneficio' THEN total ELSE 0 END), 0) as benefit,
        COALESCE(SUM(total), 0) as total
      FROM sales WHERE truck_id = ? AND DATE(sold_at) = ?
    `).get(truck_id, today);

    // Create closing record
    db.prepare(`INSERT INTO daily_closings (truck_id, user_id, date, total_loaded, total_sold, total_returned, total_cash, total_card, total_transfer, total_credit, total_coupon, total_benefit, total_amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(truck_id, req.user.id, today, totalLoaded, totalSold, totalReturned, salesData.cash, salesData.card, salesData.transfer, salesData.credit, salesData.coupon, salesData.benefit, salesData.total);

    // Return unsold to warehouse
    stock.forEach(s => {
      const returned = s.loaded - s.sold;
      if (returned > 0) {
        db.prepare('UPDATE warehouse_stock SET quantity = quantity + ? WHERE warehouse_id = 1 AND product_id = ?').run(returned, s.product_id);
        const product = db.prepare('SELECT name FROM products WHERE id = ?').get(s.product_id);
        const truck = db.prepare('SELECT name FROM trucks WHERE id = ?').get(truck_id);
        db.prepare('INSERT INTO warehouse_movements (warehouse_id, product_id, type, quantity, detail, user_id) VALUES (?,?,?,?,?,?)')
          .run(1, s.product_id, 'ingreso', returned, `Devolución ${truck.name}`, req.user.id);
      }
    });

    // Update truck status
    db.prepare('UPDATE trucks SET status = ? WHERE id = ?').run('en_bodega', truck_id);

    return { totalLoaded, totalSold, totalReturned, ...salesData };
  });

  try {
    const result = transaction();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ========== REPORTS ==========
app.get('/api/reports/daily', auth, (req, res) => {
  const f = dateFilter(req.query, { fallbackToday: true });
  // Fragmentos reutilizables: sin rango el reporte cubre todo el historial.
  const range = alias => (f.from ? `${f.day(alias)} BETWEEN ? AND ?` : '1=1');
  const p = f.from ? [f.from, f.to] : [];

  const summary = db.prepare(`
    SELECT
      COUNT(*) as total_sales,
      COALESCE(SUM(quantity), 0) as total_units,
      COALESCE(SUM(total), 0) as total_amount,
      COALESCE(SUM(CASE WHEN payment_method='efectivo' THEN total ELSE 0 END), 0) as cash,
      COALESCE(SUM(CASE WHEN payment_method='tarjeta' THEN total ELSE 0 END), 0) as card,
      COALESCE(SUM(CASE WHEN payment_method='transferencia' THEN total ELSE 0 END), 0) as transfer,
      COALESCE(SUM(CASE WHEN payment_method='credito' THEN total ELSE 0 END), 0) as credit,
      COALESCE(SUM(CASE WHEN payment_method='cupon' THEN total ELSE 0 END), 0) as coupon,
      COALESCE(SUM(CASE WHEN payment_method='beneficio' THEN total ELSE 0 END), 0) as benefit,
      COALESCE(SUM(discount), 0) as total_discounts
    FROM sales WHERE ${range('sold_at')}
  `).get(...p);

  const byTruck = db.prepare(`
    SELECT t.name as truck_name, u.name as driver_name,
      COALESCE(SUM(s.quantity), 0) as sold, COALESCE(SUM(s.total), 0) as amount,
      COALESCE(SUM(CASE WHEN s.payment_method='efectivo' THEN s.total ELSE 0 END), 0) as cash,
      COALESCE(SUM(CASE WHEN s.payment_method='tarjeta' THEN s.total ELSE 0 END), 0) as card,
      COALESCE(SUM(CASE WHEN s.payment_method='transferencia' THEN s.total ELSE 0 END), 0) as transfer
    FROM trucks t
    LEFT JOIN users u ON u.truck_id = t.id AND u.role = 'driver'
    LEFT JOIN sales s ON s.truck_id = t.id AND ${range('s.sold_at')}
    GROUP BY t.id ORDER BY amount DESC
  `).all(...p);

  const byProduct = db.prepare(`
    SELECT p.name, p.icon, COALESCE(SUM(s.quantity), 0) as sold, COALESCE(SUM(s.total), 0) as amount
    FROM products p
    LEFT JOIN sales s ON s.product_id = p.id AND ${range('s.sold_at')}
    GROUP BY p.id ORDER BY amount DESC
  `).all(...p);

  const byLocation = db.prepare(`
    SELECT location, COUNT(*) as count, SUM(quantity) as units, SUM(total) as amount
    FROM sales WHERE ${range('sold_at')} AND location IS NOT NULL AND TRIM(location) != ''
    GROUP BY location ORDER BY amount DESC
  `).all(...p);

  // Desglose día por día: es lo que hace útil un reporte de varios días.
  const byDay = db.prepare(`
    SELECT ${f.day('sold_at')} as day,
      COUNT(*) as sales, COALESCE(SUM(quantity), 0) as units, COALESCE(SUM(total), 0) as amount,
      COALESCE(SUM(CASE WHEN payment_method='efectivo' THEN total ELSE 0 END), 0) as cash,
      COALESCE(SUM(CASE WHEN payment_method='credito' THEN total ELSE 0 END), 0) as credit
    FROM sales WHERE ${range('sold_at')}
    GROUP BY day ORDER BY day DESC
  `).all(...p);

  res.json({ date: f.from, from: f.from, to: f.to, days: byDay.length, summary, byTruck, byProduct, byLocation, byDay });
});

// ========== DASHBOARD STATS ==========
app.get('/api/dashboard', auth, (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  // Las ventas se cortan al día local del usuario; truck_stock se indexa por la
  // fecha UTC con la que se grabó la carga, así que ese sigue usando `today`.
  const f = dateFilter(req.query, { fallbackToday: true });

  const warehouseStock = db.prepare('SELECT SUM(quantity) as total FROM warehouse_stock WHERE warehouse_id = 1').get();
  const truckStock = db.prepare('SELECT COALESCE(SUM(loaded - sold), 0) as total FROM truck_stock WHERE date = ?').get(today);
  const todaySales = db.prepare(`SELECT COALESCE(SUM(total), 0) as amount, COALESCE(SUM(quantity), 0) as units FROM sales WHERE ${f.day('sold_at')} = ?`).get(f.from);
  const urgentCustomers = db.prepare('SELECT COUNT(*) as c FROM customers WHERE active = 1 AND last_purchase_date IS NOT NULL').get();

  res.json({
    warehouseStock: warehouseStock?.total || 0,
    truckStock: truckStock?.total || 0,
    todaySalesAmount: todaySales?.amount || 0,
    todaySalesUnits: todaySales?.units || 0,
  });
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`
  🔥 ═══════════════════════════════════════════
  🔥  GasControl Pro - Servidor Iniciado
  🔥  Puerto: ${PORT}
  🔥  URL: http://localhost:${PORT}
  🔥 ═══════════════════════════════════════════

  👑 Dueño: usuario "owner" / clave "1234"
  👔 Gerente: usuario "gerente" / clave "1234"
  📋 Administrativa: usuario "admin" / clave "1234"
  🚛 Chofer: usuario "carlosm" / clave "1234"
  `);
});
