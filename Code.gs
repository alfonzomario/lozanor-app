function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
      .setTitle('Lozanor App')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Límites para evitar payloads enormes (pueden cortar la respuesta en google.script.run)
const LIMITS = {
  MAX_ROWS_PER_SHEET: 2000, // incluye header
  MAX_COLS_PER_SHEET: 40
};

/**
 * CONFIG:
 * - Si este Apps Script NO está vinculado (container-bound) a tu Google Sheet,
 *   SpreadsheetApp.getActiveSpreadsheet() puede devolver null en el WebApp.
 * - En ese caso, pegá acá el ID del spreadsheet (lo sacás del URL).
 *   Ej: https://docs.google.com/spreadsheets/d/SPREADSHEET_ID/edit...
 */
const CONFIG = {
  SPREADSHEET_ID: '1lFpxmaCuF4ySL_PaUbV9yqo8s7k5CRS3-zCrgyVmBfk', // <-- ID del spreadsheet (standalone)
  /**
   * Google Calendar (secundario recomendado "Lozanor"):
   * 1) Creá un calendario nuevo en calendar.google.com (misma cuenta que ejecuta el Web App / guarda datos).
   * 2) Configuración del calendario > Integrar calendario > ID de calendario (termina en @group.calendar.google.com o similar).
   * 3) Pegá ese ID acá. Si lo dejás vacío, no se sincroniza nada.
   * 4) Ejecutá una vez desde el editor: testLozanorCalendarAccess() y aceptá permisos de Calendar.
   * Ver bloque "PASOS MANUALES" al final de este archivo.
   */
  GOOGLE_CALENDAR_ID: 'b79f9a95b3e4138367fe1a4d58b43f457883038fb62023c3d26f63f51772b2e3@group.calendar.google.com',
  /** Prefijo del título en Google Calendar; se arma como "Prefijo: Nombre del cliente". */
  LOZANOR_CALENDAR_EVENT_TITLE: 'Lozanor',
  /** Duración por defecto de cada bloque (minutos). */
  CALENDAR_EVENT_DURATION_MINUTES: 45,
  // Opcional: clave de Gemini (sino se usa Propiedad del proyecto "GEMINI_API_KEY"). Obtenerla en https://aistudio.google.com/app/apikey
  GEMINI_API_KEY: '',
  // Proveedor de IA: 'groq' (por defecto) o 'gemini'. Groq = Llama 3.3 70B, menos cortes en respuestas largas.
  AI_PROVIDER: 'groq',
  // Clave de Groq. Por seguridad podés moverla a Propiedades de script > GROQ_API_KEY y dejar esto vacío.
  GROQ_API_KEY: '',
  // Punto de partida y de regreso del fumigador (cada día sale y vuelve acá).
  BASE_ADDRESS: 'Magallanes 1090, San Isidro',
  // Opcional: coordenadas de la base para incluir distancias base↔visitas. Si no ponés nada, la IA igual sabe la dirección.
  BASE_LAT: '',
  BASE_LNG: ''
};

function getSpreadsheet_() {
  // 1) Si está configurado, abrir por ID (más confiable para WebApp standalone)
  if (CONFIG.SPREADSHEET_ID && String(CONFIG.SPREADSHEET_ID).trim()) {
    return SpreadsheetApp.openById(String(CONFIG.SPREADSHEET_ID).trim());
  }
  // 2) Intentar activo (funciona si el script está vinculado a la planilla)
  return SpreadsheetApp.getActiveSpreadsheet();
}

// (removido) endpoints de diagnóstico

// Función auxiliar para normalizar fechas
function normalizeDate(dateValue) {
  if (!dateValue) return '';

  const TZ = 'America/Argentina/Buenos_Aires';
  const pad2 = (n) => String(n).padStart(2, '0');

  // Date (desde Sheets)
  if (dateValue instanceof Date && !isNaN(dateValue.getTime())) {
    return Utilities.formatDate(dateValue, TZ, "yyyy-MM-dd'T'HH:mm:ss");
  }

  if (typeof dateValue === 'string') {
    const s = dateValue.trim();
    if (!s) return '';

    // ISO-like: YYYY-MM-DDTHH:mm...
    const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
    if (mIso) {
      const [, yyyy, mm, dd, hh, mi, ss = '00'] = mIso;
      return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${pad2(ss)}`;
    }

    // DD/MM/YYYY HH:mm
    const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/);
    if (m) {
      const [, day, month, year, hour, minute] = m;
      return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00`;
    }

    // YYYY-MM-DD (date only)
    const mDateOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (mDateOnly) {
      return `${mDateOnly[1]}-${mDateOnly[2]}-${mDateOnly[3]}T00:00:00`;
    }

    // Fallback parse -> formatear en BA
    const ms = Date.parse(s);
    if (!isNaN(ms)) {
      return Utilities.formatDate(new Date(ms), TZ, "yyyy-MM-dd'T'HH:mm:ss");
    }
  }

  return String(dateValue);
}

// Función auxiliar para extraer fecha y hora de un string ISO
function extractDateAndTime(isoString) {
  if (!isoString) return { date: '', time: '' };
  const TZ = 'America/Argentina/Buenos_Aires';

  // Date
  if (isoString instanceof Date && !isNaN(isoString.getTime())) {
    return {
      date: Utilities.formatDate(isoString, TZ, 'yyyy-MM-dd'),
      time: Utilities.formatDate(isoString, TZ, 'HH:mm')
    };
  }

  try {
    const s = String(isoString).trim();
    if (!s) return { date: '', time: '' };

    if (s.includes('T')) {
      const [d, tRaw = ''] = s.split('T');
      const hhmm = (tRaw || '').slice(0, 5);
      return { date: d, time: hhmm };
    }

    // DD/MM/YYYY HH:mm
    const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/);
    if (m) {
      const [, day, month, year, hour, minute] = m;
      return { date: `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`, time: `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}` };
    }

    return { date: '', time: '' };
  } catch (e) {
    return { date: '', time: '' };
  }
}

// Normalizar campos de hora (HH:mm). Evita que Sheets exponga 1899-12-30...
function normalizeTimeValue(timeValue) {
  if (timeValue === null || timeValue === undefined || timeValue === '') return '';
  const TZ = 'America/Argentina/Buenos_Aires';
  const pad2 = (n) => String(n).padStart(2, '0');

  if (timeValue instanceof Date && !isNaN(timeValue.getTime())) {
    return Utilities.formatDate(timeValue, TZ, 'HH:mm');
  }

  const s = String(timeValue).trim();
  if (!s) return '';
  if (s.includes('T')) {
    const t = (s.split('T')[1] || '').slice(0, 5);
    return t;
  }
  if (s.includes(':')) {
    const [hRaw, mRaw = '00'] = s.split(':');
    const hh = pad2(parseInt(hRaw, 10) || 0);
    const mm = pad2(parseInt(mRaw, 10) || 0);
    return `${hh}:${mm}`;
  }
  const digits = s.replace(/\D/g, '');
  if (digits.length === 4) return `${digits.slice(0,2)}:${digits.slice(2,4)}`;
  if (digits.length === 3) return `0${digits.slice(0,1)}:${digits.slice(1,3)}`;
  if (digits.length <= 2) return `${pad2(parseInt(digits, 10) || 0)}:00`;
  return '';
}

