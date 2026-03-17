/**
 * WhatsApp Chat Parser - GasControl Pro
 * Parses exported WhatsApp .txt files from Lipigas Gasnor chats
 * Extracts: customer name, phone, address, product type, quantity, date
 *
 * Real order formats found in chats:
 *   "1x15 dirección teléfono nombre"
 *   "2×15 lugar teléfono"
 *   "1X15 NOMBRE \t TELÉFONO \t DIRECCIÓN \t ZONA"
 *   "1x45 dirección nombre teléfono instrucciones"
 *   "NOMBRE \t TELÉFONO \t DIRECCIÓN \t ZONA \t 1x11"
 *   "1x5. NOMBRE TELÉFONO DIRECCIÓN"
 *   "3x5 / 2x15 dirección nombre teléfono"
 */

function parseWhatsAppChat(text) {
  const lines = text.split('\n');
  const orders = [];
  const customerMap = new Map(); // key: normalized name or phone

  // WhatsApp message pattern: DD/MM/YYYY, HH:MM - Sender: message
  const msgPattern = /^(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*(?:a\.?\s*m\.?|p\.?\s*m\.?)?\s*-\s*([^:]+):\s*(.*)/;

  // Order pattern: NxKG (e.g., 1x15, 2×45, 1X11, 3x5)
  const orderPattern = /(\d+)\s*[xX×]\s*(\d+)/g;

  // Phone patterns (Chilean format)
  const phonePatterns = [
    /\+56\s*9\s*(\d[\d\s]{7,10}\d)/,           // +56 9 XXXX XXXX
    /(?<!\d)(9\d{8})(?!\d)/,                      // 9XXXXXXXX
    /(?<!\d)(9\s*\d{4}\s*\d{4})(?!\d)/,           // 9 XXXX XXXX
    /(?<!\d)(\d{9,10})(?!\d)/,                     // any 9-10 digit number
  ];

  let currentDate = '';
  let currentSender = '';
  let pendingOrderLine = null; // For multi-line orders

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    const m = trimmed.match(msgPattern);
    if (m) {
      currentDate = m[1];
      currentSender = m[3].trim();
      const message = m[4];

      // Skip system messages and multimedia
      if (currentSender.includes('cifrado') || message.includes('Multimedia omitido') ||
          message.includes('archivo adjunto') || message.includes('Eliminaste') ||
          message.includes('Se eliminó') || message === 'Esperando este mensaje') continue;

      // Only process messages from "Lipigas Gasnor" (the dispatcher)
      if (!currentSender.toLowerCase().includes('lipigas') && !currentSender.toLowerCase().includes('gasnor')) continue;

      // Check if this message contains an order (NxKG pattern)
      const orderMatches = [...message.matchAll(orderPattern)];
      if (orderMatches.length > 0) {
        processOrderMessage(currentDate, message, orderMatches);
        pendingOrderLine = null;
      } else {
        // Could be a continuation of a previous order or extra info
        // Store for potential next-line phone/name
        pendingOrderLine = { date: currentDate, sender: currentSender };
      }
    } else if (pendingOrderLine && currentSender.toLowerCase().includes('lipigas')) {
      // Continuation line (no timestamp) - might have phone or name
      const orderMatches = [...trimmed.matchAll(orderPattern)];
      if (orderMatches.length > 0) {
        processOrderMessage(pendingOrderLine.date, trimmed, orderMatches);
      } else if (orders.length > 0) {
        // Try to add info to last order
        enrichLastOrder(trimmed);
      }
    }
  }

  function processOrderMessage(date, message, orderMatches) {
    // Extract all NxKG items from this message
    for (const match of orderMatches) {
      const qty = parseInt(match[1]);
      const kg = parseInt(match[2]);

      // Determine product code
      let product;
      if (kg <= 5) product = 'gas5';
      else if (kg <= 11) product = 'gas11';
      else if (kg <= 15) product = 'gas15';
      else if (kg <= 50) product = 'gas45';
      else continue; // Not a gas product (could be address number)

      // Validate: quantity should be reasonable (1-20)
      if (qty < 1 || qty > 20) continue;

      // Extract phone from full message
      const phone = extractPhone(message);

      // Extract name from message
      const name = extractName(message, phone);

      // Extract address (the rest of the text after removing known parts)
      const address = extractAddress(message);

      orders.push({
        date: normalizeDate(date),
        quantity: qty,
        product: product,
        kg: kg,
        name: name,
        phone: phone,
        address: address,
        raw: message.substring(0, 200),
      });
    }
  }

  function extractPhone(text) {
    // Clean tabs
    const cleaned = text.replace(/\t/g, ' ');

    // Try +56 format first
    let m = cleaned.match(/\+56\s*9[\s\d]{8,12}/);
    if (m) return m[0].replace(/\s+/g, '').replace(/^(\+56)(9)/, '$1 $2 ');

    // Try 9XXXXXXXX format (Chilean mobile)
    m = cleaned.match(/(?<![0-9])9\s*(\d{4})\s*(\d{4})(?![0-9])/);
    if (m) return `9${m[1]}${m[2]}`;

    // Try any 9-digit number starting with 9
    m = cleaned.match(/(?<![0-9])(9\d{8})(?![0-9])/);
    if (m) return m[1];

    // Try longer numbers (could be with area code)
    m = cleaned.match(/(?<![0-9])(\d{9,10})(?![0-9])/);
    if (m) {
      // Make sure it's not part of an address or order
      const num = m[1];
      if (!cleaned.match(new RegExp(`\\d+\\s*[xX×]\\s*${num}`))) return num;
    }

    return '';
  }

  function extractName(text, phone) {
    const cleaned = text.replace(/\t/g, '  ');

    // Pattern 1: Tab-separated format "1X15 NOMBRE \t TELEFONO \t DIRECCION"
    const tabParts = text.split('\t').map(s => s.trim()).filter(s => s);
    if (tabParts.length >= 3) {
      // Find the part that looks like a name (not a number, not an address keyword, not the order)
      for (const part of tabParts) {
        if (part.match(/^\d+\s*[xX×]\s*\d+/)) continue; // Skip order part
        if (part.match(/^\+?\d[\d\s-]{7,}/)) continue;   // Skip phone
        if (part.match(/^(CALLE|AV|PASAJE|VILLA|POBLACION|CONDOMINIO|LOS|LAS)/i)) continue; // Skip address
        if (part.length >= 3 && part.length <= 40 && part.match(/[a-zA-ZáéíóúñÁÉÍÓÚÑ]/)) {
          return cleanName(part);
        }
      }
    }

    // Pattern 2: Name appears after order number "1x15 dirección nombre teléfono"
    // Remove the order pattern, phone, and common address words to find the name
    let withoutOrder = cleaned.replace(/\d+\s*[xX×]\s*\d+\.?\s*/g, '').trim();
    let withoutPhone = phone ? withoutOrder.replace(phone, '').replace(/\+56\s*9[\s\d]{8,12}/, '') : withoutOrder;

    // Common name indicators
    const namePatterns = [
      // "nombre" appears as a capitalized word not part of address
      /(?:^|\s)((?:sra\.?|señora|don|doña)\s+[A-ZÁÉÍÓÚÑa-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑa-záéíóúñ]+)?)/i,
      // Simple name: 1-3 capitalized words that aren't address keywords
    ];

    for (const np of namePatterns) {
      const nm = withoutPhone.match(np);
      if (nm) return cleanName(nm[1]);
    }

    // Try to find a name-like word (capitalized, not an address)
    const addressWords = new Set(['av', 'avenida', 'calle', 'pasaje', 'pje', 'villa', 'poblacion', 'población',
      'condominio', 'casa', 'depto', 'dept', 'sitio', 'parcela', 'cerro', 'camino', 'sector',
      'los', 'las', 'el', 'la', 'del', 'de', 'en', 'con', 'por', 'al', 'y', 'a', 'su',
      'listo', 'ok', 'urgente', 'para', 'mañana', 'hoy', 'que', 'le', 'se', 'no',
      'llamar', 'contactar', 'comunicar', 'coordinar', 'cuando', 'este', 'cerca',
      'dcto', 'descuento', 'recarga', 'tiene', 'necesita', 'llame', 'cliente',
      'arriba', 'abajo', 'lado', 'frente', 'esquina', 'entre', 'hacia', 'hasta',
      'iglesia', 'colegio', 'municipalidad', 'posta', 'mall', 'verduleria', 'tienda',
      'cocina', 'cabañas', 'hotel', 'ranchon', 'club', 'campiche', 'maitencillo',
      'puchuncavi', 'rungue', 'laguna', 'zapallar', 'tacna', 'marbella', 'canela']);

    const words = withoutPhone.replace(/[,.\t\d]/g, ' ').split(/\s+/).filter(w => w.length > 1);
    const candidates = [];
    for (const word of words) {
      const lower = word.toLowerCase();
      if (addressWords.has(lower)) continue;
      if (word.match(/^\d/)) continue;
      // Name-like: starts with uppercase or is all uppercase
      if (word.match(/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+$/) || (word.length >= 3 && word.match(/^[A-ZÁÉÍÓÚÑ]+$/))) {
        candidates.push(word);
      }
    }

    // Return first 1-2 name candidates
    if (candidates.length > 0) {
      return cleanName(candidates.slice(0, 2).join(' '));
    }

    return '';
  }

  function extractAddress(text) {
    const cleaned = text.replace(/\t/g, ' ');
    // Remove order patterns and phone
    let addr = cleaned.replace(/\d+\s*[xX×]\s*\d+\.?\s*/g, '').trim();
    // Remove phone numbers
    addr = addr.replace(/\+56\s*9[\s\d]{8,12}/g, '');
    addr = addr.replace(/(?<![0-9])9\d{8}(?![0-9])/g, '');
    addr = addr.replace(/(?<![0-9])\d{9,10}(?![0-9])/g, '');
    // Remove extra instructions
    addr = addr.replace(/\b(llamar|contactar|comunicar|coordinar|cuando esté cerca|contactarse|le da|que le|para que|se le|tiene que|URGENTE)\b.*$/gi, '');
    // Clean up
    addr = addr.replace(/\s+/g, ' ').replace(/^\s*[-,.\s]+/, '').replace(/[-,.\s]+$/, '').trim();
    return addr.length > 3 ? addr : '';
  }

  function cleanName(name) {
    return name.replace(/^\s*[-,.\t]+/, '')
               .replace(/[-,.\t]+\s*$/, '')
               .replace(/\s+/g, ' ')
               .trim()
               .split(' ')
               .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
               .join(' ');
  }

  function enrichLastOrder(text) {
    if (orders.length === 0) return;
    const last = orders[orders.length - 1];
    if (!last.phone) {
      const phone = extractPhone(text);
      if (phone) last.phone = phone;
    }
    if (!last.name) {
      const name = extractName(text, last.phone);
      if (name) last.name = name;
    }
  }

  // Consolidate orders into customers
  for (const order of orders) {
    // Use phone as primary key if available, otherwise name
    const key = order.phone || order.name || `unknown_${orders.indexOf(order)}`;
    const normKey = key.replace(/\s/g, '').toLowerCase();

    if (!customerMap.has(normKey)) {
      customerMap.set(normKey, {
        name: order.name,
        phone: order.phone,
        address: order.address,
        product: order.product,
        purchases: [],
        totalQuantity: 0,
      });
    }

    const cust = customerMap.get(normKey);
    // Update name if we have a better one
    if (order.name && (!cust.name || cust.name.length < order.name.length)) cust.name = order.name;
    if (order.phone && !cust.phone) cust.phone = order.phone;
    if (order.address && (!cust.address || cust.address.length < order.address.length)) cust.address = order.address;

    cust.purchases.push({
      date: order.date,
      product: order.product,
      quantity: order.quantity,
      kg: order.kg,
    });
    cust.totalQuantity += order.quantity;
    // Keep most recent product as preferred
    cust.product = order.product;
  }

  // Convert to result array
  const result = [];
  for (const [key, cust] of customerMap) {
    if (cust.purchases.length === 0) continue;
    if (!cust.name && !cust.phone) continue; // Skip if we have nothing to identify them

    // Sort by date
    cust.purchases.sort((a, b) => new Date(a.date) - new Date(b.date));

    // Calculate avg days between purchases
    let avgDays = 25;
    const dates = cust.purchases.map(p => new Date(p.date)).filter(d => !isNaN(d.getTime()));
    // Remove duplicate dates
    const uniqueDates = [...new Set(dates.map(d => d.toISOString().slice(0, 10)))].map(s => new Date(s));
    uniqueDates.sort((a, b) => a - b);

    if (uniqueDates.length >= 2) {
      let totalDiff = 0, count = 0;
      for (let i = 1; i < uniqueDates.length; i++) {
        const diff = Math.floor((uniqueDates[i] - uniqueDates[i - 1]) / (1000 * 60 * 60 * 24));
        if (diff > 0 && diff < 180) { totalDiff += diff; count++; }
      }
      if (count > 0) avgDays = Math.round(totalDiff / count);
    }

    const lastPurchase = cust.purchases[cust.purchases.length - 1];

    result.push({
      name: cust.name || `Cliente ${cust.phone}`,
      phone: cust.phone || '',
      product: cust.product || 'gas15', // Default to gas15 since most orders are 15kg
      address: cust.address || '',
      lastPurchaseDate: lastPurchase.date,
      avgDays: avgDays,
      totalPurchases: cust.purchases.length,
      totalQuantity: cust.totalQuantity,
    });
  }

  // Sort by most recent
  result.sort((a, b) => new Date(b.lastPurchaseDate) - new Date(a.lastPurchaseDate));

  return {
    totalLines: lines.length,
    totalOrders: orders.length,
    customersFound: result.length,
    customers: result,
  };
}

function normalizeDate(dateStr) {
  if (!dateStr) return '';
  let parts = dateStr.split(/[\/\-\.]/);
  if (parts.length !== 3) return dateStr;

  let [a, b, c] = parts.map(Number);

  // YYYY-MM-DD
  if (a > 1000) return `${a}-${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}`;

  // DD/MM/YYYY or DD/MM/YY
  let day = a, month = b, year = c;
  if (year < 100) year += 2000;

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

module.exports = { parseWhatsAppChat };
