const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'gascontrol.db'));

// Enable WAL mode for better performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDB() {
  db.exec(`
    -- Bodegas
    CREATE TABLE IF NOT EXISTS warehouses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Productos (tipos de gas)
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      icon TEXT DEFAULT '📦',
      purchase_price REAL NOT NULL DEFAULT 0,
      sale_price REAL NOT NULL,
      price REAL NOT NULL,
      min_stock INTEGER DEFAULT 20,
      avg_consumption_days INTEGER DEFAULT 25,
      active INTEGER DEFAULT 1
    );

    -- Facturas de compra (proveedores)
    CREATE TABLE IF NOT EXISTS purchase_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL,
      supplier TEXT NOT NULL,
      date TEXT NOT NULL,
      subtotal REAL DEFAULT 0,
      tax REAL DEFAULT 0,
      total REAL NOT NULL,
      notes TEXT,
      status TEXT DEFAULT 'registrada',
      warehouse_id INTEGER DEFAULT 1,
      registered_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (warehouse_id) REFERENCES warehouses(id),
      FOREIGN KEY (registered_by) REFERENCES users(id)
    );

    -- Detalle de factura (productos comprados)
    CREATE TABLE IF NOT EXISTS purchase_invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      total REAL NOT NULL,
      FOREIGN KEY (invoice_id) REFERENCES purchase_invoices(id),
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    -- Stock en bodega
    CREATE TABLE IF NOT EXISTS warehouse_stock (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (warehouse_id) REFERENCES warehouses(id),
      FOREIGN KEY (product_id) REFERENCES products(id),
      UNIQUE(warehouse_id, product_id)
    );

    -- Camionetas
    CREATE TABLE IF NOT EXISTS trucks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      plate TEXT,
      warehouse_id INTEGER NOT NULL,
      zone TEXT,
      status TEXT DEFAULT 'en_bodega',
      FOREIGN KEY (warehouse_id) REFERENCES warehouses(id)
    );

    -- Usuarios (admin, choferes)
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'driver',
      truck_id INTEGER,
      phone TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (truck_id) REFERENCES trucks(id)
    );

    -- Carga de camionetas
    CREATE TABLE IF NOT EXISTS truck_loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      truck_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      loaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      loaded_by INTEGER,
      FOREIGN KEY (truck_id) REFERENCES trucks(id),
      FOREIGN KEY (product_id) REFERENCES products(id),
      FOREIGN KEY (loaded_by) REFERENCES users(id)
    );

    -- Stock actual en camioneta
    CREATE TABLE IF NOT EXISTS truck_stock (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      truck_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      loaded INTEGER NOT NULL DEFAULT 0,
      sold INTEGER NOT NULL DEFAULT 0,
      date TEXT NOT NULL,
      FOREIGN KEY (truck_id) REFERENCES trucks(id),
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    -- Clientes
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      address TEXT,
      zone TEXT,
      preferred_product_id INTEGER,
      avg_purchase_days INTEGER DEFAULT 25,
      total_purchases INTEGER DEFAULT 0,
      last_purchase_date TEXT,
      notes TEXT,
      type TEXT DEFAULT 'regular',
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (preferred_product_id) REFERENCES products(id)
    );

    -- Ventas
    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      truck_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      customer_id INTEGER,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      discount REAL DEFAULT 0,
      total REAL NOT NULL,
      payment_method TEXT NOT NULL,
      location TEXT,
      latitude REAL,
      longitude REAL,
      note TEXT,
      credit_status TEXT,
      sold_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (truck_id) REFERENCES trucks(id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (customer_id) REFERENCES customers(id),
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    -- Movimientos de bodega
    CREATE TABLE IF NOT EXISTS warehouse_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      detail TEXT,
      user_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (warehouse_id) REFERENCES warehouses(id),
      FOREIGN KEY (product_id) REFERENCES products(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Créditos pendientes
    CREATE TABLE IF NOT EXISTS credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER,
      customer_id INTEGER,
      amount REAL NOT NULL,
      type TEXT DEFAULT 'credito',
      status TEXT DEFAULT 'pendiente',
      due_date TEXT,
      paid_at DATETIME,
      issued_by INTEGER,
      collected_by INTEGER,
      collection_note TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (sale_id) REFERENCES sales(id),
      FOREIGN KEY (customer_id) REFERENCES customers(id),
      FOREIGN KEY (issued_by) REFERENCES users(id),
      FOREIGN KEY (collected_by) REFERENCES users(id)
    );

    -- Historial de cobros de créditos (auditoría)
    CREATE TABLE IF NOT EXISTS credit_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      credit_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      performed_by INTEGER NOT NULL,
      detail TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (credit_id) REFERENCES credits(id),
      FOREIGN KEY (performed_by) REFERENCES users(id)
    );

    -- Cierres de día
    CREATE TABLE IF NOT EXISTS daily_closings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      truck_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      total_loaded INTEGER,
      total_sold INTEGER,
      total_returned INTEGER,
      total_cash REAL DEFAULT 0,
      total_card REAL DEFAULT 0,
      total_transfer REAL DEFAULT 0,
      total_credit REAL DEFAULT 0,
      total_coupon REAL DEFAULT 0,
      total_benefit REAL DEFAULT 0,
      total_amount REAL DEFAULT 0,
      closed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (truck_id) REFERENCES trucks(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Importaciones de WhatsApp
    CREATE TABLE IF NOT EXISTS whatsapp_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT,
      total_lines INTEGER,
      customers_found INTEGER,
      imported_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Migrations for existing databases
  try { db.exec('ALTER TABLE credits ADD COLUMN issued_by INTEGER REFERENCES users(id)'); } catch(e) {}
  try { db.exec('ALTER TABLE credits ADD COLUMN collected_by INTEGER REFERENCES users(id)'); } catch(e) {}
  try { db.exec('ALTER TABLE credits ADD COLUMN collection_note TEXT'); } catch(e) {}
  try { db.exec(`CREATE TABLE IF NOT EXISTS credit_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    credit_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    performed_by INTEGER NOT NULL,
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (credit_id) REFERENCES credits(id),
    FOREIGN KEY (performed_by) REFERENCES users(id)
  )`); } catch(e) {}

  // Seed initial data if empty
  const count = db.prepare('SELECT COUNT(*) as c FROM warehouses').get();
  if (count.c === 0) {
    seedData();
  }
}

function seedData() {
  const bcrypt = require('bcryptjs');

  // Warehouse
  db.prepare('INSERT INTO warehouses (name, address) VALUES (?, ?)').run('Bodega Central', 'Av. Industrial 456');

  // Products: [code, name, icon, purchase_price, sale_price, min_stock, avg_days]
  const products = [
    ['gas5', 'Gas 5 kg', '🔵', 5500, 8500, 30, 15],
    ['gas11', 'Gas 11 kg', '🟢', 10000, 15000, 50, 25],
    ['gas15', 'Gas 15 kg', '🟡', 13500, 19500, 40, 30],
    ['gas45', 'Gas 45 kg', '🔴', 38000, 55000, 15, 60],
  ];
  const insertProd = db.prepare('INSERT INTO products (code, name, icon, purchase_price, sale_price, price, min_stock, avg_consumption_days) VALUES (?,?,?,?,?,?,?,?)');
  products.forEach(p => insertProd.run(p[0], p[1], p[2], p[3], p[4], p[4], p[5], p[6]));

  // Initial stock
  const insertStock = db.prepare('INSERT INTO warehouse_stock (warehouse_id, product_id, quantity) VALUES (?,?,?)');
  insertStock.run(1, 1, 150);
  insertStock.run(1, 2, 200);
  insertStock.run(1, 3, 180);
  insertStock.run(1, 4, 50);

  // Trucks
  const zones = ['Zona Norte', 'Zona Sur', 'Zona Centro', 'Zona Este', 'Zona Oeste', 'Zona Industrial'];
  const insertTruck = db.prepare('INSERT INTO trucks (name, plate, warehouse_id, zone) VALUES (?,?,?,?)');
  for (let i = 1; i <= 6; i++) {
    insertTruck.run(`Camioneta ${String(i).padStart(2, '0')}`, `ABC-${100 + i}`, 1, zones[i - 1]);
  }

  // Users - Roles: owner (superadmin), manager (gerente), administrative (administrativa), driver (chofer)
  const hash = bcrypt.hashSync('1234', 10);
  const insertUser = db.prepare('INSERT INTO users (username, password, name, role, truck_id, phone) VALUES (?,?,?,?,?,?)');
  insertUser.run('owner', hash, 'Dueño Principal', 'owner', null, '555-0000');
  insertUser.run('gerente', hash, 'Gerente General', 'manager', null, '555-0010');
  insertUser.run('admin', hash, 'Administrativa', 'administrative', null, '555-0020');
  const drivers = ['Carlos M.', 'Pedro R.', 'Luis A.', 'Miguel S.', 'Jorge V.', 'Andrés T.'];
  drivers.forEach((d, i) => {
    insertUser.run(d.toLowerCase().replace(/[\s\.]/g, ''), hash, d, 'driver', i + 1, `555-${String(i + 1).padStart(4, '0')}`);
  });

  // Sample customers
  const insertCust = db.prepare('INSERT INTO customers (name, phone, zone, preferred_product_id, avg_purchase_days, total_purchases, last_purchase_date, type) VALUES (?,?,?,?,?,?,?,?)');
  const custs = [
    ['María González', '555-0101', 'Zona Norte', 2, 28, 12, '2026-02-15', 'regular'],
    ['Juan Pérez', '555-0102', 'Zona Sur', 3, 30, 8, '2026-03-10', 'regular'],
    ['Ana López', '555-0103', 'Zona Centro', 2, 22, 15, '2026-03-01', 'regular'],
    ['Carlos Ruiz', '555-0104', 'Zona Este', 4, 55, 6, '2026-01-20', 'regular'],
    ['Rosa Martínez', '555-0105', 'Zona Norte', 1, 14, 20, '2026-03-12', 'regular'],
    ['Comedor Comunitario Sol', '555-0201', 'Zona Centro', 4, 15, 24, '2026-03-05', 'comunidad'],
    ['Junta Vecinos La Paz', '555-0202', 'Zona Norte', 3, 21, 16, '2026-02-20', 'comunidad'],
    ['Restaurante El Sabor', '555-0301', 'Zona Centro', 4, 10, 30, '2026-03-06', 'comercial'],
  ];
  custs.forEach(c => insertCust.run(...c));

  console.log('✅ Base de datos inicializada con datos de ejemplo');
}

module.exports = { db, initDB };