function getData() {
  try {
    const ss = getSpreadsheet_();
    if (!ss) {
      Logger.log('ERROR: No se pudo acceder a la hoja de cálculo');
      return {
        users: [],
        clients: [],
        visits: [],
        requests: [],
        transactions: [],
        __error: "No se pudo acceder al Spreadsheet. Configurá CONFIG.SPREADSHEET_ID en Code.gs (si el script es standalone)."
      };
    }
    
    // Nombres exactos de tus hojas según tus capturas
    const tables = ['Users', 'Clients', 'Visits', 'Requests', 'Transactions', 'Notes']; 
    const result = {};
    const sheetStats = {};

    tables.forEach(table => {
      try {
        let sheet = ss.getSheetByName(table);
        if (!sheet) {
          Logger.log(`Hoja ${table} no existe, devolviendo array vacío`);
          result[table.toLowerCase()] = [];
          sheetStats[table] = { exists: false };
        } else {
          // IMPORTANTE: NO usar getDataRange() porque puede incluir miles de filas/cols “fantasma”
          // (formato aplicado) y romper/ralentizar el WebApp. Usamos lastRow/lastCol.
          const lastRow = sheet.getLastRow();
          const lastCol = sheet.getLastColumn();
          const usedRows = Math.min(lastRow, LIMITS.MAX_ROWS_PER_SHEET);
          const usedCols = Math.min(lastCol, LIMITS.MAX_COLS_PER_SHEET);
          sheetStats[table] = {
            exists: true,
            lastRow,
            lastCol,
            usedRows,
            usedCols,
            truncated: lastRow > usedRows || lastCol > usedCols
          };

          if (lastRow <= 1 || lastCol <= 0) {
            // Solo cabeceras o vacío
            result[table.toLowerCase()] = [];
          } else {
            const data = sheet.getRange(1, 1, usedRows, usedCols).getValues();
            const headers = data[0].map(h => String(h).trim());
            const rows = data.slice(1);
            
            result[table.toLowerCase()] = rows.map(row => {
              let obj = {};
              headers.forEach((h, i) => {
                let key = String(h).trim();
                let value = row[i];
                
                // Normalizar fechas en campos de fecha
                if (key.toLowerCase().includes('date') || key.toLowerCase().includes('createdat')) {
                  value = normalizeDate(value);
                }

                // Normalizar horarios en campos *Time (time, suggestedTime, etc)
                if (key.toLowerCase().includes('time')) {
                  value = normalizeTimeValue(value);
                }
                
                // Para el campo 'date' en Visits, también extraer time si es necesario
                if (table === 'Visits' && key === 'date' && value) {
                  const normalized = normalizeDate(value);
                  obj[key] = normalized;
                  // Extraer time para compatibilidad con el frontend
                  const dt = extractDateAndTime(normalized);
                  obj['time'] = obj['time'] || dt.time;
                } else {
                  // Convertir strings separados por comas a arrays para campos específicos
                  if ((key === 'pestTypes' || key === 'pesttypes' || key === 'preferredDays' || key === 'preferredSlots')
                      && typeof value === 'string') {
                    value = value.split(',').map(s => s.trim()).filter(s => s.length > 0);
                  } else if (value !== null && value !== undefined) {
                    value = value;
                  } else {
                    value = '';
                  }
                  obj[key] = value;
                }
              });
              return obj;
            }).filter(obj => {
              // Filtrar filas completamente vacías
              return Object.values(obj).some(v => v !== '' && v !== null && v !== undefined);
            });
          }
        }
      } catch (e) {
        Logger.log(`Error procesando hoja ${table}: ${e.toString()}`);
        result[table.toLowerCase()] = [];
        sheetStats[table] = { exists: true, error: e.toString() };
      }
    });

    Logger.log(`Datos recuperados: Users: ${result.users.length}, Clients: ${result.clients.length}, Visits: ${result.visits.length}, Requests: ${result.requests.length}, Transactions: ${result.transactions.length}`);
    
    // Meta mínima (útil para debug pero liviana)
    result.__meta = { fetchedAt: new Date().toISOString() };
    return result;
  } catch (e) {
    Logger.log(`ERROR CRÍTICO en getData: ${e.toString()}`);
    // Devolver estructura vacía en lugar de null para evitar errores en el frontend
    return {
      users: [],
      clients: [],
      visits: [],
      requests: [],
      transactions: [],
      __error: `ERROR CRÍTICO en getData: ${e && e.toString ? e.toString() : String(e)}`
    };
  }
}

/**
 * API pública (nombres únicos para evitar colisiones con funciones viejas)
 * El frontend debe llamar a apiGetData() / apiSaveData().
 */
function apiGetData() {
  return getData();
}

// Alternativa robusta: devolver JSON string para evitar problemas de serialización en google.script.run
function apiGetDataJson() {
  try {
    return JSON.stringify(getData());
  } catch (e) {
    return JSON.stringify({
      users: [],
      clients: [],
      visits: [],
      requests: [],
      transactions: [],
      __error: `ERROR serializando getData: ${e && e.toString ? e.toString() : String(e)}`
    });
  }
}

