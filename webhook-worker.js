/**
 * La Griglia — Cloudflare Worker per ingestione prenotazioni da messaggi
 * 
 * Endpoint: POST /webhook/reservation
 * Body: { "text": "messaggio libero", "source": "whatsapp|google|manual" }
 * 
 * Configura le variabili d'ambiente in Cloudflare:
 * - PB_URL = https://ima0s1h1zk38mo8.pwz5.pocketbasecloud.com
 * - PB_USER_EMAIL = michelezugnoni1989@gmail.com
 * - PB_USER_PASSWORD = Roccolilorla89!
 * - WEBHOOK_SECRET = (token segreto opzionale per autenticare la richiesta)
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    // CORS per test da browser
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }
    
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405, corsHeaders);
    }
    
    // Verifica secret opzionale
    if (env.WEBHOOK_SECRET) {
      const auth = request.headers.get('Authorization');
      if (!auth || auth !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return json({ error: 'Unauthorized' }, 401, corsHeaders);
      }
    }
    
    try {
      const body = await request.json();
      const { text, source = 'manual', structured } = body;
      
      if (!text && !structured) {
        return json({ error: 'Missing "text" or "structured" field' }, 400, corsHeaders);
      }
      
      // Estrae i dati della prenotazione
      const reservation = structured || parseMessage(text, source);
      
      if (!reservation) {
        return json({ 
          error: 'Impossibile parsare il messaggio', 
          raw: text 
        }, 422, corsHeaders);
      }
      
      // Scrive su PocketBase
      const result = await writeToPocketBase(reservation, env);
      
      return json({ 
        success: true, 
        reservation: result,
        message: 'Prenotazione creata e sincronizzata'
      }, 200, corsHeaders);
      
    } catch (err) {
      console.error('Worker error:', err);
      return json({ error: err.message }, 500, corsHeaders);
    }
  }
};

/**
 * Parsa un messaggio italiano libero per estrarre i campi prenotazione
 * Pattern supportati:
 * - "per 4 persone" / "x4" / "4 ospiti" → guests
 * - "alle 20:00" / "alle 20" → time
 * - "sabato 5 dicembre" / "5/12" / "domani" / "oggi" → date
 * - "Mario Rossi" (nome proprio) → name
 * - "333 1234567" / "tel 333..." → phone
 * - "tavolo 5" / "tavolo T5" / "gruppo 2" → targets
 * - "note: allergia..." / "seggiolone" → note
 */
function parseMessage(text, source) {
  const lower = text.toLowerCase();
  const result = {
    source,
    raw: text,
    name: '',
    phone: '',
    guests: 0,
    note: '',
    date: '',
    time: '',
    targets: []
  };
  
  // --- OSPITI ---
  // "per 4 persone", "x4", "4 ospiti", "4 pax"
  const guestsMatch = lower.match(/(?:per\s+|x\s*)(\d+)\s*(?:persone?|ospiti?|pax|p\.)/i) ||
                      lower.match(/\b(\d+)\s*(?:persone?|ospiti?|pax)\b/i);
  if (guestsMatch) result.guests = parseInt(guestsMatch[1], 10);
  
  // --- ORARIO ---
  // "alle 20:00", "alle 20", "ore 20:30"
  const timeMatch = lower.match(/(?:alle|ore)\s+(\d{1,2}):?(\d{2})?/i);
  if (timeMatch) {
    const h = timeMatch[1].padStart(2, '0');
    const m = timeMatch[2] || '00';
    result.time = `${h}:${m}`;
  }
  
  // --- DATA ---
  const today = new Date();
  const date = parseItalianDate(lower, today);
  if (date) result.date = date;
  
  // --- NOME (euristica: prima parola maiuscola dopo "per" o all'inizio) ---
  const nameMatch = text.match(/(?:per|nome|cliente)\s+([A-Z][a-zàèéìòù]+(?:\s+[A-Z][a-zàèéìòù]+){1,2})/i) ||
                    text.match(/^([A-Z][a-zàèéìòù]+(?:\s+[A-Z][a-zàèéìòù]+){1,2})/);
  if (nameMatch) result.name = nameMatch[1].trim();
  
  // --- TELEFONO ---
  const phoneMatch = text.match(/(?:tel|telefono|cell|cellulare|whatsapp)[\s:]*([+\d\s]{8,})/i) ||
                     text.match(/\b(\+?39[\s-]?)?(3\d{2}[\s-]?\d{3}[\s-]?\d{3})\b/);
  if (phoneMatch) result.phone = phoneMatch[1] ? phoneMatch[1].replace(/\D/g, '') : phoneMatch[0].replace(/\D/g, '');
  
  // --- TARGET (tavolo/gruppo) ---
  const tableMatch = lower.match(/(?:tavolo|tav\.?)\s*([A-Z]?\d+)/i) ||
                     lower.match(/\bT(\d+)\b/);
  if (tableMatch) {
    const num = tableMatch[1];
    result.targets.push({ kind: 'table', id: parseInt(num, 10) });
  }
  
  const groupMatch = lower.match(/(?:gruppo|gr\.?)\s*(\d+)/i);
  if (groupMatch) {
    result.targets.push({ kind: 'group', id: parseInt(groupMatch[1], 10) });
  }
  
  // --- NOTE ---
  const noteMatch = lower.match(/(?:note?|nota|richiesta)[\s:]+([^.]+)/i) ||
                    lower.match(/(?:allergi|seggiolon|compleann|festeggi|finestr|terrazz|bambin)[^.]*/i);
  if (noteMatch) result.note = noteMatch[1] ? noteMatch[1].trim() : noteMatch[0].trim();
  
  // Validazione minima
  if (!result.guests || !result.date || !result.time) {
    return null;
  }
  
  return result;
}

