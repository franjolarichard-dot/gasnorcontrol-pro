/**
 * WhatsApp Chat Parser
 * Parses exported WhatsApp .txt files to extract customer data
 * Supports chats of any length (1+ years)
 */

function parseWhatsAppChat(text) {
  const lines = text.split('\n');
  const customers = new Map();

  // Patterns for WhatsApp message formats
  const msgPatterns = [
    // Format: 13/03/2026, 09:15 a. m. - Sender: message
    /^(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*(?:a\.?\s*m\.?|p\.?\s*m\.?)?\s*-\s*([^:]+):\s*(.*)/,
    // Format: [13/03/2026, 09:15:00] Sender: message
    /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s*(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^:]+):\s*(.*)/,
    // Format: 2026-03-13 09:15 - Sender: message
    /^(\d{4}-\d{2}-\d{2}),?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*([^:]+):\s*(.*)/,
    // Format: 13-03-2026 09:15 - Sender: message
    /^(\d{1,2}-\d{1,2}-\d{2,4}),?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*([^:]+):\s*(.*)/,
  ];

  // Gas-related patterns
  const gasPatterns = [
    /(gas|cilindro|bal[oó]n|recarga|garrafa|tanque|bombona)\s*(de\s*)?(\d+)\s*(kg|kgs|kilos?|k)?/i,
    /(\d+)\s*(kg|kgs|kilos?|k)\s*(de\s*)?(gas|cilindro|bal[oó]n|recarga)/i,
    /\b(gas|cilindro|recarga|balon|balón|garrafa)\b/i,
  ];

  const phonePattern = /(\+?\d[\d\s\-()]{7,15}\d)/;

  // Quantity patterns
  const qtyPatterns = [
    /(\d+)\s*(cilindros?|garrafas?|balones|tanques|unidades|x)\b/i,
    /\b(un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s*(cilindros?|garrafas?|balones)/i,
  ];
  const wordToNum = { un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };

  let currentDate = '';
  let currentTime = '';
  let currentSender = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Try to match message patterns
    let matched = false;
    for (const pattern of msgPatterns) {
      const m = trimmed.match(pattern);
      if (m) {
        currentDate = m[1];
        currentTime = m[2];
        currentSender = m[3].trim();
        const message = m[4];

        // Skip system messages
        if (currentSender.includes('cifrado') || currentSender.includes('creó') || currentSender.includes('añadió') || currentSender.includes('cambió')) continue;

        processMessage(currentSender, currentDate, currentTime, message, customers);
        matched = true;
        break;
      }
    }

    // If no pattern matched but we have a current sender, this might be a continuation
    if (!matched && currentSender) {
      processMessage(currentSender, currentDate, currentTime, trimmed, customers);
    }
  }

  function processMessage(sender, date, time, message, custs) {
    const msgLower = message.toLowerCase();

    // Check if message mentions gas
    let isGasRelated = false;
    let product = null;
    let quantity = 1;

    for (const gp of gasPatterns) {
      const gm = message.match(gp);
      if (gm) {
        isGasRelated = true;
        // Try to get kg from the match
        const kgMatch = message.match(/(\d+)\s*(kg|kgs|kilos?|k)/i);
        if (kgMatch) {
          const kg = parseInt(kgMatch[1]);
          if (kg <= 5) product = 'gas5';
          else if (kg <= 11) product = 'gas11';
          else if (kg <= 15) product = 'gas15';
          else product = 'gas45';
        }
        break;
      }
    }

    // Check for purchase-related keywords
    const purchaseKeywords = ['necesito', 'quiero', 'manda', 'envía', 'envia', 'pedido', 'pedir', 'comprar', 'compro', 'paso a buscar', 'tiene', 'hay', 'disponible', 'precio', 'cuanto', 'cuánto', 'recarga', 'recargar', 'llevar', 'traer', 'despacho', 'entrega'];
    const hasPurchaseIntent = purchaseKeywords.some(kw => msgLower.includes(kw));

    if (!isGasRelated && !hasPurchaseIntent) return;

    // Get or create customer
    if (!custs.has(sender)) {
      custs.set(sender, {
        name: sender,
        phone: '',
        product: product,
        purchases: [],
        totalMentions: 0,
        phones: [],
        rawMessages: [],
      });
    }

    const cust = custs.get(sender);
    cust.totalMentions++;
    if (product && !cust.product) cust.product = product;

    // Extract phone
    const pm = message.match(phonePattern);
    if (pm && !cust.phones.includes(pm[1].trim())) {
      cust.phones.push(pm[1].trim());
      if (!cust.phone) cust.phone = pm[1].trim();
    }

    // Extract quantity
    for (const qp of qtyPatterns) {
      const qm = message.match(qp);
      if (qm) {
        if (isNaN(qm[1])) quantity = wordToNum[qm[1].toLowerCase()] || 1;
        else quantity = parseInt(qm[1]);
        break;
      }
    }

    // Record purchase
    if (isGasRelated || hasPurchaseIntent) {
      cust.purchases.push({
        date: normalizeDate(date),
        time: time,
        product: product || cust.product || 'gas11',
        quantity: quantity,
        raw: message.substring(0, 150),
      });
    }

    // Keep last 3 raw messages
    if (cust.rawMessages.length < 3) {
      cust.rawMessages.push(`[${date}] ${message.substring(0, 100)}`);
    }
  }

  // Convert map to array and calculate stats
  const result = [];
  for (const [name, cust] of customers) {
    if (cust.purchases.length === 0) continue;

    // Sort purchases by date
    cust.purchases.sort((a, b) => new Date(a.date) - new Date(b.date));

    // Calculate average days between purchases
    let avgDays = 25; // default
    if (cust.purchases.length >= 2) {
      const dates = cust.purchases.map(p => new Date(p.date)).filter(d => !isNaN(d));
      if (dates.length >= 2) {
        let totalDiff = 0, count = 0;
        for (let i = 1; i < dates.length; i++) {
          const diff = Math.floor((dates[i] - dates[i - 1]) / (1000 * 60 * 60 * 24));
          if (diff > 0 && diff < 120) { totalDiff += diff; count++; }
        }
        if (count > 0) avgDays = Math.round(totalDiff / count);
      }
    }

    const lastPurchase = cust.purchases[cust.purchases.length - 1];

    result.push({
      name: cust.name,
      phone: cust.phone || (cust.phones.length > 0 ? cust.phones[0] : ''),
      product: cust.product || 'gas11',
      lastPurchaseDate: lastPurchase.date,
      avgDays: avgDays,
      totalPurchases: cust.purchases.length,
      totalMentions: cust.totalMentions,
      rawMessages: cust.rawMessages,
    });
  }

  // Sort by most recent purchase
  result.sort((a, b) => new Date(b.lastPurchaseDate) - new Date(a.lastPurchaseDate));

  return {
    totalLines: lines.length,
    customersFound: result.length,
    customers: result,
  };
}

function normalizeDate(dateStr) {
  if (!dateStr) return '';
  // Handle DD/MM/YYYY or DD/MM/YY
  let parts = dateStr.split(/[\/\-\.]/);
  if (parts.length !== 3) return dateStr;

  let [a, b, c] = parts.map(Number);

  // If first part is 4 digits, it's YYYY-MM-DD
  if (a > 1000) return `${a}-${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}`;

  // Otherwise DD/MM/YYYY or DD/MM/YY
  let day = a, month = b, year = c;
  if (year < 100) year += 2000;

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

module.exports = { parseWhatsAppChat };