function saveData(payload) {
  try {
    const ss = getSpreadsheet_();
    if (!ss) {
      throw new Error('No se pudo acceder a la hoja de cálculo. Configurá CONFIG.SPREADSHEET_ID en Code.gs si el script es standalone.');
    }
    
    const table = payload.table;
    const dataObj = payload.data;
    
    if (!table || !dataObj) {
      throw new Error('Datos incompletos en el payload');
    }
    
    let sheet = ss.getSheetByName(table);
    if (!sheet) {
      sheet = ss.insertSheet(table);
      // Crear cabeceras basadas en las llaves del objeto
      const headers = Object.keys(dataObj);
      sheet.appendRow(headers);
      Logger.log(`Hoja ${table} creada con headers: ${headers.join(', ')}`);
    }

    // Obtener headers existentes o crear nuevos (usar lastRow/lastCol para evitar rangos enormes)
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    const existingData = (lastRow >= 1 && lastCol >= 1)
      ? sheet.getRange(1, 1, lastRow, lastCol).getValues()
      : [];
    let headers = [];
    
    if (existingData.length > 0) {
      headers = existingData[0].map(h => String(h).trim());
    }
    
    // Agregar nuevos headers si faltan campos del objeto
    const newHeaders = [];
    Object.keys(dataObj).forEach(key => {
      if (headers.indexOf(key) === -1) {
        newHeaders.push(key);
        headers.push(key);
      }
    });
    
    // Si hay nuevos headers, agregarlos a la primera fila
    if (newHeaders.length > 0) {
      if (existingData.length === 0) {
        // Hoja vacía, crear toda la primera fila con headers
        sheet.appendRow(headers);
        Logger.log(`Headers creados en ${table}: ${headers.join(', ')}`);
      } else {
        // Agregar solo los nuevos headers a la derecha
        const lastCol = sheet.getLastColumn();
        const newHeaderRange = sheet.getRange(1, lastCol + 1, 1, newHeaders.length);
        newHeaderRange.setValues([newHeaders]);
        Logger.log(`Nuevos headers agregados a ${table}: ${newHeaders.join(', ')}`);
      }
    }
    
    // Visits: no pisar googleCalendarEventId si el cliente no lo envía (sincronizado solo en servidor).
    if (table === 'Visits' && dataObj.id) {
      const preservedGcal = readVisitGoogleCalendarEventIdFromSheet_(ss, dataObj.id);
      if (preservedGcal && (!dataObj.googleCalendarEventId || String(dataObj.googleCalendarEventId).trim() === '')) {
        dataObj.googleCalendarEventId = preservedGcal;
      }
    }

    // Preparar los datos de la fila según los headers
    const rowData = headers.map(h => {
      const key = String(h).trim();
      let value = dataObj[key];
      
      // Si el valor es undefined o null, usar string vacío
      if (value === undefined || value === null) {
        value = '';
      }
      
      // Convertir arrays a string separado por comas (ej: pestTypes)
      if (Array.isArray(value)) {
        value = value.join(', ');
      }
      
      // Normalizar fechas antes de guardar
      if (key.toLowerCase().includes('date') || key.toLowerCase().includes('createdat')) {
        if (value && typeof value === 'string' && value.includes('T')) {
          // Es ISO-like: preferimos no depender de new Date() (timezone). Parseamos el string.
          const mIso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
          if (mIso) {
            const [, yyyy, mm, dd, hh, mi] = mIso;
            value = `${dd}/${mm}/${yyyy} ${hh}:${mi}`;
          } else {
            // Fallback: si tiene Z u offset, usamos Date + Utilities.formatDate en BA
            try {
              const ms = Date.parse(String(value));
              if (!isNaN(ms)) {
                value = Utilities.formatDate(new Date(ms), 'America/Argentina/Buenos_Aires', 'dd/MM/yyyy HH:mm');
              }
            } catch (e) {
              Logger.log(`Error normalizando fecha ${value}: ${e.toString()}`);
            }
          }
        }
      }

      // Normalizar horarios antes de guardar (dejar siempre HH:mm)
      if (key.toLowerCase().includes('time')) {
        value = normalizeTimeValue(value);
      }
      
      return value;
    });

    // Buscar por ID para actualizar
    const idIndex = headers.indexOf('id');
    let updated = false;

    if (idIndex !== -1 && dataObj.id) {
      const lr = sheet.getLastRow();
      const lc = sheet.getLastColumn();
      const allData = (lr >= 1 && lc >= 1) ? sheet.getRange(1, 1, lr, lc).getValues() : [];
      
      for (let i = 1; i < allData.length; i++) {
        if (allData.length > 0 && allData[0].length > idIndex && 
            String(allData[i][idIndex]) === String(dataObj.id)) {
          // Encontramos la fila, actualizamos todas las celdas
          const range = sheet.getRange(i + 1, 1, 1, headers.length);
          range.setValues([rowData]);
          updated = true;
          Logger.log(`Registro actualizado en ${table} con ID: ${dataObj.id}`);
          break;
        }
      }
    }

    if (!updated) {
      sheet.appendRow(rowData);
      Logger.log(`Nuevo registro agregado a ${table} con ID: ${dataObj.id || 'N/A'}`);
    }

    const result = { success: true, message: updated ? 'Actualizado' : 'Creado' };

    if (table === 'Visits' && result.success) {
      try {
        afterVisitRowSavedCalendarSync_(dataObj);
      } catch (calErr) {
        Logger.log('afterVisitRowSavedCalendarSync_: ' + (calErr && calErr.toString ? calErr.toString() : String(calErr)));
      }
    }

    return result;
  } catch (e) {
    Logger.log(`ERROR en saveData: ${e.toString()}`);
    // Importante: devolver un objeto (no null) para que el frontend pueda mostrar error estable
    return { success: false, message: `Error guardando datos: ${e && e.toString ? e.toString() : String(e)}` };
  }
}

function apiSaveData(payload) {
  return saveData(payload);
}

// --- EMAIL: Los correos se envían SIEMPRE desde la cuenta con la que está creado/ejecutado el proyecto.
// Para que lleguen "de javiernoriega0@gmail.com" a javiernoriega0@gmail.com, el proyecto de Apps Script
// tiene que estar en la cuenta de Javier y ejecutarse con esa cuenta:
// 1) Entrá a script.google.com con javiernoriega0@gmail.com.
// 2) Si el proyecto estaba en otro usuario: compartí el proyecto con javier, luego "Archivo" > "Crear una copia"
//    con la cuenta de javier y usá esa copia (y actualizá CONFIG.SPREADSHEET_ID si hace falta).
// 3) Al autorizar o ejecutar, elegí siempre la cuenta javiernoriega0@gmail.com.
const ADMIN_EMAIL = 'javiernoriega0@gmail.com';

function notifyNewRequest(req) {
  try {
    if (!req || !req.clientId) return;
    const clientName = (typeof req.clientName === 'string') ? req.clientName : (req.clientName || 'Cliente');
    const pests = Array.isArray(req.pestTypes) ? req.pestTypes.join(', ') : (req.pestType || req.pestTypes || '');
    const subject = 'Lozanor: Nueva solicitud';
    const body = 'Nueva solicitud en Lozanor App.\n\nCliente: ' + clientName + '\nPlagas: ' + pests + '\nUrgencia: ' + (req.urgency || 'Media') + '\nComentario: ' + (req.comment || '') + '\n\nRevisá la pestaña Solicitudes para agendar.';
    MailApp.sendEmail(ADMIN_EMAIL, subject, body);
  } catch (e) {
    Logger.log('Error enviando email nueva solicitud: ' + e.toString());
  }
}

// Envía emails de recordatorio el día y hora de la alarma (no al crear la nota).
// Ejecutar runReminderEmails() cada 15 min mediante un trigger: en el editor de Apps Script
// Ejecutar una vez installReminderTrigger() para crear el trigger automáticamente.
function runReminderEmails() {
  try {
    const ss = getSpreadsheet_();
    if (!ss) return;
    const sheet = ss.getSheetByName('Notes');
    if (!sheet) return;
    const lastRow = sheet.getLastRow();
    const lastCol = Math.max(sheet.getLastColumn(), 1);
    if (lastRow < 2) return;

    const data = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    const headers = data[0].map(function(h) { return String(h || '').trim(); });
    let colId = headers.indexOf('id');
    let colReminderAt = headers.indexOf('reminderAt');
    let colText = headers.indexOf('text');
    let colSentAt = headers.indexOf('reminderEmailSentAt');
    if (colId === -1 || colReminderAt === -1 || colText === -1) return;

    if (colSentAt === -1) {
      colSentAt = headers.length;
      sheet.getRange(1, colSentAt + 1).setValue('reminderEmailSentAt');
    }

    const now = new Date();
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var sentAt = row[colSentAt];
      if (sentAt) continue;
      var reminderAt = row[colReminderAt];
      var text = row[colText];
      if (!text) continue;
      var reminderDate = null;
      if (reminderAt instanceof Date && !isNaN(reminderAt.getTime())) {
        reminderDate = reminderAt;
      } else if (typeof reminderAt === 'string' && reminderAt.trim()) {
        reminderDate = new Date(reminderAt.trim());
      }
      if (!reminderDate || isNaN(reminderDate.getTime()) || reminderDate > now) continue;

      try {
        var subject = 'Lozanor: Alarma / Recordatorio';
        var body = 'Recordatorio en Lozanor App.\n\n' + (text || '') + '\n\nFecha/hora del recordatorio: ' + (reminderAt ? (reminderAt instanceof Date ? reminderAt.toISOString() : reminderAt) : '');
        MailApp.sendEmail(ADMIN_EMAIL, subject, body);
        sheet.getRange(i + 1, colSentAt + 1).setValue(Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss"));
      } catch (mailErr) {
        Logger.log('Error enviando email recordatorio fila ' + (i + 1) + ': ' + mailErr.toString());
      }
    }
  } catch (e) {
    Logger.log('Error runReminderEmails: ' + e.toString());
  }
}