/**
 * Parsa date in italiano: "oggi", "domani", "sabato 5 dicembre", "5/12", "5-12", "5 dicembre"
 */
function parseItalianDate(text, today) {
  const months = {
    'gennaio': 1, 'febbraio': 2, 'marzo': 3, 'aprile': 4,
    'maggio': 5, 'giugno': 6, 'luglio': 7, 'agosto': 8,
    'settembre': 9, 'ottobre': 10, 'novembre': 11, 'dicembre': 12
  };
  
  // "oggi"
  if (/\boggi\b/.test(text)) return formatDate(today);
  
  // "domani"
  if (/\bdomani\b/.test(text)) {
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    return formatDate(d);
  }
  
  // "dopodomani"
  if (/\bdopodomani\b/.test(text)) {
    const d = new Date(today);
    d.setDate(d.getDate() + 2);
    return formatDate(d);
  }
  
  // "sabato 5 dicembre", "venerdì 15", "5 dicembre"
  const dayMonthMatch = text.match(/(?:luned[ìi]|marted[ìi]|mercoled[ìi]|gioved[ìi]|venerd[ìi]|sabato|domenica)[\s,]*(\d{1,2})[\s,]*([a-zàèéìòù]+)?/i) ||
                        text.match(/\b(\d{1,2})[\s\/.-](\d{1,2})[\s\/.-]?(\d{4})?/);
  
  if (dayMonthMatch) {
    if (dayMonthMatch[2] && isNaN(dayMonthMatch[2])) {
      // "5 dicembre" - formato giorno + nome mese
      const day = parseInt(dayMonthMatch[1], 10);
      const monthName = dayMonthMatch[2].toLowerCase();
      const month = months[monthName];
      if (month) {
        const year = today.getFullYear();
        // Se la data è già passata, usa l'anno prossimo
        const testDate = new Date(year, month - 1, day);
        if (testDate < today) testDate.setFullYear(year + 1);
        return formatDate(testDate);
      }
    } else if (dayMonthMatch[2]) {
      // "5/12" o "5-12" - giorno/mese
      const day = parseInt(dayMonthMatch[1], 10);
      const month = parseInt(dayMonthMatch[2], 10);
      const year = dayMonthMatch[3] ? parseInt(dayMonthMatch[3], 10) : today.getFullYear();
      const testDate = new Date(year, month - 1, day);
      if (testDate < today) testDate.setFullYear(year + 1);
      return formatDate(testDate);
    }
  }
  
  return null;
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Scrive la prenotazione su PocketBase aggiornando il record config
 */
async function writeToPocketBase(reservation, env) {
  const base = env.PB_URL;
  const email = env.PB_USER_EMAIL;
  const password = env.PB_USER_PASSWORD;
  
  // 1. Login utente
  const authRes = await fetch(`${base}/api/collections/users/auth-with-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: email, password })
  });
  
  if (!authRes.ok) {
    const err = await authRes.text();
    throw new Error(`PB auth failed: ${authRes.status} ${err}`);
  }
  
  const authData = await authRes.json();
  const token = authData.token;
  
  // 2. Trova il record config
  const configRes = await fetch(`${base}/api/collections/config/records?perPage=1&sort=id`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  
  if (!configRes.ok) {
    const err = await configRes.text();
    throw new Error(`PB config fetch failed: ${configRes.status} ${err}`);
  }
  
  const configData = await configRes.json();
  if (!configData.items || configData.items.length === 0) {
    throw new Error('Nessun record config trovato');
  }
  
  const record = configData.items[0];
  let payload = record.payload ? (typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload) : {};
  
  // 3. Prepara la nuova prenotazione
  const reservations = payload.reservations || [];
  const nextId = (payload.nextReservationId || 1);
  
  // Se il messaggio non ha targets specifici, la prenotazione resta "senza tavolo"
  // L'utente la assegnerà poi dalla lista
  const newReservation = {
    id: nextId,
    name: reservation.name || 'Da definire',
    phone: reservation.phone || '',
    guests: reservation.guests,
    note: reservation.note || '',
    date: reservation.date,
    time: reservation.time,
    targets: reservation.targets || []
  };
  
  reservations.push(newReservation);
  
  // 4. Aggiorna payload
  payload.reservations = reservations;
  payload.nextReservationId = nextId + 1;
  payload.updatedAt = new Date().toISOString();
  
  // 5. PATCH record
  const patchRes = await fetch(`${base}/api/collections/config/records/${record.id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ payload: JSON.stringify(payload) })
  });
  
  if (!patchRes.ok) {
    const err = await patchRes.text();
    throw new Error(`PB patch failed: ${patchRes.status} ${err}`);
  }
  
  return newReservation;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}