// Ejecutá esta función UNA VEZ desde el editor (Ejecutar > installReminderTrigger) para que los recordatorios se envíen solos cada 15 minutos.
function installReminderTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runReminderEmails') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('runReminderEmails').timeBased().everyMinutes(15).create();
  Logger.log('Trigger instalado: runReminderEmails cada 15 minutos.');
}

// --- RECOMENDADOR: GEMINI o GROQ (ambos con plan gratuito) ---
// Distancia en km entre dos puntos (Haversine). Si tenés lat/lng en clientes, la IA puede ordenar por proximidad real.
function haversineKm_(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  var la1 = Number(lat1), lo1 = Number(lon1), la2 = Number(lat2), lo2 = Number(lon2);
  if (isNaN(la1) || isNaN(lo1) || isNaN(la2) || isNaN(lo2)) return null;
  var R = 6371;
  var dLat = (la2 - la1) * Math.PI / 180;
  var dLon = (lo2 - lo1) * Math.PI / 180;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(la1 * Math.PI / 180) * Math.cos(la2 * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

// Arma bloque de distancias para el prompt. baseCoords opcional: { lat, lng } = punto de partida/regreso.
function buildDistanceBlock_(pendientes, visitasProgramadas, baseCoords) {
  var items = [];
  (pendientes || []).forEach(function(p, i) {
    items.push({ label: 'P' + (i + 1), name: p.clientName || 'Cliente', lat: p.lat, lng: p.lng });
  });
  (visitasProgramadas || []).forEach(function(v, i) {
    items.push({ label: 'V' + (i + 1), name: v.clientName || 'Cliente', lat: v.lat, lng: v.lng });
  });
  var withCoord = [];
  for (var i = 0; i < items.length; i++) {
    var lat = items[i].lat != null ? Number(items[i].lat) : NaN;
    var lng = items[i].lng != null ? Number(items[i].lng) : NaN;
    if (!isNaN(lat) && !isNaN(lng)) withCoord.push({ index: i, label: items[i].label, name: items[i].name, lat: lat, lng: lng });
  }
  var baseLat = baseCoords && (baseCoords.lat != null) ? Number(baseCoords.lat) : NaN;
  var baseLng = baseCoords && (baseCoords.lng != null) ? Number(baseCoords.lng) : NaN;
  var hasBase = !isNaN(baseLat) && !isNaN(baseLng);
  var lines = [];
  if (hasBase && withCoord.length >= 1) {
    for (var i = 0; i < withCoord.length; i++) {
      var km = haversineKm_(baseLat, baseLng, withCoord[i].lat, withCoord[i].lng);
      if (km != null) lines.push('Base-' + withCoord[i].label + ': ' + km + ' km');
    }
  }
  if (withCoord.length >= 2) {
    for (var i = 0; i < withCoord.length; i++) {
      for (var j = i + 1; j < withCoord.length; j++) {
        var km = haversineKm_(withCoord[i].lat, withCoord[i].lng, withCoord[j].lat, withCoord[j].lng);
        if (km != null) lines.push(withCoord[i].label + '-' + withCoord[j].label + ': ' + km + ' km');
      }
    }
  }
  if (lines.length === 0) return '';
  var intro = 'DISTANCIAS (km, en línea recta).';
  if (hasBase) intro += ' Base = punto de partida y regreso del fumigador.';
  intro += ' P1,P2,... = pendientes; V1,V2,... = ya programadas:\n';
  return intro + lines.join('; ') + '\n\nUsá estas distancias para sugerir el orden real por proximidad (salir de Base, hacer visitas, volver a Base).';
}
// Proveedor: CONFIG.AI_PROVIDER = 'gemini' | 'groq' (o propiedad de script AI_PROVIDER)
function getAiProvider_() {
  var p = (CONFIG.AI_PROVIDER || '').toString().toLowerCase();
  if (p === 'groq' || p === 'gemini') return p;
  try {
    p = PropertiesService.getScriptProperties().getProperty('AI_PROVIDER') || '';
    if ((p = p.toString().toLowerCase()) === 'groq' || p === 'gemini') return p;
  } catch (e) {}
  return 'gemini';
}

function getGeminiApiKey_() {
  if (CONFIG.GEMINI_API_KEY && String(CONFIG.GEMINI_API_KEY).trim()) {
    return String(CONFIG.GEMINI_API_KEY).trim();
  }
  try {
    var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
    return key ? String(key).trim() : '';
  } catch (e) {
    return '';
  }
}

function getGroqApiKey_() {
  if (CONFIG.GROQ_API_KEY && String(CONFIG.GROQ_API_KEY).trim()) {
    return String(CONFIG.GROQ_API_KEY).trim();
  }
  try {
    var key = PropertiesService.getScriptProperties().getProperty('GROQ_API_KEY');
    return key ? String(key).trim() : '';
  } catch (e) {
    return '';
  }
}

// Llama a Groq (OpenAI-compatible). messages: [{ role: 'user', content: '...' }]. Devuelve { text, finishReason }.
function callGroq_(messages, maxCompletionTokens) {
  var apiKey = getGroqApiKey_();
  if (!apiKey) return { text: '', finishReason: '', error: 'No está configurada GROQ_API_KEY.' };
  var url = 'https://api.groq.com/openai/v1/chat/completions';
  var body = {
    model: 'llama-3.3-70b-versatile',
    messages: messages,
    temperature: 0.3,
    max_completion_tokens: maxCompletionTokens || 8192
  };
  var options = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
    headers: { 'Authorization': 'Bearer ' + apiKey },
    fetchTimeoutSeconds: 120
  };
  var response = UrlFetchApp.fetch(url, options);
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200) {
    try {
      var err = JSON.parse(text);
      return { text: '', finishReason: '', error: 'Groq (' + code + '): ' + (err.error && err.error.message ? err.error.message : text) };
    } catch (e) {
      return { text: '', finishReason: '', error: 'Groq (' + code + '): ' + text };
    }
  }
  try {
    var data = JSON.parse(text);
    var choice = data.choices && data.choices[0];
    var content = (choice && choice.message && choice.message.content) ? choice.message.content : '';
    var finishReason = (choice && choice.finish_reason) ? choice.finish_reason : '';
    return { text: content || 'Sin respuesta.', finishReason: finishReason, error: '' };
  } catch (e) {
    return { text: '', finishReason: '', error: 'Error parseando respuesta Groq: ' + e.toString() };
  }
}

function isGroqPayloadTooLargeError_(errorText) {
  var msg = (errorText || '').toString().toLowerCase();
  return msg.indexOf('413') !== -1 || msg.indexOf('request too large') !== -1 || msg.indexOf('tokens per minute') !== -1;
}

function truncatePromptForGroq_(prompt, maxChars) {
  var txt = (prompt || '').toString();
  if (!maxChars || txt.length <= maxChars) return txt;
  var keep = Math.max(1200, maxChars - 180);
  return txt.slice(0, keep) + '\n\n[Contexto resumido automáticamente para cumplir límites de Groq.]';
}

function callGroqPromptWithFallback_(prompt, maxCompletionTokens) {
  var requested = Number(maxCompletionTokens) || 2048;
  var attempts = [
    { maxTokens: Math.min(requested, 4096), maxChars: 26000 },
    { maxTokens: 2048, maxChars: 18000 },
    { maxTokens: 1024, maxChars: 12000 },
    { maxTokens: 768, maxChars: 9000 }
  ];
  var last = null;
  for (var i = 0; i < attempts.length; i++) {
    var a = attempts[i];
    var compactPrompt = truncatePromptForGroq_(prompt, a.maxChars);
    last = callGroq_([{ role: 'user', content: compactPrompt }], a.maxTokens);
    last.usedPrompt = compactPrompt;
    last.usedMaxTokens = a.maxTokens;
    if (!last.error) return last;
    if (!isGroqPayloadTooLargeError_(last.error)) return last;
  }
  if (last && last.error && isGroqPayloadTooLargeError_(last.error)) {
    last.error += '. Probá desmarcando una de las opciones ("pendientes" o "visitas programadas") para enviar menos contexto.';
  }
  return last || { text: '', finishReason: '', error: 'No se pudo obtener respuesta de Groq.' };
}

function buildRecommendationPrompt_(payload) {
  var p = payload || {};
  var pendientes = p.pendientes || [];
  var visitasProgramadas = p.visitasProgramadas || [];
  var aplicacionesRecientes = p.aplicacionesRecientes || [];
  var nonWorkingDays = Array.isArray(p.nonWorkingDays) ? p.nonWorkingDays : [];
  var lines = [];
  if (pendientes.length > 0) {
    lines.push('VISITAS PENDIENTES (sin fecha aun, hay que agendarlas):');
    pendientes.forEach(function(item, i) {
      lines.push((i + 1) + '. ' + (item.clientName || 'Cliente') + ' | ' + (item.address || 'Sin direccion') + ' | ' + (item.type || ''));
    });
  }
  if (visitasProgramadas.length > 0) {
    lines.push('');
    lines.push('VISITAS YA PROGRAMADAS (a partir de manana):');
    visitasProgramadas.forEach(function(v, i) {
      lines.push((i + 1) + '. ' + (v.clientName || 'Cliente') + ' | ' + (v.address || '') + ' | ' + (v.date || '') + ' ' + (v.time || ''));
    });
  }
  if (aplicacionesRecientes.length > 0) {
    lines.push('');
    lines.push('ULTIMA APLICACION REALIZADA (por cliente/tratamiento) - la siguiente aplicacion no puede ser antes de ~15 dias:');
    aplicacionesRecientes.forEach(function(a, i) {
      lines.push((i + 1) + '. ' + (a.clientName || 'Cliente') + ' | ' + (a.address || '') + ' | ultima aplicacion realizada el ' + (a.lastApplicationDate || '') + ' -> la proxima es aplicacion ' + (a.nextApplicationNumber || '') + ' de ' + (a.totalApplications || ''));
    });
  }
  if (lines.length === 0) {
    return { error: 'No hay datos para recomendar. Marca al menos "Pendientes del mes" o "Visitas programadas desde manana".', prompt: '' };
  }
  var baseAddress = (CONFIG.BASE_ADDRESS || '').toString().trim();
  if (baseAddress) {
    lines.unshift('PUNTO DE PARTIDA Y DE REGRESO (el fumigador sale y vuelve aca cada dia): ' + baseAddress);
    lines.unshift('');
  }
  var baseCoords = null;
  var blat = CONFIG.BASE_LAT != null ? Number(CONFIG.BASE_LAT) : NaN;
  var blng = CONFIG.BASE_LNG != null ? Number(CONFIG.BASE_LNG) : NaN;
  if (!isNaN(blat) && !isNaN(blng)) baseCoords = { lat: blat, lng: blng };
  var dataBlock = lines.join('\n');
  var distanceBlock = buildDistanceBlock_(pendientes, visitasProgramadas, baseCoords);
  if (distanceBlock) dataBlock = dataBlock + '\n\n' + distanceBlock;
  var tz = 'America/Argentina/Buenos_Aires';
  var now = new Date();
  var todayStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var tomorrowDate = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  var tomorrowStr = Utilities.formatDate(tomorrowDate, tz, 'yyyy-MM-dd');
  var fechaRef = 'FECHA DE REFERENCIA: Hoy es ' + todayStr + '. Manana es ' + tomorrowStr + '. Las sugerencias de dias deben ser A PARTIR DE MANANA (incluyendo manana si aplica), no empezar recien el lunes. Si manana es jueves, sugeri visitas para jueves, viernes, sabado, etc. segun convenga.';
  var reglaAplicaciones = aplicacionesRecientes.length > 0
    ? ' REGLA IMPORTANTE: Entre una aplicacion y la siguiente del mismo tratamiento debe haber aproximadamente 15 dias. Para los clientes listados en "ULTIMA APLICACION REALIZADA", no sugerir la siguiente aplicacion antes de 15 dias desde esa fecha (contando desde el dia siguiente a la fecha indicada).'
    : '';
  var reglaNoLaborables = nonWorkingDays.length > 0
    ? (' DIAS NO LABORABLES: ' + nonWorkingDays.join(', ') + '. NO programes visitas en esas fechas.')
    : '';
  var prompt = 'Sos un asistente que ayuda a planificar rutas de visitas a domicilio en Argentina. ' +
    fechaRef + '\n\n' +
    'Tenes esta informacion (nombre cliente, direccion, tipo de visita).\n\n' + dataBlock + '\n\n' +
    'Restricciones: ventana horaria de 7:00 a 15:00, aproximadamente 45 minutos por visita. Cada dia el recorrido sale desde el punto de partida/regreso y debe volver ahi.' + reglaAplicaciones + reglaNoLaborables + ' ' +
    (distanceBlock ? 'Si aparecen DISTANCIAS en km (incluyendo Base), usa esas distancias para ordenar por proximidad real. ' : '') +
    'Recomenda un orden por proximidad geografica (agrupando por zona/barrio/localidad cuando sea posible) y sugeri a partir de manana que dia conviene hacer cada PENDIENTE y en que orden ese dia, considerando las visitas ya programadas. ' +
    'Responde en espanol, de forma clara y directa, con dias (Lunes, Martes, etc.) y horarios sugeridos (ej. 7:00, 7:45, 8:30...). Da la respuesta COMPLETA de punta a punta; no la cortes a la mitad.';
  return { error: '', prompt: prompt };
}

function getGroqRecommendation(payload) {
  var apiKey = getGroqApiKey_();
  if (!apiKey) {
    return 'Error: Para usar Groq configurá GROQ_API_KEY (Propiedades de script o CONFIG.GROQ_API_KEY) y CONFIG.AI_PROVIDER = "groq". Clave gratis en https://console.groq.com';
  }
  var built = buildRecommendationPrompt_(payload);
  if (built.error) return built.error;
  var result = callGroqPromptWithFallback_(built.prompt, 4096);
  if (result.error) return 'Error: ' + result.error;
  var out = result.text || 'Sin respuesta.';
  if (result.finishReason === 'length') {
    out += '\n\n[La respuesta pudo cortarse por longitud. Podés pedir "continuá desde donde quedó" en el chat.]';
  }
  return out;
}

function getGroqChatReply(payload) {
  var apiKey = getGroqApiKey_();
  if (!apiKey) {
    return 'Error: Para usar Groq configurá GROQ_API_KEY y CONFIG.AI_PROVIDER = "groq".';
  }
  var conversationText = payload.conversationText || '';
  var userMessage = (payload.userMessage || '').trim();
  if (!userMessage) return 'Escribí una pregunta o pedido.';
  var prompt = 'Sos un asistente que ayuda a planificar visitas a domicilio (rutas, horarios 7-15, ~45 min por visita). ' +
    'El usuario ya recibió una recomendación y ahora hace una pregunta de seguimiento.\n\n';
  if (conversationText) {
    prompt += 'Contexto de la conversación anterior:\n' + conversationText + '\n\n';
  }
  prompt += 'Pregunta o pedido del usuario: ' + userMessage + '\n\nRespondé en español, de forma clara y directa. Dá la respuesta COMPLETA; no la cortes a la mitad.';
  var result = callGroqPromptWithFallback_(prompt, 2048);
  if (result.error) return 'Error: ' + result.error;
  var out = result.text || 'Sin respuesta.';
  if (result.finishReason === 'length') {
    out += '\n\n[La respuesta pudo cortarse. Podés pedir "continuá" en el siguiente mensaje.]';
  }
  return out;
}

/**
 * Recibe payload: { pendientes, visitasProgramadas, aplicacionesRecientes }
 * aplicacionesRecientes: [{ clientName, address, lastApplicationDate, nextApplicationNumber, totalApplications }]
 * Devuelve texto con la recomendación. Usa Groq si AI_PROVIDER es 'groq', sino Gemini.
 */
function getGeminiRecommendation(payload) {
  if (getAiProvider_() === 'groq') {
    return getGroqRecommendation(payload);
  }
  var apiKey = getGeminiApiKey_();
  if (!apiKey) {
    return 'Error: No está configurada la API key de Gemini. En el editor de Apps Script: Proyecto > Propiedades del proyecto > Propiedades de script > agregar GEMINI_API_KEY con tu clave de https://aistudio.google.com/app/apikey (gratis).';
  }
  var built = buildRecommendationPrompt_(payload);
  if (built.error) return built.error;
  var prompt = built.prompt;
  try {
    // Modelo con cuota gratuita (Gemini 2.5 Flash). Límite salida hasta 65536 tokens en free tier; usamos 16384 para respuestas largas.
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(apiKey);
    var body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 16384,
        responseMimeType: 'text/plain'
      }
    };
    var options = {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
      fetchTimeoutSeconds: 120
    };
    var response = UrlFetchApp.fetch(url, options);
    var code = response.getResponseCode();
    var text = response.getContentText();
    if (code !== 200) {
      try {
        var err = JSON.parse(text);
        return 'Error de la API Gemini (' + code + '): ' + (err.error && err.error.message ? err.error.message : text);
      } catch (e) {
        return 'Error de la API Gemini (' + code + '): ' + text;
      }
    }
    var data = JSON.parse(text);
    var candidate = data.candidates && data.candidates[0];
    if (!candidate || !candidate.content || !candidate.content.parts || !candidate.content.parts[0]) {
      return 'La API no devolvió texto. Respuesta: ' + JSON.stringify(data);
    }
    var out = candidate.content.parts[0].text || 'Sin respuesta.';
    if (candidate.finishReason === 'MAX_TOKENS') {
      out += '\n\n[La respuesta pudo cortarse por longitud. Podés pedir "continuá desde donde quedó" en el chat.]';
    }
    return out;
  } catch (e) {
    Logger.log('getGeminiRecommendation error: ' + e.toString());
    return 'Error al llamar a Gemini: ' + (e.message || e.toString());
  }
}

function getRecommendationWithDebug(payload) {
  var provider = getAiProvider_();
  var built = buildRecommendationPrompt_(payload);
  if (built.error) {
    return { text: built.error, prompt: '', provider: provider, error: '' };
  }

  if (provider === 'groq') {
    var apiKey = getGroqApiKey_();
    if (!apiKey) {
      return {
        text: 'Error: Para usar Groq configurá GROQ_API_KEY (Propiedades de script o CONFIG.GROQ_API_KEY) y CONFIG.AI_PROVIDER = "groq". Clave gratis en https://console.groq.com',
        prompt: built.prompt,
        provider: provider,
        error: 'missing_api_key'
      };
    }
    var groqResult = callGroqPromptWithFallback_(built.prompt, 4096);
    if (groqResult.error) {
      return { text: 'Error: ' + groqResult.error, prompt: groqResult.usedPrompt || built.prompt, provider: provider, error: groqResult.error };
    }
    var out = groqResult.text || 'Sin respuesta.';
    if (groqResult.finishReason === 'length') {
      out += '\n\n[La respuesta pudo cortarse por longitud. Podés pedir "continuá desde donde quedó" en el chat.]';
    }
    return { text: out, prompt: groqResult.usedPrompt || built.prompt, provider: provider, error: '' };
  }

  var text = getGeminiRecommendation(payload);
  return { text: text, prompt: built.prompt, provider: provider, error: '' };
}

/**
 * Chat de seguimiento: recibe el historial de conversación (texto) y el mensaje nuevo del usuario.
 * payload: { conversationText: string, userMessage: string }
 * Usa Groq si AI_PROVIDER es 'groq', sino Gemini.
 */
function getGeminiChatReply(payload) {
  if (getAiProvider_() === 'groq') {
    return getGroqChatReply(payload);
  }
  var apiKey = getGeminiApiKey_();
  if (!apiKey) {
    return 'Error: No está configurada la API key de Gemini.';
  }
  var conversationText = payload.conversationText || '';
  var userMessage = (payload.userMessage || '').trim();
  if (!userMessage) {
    return 'Escribí una pregunta o pedido.';
  }
  var prompt = 'Sos un asistente que ayuda a planificar visitas a domicilio (rutas, horarios 7-15, ~45 min por visita). ' +
    'El usuario ya recibió una recomendación y ahora hace una pregunta de seguimiento.\n\n';
  if (conversationText) {
    prompt += 'Contexto de la conversación anterior:\n' + conversationText + '\n\n';
  }
  prompt += 'Pregunta o pedido del usuario: ' + userMessage + '\n\nRespondé en español, de forma clara y directa. Dá la respuesta COMPLETA; no la cortes a la mitad.';
  try {
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(apiKey);
    var body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192,
        responseMimeType: 'text/plain'
      }
    };
    var options = {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
      fetchTimeoutSeconds: 120
    };
    var response = UrlFetchApp.fetch(url, options);
    var code = response.getResponseCode();
    var text = response.getContentText();
    if (code !== 200) {
      try {
        var err = JSON.parse(text);
        return 'Error de la API (' + code + '): ' + (err.error && err.error.message ? err.error.message : text);
      } catch (e) {
        return 'Error de la API (' + code + '): ' + text;
      }
    }
    var data = JSON.parse(text);
    var candidate = data.candidates && data.candidates[0];
    if (!candidate || !candidate.content || !candidate.content.parts || !candidate.content.parts[0]) {
      return 'La API no devolvió texto.';
    }
    var out = candidate.content.parts[0].text || 'Sin respuesta.';
    if (candidate.finishReason === 'MAX_TOKENS') {
      out += '\n\n[La respuesta pudo cortarse. Podés pedir "continuá" en el siguiente mensaje.]';
    }
    return out;
  } catch (e) {
    Logger.log('getGeminiChatReply error: ' + e.toString());
    return 'Error: ' + (e.message || e.toString());
  }
}

// =============================================================================
// Google Calendar: bloques genéricos "Lozanor" (misma cuenta que ejecuta el script)
// =============================================================================

function readVisitGoogleCalendarEventIdFromSheet_(ss, visitId) {
  if (!visitId || !ss) return '';
  const sh = ss.getSheetByName('Visits');
  if (!sh) return '';
  const lr = sh.getLastRow();
  const lc = sh.getLastColumn();
  if (lr < 2 || lc < 1) return '';
  const headers = sh.getRange(1, 1, 1, lc).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  const idCol = headers.indexOf('id');
  const gCol = headers.indexOf('googleCalendarEventId');
  if (idCol === -1 || gCol === -1) return '';
  const idCol1 = idCol + 1;
  const gCol1 = gCol + 1;
  const ids = sh.getRange(2, idCol1, lr, idCol1).getValues();
  const vals = sh.getRange(2, gCol1, lr, gCol1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(visitId)) return String(vals[i][0] || '').trim();
  }
  return '';
}

function readClientNameById_(ss, clientId) {
  if (!ss || clientId === null || clientId === undefined) return '';
  var cid = String(clientId).trim();
  if (!cid) return '';
  var sh = ss.getSheetByName('Clients');
  if (!sh) return '';
  var lr = sh.getLastRow();
  var lc = sh.getLastColumn();
  if (lr < 2 || lc < 1) return '';
  var headers = sh.getRange(1, 1, 1, lc).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var idCol = headers.indexOf('id');
  var nameCol = headers.indexOf('name');
  if (nameCol === -1) nameCol = headers.indexOf('clientName');
  if (idCol === -1 || nameCol === -1) return '';
  var idCol1 = idCol + 1;
  var nameCol1 = nameCol + 1;
  var ids = sh.getRange(2, idCol1, lr, idCol1).getValues();
  var names = sh.getRange(2, nameCol1, lr, nameCol1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === cid) return String(names[i][0] || '').trim();
  }
  return '';
}

function sanitizeCalendarEventTitle_(s) {
  return String(s || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 900);
}

function buildLozanorCalendarEventTitle_(visit) {
  var prefix = (CONFIG.LOZANOR_CALENDAR_EVENT_TITLE || 'Lozanor').toString().trim() || 'Lozanor';
  var cn = '';
  if (visit && visit.clientName && String(visit.clientName).trim()) {
    cn = String(visit.clientName).trim();
  } else if (visit && visit.clientId) {
    try {
      cn = readClientNameById_(getSpreadsheet_(), visit.clientId);
    } catch (e) {
      Logger.log('buildLozanorCalendarEventTitle_: ' + e);
    }
  }
  if (!cn) cn = 'Cliente';
  return sanitizeCalendarEventTitle_(prefix + ': ' + cn);
}

function visitHasTruthyDeletedAt_(visit) {
  var d = visit && visit.deletedAt;
  if (d === null || d === undefined) return false;
  return String(d).trim().length > 0;
}

function visitStartAndEndDates_(visit) {
  var v = visit || {};
  if (!v.date) return null;
  var norm = normalizeDate(v.date);
  if (!norm) return null;
  var ex = extractDateAndTime(norm);
  if (!ex || !ex.date) return null;
  var timeStr = normalizeTimeValue(v.time || ex.time || '09:00');
  var hm = String(timeStr).split(':');
  var hh = parseInt(hm[0], 10);
  var mm = parseInt(hm[1], 10) || 0;
  if (isNaN(hh)) hh = 9;
  if (isNaN(mm)) mm = 0;
  var ymd = ex.date.split('-');
  var y = parseInt(ymd[0], 10);
  var mo = parseInt(ymd[1], 10) - 1;
  var d = parseInt(ymd[2], 10);
  if (isNaN(y) || isNaN(mo) || isNaN(d)) return null;
  var start = new Date(y, mo, d, hh, mm, 0, 0);
  var dur = parseInt(CONFIG.CALENDAR_EVENT_DURATION_MINUTES, 10);
  if (isNaN(dur) || dur < 10) dur = 45;
  if (dur > 24 * 60) dur = 24 * 60;
  var end = new Date(start.getTime() + dur * 60 * 1000);
  return { start: start, end: end };
}

function visitShouldBlockGoogleCalendar_(visit) {
  if (!visit) return false;
  if (visitHasTruthyDeletedAt_(visit)) return false;
  var st = String(visit.status || '').trim();
  if (st === 'CANCELADA' || st === 'REALIZADA') return false;
  var bounds = visitStartAndEndDates_(visit);
  return !!(bounds && bounds.start && !isNaN(bounds.start.getTime()));
}

function safeDeleteCalendarEventById_(calendar, eventId) {
  if (!calendar || !eventId) return;
  try {
    var ev = calendar.getEventById(String(eventId));
    if (ev) ev.deleteEvent();
  } catch (e) {
    Logger.log('safeDeleteCalendarEventById_: ' + e);
  }
}

function syncVisitRowToGoogleCalendar_(visit) {
  var calId = (CONFIG.GOOGLE_CALENDAR_ID || '').toString().trim();
  if (!calId) {
    return { ok: true, skipped: true, googleCalendarEventId: String((visit && visit.googleCalendarEventId) || '') };
  }
  var calendar = null;
  try {
    calendar = CalendarApp.getCalendarById(calId);
  } catch (e) {
    Logger.log('CalendarApp.getCalendarById: ' + e);
  }
  if (!calendar) {
    Logger.log('Lozanor Calendar: no se pudo abrir el calendario con ID: ' + calId);
    return { ok: false, error: 'calendar_not_found', googleCalendarEventId: String((visit && visit.googleCalendarEventId) || '') };
  }

  var prevId = String((visit && visit.googleCalendarEventId) || '').trim();
  var title = buildLozanorCalendarEventTitle_(visit);
  var wants = visitShouldBlockGoogleCalendar_(visit);
  var bounds = wants ? visitStartAndEndDates_(visit) : null;

  if (!wants || !bounds) {
    if (prevId) safeDeleteCalendarEventById_(calendar, prevId);
    return { ok: true, googleCalendarEventId: '' };
  }

  var start = bounds.start;
  var end = bounds.end;
  if (!start || !end || isNaN(start.getTime()) || isNaN(end.getTime())) {
    if (prevId) safeDeleteCalendarEventById_(calendar, prevId);
    return { ok: true, googleCalendarEventId: '' };
  }

  if (prevId) {
    var ev = null;
    try {
      ev = calendar.getEventById(prevId);
    } catch (e2) {
      ev = null;
    }
    if (ev) {
      try {
        ev.setTitle(title);
        ev.setTime(start, end);
        if (typeof ev.setDescription === 'function') ev.setDescription('');
      } catch (e3) {
        Logger.log('Error actualizando evento Calendar: ' + e3);
      }
      try {
        ev.setTransparency(CalendarApp.EventTransparency.OPAQUE);
      } catch (ignore) {}
      return { ok: true, googleCalendarEventId: prevId };
    }
  }

  var created = calendar.createEvent(title, start, end, { description: '' });
  var newId = created.getId();
  try {
    created.setTransparency(CalendarApp.EventTransparency.OPAQUE);
  } catch (ignore2) {}
  return { ok: true, googleCalendarEventId: newId };
}

function patchVisitGoogleCalendarEventId_(visitId, googleCalendarEventId) {
  if (!visitId) return;
  var ss = getSpreadsheet_();
  if (!ss) return;
  var sh = ss.getSheetByName('Visits');
  if (!sh) return;
  var lr = sh.getLastRow();
  if (lr < 2) return;
  var lc = sh.getLastColumn();
  if (lc < 1) return;
  var headers = sh.getRange(1, 1, 1, lc).getValues()[0].map(function (h) {
    return String(h || '').trim();
  });
  var idCol = headers.indexOf('id');
  if (idCol === -1) return;
  var gCol = headers.indexOf('googleCalendarEventId');
  if (gCol === -1) {
    sh.getRange(1, lc + 1).setValue('googleCalendarEventId');
    gCol = lc;
  }
  var idCol1 = idCol + 1;
  var gCol1 = gCol + 1;
  var idMatrix = sh.getRange(2, idCol1, lr, idCol1).getValues();
  for (var i = 0; i < idMatrix.length; i++) {
    if (String(idMatrix[i][0]) === String(visitId)) {
      sh.getRange(i + 2, gCol1).setValue(googleCalendarEventId || '');
      return;
    }
  }
}

function afterVisitRowSavedCalendarSync_(dataObj) {
  var syn = syncVisitRowToGoogleCalendar_(dataObj);
  var nextId = syn.googleCalendarEventId !== undefined ? String(syn.googleCalendarEventId || '') : String(dataObj.googleCalendarEventId || '');
  var prevId = String(dataObj.googleCalendarEventId || '');
  if (nextId !== prevId) {
    patchVisitGoogleCalendarEventId_(dataObj.id, nextId);
  }
}

/**
 * Ejecutar UNA VEZ desde el editor (▶) después de pegar GOOGLE_CALENDAR_ID.
 * Crea y borra un evento de prueba; si falla, revisá ID y permisos.
 */
function testLozanorCalendarAccess() {
  var id = (CONFIG.GOOGLE_CALENDAR_ID || '').toString().trim();
  if (!id) return 'Configurá CONFIG.GOOGLE_CALENDAR_ID en Code.gs (ID del calendario secundario).';
  var cal = CalendarApp.getCalendarById(id);
  if (!cal) return 'No se pudo abrir el calendario. Revisá el ID y que este proyecto use la cuenta que es dueña del calendario (o que esté compartido con permiso de hacer cambios).';
  var now = new Date();
  var start = new Date(now.getTime() + 3 * 60 * 1000);
  var end = new Date(start.getTime() + 15 * 60 * 1000);
  var ev = cal.createEvent('Lozanor — prueba (podés borrar)', start, end);
  ev.deleteEvent();
  return 'OK: Calendar responde. Ya podés usar la app; al guardar visitas se crearán bloques "Lozanor".';
}

/**
 * Opcional: re-sincroniza todas las filas de Visits (útil la primera vez o si hubo errores).
 * Ejecutar desde el editor Apps Script.
 */
function repairLozanorCalendarAllVisits() {
  var data = getData();
  var visits = data.visits || [];
  var ok = 0;
  visits.forEach(function (v) {
    try {
      afterVisitRowSavedCalendarSync_(v);
      ok++;
    } catch (e) {
      Logger.log('repair visit ' + (v && v.id) + ': ' + e);
    }
  });
  Logger.log('repairLozanorCalendarAllVisits visitas procesadas: ' + ok);
  return ok;
}

/*
  ---------- PASOS MANUALES (vos) ----------

  1) Google Calendar (web) con la MISMA cuenta con la que publicás / ejecutás esta app (p. ej. la cuenta dueña del Apps Script).
  2) Crear calendario nuevo: "+" junto a "Otros calendarios" > Crear calendario. Nombre sugerido: "Lozanor".
  3) Abrir ese calendario > engranaje "Configuración y uso" > desplazá hasta "Integrar calendario" y copiá el "ID de calendario".
  4) En Code.gs, pegá ese valor en CONFIG.GOOGLE_CALENDAR_ID (entre comillas).
  5) Copiá el archivo appsscript.json de este proyecto al proyecto en script.google.com (o en el editor: Proyecto > Ajustes del proyecto > ver manifest), para que figuren los permisos de Calendar, Sheets, etc.
  6) En Apps Script: seleccioná la función testLozanorCalendarAccess > Ejecutar. Aceptá el permiso de Google Calendar.
  7) Volvé a desplegar la aplicación web si hace falta (Implementar > Gestionar implementaciones > Editar > Versión nueva).
  8) En la app, al guardar una visita con fecha/hora (no cancelada, no realizada, no borrada), aparece un bloque con el título configurado (por defecto "Lozanor"). Al cancelar, realizar, borrar o quitar la fecha, el bloque se borra o deja de actualizarse según corresponda.
  9) Opcional: en el editor ejecutá repairLozanorCalendarAllVisits() una vez para alinear visitas viejas.

  Nota: la Web App debe ejecutarse como "Yo" (la cuenta donde está el calendario) para que CalendarApp pueda escribir ahí.
*/