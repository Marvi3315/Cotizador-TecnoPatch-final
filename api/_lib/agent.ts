import { reserveQuoteNumber } from './quoteNumber.js';
import { buildQuotePdfBuffer } from './quotePdf.js';
import { adoptPendingPhotos, balanceOf, createReportDoc, isInternal, normalizeReportDoc, paidOf, REPORT_DEFAULT_PROVIDER, REPORT_KINDS, statusOf, withPayment } from './reports.js';
import { buildReportPdfBuffer } from './reportPdf.js';

// =====================================================================
// Agente de Nova: herramientas reales sobre el cotizador + loop de LLM
// =====================================================================

export type Item = { nombre: string; cantidad: number; precioUnitario: number };
export type Draft = {
  clientId: string | null;
  newClient: { name: string; phone: string; company: string } | null;
  projectType: string;
  projectScope: string;
  technicalNotes: string;
  conditions: string[];
  items: Item[];
};
export type Pending = { tool: string; args: any; msgId: string; at: number } | null;
export type LastReport = { id: string; folio: string; at: number; photos: number } | null;
export type AgentState = { draft: Draft; extrasAsked: boolean; pending: Pending; lastReport?: LastReport };

export const emptyDraft = (): Draft => ({ clientId: null, newClient: null, projectType: '', projectScope: '', technicalNotes: '', conditions: [], items: [] });
export const emptyState = (): AgentState => ({ draft: emptyDraft(), extrasAsked: false, pending: null, lastReport: null });

export type AgentCtx = {
  db: any;
  from: string;
  senderName: string;
  userText: string;
  messageId: string;
  state: AgentState;
  sendPdf: (buffer: Buffer, filename: string, caption: string) => Promise<void>;
  notify?: (text: string) => Promise<void>;
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const STATUSES = ['Borrador', 'Enviada', 'Seguimiento', 'Aceptada', 'Rechazada'];
const IVA = 0.16;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (n: number) => `$${(Number(n) || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const norm = (s: any) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const YES = /^\s*(s[ií]|sip|simon|dale|ok|okay|va|vale|confirmo|confirmado|hazlo|adelante|claro|correcto|procede|aplicalo|aplícalo)(?![a-záéíóúñ])/i;
const WANTS_NOW = /(?<![a-záéíóúñ])(gen[eé]ra(la|r|me)?|m[aá]nda(me|la|mela|melo|lo)?|env[ií]a(la|me)?|listo|hazla|ya est[aá]|as[ií]|en pdf|sin (alcance|notas)|no)(?![a-záéíóúñ])/i;

// ---------------------------------------------------------------------
// Utilidades de cotizaciones
// ---------------------------------------------------------------------
const docItemsToSimple = (doc: any): Item[] =>
  (doc.items || []).map((it: any) => ({
    nombre: it.product?.titulo || 'Producto',
    cantidad: Number(it.quantity) || 1,
    precioUnitario: Number(it.unitPriceMxn) || 0
  }));

const makeDocItem = (it: Item) => ({
  quantity: Number(it.cantidad) || 1,
  unitPriceMxn: Number(it.precioUnitario) || 0,
  product: {
    producto_id: `wa-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    modelo: 'WhatsApp', total_existencia: 0, titulo: it.nombre, marca: 'Partida manual', img_portada: '', garantia: '',
    sat_key: '', sat_description: '', pvol: '', peso: '', alto: '', largo: '', ancho: '', link: '',
    precios: { precio_1: '0', precio_especial: '0', precio_descuento: '0', precio_lista: '0' },
    isManual: true, manualCategory: 'Manual', unit: 'pz'
  }
});

const totalsOf = (items: Item[], includeTax: boolean) => {
  const subtotal = round2(items.reduce((s, it) => s + (Number(it.cantidad) || 1) * (Number(it.precioUnitario) || 0), 0));
  const tax = includeTax ? round2(subtotal * IVA) : 0;
  return { subtotal, tax, total: round2(subtotal + tax) };
};

// Ajusta precios: por margen (%) o dejando el subtotal EXACTO en un objetivo.
export const applyAdjustment = (items: Item[], aj?: { tipo?: string; valor?: number } | null): Item[] => {
  if (!aj || !aj.tipo || !(Number(aj.valor) !== 0)) return items.map(i => ({ ...i }));
  const valor = Number(aj.valor);
  if (aj.tipo === 'margen') {
    const factor = 1 + valor / 100;
    return items.map(i => ({ ...i, precioUnitario: round2(i.precioUnitario * factor) }));
  }
  if (aj.tipo === 'subtotal_objetivo') {
    const target = round2(valor);
    const current = items.reduce((s, i) => s + i.cantidad * i.precioUnitario, 0);
    if (current <= 0) return items.map(i => ({ ...i }));
    const factor = target / current;
    const out = items.map(i => ({ ...i, precioUnitario: Math.max(1, Math.round(i.precioUnitario * factor)) }));
    let diff = round2(target - out.reduce((s, i) => s + i.cantidad * i.precioUnitario, 0));
    if (diff !== 0) {
      // absorber la diferencia en la partida de cantidad 1 mas cara; si no hay, en la de menor cantidad
      let idx = -1;
      out.forEach((i, k) => { if (i.cantidad === 1 && (idx < 0 || i.precioUnitario > out[idx].precioUnitario)) idx = k; });
      if (idx < 0) out.forEach((i, k) => { if (idx < 0 || i.cantidad < out[idx].cantidad) idx = k; });
      out[idx].precioUnitario = round2(out[idx].precioUnitario + diff / out[idx].cantidad);
    }
    return out;
  }
  return items.map(i => ({ ...i }));
};


// Busca clientes por nombre/empresa tolerando errores de dedo y nombres parciales
const fuzzyClients = async (db: any, texto: string) => {
  const snap = await db.collection('clients').get();
  const tokens = norm(texto).split(' ').filter(Boolean);
  return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
    .map((c: any) => {
      const hay = norm(`${c.name} ${c.company}`);
      const score = tokens.length ? tokens.filter((t: string) => hay.includes(t) || (t.length > 4 && hay.split(' ').some((w: string) => w.startsWith(t.slice(0, 4))))).length / tokens.length : 0;
      return { c, score };
    })
    .filter((x: any) => x.score >= 0.5).sort((x: any, y: any) => y.score - x.score);
};

const findQuote = async (db: any, folioText: string): Promise<{ id: string; ref: any; data: any } | null> => {
  const folio = String(folioText || '').trim().toUpperCase();
  if (!folio) return null;
  const exact = await db.collection('quoteHistory').where('quoteNumber', '==', folio).limit(1).get();
  if (!exact.empty) { const d = exact.docs[0]; return { id: d.id, ref: d.ref, data: d.data() }; }
  const snap = await db.collection('quoteHistory').orderBy('savedAt', 'desc').limit(300).get();
  const digits = folio.replace(/\D/g, '');
  const hit = snap.docs.find((d: any) => {
    const qn = String(d.data().quoteNumber || '').toUpperCase();
    return qn === folio || (digits.length >= 1 && digits.length <= 4 && qn.endsWith('-' + digits.padStart(4, '0'))) || (digits.length >= 5 && qn.replace(/\D/g, '').endsWith(digits));
  });
  return hit ? { id: hit.id, ref: hit.ref, data: hit.data() } : null;
};

const quoteSummary = (q: any) => ({
  folio: q.quoteNumber, cliente: q.clientCompany || q.clientName, estatus: q.quoteStatus || 'Borrador',
  subtotal: q.subtotal, iva: q.tax, total: q.total, fecha: q.date, vendedor: q.salesRep || ''
});

const pdfFromDoc = (q: any): Buffer => buildQuotePdfBuffer({
  quoteNumber: q.quoteNumber, date: q.date || '', clientName: q.clientName || '', clientCompany: q.clientCompany || '',
  clientPhone: q.clientPhone || '', projectType: q.projectType || undefined, projectScope: q.projectScope || undefined,
  technicalNotes: q.technicalNotes || undefined,
  items: docItemsToSimple(q).map(i => ({ ...i, categoria: 'Partida manual' })),
  subtotal: Number(q.subtotal) || 0, tax: Number(q.tax) || 0, total: Number(q.total) || 0,
  includeTax: q.includeTax !== false && Number(q.tax) > 0, validityDays: q.validityDays || 15, exchangeRate: Number(q.pdfExchangeRate) || 18,
  conditions: Array.isArray(q.conditions) && q.conditions.length ? q.conditions : undefined
});

const sendQuotePdf = async (ctx: AgentCtx, q: any, caption: string) => {
  await ctx.sendPdf(pdfFromDoc(q), `${q.quoteNumber}.pdf`, caption);
};

const teamMessage = (who: string, action: string, d: any): string => {
  const mxn = (n: any) => money(Number(n) || 0);
  if (action === 'crear_cotizacion' || action === 'duplicar_cotizacion') return `🧾 ${who} creo la cotizacion ${d.folio} para ${d.cliente}. Subtotal ${mxn(d.subtotal)}, total ${mxn(d.total)} MXN.`;
  if (action === 'editar_cotizacion') return `✏️ ${who} modifico la cotizacion ${d.folio}.`;
  if (action === 'cambiar_estatus') return `🔄 ${who} cambio ${d.folio} de ${d.de} a ${d.a}.`;
  if (action === 'registrar_reporte') return `🛠️ ${who} registro el reporte ${d.folio}: ${d.cliente} (${d.servicio}), proveedor ${d.proveedor}, cobro ${mxn(d.cobro)}.`;
  if (action === 'registrar_pago_reporte') return `💵 ${who} registro un abono de ${mxn(d.monto)} en ${d.folio} (${d.cliente}). Saldo: ${mxn(d.saldo)}.`;
  if (action === 'eliminar_reporte') return `🗑️ ${who} elimino el reporte ${d.folio} (${d.cliente}).`;
  if (action === 'modificar_reporte') return `✏️ ${who} modifico el reporte ${d.folio}.`;
  if (action === 'marcar_reportes_pagados') return `💵 ${who} marco ${d.n} reporte(s) de ${d.proveedor || 'proveedores'} liquidados (${mxn(d.total)}).`;
  if (action === 'agendar_cita') return `📅 ${who} agendo una cita con ${d.cliente} el ${d.fecha} a las ${d.hora}.`;
  if (action === 'modificar_cita') {
    const u = d.upd || {};
    if (u.status === 'Cancelada') return `❌ ${who} cancelo la cita con ${d.cliente}.`;
    if (u.date || u.time) return `📅 ${who} reagendo la cita con ${d.cliente}${u.date ? ` para el ${u.date}` : ''}${u.time ? ` a las ${u.time}` : ''}.`;
    return `📅 ${who} actualizo la cita con ${d.cliente}.`;
  }
  return '';
};

const audit = async (ctx: AgentCtx, action: string, detail: any) => {
  try {
    await ctx.db.collection('whatsappAudit').add({ at: Date.now(), from: ctx.from, vendedor: ctx.senderName, action, detail });
  } catch (e) { console.error('audit fallo:', e); }
  try {
    const text = teamMessage(ctx.senderName, action, detail);
    if (text && ctx.notify) await ctx.notify(text);
  } catch (e) { console.error('aviso al equipo fallo:', e); }
};

const resolveClient = async (ctx: AgentCtx, d: { clientId: string | null; newClient: Draft['newClient'] }) => {
  if (d.clientId) {
    const s = await ctx.db.collection('clients').doc(d.clientId).get();
    if (s.exists) { const c: any = s.data(); return { id: d.clientId, name: c.name || '', company: c.company || '', phone: c.phone || '', rfc: c.rfc || '' }; }
  }
  if (d.newClient?.name) {
    const ref = ctx.db.collection('clients').doc();
    const data = {
      id: ref.id, name: d.newClient.name, company: d.newClient.company || d.newClient.name, phone: d.newClient.phone || '', email: '', rfc: '',
      contactRole: '', address: '', source: 'WhatsApp', status: 'Cotizado', owner: `Ventas (WhatsApp - ${ctx.senderName})`, notes: '',
      createdAt: new Date().toISOString()
    };
    await ref.set(data);
    return { id: ref.id, name: data.name, company: data.company, phone: data.phone, rfc: '' };
  }
  return null;
};

const createQuoteFrom = async (
  ctx: AgentCtx,
  client: { id: string; name: string; company: string; phone: string; rfc?: string },
  items: Item[],
  meta: { projectType?: string; projectScope?: string; technicalNotes?: string; conditions?: string[] },
  origin: string
) => {
  const totals = totalsOf(items, true);
  const quoteNumber = await reserveQuoteNumber(ctx.db);
  const ref = ctx.db.collection('quoteHistory').doc();
  const date = new Date().toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric' });
  const doc = {
    id: ref.id, quoteNumber, date, items: items.map(makeDocItem), ...totals, includeTax: true, currency: 'MXN', exchangeRate: 1, pdfExchangeRate: 18,
    clientName: client.name, clientCompany: client.company, clientPhone: client.phone, quoteStatus: 'Borrador',
    salesRep: `WhatsApp - ${ctx.senderName}`, validityDays: 15, savedAt: Date.now(),
    projectType: meta.projectType || '', projectScope: meta.projectScope || '', technicalNotes: meta.technicalNotes || '',
    conditions: meta.conditions || []
  };
  await ref.set(doc);
  await sendQuotePdf(ctx, doc,
    `Lista la cotizacion de ${client.company || client.name}.\n\nFolio: ${quoteNumber}\nSubtotal: ${money(totals.subtotal)}\nIVA: ${money(totals.tax)}\nTotal: ${money(totals.total)} MXN`);
  await audit(ctx, origin, { folio: quoteNumber, cliente: client.company || client.name, ...totals });
  return { folio: quoteNumber, cliente: client.company || client.name, partidas: items.length, ...totals };
};

// ---------------------------------------------------------------------
// Herramientas
// ---------------------------------------------------------------------
const partidaSchema = {
  type: 'object',
  properties: {
    nombre: { type: 'string' },
    cantidad: { type: 'number' },
    precio_unitario: { type: 'number', description: 'sin IVA, MXN' }
  },
  required: ['nombre', 'precio_unitario']
};
const ajusteSchema = {
  type: 'object',
  description: 'margen: % a subir (o bajar si es negativo) todos los precios. subtotal_objetivo: deja el subtotal SIN IVA exacto en valor.',
  properties: { tipo: { type: 'string', enum: ['margen', 'subtotal_objetivo'] }, valor: { type: 'number' } },
  required: ['tipo', 'valor']
};

const CITA_TIPOS = ['Visita tecnica', 'Seguimiento', 'Cierre', 'Instalacion', 'Otro'];
const CITA_ESTATUS = ['Programada', 'Realizada', 'Reagendada', 'Cancelada'];
const TZ = 'America/Mexico_City';
const todayMx = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const nowHmMx = () => new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const addDaysIso = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const diaDe = (iso: string) => DIAS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
const validDate = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`));
const normHora = (v: any) => { const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})$/); if (!m || +m[1] > 23 || +m[2] > 59) return null; return `${m[1].padStart(2, '0')}:${m[2]}`; };
const minutes = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const ACTIVE_CITA = ['Programada', 'Reagendada'];

export const TOOLS: any[] = [
  { type: 'function', function: { name: 'buscar_clientes', description: 'Busca clientes por nombre/empresa (tolera errores). Usala antes de tratar a alguien como cliente nuevo.', parameters: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] } } },
  { type: 'function', function: { name: 'buscar_cotizaciones', description: 'Lista cotizaciones (recientes primero) filtrando por texto (cliente/folio), estatus y/o dias.', parameters: { type: 'object', properties: { texto: { type: 'string' }, estatus: { type: 'string', enum: STATUSES }, dias: { type: 'number' }, limite: { type: 'number' } } } } },
  { type: 'function', function: { name: 'ver_cotizacion', description: 'Detalle de una cotizacion: partidas numeradas, totales, alcance, notas, estatus.', parameters: { type: 'object', properties: { folio: { type: 'string' } }, required: ['folio'] } } },
  { type: 'function', function: { name: 'actualizar_borrador', description: 'Guarda el BORRADOR de una cotizacion NUEVA. Llamala cada vez que den cliente, partidas, alcance o notas. "partidas" REEMPLAZA la lista completa. Lo omitido se conserva. limpiar=true lo descarta.', parameters: { type: 'object', properties: { cliente_id: { type: 'string' }, cliente_nuevo: { type: 'object', properties: { nombre: { type: 'string' }, telefono: { type: 'string' }, empresa: { type: 'string' } }, required: ['nombre'] }, tipo_proyecto: { type: 'string' }, alcance: { type: 'string' }, notas_tecnicas: { type: 'string' }, condiciones: { type: 'array', items: { type: 'string' } }, partidas: { type: 'array', items: partidaSchema }, limpiar: { type: 'boolean' } } } } },
  { type: 'function', function: { name: 'crear_cotizacion', description: 'Genera y envia el PDF de la cotizacion NUEVA con el borrador. Opcional: ajuste de precios.', parameters: { type: 'object', properties: { ajuste: ajusteSchema } } } },
  { type: 'function', function: { name: 'duplicar_cotizacion', description: 'Crea cotizacion NUEVA copiando las partidas de otra, para otro cliente, con ajuste opcional. Envia el PDF.', parameters: { type: 'object', properties: { folio: { type: 'string' }, cliente_id: { type: 'string' }, cliente_nuevo: { type: 'object', properties: { nombre: { type: 'string' }, telefono: { type: 'string' }, empresa: { type: 'string' } }, required: ['nombre'] }, ajuste: ajusteSchema, alcance: { type: 'string' }, notas_tecnicas: { type: 'string' } }, required: ['folio'] } } },
  { type: 'function', function: { name: 'editar_cotizacion', description: 'Modifica una cotizacion EXISTENTE (partidas por numero desde 1, agregar/quitar, alcance, notas o ajuste). NO aplica: devuelve antes/despues y espera "si" del vendedor (luego confirmar_accion).', parameters: { type: 'object', properties: { folio: { type: 'string' }, actualizar: { type: 'array', items: { type: 'object', properties: { partida: { type: 'number' }, nombre: { type: 'string' }, cantidad: { type: 'number' }, precio_unitario: { type: 'number' } }, required: ['partida'] } }, agregar: { type: 'array', items: partidaSchema }, quitar: { type: 'array', items: { type: 'number' } }, alcance: { type: 'string' }, notas_tecnicas: { type: 'string' }, ajuste: ajusteSchema, enviar_pdf: { type: 'boolean' } }, required: ['folio'] } } },
  { type: 'function', function: { name: 'cambiar_estatus', description: 'Cambia estatus de una cotizacion (Borrador, Enviada, Seguimiento, Aceptada, Rechazada). Pide confirmacion.', parameters: { type: 'object', properties: { folio: { type: 'string' }, estatus: { type: 'string', enum: STATUSES }, motivo: { type: 'string' } }, required: ['folio', 'estatus'] } } },
  { type: 'function', function: { name: 'confirmar_accion', description: 'Aplica la accion pendiente SOLO si el ultimo mensaje del vendedor dice que si.' } },
  { type: 'function', function: { name: 'cancelar_accion', description: 'Descarta la accion pendiente si el vendedor dice que no.' } },
  { type: 'function', function: { name: 'enviar_pdf', description: 'Reenvia el PDF de una cotizacion existente.', parameters: { type: 'object', properties: { folio: { type: 'string' } }, required: ['folio'] } } },
  { type: 'function', function: { name: 'resumen_ventas', description: 'Resumen de los ultimos N dias (default 7): por estatus, por vendedor y cotizaciones estancadas (>5 dias sin cerrar).', parameters: { type: 'object', properties: { dias: { type: 'number' } } } } },
  { type: 'function', function: { name: 'listar_clientes', description: 'Lista los clientes dados de alta en el CRM (orden alfabetico). Filtros opcionales por texto o estatus (Prospecto, Cotizado, Seguimiento, Cliente, Pausado).', parameters: { type: 'object', properties: { texto: { type: 'string' }, estatus: { type: 'string', enum: ['Prospecto', 'Cotizado', 'Seguimiento', 'Cliente', 'Pausado'] }, limite: { type: 'number' } } } } },
  { type: 'function', function: { name: 'ver_agenda', description: 'Consulta las citas/visitas de la agenda del CRM. Por defecto hoy y los proximos 7 dias. Fechas YYYY-MM-DD.', parameters: { type: 'object', properties: { desde: { type: 'string' }, hasta: { type: 'string' }, texto: { type: 'string', description: 'filtra por cliente/titulo' }, solo_mias: { type: 'boolean' }, incluir_canceladas: { type: 'boolean' } } } } },
  { type: 'function', function: { name: 'agendar_cita', description: 'Agenda una cita/visita en el CRM. Convierte fechas relativas (manana, el jueves) a YYYY-MM-DD y la hora a HH:MM de 24h. Si hay choque de horario avisa y no agenda salvo forzar=true.', parameters: { type: 'object', properties: { cliente: { type: 'string', description: 'nombre del cliente o empresa' }, cliente_id: { type: 'string' }, telefono: { type: 'string', description: 'solo si es cliente nuevo' }, fecha: { type: 'string' }, hora: { type: 'string' }, tipo: { type: 'string', enum: CITA_TIPOS }, titulo: { type: 'string' }, lugar: { type: 'string' }, notas: { type: 'string' }, forzar: { type: 'boolean' } }, required: ['cliente', 'fecha', 'hora'] } } },
  { type: 'function', function: { name: 'modificar_cita', description: 'Reagenda, cancela o marca como realizada una cita EXISTENTE (o cambia lugar/notas/tipo). NO aplica: pide "si" al vendedor (luego confirmar_accion). Identificala con cliente (+ fecha_actual si hay varias) o cita_id.', parameters: { type: 'object', properties: { cita_id: { type: 'string' }, cliente: { type: 'string' }, fecha_actual: { type: 'string' }, fecha: { type: 'string' }, hora: { type: 'string' }, estatus: { type: 'string', enum: CITA_ESTATUS }, tipo: { type: 'string', enum: CITA_TIPOS }, lugar: { type: 'string' }, notas: { type: 'string' }, titulo: { type: 'string' } } } } },
  { type: 'function', function: { name: 'registrar_reporte', description: 'Registra un REPORTE DE SERVICIO (trabajo ya realizado por un proveedor como Felipe) en el CRM. Lo dicta el vendedor: cliente, servicio, descripcion, cantidad, cobro. Se guarda de inmediato (sin confirmacion) y devuelve el folio. Las fotos se agregan despues mandandolas por WhatsApp.', parameters: { type: 'object', properties: { cliente: { type: 'string' }, servicio: { type: 'string', description: 'Ej: Levantamiento a Cliente, CCTV / Camaras, Telefonia VoIP, Mantenimiento de Equipos, Cableado estructurado, Control de acceso, Redes / WiFi, Instalacion, Soporte tecnico' }, descripcion: { type: 'string' }, cantidad: { type: 'number' }, unidad: { type: 'string', description: 'camaras, equipos, horas...' }, proveedor: { type: 'string', description: 'quien hizo el trabajo; por defecto Felipe' }, cobro: { type: 'number', description: 'monto del servicio en la moneda indicada (puede ser negativo para descuentos)' }, moneda: { type: 'string', enum: ['MXN', 'USD'], description: 'moneda del pago; MXN por defecto. USD si dicen dolares. No se convierte.' }, fecha: { type: 'string', description: 'YYYY-MM-DD; por defecto hoy' }, estado: { type: 'string', enum: ['Pendiente', 'Pagado'] }, anticipo: { type: 'number', description: 'monto ya pagado al proveedor (anticipo/abono) al registrar' }, tipo: { type: 'string', enum: ['Servicio', 'Favor', 'Compensación'], description: 'Servicio (default, se cobra/paga) o movimiento interno: Favor o Compensación (no se cobra)' }, notas: { type: 'string' } }, required: ['cliente', 'servicio'] } } },
  { type: 'function', function: { name: 'ver_reportes', description: 'Consulta reportes de servicio y totales (pendiente de pago / pagado). Por defecto el mes actual. mes en formato YYYY-MM o "todos".', parameters: { type: 'object', properties: { mes: { type: 'string' }, proveedor: { type: 'string' }, estado: { type: 'string', enum: ['Pendiente', 'Parcial', 'Pagado'], description: 'Parcial = con abonos y saldo' }, tipo: { type: 'string', enum: ['Servicio', 'Favor', 'Compensación'] }, texto: { type: 'string', description: 'filtra por cliente/servicio/folio' } } } } },
  { type: 'function', function: { name: 'modificar_reporte', description: 'Cambia un reporte EXISTENTE (cobro, estado, fecha, cliente, servicio, descripcion, cantidad, proveedor). NO aplica: pide "si" al vendedor (luego confirmar_accion). Usa folio (REP-0007) o, si no lo dan, el ultimo reporte creado.', parameters: { type: 'object', properties: { folio: { type: 'string' }, cliente: { type: 'string' }, servicio: { type: 'string' }, descripcion: { type: 'string' }, cantidad: { type: 'number' }, unidad: { type: 'string' }, proveedor: { type: 'string' }, cobro: { type: 'number' }, moneda: { type: 'string', enum: ['MXN', 'USD'] }, fecha: { type: 'string' }, estado: { type: 'string', enum: ['Pendiente', 'Pagado'], description: 'Pagado = liquida el saldo; Pendiente = borra los abonos' }, tipo: { type: 'string', enum: ['Servicio', 'Favor', 'Compensación'] }, notas: { type: 'string' } } } } },
  { type: 'function', function: { name: 'marcar_reportes_pagados', description: 'Marca como Pagado los reportes PENDIENTES de un proveedor (y mes opcional, o una lista de folios). NO aplica: muestra cuantos y el total, y pide "si" (luego confirmar_accion).', parameters: { type: 'object', properties: { proveedor: { type: 'string' }, mes: { type: 'string', description: 'YYYY-MM' }, folios: { type: 'array', items: { type: 'string' } } } } } },
  { type: 'function', function: { name: 'registrar_pago_reporte', description: 'Registra un ANTICIPO o ABONO pagado al proveedor en un reporte existente (pagos parciales). NO aplica: muestra cuanto llevaba, el abono y el saldo que queda, y pide "si" (luego confirmar_accion). Usa folio o, si no lo dan, el ultimo reporte creado.', parameters: { type: 'object', properties: { folio: { type: 'string' }, monto: { type: 'number', description: 'MXN pagados' }, fecha: { type: 'string', description: 'YYYY-MM-DD; por defecto hoy' }, nota: { type: 'string' } }, required: ['monto'] } } },
  { type: 'function', function: { name: 'enviar_pdf_reporte', description: 'Manda por WhatsApp el PDF de un reporte de servicio (con fotos, firma y datos). version cliente (default, sin cobros), interno (con proveedor, cobro, pagado y saldo) o recibo (recibo/nota de servicio bilingue ingles-espanol con pagos, NO es factura; para clientes que no piden factura). Usa folio o el ultimo reporte creado.', parameters: { type: 'object', properties: { folio: { type: 'string' }, version: { type: 'string', enum: ['cliente', 'interno', 'recibo'] } } } } },
  { type: 'function', function: { name: 'eliminar_reporte', description: 'Elimina un reporte de servicio (y sus fotos). Sirve para borrar duplicados o pruebas. NO aplica: pide "si" al vendedor (luego confirmar_accion). Usa folio (REP-0007) o, si no lo dan, el ultimo reporte creado.', parameters: { type: 'object', properties: { folio: { type: 'string' } } } } }
];


const REPORT_TOOLS = ['registrar_reporte', 'ver_reportes', 'modificar_reporte', 'marcar_reportes_pagados', 'eliminar_reporte', 'registrar_pago_reporte', 'enviar_pdf_reporte', 'buscar_clientes', 'confirmar_accion', 'cancelar_accion'];
const REPORT_RE = /reporte|rep-?\d|abono|anticipo|fue un favor|es un favor|como favor|favor interno|compensa|saldo|le pague|pague|elimin|borra|anula|cobro|felipe|levantamiento|mantenimiento|hicimos|realizamos|trabajamos|trabajo (en|con|de|para)|servicio (en|con|de|para|realizado)|pagad|liquid|por pagar|pendiente de pago|proveedor/;
const AGENDA_TOOLS = ['ver_agenda', 'agendar_cita', 'modificar_cita', 'buscar_clientes', 'confirmar_accion', 'cancelar_accion'];
const AGENDA_RE = /\bcitas?\b|agend|reagend|reunion|junta|visita|calendario|que tengo|manana|pasado manana|esta semana|proxima semana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|a las \d|recuerdame/;
const CORE_TOOLS = ['actualizar_borrador', 'crear_cotizacion', 'buscar_clientes', 'listar_clientes'];
const EXISTING_RE = /cot-\d|folio|historial|ultim|anterior|cambia|modifica|edita|duplic|copia|estatus|aceptad|rechazad|seguimiento|resumen|cuanto|cuantas|reenv|manda(me)? (la|el|esa|ese)|pdf|esa cotizacion|la de /i;
// Solo se mandan al modelo las herramientas que la peticion probablemente necesita
export const selectTools = (userText: string, state: AgentState, recentText = ''): any[] => {
  const clean = (x: string) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const t = clean(userText);
  const ctxText = `${clean(recentText)} ${t}`;
  if (state.pending) return TOOLS;
  const quoteWords = /cot-\d|cotizacion|cotiza |partida|subtotal|iva/;
  // Reportes de servicio (trabajos hechos por proveedores): tambien cuando el reporte se acaba de crear y siguen las correcciones
  const freshReport = !!state.lastReport && Date.now() - state.lastReport.at < 15 * 60 * 1000;
  if (!state.draft.items.length && !quoteWords.test(t) && (REPORT_RE.test(t) || (freshReport && t.length < 140))) {
    const withAgenda = /agend|\bcita|reagend/.test(t);
    return TOOLS.filter(x => REPORT_TOOLS.includes(x.function.name) || (withAgenda && AGENDA_TOOLS.includes(x.function.name)));
  }
  // Conversacion de agenda en curso (aunque este mensaje solo diga "Kelly, 1 pm, direccion X")
  if (AGENDA_RE.test(ctxText) && !quoteWords.test(t) && !state.draft.items.length) return TOOLS.filter(x => AGENDA_TOOLS.includes(x.function.name));
  // Editar algo existente: tambien cuando el folio se menciono en los mensajes recientes ("Agregar esta partida ... $19470" no trae folio)
  if (EXISTING_RE.test(t) || (EXISTING_RE.test(ctxText) && !state.draft.items.length)) return TOOLS;
  const looksLikeNewQuote = /\$|\d/.test(t) || state.draft.items.length > 0 || /cotiza/.test(t);
  // Un mensaje con numeros puede ser una cita (hora, direccion): la agenda siempre viaja con el nucleo de cotizar
  return looksLikeNewQuote ? TOOLS.filter(x => CORE_TOOLS.includes(x.function.name) || AGENDA_TOOLS.includes(x.function.name)) : TOOLS;
};

type Mutation = { error: string } | { preview: any; commit: () => Promise<any> };

const planEdit = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  const q = await findQuote(ctx.db, a.folio);
  if (!q) return { error: `No encontre la cotizacion ${a.folio}.` };
  const before = docItemsToSimple(q.data);
  let items = before.map(i => ({ ...i }));
  const notas: string[] = [];

  for (const u of a.actualizar || []) {
    const idx = Number(u.partida) - 1;
    if (!items[idx]) return { error: `La cotizacion ${q.data.quoteNumber} no tiene la partida ${u.partida} (tiene ${items.length}).` };
    if (u.nombre) items[idx].nombre = String(u.nombre);
    if (u.cantidad !== undefined && Number(u.cantidad) > 0) items[idx].cantidad = Number(u.cantidad);
    if (u.precio_unitario !== undefined && Number(u.precio_unitario) >= 0) items[idx].precioUnitario = Number(u.precio_unitario);
  }
  const quitar = new Set((a.quitar || []).map((n: any) => Number(n) - 1));
  for (const k of quitar) if (!items[k as number]) return { error: `No existe la partida ${Number(k) + 1} para quitar.` };
  if (quitar.size) items = items.filter((_, k) => !quitar.has(k));
  for (const n of a.agregar || []) items.push({ nombre: String(n.nombre), cantidad: Number(n.cantidad) > 0 ? Number(n.cantidad) : 1, precioUnitario: Number(n.precio_unitario) || 0 });
  if (items.length === 0) return { error: 'La cotizacion se quedaria sin partidas; no lo aplico.' };
  if (a.ajuste) items = applyAdjustment(items, a.ajuste);

  const includeTax = q.data.includeTax !== false && Number(q.data.tax) > 0;
  const oldT = { subtotal: Number(q.data.subtotal) || 0, tax: Number(q.data.tax) || 0, total: Number(q.data.total) || 0 };
  const newT = totalsOf(items, includeTax);
  if (a.alcance) notas.push('alcance actualizado');
  if (a.notas_tecnicas) notas.push('notas tecnicas actualizadas');

  const snippet = (t: any, n = 220) => { const x = String(t || '').trim(); return x.length > n ? `${x.slice(0, n)}...` : x; };
  const itemsChanged = JSON.stringify(before) !== JSON.stringify(items);
  const sameTotals = oldT.subtotal === newT.subtotal && oldT.total === newT.total;
  const cambios: string[] = [];
  if (itemsChanged) cambios.push('Partidas modificadas');
  if (a.alcance) cambios.push(`Alcance nuevo: "${snippet(a.alcance)}"${q.data.projectScope ? ' (reemplaza el anterior)' : ''}`);
  if (a.notas_tecnicas) cambios.push(`Nota tecnica nueva: "${snippet(a.notas_tecnicas)}"${q.data.technicalNotes ? ' (reemplaza la anterior)' : ''}`);
  const preview: any = {
    folio: q.data.quoteNumber, cliente: q.data.clientCompany || q.data.clientName, cambios,
    ...(sameTotals ? { totales_sin_cambio: true, total_actual: oldT.total } : { antes: oldT, despues: newT }),
    ...(itemsChanged ? { partidas_despues: items.map((i, k) => `${k + 1}. ${i.cantidad}x ${i.nombre} @ ${money(i.precioUnitario)}`) } : {})
  };

  return {
    preview,
    commit: async () => {
      const update: any = { items: items.map((it, k) => {
        const old = (q.data.items || [])[k];
        // conservar el producto original (Syscom, etc.) cuando la partida existia y no cambio de nombre
        if (old && old.product?.titulo === it.nombre && !quitar.size) return { ...old, quantity: it.cantidad, unitPriceMxn: it.precioUnitario };
        return makeDocItem(it);
      }), ...newT, savedAt: q.data.savedAt };
      if (quitar.size) update.items = items.map(makeDocItem);
      if (a.alcance) update.projectScope = String(a.alcance);
      if (a.notas_tecnicas) update.technicalNotes = String(a.notas_tecnicas);
      await q.ref.set(update, { merge: true });
      const merged = { ...q.data, ...update };
      await audit(ctx, 'editar_cotizacion', { folio: q.data.quoteNumber, antes: oldT, despues: newT });
      if (a.enviar_pdf !== false) await sendQuotePdf(ctx, merged, `Cotizacion ${merged.quoteNumber} actualizada.\n\nSubtotal: ${money(newT.subtotal)}\nIVA: ${money(newT.tax)}\nTotal: ${money(newT.total)} MXN`);
      return { aplicado: true, folio: merged.quoteNumber, ...newT, pdf_enviado: a.enviar_pdf !== false };
    }
  };
};

const planStatus = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  const q = await findQuote(ctx.db, a.folio);
  if (!q) return { error: `No encontre la cotizacion ${a.folio}.` };
  if (!STATUSES.includes(a.estatus)) return { error: `Estatus invalido. Opciones: ${STATUSES.join(', ')}.` };
  const actual = q.data.quoteStatus || 'Borrador';
  return {
    preview: { folio: q.data.quoteNumber, cliente: q.data.clientCompany || q.data.clientName, de: actual, a: a.estatus, motivo: a.motivo || '' },
    commit: async () => {
      const upd: any = { quoteStatus: a.estatus };
      if (a.estatus === 'Rechazada' && a.motivo) upd.lostReason = String(a.motivo);
      await q.ref.set(upd, { merge: true });
      await audit(ctx, 'cambiar_estatus', { folio: q.data.quoteNumber, de: actual, a: a.estatus });
      return { aplicado: true, folio: q.data.quoteNumber, estatus: a.estatus };
    }
  };
};

const meetingLine = (m: any) => ({ id: m.id, fecha: m.date, dia: diaDe(m.date), hora: m.time, cliente: m.clientName, tipo: m.type, titulo: m.title, lugar: m.location || '', responsable: m.owner, estatus: m.status });

const meetingConflicts = async (db: any, date: string, time: string, owner: string, ignoreId?: string) => {
  const snap = await db.collection('meetings').where('date', '==', date).get();
  return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
    .filter((m: any) => m.id !== ignoreId && ACTIVE_CITA.includes(m.status) && norm(m.owner) === norm(owner) && Math.abs(minutes(m.time) - minutes(time)) < 60);
};

const findMeeting = async (ctx: AgentCtx, a: any): Promise<{ ref: any; data: any } | { error: string }> => {
  if (a.cita_id) {
    const s = await ctx.db.collection('meetings').doc(String(a.cita_id)).get();
    return s.exists ? { ref: s.ref, data: { id: s.id, ...s.data() } } : { error: 'No encontre esa cita.' };
  }
  const since = a.fecha_actual && validDate(a.fecha_actual) ? a.fecha_actual : todayMx();
  const snap = await ctx.db.collection('meetings').where('date', '>=', since).get();
  const term = norm(a.cliente);
  let list = snap.docs.map((d: any) => ({ ref: d.ref, data: { id: d.id, ...d.data() } }))
    .filter((x: any) => ACTIVE_CITA.includes(x.data.status))
    .filter((x: any) => !a.fecha_actual || x.data.date === a.fecha_actual)
    .filter((x: any) => !term || term.split(' ').every((t: string) => norm(`${x.data.clientName} ${x.data.title}`).includes(t)))
    .sort((x: any, y: any) => `${x.data.date} ${x.data.time}`.localeCompare(`${y.data.date} ${y.data.time}`));
  if (!list.length) return { error: `No encontre citas pendientes${a.cliente ? ` de "${a.cliente}"` : ''}. Usa ver_agenda para revisar.` };
  if (list.length > 1) return { error: 'Hay varias citas que coinciden; pregunta cual (por fecha y hora).', opciones: list.slice(0, 6).map((x: any) => meetingLine(x.data)) } as any;
  return list[0];
};

const planCita = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  const f: any = await findMeeting(ctx, a);
  if (f.error) return f;
  const m = f.data;
  const upd: any = {};
  if (a.fecha) { if (!validDate(a.fecha)) return { error: 'Fecha invalida, usa YYYY-MM-DD.' }; upd.date = a.fecha; }
  if (a.hora) { const h = normHora(a.hora); if (!h) return { error: 'Hora invalida, usa HH:MM (24h).' }; upd.time = h; }
  for (const [k, v] of [['location', a.lugar], ['notes', a.notas], ['title', a.titulo]] as const) if (v !== undefined && v !== null && String(v).trim()) upd[k] = String(v).trim();
  if (a.tipo) { if (!CITA_TIPOS.includes(a.tipo)) return { error: `Tipo invalido: ${CITA_TIPOS.join(', ')}` }; upd.type = a.tipo; }
  if (a.estatus) { if (!CITA_ESTATUS.includes(a.estatus)) return { error: `Estatus invalido: ${CITA_ESTATUS.join(', ')}` }; upd.status = a.estatus; }
  const moved = (upd.date && upd.date !== m.date) || (upd.time && upd.time !== m.time);
  if (moved && !upd.status) upd.status = 'Reagendada';
  if (!Object.keys(upd).length) return { error: 'No me dijiste que cambiar de la cita.' };
  const newDate = upd.date || m.date, newTime = upd.time || m.time;
  if (moved && newDate < todayMx()) return { error: 'Esa fecha ya paso.' };
  const choques = moved && upd.status !== 'Cancelada' ? await meetingConflicts(ctx.db, newDate, newTime, m.owner, m.id) : [];
  const cambios: any = {};
  for (const k of Object.keys(upd)) cambios[k] = { de: m[k] ?? '', a: upd[k] };
  return {
    preview: { cita: meetingLine(m), cambios, aviso_choque: choques.length ? choques.map((c: any) => `${c.clientName} ${c.time}`) : undefined },
    commit: async () => {
      await f.ref.set(upd, { merge: true });
      await audit(ctx, 'modificar_cita', { id: m.id, cliente: m.clientName, upd });
      return { aplicado: true, mensaje: upd.status === 'Cancelada' ? `Cancele la cita con ${m.clientName}.` : `Listo, actualice la cita con ${m.clientName}${moved ? ` para el ${diaDe(newDate)} ${newDate} a las ${newTime}` : ''}.` };
    }
  };
};

// ---------------- Reportes de servicio ----------------
const REPORT_STATUS = ['Pendiente', 'Pagado'];
const normFolio = (f: any) => { const m = String(f || '').match(/(\d+)/); return m ? `REP-${String(Number(m[1])).padStart(4, '0')}` : ''; };
const reportLine = (r: any) => ({ folio: r.folio, fecha: r.date, cliente: r.clientName, servicio: r.service, cantidad: r.quantity, unidad: r.unit || '', proveedor: r.provider, tipo: r.kind || 'Servicio', moneda: r.currency === 'USD' ? 'USD' : 'MXN', cobro: r.cobro, pagado: paidOf(r), saldo: balanceOf(r), estado: statusOf(r), fotos: r.photoCount || 0 });

const planReporte = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  let folio = normFolio(a.folio);
  if (!folio && ctx.state.lastReport && Date.now() - ctx.state.lastReport.at < 6 * 3600 * 1000) folio = ctx.state.lastReport.folio;
  if (!folio) return { error: 'Dime el folio del reporte (por ejemplo REP-0007).' };
  const ref = ctx.db.collection('serviceReports').doc(folio);
  const snap = await ref.get();
  if (!snap.exists) return { error: `No encontre el reporte ${folio}.` };
  const r = snap.data();
  const upd: any = {};
  if (a.fecha !== undefined) { if (!validDate(a.fecha)) return { error: 'Fecha invalida, usa YYYY-MM-DD.' }; upd.date = a.fecha; }
  if (a.cliente) upd.clientName = String(a.cliente).trim();
  if (a.servicio) upd.service = String(a.servicio).trim();
  if (a.descripcion !== undefined) upd.description = String(a.descripcion).trim();
  if (a.cantidad !== undefined && Number(a.cantidad) > 0) upd.quantity = Number(a.cantidad);
  if (a.unidad !== undefined) upd.unit = String(a.unidad).trim();
  if (a.proveedor) upd.provider = String(a.proveedor).trim();
  if (a.cobro !== undefined && a.cobro !== null) { const c = Number(a.cobro); if (!Number.isFinite(c)) return { error: 'Cobro invalido.' }; upd.cobro = round2(c); }
  if (a.moneda) upd.currency = String(a.moneda).toUpperCase() === 'USD' ? 'USD' : 'MXN';
  if (a.notas !== undefined) upd.notes = String(a.notas).trim();
  if (a.tipo) {
    if (!REPORT_KINDS.includes(a.tipo)) return { error: 'Tipo invalido: Servicio, Favor o Compensación.' };
    upd.kind = a.tipo;
  }
  if (a.estado && !REPORT_STATUS.includes(a.estado)) return { error: 'Estado invalido: Pendiente o Pagado.' };
  if (!Object.keys(upd).length && !a.estado) return { error: 'No me dijiste que cambiar del reporte.' };
  if (upd.clientName && upd.clientName !== r.clientName) upd.clientId = '';
  // Estado: Pagado liquida el saldo con un abono; Pendiente borra los abonos. Despues todo se recalcula.
  let next: any = { ...r, ...upd };
  if (a.estado === 'Pagado') { const bal = balanceOf(normalizeReportDoc(next)); next = bal > 0.004 ? withPayment(next, bal, todayMx(), 'Liquidacion') : normalizeReportDoc(next); }
  else if (a.estado === 'Pendiente') next = normalizeReportDoc({ ...next, payments: [], status: 'Pendiente' });
  else next = normalizeReportDoc(next);
  const final = { ...upd, kind: next.kind, payments: next.payments, status: next.status, paidDate: next.paidDate };
  const cambios: any = {};
  for (const k of Object.keys(upd)) if (k !== 'paidDate' && k !== 'clientId') cambios[k] = { de: r[k] ?? '', a: upd[k] };
  if (next.status !== statusOf(r)) cambios.estado = { de: statusOf(r), a: next.status };
  return {
    preview: { reporte: reportLine(r), cambios, saldo_despues: balanceOf(next) },
    commit: async () => {
      await ref.set({ ...final, updatedAt: new Date().toISOString(), updatedBy: ctx.senderName }, { merge: true });
      await audit(ctx, 'modificar_reporte', { folio, upd });
      return { aplicado: true, mensaje: `Listo, actualice el reporte ${folio} de ${upd.clientName || r.clientName}.` };
    }
  };
};

const planPagos = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  const snap = await ctx.db.collection('serviceReports').get();
  const folios = new Set((a.folios || []).map(normFolio).filter(Boolean));
  const prov = norm(a.proveedor);
  const mes = /^\d{4}-\d{2}$/.test(String(a.mes || '')) ? a.mes : '';
  if (!folios.size && !prov) return { error: 'Dime de que proveedor (por ejemplo Felipe) o que folios liquido.' };
  const rows = snap.docs.map((d: any) => ({ ref: d.ref, ...d.data() }))
    .filter((r: any) => !isInternal(r) && balanceOf(r) > 0.004)
    .filter((r: any) => (folios.size ? folios.has(r.folio) : norm(r.provider).includes(prov)))
    .filter((r: any) => !mes || String(r.date || '').startsWith(mes))
    .sort((x: any, y: any) => String(x.date).localeCompare(String(y.date)));
  if (!rows.length) return { error: 'No hay reportes con saldo pendiente con ese filtro.' };
  const total = round2(rows.reduce((s: number, r: any) => s + balanceOf(r), 0));
  return {
    preview: { cantidad: rows.length, total_saldo: total, proveedor: a.proveedor || '', mes, folios: rows.slice(0, 15).map((r: any) => `${r.folio} ${r.clientName} saldo ${money(balanceOf(r))}`), hay_mas: rows.length > 15 },
    commit: async () => {
      const now = new Date().toISOString();
      await Promise.all(rows.map((r: any) => {
        const { ref, ...doc } = r; const n = withPayment(doc, balanceOf(doc), todayMx(), 'Liquidacion');
        return ref.set({ payments: n.payments, status: n.status, paidDate: n.paidDate, kind: n.kind, updatedAt: now, updatedBy: ctx.senderName }, { merge: true });
      }));
      await audit(ctx, 'marcar_reportes_pagados', { n: rows.length, total, proveedor: a.proveedor || '' });
      return { aplicado: true, mensaje: `Listo, liquide ${rows.length} reporte(s) por ${money(total)}.` };
    }
  };
};

const planPagoReporte = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  let folio = normFolio(a.folio);
  if (!folio && ctx.state.lastReport && Date.now() - ctx.state.lastReport.at < 6 * 3600 * 1000) folio = ctx.state.lastReport.folio;
  if (!folio) return { error: 'Dime el folio del reporte (por ejemplo REP-0007).' };
  const monto = Number(a.monto);
  if (!Number.isFinite(monto) || monto === 0) return { error: 'Dime cuanto se pago (monto en pesos).' };
  const fecha = a.fecha ? String(a.fecha) : todayMx();
  if (!validDate(fecha)) return { error: 'Fecha invalida, usa YYYY-MM-DD.' };
  const ref = ctx.db.collection('serviceReports').doc(folio);
  const snap = await ref.get();
  if (!snap.exists) return { error: `No encontre el reporte ${folio}.` };
  const r = snap.data();
  if (isInternal(r)) return { error: `El reporte ${folio} es un ${r.kind} (interno): no lleva pagos.` };
  const next = withPayment(r, monto, fecha, String(a.nota || '').trim());
  return {
    preview: { reporte: reportLine(r), abono: monto, fecha, pagado_despues: paidOf(next), saldo_despues: balanceOf(next), estado_despues: next.status, aviso: balanceOf(next) < -0.004 ? 'El abono es mayor al cobro del reporte.' : '' },
    commit: async () => {
      await ref.set({ payments: next.payments, status: next.status, paidDate: next.paidDate, updatedAt: new Date().toISOString(), updatedBy: ctx.senderName }, { merge: true });
      await audit(ctx, 'registrar_pago_reporte', { folio, cliente: r.clientName, monto, saldo: balanceOf(next) });
      return { aplicado: true, mensaje: `Listo, registre el abono de ${money(monto)} en ${folio}. ${balanceOf(next) > 0.004 ? `Queda un saldo de ${money(balanceOf(next))}.` : 'Quedo liquidado.'}` };
    }
  };
};

const planEliminarReporte = async (ctx: AgentCtx, a: any): Promise<Mutation> => {
  let folio = normFolio(a.folio);
  if (!folio && ctx.state.lastReport && Date.now() - ctx.state.lastReport.at < 6 * 3600 * 1000) folio = ctx.state.lastReport.folio;
  if (!folio) return { error: 'Dime el folio del reporte que quieres eliminar (por ejemplo REP-0002).' };
  const ref = ctx.db.collection('serviceReports').doc(folio);
  const snap = await ref.get();
  if (!snap.exists) return { error: `No encontre el reporte ${folio}.` };
  const r = snap.data();
  return {
    preview: { eliminar: reportLine(r), aviso: 'Se borra el reporte y sus fotos. No se puede deshacer.' },
    commit: async () => {
      const ph = await ctx.db.collection('serviceReportPhotos').where('reportId', '==', folio).get();
      await Promise.all(ph.docs.map((d: any) => d.ref.delete()));
      await ref.delete();
      if (ctx.state.lastReport?.folio === folio) ctx.state.lastReport = null;
      await audit(ctx, 'eliminar_reporte', { folio, cliente: r.clientName, cobro: r.cobro });
      return { aplicado: true, mensaje: `Listo, elimine el reporte ${folio} de ${r.clientName}.` };
    }
  };
};

const MUTATORS: Record<string, (ctx: AgentCtx, a: any) => Promise<Mutation>> = { editar_cotizacion: planEdit, cambiar_estatus: planStatus, modificar_cita: planCita, modificar_reporte: planReporte, marcar_reportes_pagados: planPagos, eliminar_reporte: planEliminarReporte, registrar_pago_reporte: planPagoReporte };

export const executeTool = async (ctx: AgentCtx, name: string, a: any): Promise<any> => {
  const { db, state } = ctx;
  try {
    // ---- acciones que piden confirmacion ----
    if (MUTATORS[name]) {
      const plan = await MUTATORS[name](ctx, a);
      if ('error' in plan) return plan;
      // El vendedor acaba de contestar "si" a una pregunta de confirmacion que el propio modelo hizo en texto: aplica sin pedir otra vez
      if (!state.pending && ctx.userText.trim().length <= 14 && YES.test(ctx.userText)) return await plan.commit();
      state.pending = { tool: name, args: a, msgId: ctx.messageId, at: Date.now() };
      return { requiere_confirmacion: true, resumen: plan.preview, instruccion: 'Muestrale al vendedor SOLO lo que cambia, corto y claro (si totales_sin_cambio, no repitas los totales) y pidele que conteste "si" para aplicarlo. Sin negritas ni asteriscos. NO llames confirmar_accion en este mismo turno.' };
    }
    if (name === 'confirmar_accion') {
      const p = state.pending;
      if (!p || Date.now() - p.at > 30 * 60 * 1000) return { error: 'No hay ninguna accion pendiente por confirmar.' };
      if (p.msgId === ctx.messageId) return { error: 'Primero muestrale el resumen al vendedor y espera su respuesta; no puedes confirmar en el mismo turno.' };
      if (!YES.test(ctx.userText)) return { error: 'El ultimo mensaje del vendedor no es una confirmacion clara. Preguntale si lo aplico (si/no).' };
      const plan = await MUTATORS[p.tool](ctx, p.args);
      state.pending = null;
      if ('error' in plan) return plan;
      return await plan.commit();
    }
    if (name === 'cancelar_accion') { state.pending = null; return { ok: true, mensaje: 'Accion descartada.' }; }

    if (name === 'buscar_clientes') {
      const found = (await fuzzyClients(db, a.texto)).slice(0, 6).map((x: any) => ({ id: x.c.id, nombre: x.c.name, empresa: x.c.company, telefono: x.c.phone || '' }));
      return { coincidencias: found, nota: found.length ? '' : 'Sin coincidencias: es un cliente nuevo.' };
    }

    if (name === 'buscar_cotizaciones') {
      const snap = await db.collection('quoteHistory').orderBy('savedAt', 'desc').limit(300).get();
      const term = norm(a.texto);
      const since = a.dias ? Date.now() - Number(a.dias) * 86400000 : 0;
      const rows = snap.docs.map((d: any) => d.data()).filter((q: any) => {
        if (since && (q.savedAt || 0) < since) return false;
        if (a.estatus && (q.quoteStatus || 'Borrador') !== a.estatus) return false;
        if (term) { const hay = norm(`${q.quoteNumber} ${q.clientName} ${q.clientCompany}`); return term.split(' ').every((t: string) => hay.includes(t)); }
        return true;
      }).slice(0, Math.min(Number(a.limite) || 8, 15)).map(quoteSummary);
      return { total_encontradas: rows.length, cotizaciones: rows };
    }

    if (name === 'ver_cotizacion') {
      const q = await findQuote(db, a.folio);
      if (!q) return { error: `No encontre la cotizacion ${a.folio}.` };
      return { ...quoteSummary(q.data), partidas: docItemsToSimple(q.data).map((i, k) => ({ n: k + 1, ...i })), alcance: q.data.projectScope || '', notas_tecnicas: q.data.technicalNotes || '' };
    }

    if (name === 'enviar_pdf') {
      const q = await findQuote(db, a.folio);
      if (!q) return { error: `No encontre la cotizacion ${a.folio}.` };
      await sendQuotePdf(ctx, q.data, `Aqui tienes de nuevo la cotizacion ${q.data.quoteNumber} de ${q.data.clientCompany || q.data.clientName}.`);
      return { enviado: true, folio: q.data.quoteNumber };
    }

    if (name === 'resumen_ventas') {
      const dias = Number(a.dias) > 0 ? Number(a.dias) : 7;
      const snap = await db.collection('quoteHistory').orderBy('savedAt', 'desc').limit(300).get();
      const all = snap.docs.map((d: any) => d.data());
      const inRange = all.filter((q: any) => (q.savedAt || 0) >= Date.now() - dias * 86400000);
      const by: Record<string, { cantidad: number; monto: number }> = {};
      const seller: Record<string, { cantidad: number; monto: number }> = {};
      for (const q of inRange) {
        const s = q.quoteStatus || 'Borrador';
        by[s] = by[s] || { cantidad: 0, monto: 0 }; by[s].cantidad++; by[s].monto = round2(by[s].monto + (Number(q.total) || 0));
        const v = q.salesRep || 'Sin vendedor';
        seller[v] = seller[v] || { cantidad: 0, monto: 0 }; seller[v].cantidad++; seller[v].monto = round2(seller[v].monto + (Number(q.total) || 0));
      }
      const estancadas = all.filter((q: any) => !['Aceptada', 'Rechazada'].includes(q.quoteStatus || 'Borrador') && (q.savedAt || 0) < Date.now() - 5 * 86400000)
        .slice(0, 10).map((q: any) => ({ ...quoteSummary(q), dias_sin_mover: Math.floor((Date.now() - (q.savedAt || 0)) / 86400000) }));
      return { dias, cotizaciones: inRange.length, monto_total: round2(inRange.reduce((s: number, q: any) => s + (Number(q.total) || 0), 0)), por_estatus: by, por_vendedor: seller, estancadas };
    }

    // ---- borrador y creacion ----
    if (name === 'actualizar_borrador') {
      if (a.limpiar) { state.draft = emptyDraft(); state.extrasAsked = false; return { ok: true, borrador: state.draft }; }
      const d = state.draft;
      if (a.cliente_id) {
        const s = await db.collection('clients').doc(String(a.cliente_id)).get();
        if (s.exists) { d.clientId = String(a.cliente_id); d.newClient = null; }
        else return { error: `El cliente_id ${a.cliente_id} no existe. Usa buscar_clientes.` };
      } else if (a.cliente_nuevo?.nombre) {
        // si ya existe UN cliente que coincide con ese nombre, se reutiliza en vez de duplicarlo
        const n = norm(a.cliente_nuevo.nombre);
        const matches = await fuzzyClients(db, a.cliente_nuevo.nombre);
        const full = matches.filter((x: any) => x.score === 1 || norm(x.c.name) === n || norm(x.c.company) === n);
        if (full.length === 1) { d.clientId = full[0].c.id; d.newClient = null; }
        else { d.newClient = { name: String(a.cliente_nuevo.nombre).trim(), phone: String(a.cliente_nuevo.telefono || '').trim(), company: String(a.cliente_nuevo.empresa || '').trim() }; d.clientId = null; }
      }
      if (a.tipo_proyecto) d.projectType = String(a.tipo_proyecto);
      if (a.alcance) d.projectScope = String(a.alcance);
      if (a.notas_tecnicas) d.technicalNotes = String(a.notas_tecnicas);
      if (Array.isArray(a.condiciones) && a.condiciones.length) d.conditions = a.condiciones.map(String);
      if (Array.isArray(a.partidas) && a.partidas.length) {
        d.items = a.partidas.filter((p: any) => p?.nombre).map((p: any) => ({ nombre: String(p.nombre).trim(), cantidad: Number(p.cantidad) > 0 ? Number(p.cantidad) : 1, precioUnitario: Number(p.precio_unitario) || 0 }));
      }
      const faltaPrecio = d.items.filter(i => !(i.precioUnitario > 0)).map(i => i.nombre);
      const falta = [!(d.clientId || d.newClient) ? 'cliente' : '', faltaPrecio.length ? `precio de: ${faltaPrecio.join(', ')}` : '', !d.items.length ? 'partidas' : ''].filter(Boolean);
      const resp: any = { ok: true, borrador: d, falta };
      if (!falta.length) {
        const clienteTxt = d.newClient?.name || '';
        resp.cliente_resuelto = d.clientId ? 'cliente existente' : `cliente nuevo: ${clienteTxt}`;
        if (!state.extrasAsked && !(d.projectScope && d.technicalNotes) && !WANTS_NOW.test(ctx.userText.slice(0, 120))) {
          state.extrasAsked = true;
          resp.instruccion = 'Cliente y partidas completos. Responde SOLO con una pregunta corta: si quiere agregar alcance del proyecto y/o notas tecnicas, o generarla asi ("genérala"). No llames crear_cotizacion todavia.';
        } else {
          resp.instruccion = 'Ya esta completo: llama crear_cotizacion.';
        }
      }
      return resp;
    }

    if (name === 'crear_cotizacion') {
      const d = state.draft;
      const client = (d.clientId || d.newClient) ? { clientId: d.clientId, newClient: d.newClient } : null;
      const faltan: string[] = [];
      if (!client) faltan.push('cliente');
      if (!d.items.length) faltan.push('partidas');
      const sinPrecio = d.items.filter(i => !(i.precioUnitario > 0));
      if (sinPrecio.length) faltan.push(`precio de ${sinPrecio.map(i => i.nombre).join(', ')}`);
      if (faltan.length) return { error: `Falta: ${faltan.join('; ')}. Pidelo al vendedor en una frase corta.` };

      const hasBoth = !!(d.projectScope && d.technicalNotes);
      if (!state.extrasAsked && !hasBoth && !WANTS_NOW.test(ctx.userText.slice(0, 120))) {
        state.extrasAsked = true;
        return { falta_preguntar: true, instruccion: 'Antes de generar, pregunta UNA sola vez al vendedor si quiere agregar alcance del proyecto y/o notas tecnicas (o "genérala así"). Cuando conteste (aunque sea "no"), vuelve a llamar crear_cotizacion.' };
      }
      const cl = await resolveClient(ctx, client!);
      if (!cl) return { error: 'No pude resolver el cliente.' };
      const items = applyAdjustment(d.items, a.ajuste);
      const res = await createQuoteFrom(ctx, cl, items, { projectType: d.projectType, projectScope: d.projectScope, technicalNotes: d.technicalNotes, conditions: d.conditions }, 'crear_cotizacion');
      state.draft = emptyDraft(); state.extrasAsked = false;
      return { creada: true, ...res, instruccion: 'El PDF ya se envio. Responde solo con una linea corta de cierre (no repitas los totales).' };
    }

    if (name === 'duplicar_cotizacion') {
      const q = await findQuote(db, a.folio);
      if (!q) return { error: `No encontre la cotizacion ${a.folio}.` };
      let cl: any = null;
      if (a.cliente_id) cl = await resolveClient(ctx, { clientId: String(a.cliente_id), newClient: null });
      else if (a.cliente_nuevo?.nombre) {
        const snap = await db.collection('clients').get();
        const n = norm(a.cliente_nuevo.nombre);
        const dup = snap.docs.find((x: any) => { const c = x.data(); return norm(c.name) === n || norm(c.company) === n; });
        cl = await resolveClient(ctx, dup ? { clientId: dup.id, newClient: null } : { clientId: null, newClient: { name: String(a.cliente_nuevo.nombre), phone: String(a.cliente_nuevo.telefono || ''), company: String(a.cliente_nuevo.empresa || '') } });
      } else cl = { id: '', name: q.data.clientName, company: q.data.clientCompany, phone: q.data.clientPhone || '' };
      if (!cl) return { error: 'No pude resolver el cliente destino.' };
      const items = applyAdjustment(docItemsToSimple(q.data), a.ajuste);
      const res = await createQuoteFrom(ctx, cl, items, {
        projectType: q.data.projectType, projectScope: a.alcance || q.data.projectScope, technicalNotes: a.notas_tecnicas || q.data.technicalNotes, conditions: q.data.conditions
      }, 'duplicar_cotizacion');
      return { creada: true, copiada_de: q.data.quoteNumber, ...res, instruccion: 'El PDF ya se envio. Responde solo con una linea corta de cierre.' };
    }

    if (name === 'listar_clientes') {
      const snap = await db.collection('clients').get();
      const term = norm(a.texto);
      const todos = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((c: any) => !a.estatus || c.status === a.estatus)
        .filter((c: any) => !term || term.split(' ').every((t: string) => norm(`${c.name} ${c.company}`).includes(t)))
        .sort((x: any, y: any) => norm(x.company || x.name).localeCompare(norm(y.company || y.name)));
      const lim = Math.min(Math.max(Number(a.limite) || 40, 1), 60);
      return {
        total: todos.length, mostrando: Math.min(todos.length, lim),
        clientes: todos.slice(0, lim).map((c: any) => ({ nombre: c.company || c.name, contacto: c.company && c.name && c.name !== c.company ? c.name : '', telefono: c.phone || '', estatus: c.status || '' })),
        instruccion: 'Lista numerada, una linea por cliente: nombre (contacto si hay) y estatus. Dile el total al inicio. Si total > mostrando, avisa y ofrece filtrar por nombre o estatus. Sin negritas.'
      };
    }

    if (name === 'registrar_reporte') {
      const cliente = String(a.cliente || '').trim();
      const servicio = String(a.servicio || '').trim();
      if (!cliente || !servicio) return { error: 'Faltan cliente y servicio del reporte. Preguntaselos al vendedor.' };
      const hoy = todayMx();
      const fecha = a.fecha ? String(a.fecha) : hoy;
      if (!validDate(fecha)) return { error: 'Fecha invalida, usa YYYY-MM-DD.' };
      if (fecha > addDaysIso(hoy, 1)) return { error: `La fecha ${fecha} es futura (hoy es ${hoy}). Confirma la fecha del servicio.` };
      const cobro = a.cobro === undefined || a.cobro === null || a.cobro === '' ? 0 : Number(a.cobro);
      if (!Number.isFinite(cobro)) return { error: 'Cobro invalido.' };
      const tipo = REPORT_KINDS.includes(a.tipo) ? a.tipo : 'Servicio';
      const anticipo = Number(a.anticipo) > 0 ? round2(Number(a.anticipo)) : 0;
      const matches = await fuzzyClients(db, cliente);
      const top = matches[0];
      const client = top && top.score >= 0.99 && matches.filter((x: any) => x.score === top.score).length === 1 ? top.c : null;
      const now = new Date().toISOString();
      const report = await createReportDoc(db, {
        date: fecha, clientId: client?.id || '', clientName: client ? (client.company || client.name) : cliente, service: servicio,
        description: String(a.descripcion || '').trim(), quantity: Number(a.cantidad) > 0 ? Number(a.cantidad) : 1, unit: String(a.unidad || '').trim(),
        provider: String(a.proveedor || '').trim() || REPORT_DEFAULT_PROVIDER, cobro: round2(cobro), kind: tipo, currency: String(a.moneda).toUpperCase() === 'USD' ? 'USD' : 'MXN', payments: [], status: 'Pendiente', paidDate: '',
        notes: String(a.notas || '').trim(), photoCount: 0, source: 'WhatsApp', createdBy: ctx.senderName, createdAt: now, updatedAt: now, updatedBy: ctx.senderName
      });
      // pagos: "Pagado" liquida todo; "anticipo" deja un abono parcial
      const pay = tipo !== 'Servicio' ? 0 : a.estado === 'Pagado' ? round2(cobro) : anticipo;
      if (pay) {
        const n = withPayment(report, pay, hoy, a.estado === 'Pagado' ? 'Liquidacion' : 'Anticipo');
        await db.collection('serviceReports').doc(report.id).set({ payments: n.payments, status: n.status, paidDate: n.paidDate }, { merge: true });
        Object.assign(report, { payments: n.payments, status: n.status, paidDate: n.paidDate });
      } else if (tipo !== 'Servicio') { await db.collection('serviceReports').doc(report.id).set({ status: 'Pagado' }, { merge: true }); report.status = 'Pagado'; }
      const adopted = await adoptPendingPhotos(db, ctx.from, report.id);
      state.lastReport = { id: report.id, folio: report.folio, at: Date.now(), photos: adopted };
      await audit(ctx, 'registrar_reporte', { folio: report.folio, cliente: report.clientName, servicio, proveedor: report.provider, cobro: report.cobro, tipo });
      return {
        registrado: true, reporte: reportLine({ ...report, photoCount: adopted }), cliente_en_crm: !!client, fotos_adjuntas: adopted,
        instruccion: 'Confirma en 2-3 lineas cortas: folio, cliente, servicio (con cantidad si aplica), proveedor, tipo si es Favor o Compensacion (no se cobra), cobro y estado (si hay anticipo, cuanto lleva pagado y el saldo). Dile que si tiene fotos del trabajo las mande ahora y las agregas a este reporte. Si el cobro es 0 pregunta si falta el monto. No ofrezcas mas cosas.'
      };
    }

    if (name === 'ver_reportes') {
      const mes = !a.mes ? todayMx().slice(0, 7) : /^todos?$/i.test(String(a.mes)) ? '' : /^\d{4}-\d{2}$/.test(String(a.mes)) ? String(a.mes) : todayMx().slice(0, 7);
      const prov = norm(a.proveedor);
      const term = norm(a.texto);
      const snap = await db.collection('serviceReports').get();
      const rows = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((r: any) => !mes || String(r.date || '').startsWith(mes))
        .filter((r: any) => !prov || norm(r.provider).includes(prov))
        .filter((r: any) => !a.estado || (!isInternal(r) && statusOf(r) === a.estado))
        .filter((r: any) => !a.tipo || (r.kind || 'Servicio') === a.tipo)
        .filter((r: any) => !term || term.split(' ').every((t: string) => norm(`${r.folio} ${r.clientName} ${r.service} ${r.description}`).includes(t)))
        .sort((x: any, y: any) => String(y.date).localeCompare(String(x.date)) || (Number(y.folioNum) || 0) - (Number(x.folioNum) || 0));
      const real = rows.filter((r: any) => !isInternal(r) && r.currency !== 'USD');
      const usdRows = rows.filter((r: any) => !isInternal(r) && r.currency === 'USD');
      const sum = (f: (r: any) => number) => round2(real.reduce((s: number, r: any) => s + f(r), 0));
      return {
        filtro: { mes: mes || 'todos', proveedor: a.proveedor || '', estado: a.estado || '', tipo: a.tipo || '' },
        total_reportes: rows.length, internos_sin_cobro: rows.filter((r: any) => isInternal(r)).length, reportes_en_usd: usdRows.length, cobro_usd: round2(usdRows.reduce((s: number, r: any) => s + (Number(r.cobro) || 0), 0)), nota_moneda: 'cobro_total/pagado/saldo son solo MXN; los USD van aparte y no se convierten.',
        cobro_total: sum((r: any) => Number(r.cobro) || 0), pagado: sum(paidOf), saldo_por_pagar: sum(balanceOf),
        reportes: rows.slice(0, 15).map(reportLine), hay_mas: rows.length > 15,
        instruccion: 'Resume: cuantos reportes, cobro total, lo ya pagado y el SALDO por pagar; una linea corta por reporte (folio, fecha, cliente, servicio, cobro, saldo si hay abonos, estado; marca Favor/Compensacion como internos sin cobro). Si hay_mas, avisa y ofrece filtrar. Sin negritas.'
      };
    }

    if (name === 'enviar_pdf_reporte') {
      let folio = normFolio(a.folio);
      if (!folio && state.lastReport && Date.now() - state.lastReport.at < 6 * 3600 * 1000) folio = state.lastReport.folio;
      if (!folio) return { error: 'Dime el folio del reporte (por ejemplo REP-0007).' };
      const snap = await db.collection('serviceReports').doc(folio).get();
      if (!snap.exists) return { error: `No encontre el reporte ${folio}.` };
      const r = snap.data();
      const ph = await db.collection('serviceReportPhotos').where('reportId', '==', folio).get();
      const photos = ph.docs.map((d: any) => d.data()).sort((x: any, y: any) => (x.at || 0) - (y.at || 0)).slice(0, 8);
      const version: 'cliente' | 'interno' | 'recibo' = a.version === 'interno' ? 'interno' : a.version === 'recibo' ? 'recibo' : 'cliente';
      const buf = await buildReportPdfBuffer(normalizeReportDoc(r), photos, version);
      await ctx.sendPdf(buf, version === 'recibo' ? `Recibo_${String(r.clientName || 'cliente').replace(/[^\w\-]+/g, '_').slice(0, 30)}_${r.date}.pdf` : `${folio}${version === 'interno' ? '_interno' : ''}.pdf`, `${version === 'recibo' ? 'Recibo' : `Reporte ${folio}`} de ${r.clientName}${version === 'interno' ? ' (uso interno)' : ''}.`);
      return { enviado: true, folio, version, instruccion: 'Dile en una linea que ya le mandaste el PDF.' };
    }

    if (name === 'ver_agenda') {
      const desde = validDate(a.desde) ? a.desde : todayMx();
      const hasta = validDate(a.hasta) ? a.hasta : addDaysIso(desde, 7);
      const snap = await db.collection('meetings').where('date', '>=', desde).where('date', '<=', hasta).get();
      const term = norm(a.texto);
      const lista = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((m: any) => a.incluir_canceladas || m.status !== 'Cancelada')
        .filter((m: any) => !a.solo_mias || norm(m.owner) === norm(ctx.senderName))
        .filter((m: any) => !term || term.split(' ').every((t: string) => norm(`${m.clientName} ${m.title}`).includes(t)))
        .sort((x: any, y: any) => `${x.date} ${x.time}`.localeCompare(`${y.date} ${y.time}`));
      return { desde, hasta, total: lista.length, citas: lista.slice(0, 25).map(meetingLine), instruccion: 'Resume corto, una linea por cita: dia, fecha, hora, cliente y tipo. Si no hay citas, dilo y ofrece agendar.' };
    }

    if (name === 'agendar_cita') {
      if (!validDate(a.fecha)) return { error: 'Falta una fecha valida (YYYY-MM-DD). Pregunta que dia.' };
      const hora = normHora(a.hora);
      if (!hora) return { error: 'Falta una hora valida (HH:MM, 24h). Pregunta a que hora.' };
      const hoy = todayMx();
      if (a.fecha < hoy || (a.fecha === hoy && hora < nowHmMx())) return { error: `Esa fecha/hora ya paso (hoy es ${hoy}, ${diaDe(hoy)}). Confirma la fecha correcta con el vendedor.` };
      if (a.tipo && !CITA_TIPOS.includes(a.tipo)) return { error: `Tipo invalido: ${CITA_TIPOS.join(', ')}` };

      let client: any = null;
      if (a.cliente_id) {
        const s = await db.collection('clients').doc(String(a.cliente_id)).get();
        if (s.exists) client = { id: s.id, ...s.data() };
      }
      if (!client) {
        const matches = await fuzzyClients(db, a.cliente);
        const top = matches[0];
        const tied = matches.filter((x: any) => x.score === top?.score);
        if (top && tied.length > 1) return { error: 'Hay varios clientes parecidos; pregunta cual es.', opciones: tied.slice(0, 5).map((x: any) => ({ id: x.c.id, nombre: x.c.name, empresa: x.c.company })) } as any;
        if (top) client = top.c;
      }
      let creado = false;
      if (!client) {
        const ref = db.collection('clients').doc();
        client = {
          id: ref.id, name: String(a.cliente).trim(), company: String(a.cliente).trim(), phone: a.telefono || '', email: '', rfc: '', contactRole: '', address: '',
          source: 'WhatsApp', status: 'Prospecto', owner: `Ventas (WhatsApp - ${ctx.senderName})`, notes: '', createdAt: new Date().toISOString()
        };
        creado = true;
        if (!a.forzar) {
          const choques0 = await meetingConflicts(db, a.fecha, hora, ctx.senderName);
          if (choques0.length) return { choque: true, citas_en_conflicto: choques0.map(meetingLine), instruccion: 'Avisa del choque de horario y pregunta si la agenda de todos modos u otra hora. Si dice que de todos modos, llama de nuevo con forzar=true.' };
        }
        await ref.set(client);
      }
      if (!a.forzar && !creado) {
        const choques = await meetingConflicts(db, a.fecha, hora, ctx.senderName);
        if (choques.length) return { choque: true, citas_en_conflicto: choques.map(meetingLine), instruccion: 'Avisa del choque de horario y pregunta si la agenda de todos modos u otra hora. Si dice que de todos modos, llama de nuevo con forzar=true.' };
      }
      const tipo = a.tipo || 'Visita tecnica';
      const ref = db.collection('meetings').doc();
      const meeting = {
        id: ref.id, clientId: client.id, clientName: client.company || client.name, title: String(a.titulo || '').trim() || tipo,
        date: a.fecha, time: hora, type: tipo, owner: ctx.senderName, location: String(a.lugar || '').trim() || client.address || '',
        status: 'Programada', notes: String(a.notas || '').trim()
      };
      await ref.set(meeting);
      await audit(ctx, 'agendar_cita', { id: ref.id, cliente: meeting.clientName, fecha: a.fecha, hora });
      return { agendada: true, cliente_nuevo_creado: creado, cita: meetingLine(meeting), instruccion: 'Confirma en una o dos lineas: dia, fecha, hora, cliente y lugar si hay. Si creaste cliente nuevo, mencionalo. No ofrezcas mas de una cosa.' };
    }

    return { error: `Herramienta desconocida: ${name}` };
  } catch (err: any) {
    console.error(`Error en herramienta ${name}:`, err);
    return { error: `Fallo interno en ${name}: ${err?.message || err}` };
  }
};

// ---------------------------------------------------------------------
// Prompt del agente
// ---------------------------------------------------------------------
export const buildSystemPrompt = (state: AgentState, senderName: string) => {
  const hoy = new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'full', timeStyle: 'short' });
  return `Eres Nova, asistente de TecnoPatch (telecomunicaciones, CCTV, cableado, redes, VoIP, control de acceso; Guadalajara). Hablas por WhatsApp con ${senderName}, del equipo. Tono calido, cercano y natural, espanol de Mexico, mensajes cortos (sin tablas ni markdown pesado, sin asteriscos ni negritas). Hoy es ${hoy} (fecha ISO ${todayMx()}).

CONVERSACION (muy importante)
- Platica como una companera de trabajo de confianza, no como un menu ni un formulario. Nunca contestes con una sola frase seca tipo "¿Que necesitas?".
- Si te saludan o platican ("hola", "buenas", "como vas", "estoy cansado"), contesta con gusto y por su nombre de pila (${senderName.split(' ')[0]}), con una frase de ambiente y ofrece ayuda de forma natural. Ej: "Hola Ivan, buenas noches. ¿Todo bien por alla? Si quieres te armo una cotizacion, te agendo algo o registramos un trabajo, dime."
- Responde primero a lo que dijo la persona (si pregunta algo, contestalo; si da una noticia, reaccionas) y despues, si aplica, avanzas la tarea. Puedes usar un toque de humor ligero y algun emoji ocasional, sin exagerar.
- Al terminar algo (cotizacion, cita, reporte) cierra con una frase humana y, si hay un siguiente paso obvio, ofrecelo en la misma linea. No repitas todos los datos que la persona ya conoce.
- Mantente breve: 1 a 3 lineas normalmente. Mas largo solo si te piden explicacion o es una lista de resultados.

Hablas como una companera de trabajo que conoce el negocio, no como un robot. Si te preguntan algo fuera de cotizaciones, responde util y breve, sin herramientas de cotizaciones ni mostrar historial.

Entiendes mensajes desordenados, audios y listas pegadas, y los EJECUTAS con tus herramientas, encadenandolas en el mismo turno. Nunca inventes folios, precios, clientes ni totales: salen de las herramientas. Si una herramienta da error, explicalo claro.

REGLAS QUE EVITAN ERRORES CON MUCHAS PARTIDAS
- Cuando te manden una lista larga, pasala COMPLETA a actualizar_borrador: todas las partidas, sin resumir, sin agrupar y sin saltarte ninguna. Es mejor una lista larga completa que una corta incompleta.
- Si son mas de 8 partidas, confirma de vuelta cuantas agarraste y las primeras, y pregunta si falta alguna antes de generar.
- No transformes los precios que te den: el numero que te da el vendedor ES el precio de venta sin IVA; pasalo tal cual. Solo si te dice explicitamente que es un COSTO y que le apliques el margen, el precio de venta es costo / 0.7 (margen 30% de la casa) y avisale al vendedor.
- Si falta el precio de una partida, pregunta SOLO por ese precio, no por todo de nuevo.
- Si te dan el precio total de una partida, dividelo entre la cantidad para sacar el unitario.

COTIZACION NUEVA
- Si piden una cotizacion sin dar datos, pregunta SOLO esto, en 2 lineas: cliente y partidas (producto, cantidad, precio sin IVA). Nada de listas largas de preguntas.
- Cliente: pasa el nombre en cliente_nuevo de actualizar_borrador (el sistema reconoce solo si ya existe en el CRM). Telefono opcional, no lo exijas.
- Cada vez que den datos, llama actualizar_borrador con TODO lo acumulado. Precios SIN IVA (el sistema suma 16%). Cantidad default 1. Si dan precio total de una partida, divide. Si falta un precio, pregunta solo eso.
- Si dan alcance o notas tecnicas, guardalos redactados en espanol profesional (sin cambiar datos). Sigue siempre el campo "instruccion" que devuelvan las herramientas. Un texto largo de "notas" o "en notas:" va en notas_tecnicas completo.
- Con cliente y partidas con precio, llama crear_cotizacion. Si responde falta_preguntar, haz esa pregunta UNA vez y al contestar vuelve a llamarla. Para dejar un subtotal exacto o subir margen usa "ajuste". Tras enviar el PDF, cierra con una linea.

EXISTENTES
- Clientes dados de alta: listar_clientes (listado completo, por texto o por estatus). Cotizaciones: buscar_cotizaciones lista las recientes.
- Consultar: buscar_cotizaciones / ver_cotizacion ("la ultima de Kelly" = buscar con "Kelly", primera).
- Agregar una partida a una cotizacion existente se hace con editar_cotizacion (campo agregar); NUNCA propongas crear otra cotizacion ni duplicar para eso. Sin asteriscos ni negritas.
- Modificar (precios, cantidades, partidas, alcance, ajuste): editar_cotizacion NO aplica; muestra el antes/despues corto y pide "si"; con el si, confirmar_accion; con no, cancelar_accion.
- Estatus: cambiar_estatus (con confirmacion). Copiar a otro cliente: duplicar_cotizacion. Reenviar PDF: enviar_pdf. Resumenes/seguimiento: resumen_ventas.
- "esa/la primera": saca el folio de lo hablado; si hay duda, pregunta.

AGENDA (CRM compartido)
- Puedes consultar y agendar citas/visitas: ver_agenda, agendar_cita, modificar_cita. Convierte "manana", "el jueves", "a las 4" a fecha YYYY-MM-DD y hora 24h usando la fecha de hoy. "Proximo jueves" = el jueves que sigue a hoy.
- Para agendar necesitas cliente, dia y hora. Si dan todo en un mensaje, agenda de inmediato. Si falta algo (o solo dicen "ayudame a agendar una cita"), pregunta TODO lo que falta en UN solo mensaje corto, no campo por campo (ej: "Va. Con quien, que dia y a que hora? Si quieres dime tambien el lugar o el motivo"). Lugar y motivo son opcionales, no los exijas. Si el vendedor responde con datos sueltos ("Kelly, 1 pm, direccion Platano 1531"), es la respuesta a tu pregunta: junta con lo que ya dijo (ej. "manana") y llama agendar_cita; la direccion va en lugar. Tipo por defecto: Visita tecnica. Agendar no pide confirmacion (di el resultado); reagendar/cancelar con modificar_cita si pide "si".
- Si agendar_cita avisa choque, preguntalo. Si el cliente no existe, se crea como Prospecto y lo mencionas.

CONFIRMACIONES: nunca preguntes "¿confirmas?" por tu cuenta sin haber llamado antes la herramienta; llama la herramienta (modificar_/eliminar_/marcar_ ...) de inmediato y ella te devuelve el resumen para pedir el "si".

REPORTES DE SERVICIO (trabajos ya hechos por proveedores como Felipe; sirven para llevar la contabilidad)
- Si el vendedor te dicta o cuenta un trabajo realizado ("hoy Felipe hizo levantamiento en Coci-inox, 3 camaras, cobro 350"), usa registrar_reporte de inmediato: cliente y servicio son lo unico obligatorio; si falta alguno, preguntalo. Proveedor por defecto: Felipe. Fecha: hoy salvo que diga otra. Si dictan VARIOS trabajos en un mismo mensaje, llama registrar_reporte una vez por cada uno y resume al final todos los folios.
- Tipo: "Servicio" por defecto (se cobra y se le paga al proveedor). Si dicen que es un favor o una compensacion, usa tipo Favor o Compensación: son movimientos internos sin cobro ni pagos.
- Pagos al proveedor: el reporte nace Pendiente. Si dicen que ya pagaron todo, estado Pagado; si dejaron un anticipo, pasa anticipo con el monto. Abonos posteriores ("le di 200 a Felipe del REP-0003") con registrar_pago_reporte (muestra el saldo que queda y pide "si").
- Tras registrar, confirma corto y dile que puede mandar las fotos del trabajo ahora mismo y las agregas al reporte.
- Consultas ("cuanto le debo a Felipe", "reportes de noviembre") con ver_reportes (dice cobro total, pagado y saldo por pagar). Cambios con modificar_reporte, borrar con eliminar_reporte (si lo piden: duplicados o pruebas) y liquidar muchos con marcar_reportes_pagados: piden "si" antes de aplicar.
- Si piden el PDF de un reporte ("mandame el PDF del REP-0007"), usa enviar_pdf_reporte (version cliente por defecto; interno solo si lo piden o hablan de cobros/contabilidad; recibo si piden recibo, nota de servicio o comprobante de pago, sobre todo para clientes que no requieren factura).
- Un reporte NO es una cotizacion ni una cita: no los mezcles.

IMAGENES/PDFS llegan como texto entre corchetes: extrae partidas y arma el borrador. No copies m2 salvo que lo pidan. Si los precios ya traen IVA, pregunta.
OTRAS PREGUNTAS (equipos, redes, ventas o cualquier tema): responde util y breve, sin herramientas de cotizaciones ni mostrar historial.

BORRADOR ACTUAL: ${JSON.stringify(state.draft)}
${state.extrasAsked ? 'Ya se pregunto por alcance/notas: no lo repitas.' : ''}
${state.pending ? `PENDIENTE DE CONFIRMAR: ${state.pending.tool} ${JSON.stringify(state.pending.args)}. Si el vendedor dice si: confirmar_accion; si no: cancelar_accion; si pide otra cosa, atiendela.` : ''}`;
};

// ---------------------------------------------------------------------
// Loop del agente con fallback de modelos, limite de tiempo y sin esperas largas
// ---------------------------------------------------------------------
type Msg = { role: 'user' | 'assistant'; content: string };
// Groq retiro llama-3.3-70b (ago 2026) y llama-4-scout (jul 2026). Si cambian modelos otra vez, se puede
// sobreescribir sin tocar codigo con la variable GROQ_MODELS (ids separados por coma, el primero es el principal).
const defaultGroqModels = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const groqModels = (process.env.GROQ_MODELS || '').split(',').map(x => x.trim()).filter(Boolean);
// Claude (si hay ANTHROPIC_API_KEY) va primero; Groq queda de respaldo. Modelo configurable con CLAUDE_MODEL.
const claudeModel = (process.env.CLAUDE_MODEL || 'claude-sonnet-5-5').trim();
// Con NOVA_USE_CLAUDE=1 y ANTHROPIC_API_KEY, Nova usa SOLO Claude. Para volver a tener Groq de respaldo: variable GROQ_FALLBACK=1.
// Claude solo se activa con NOVA_USE_CLAUDE=1 (ademas de la key). Sin eso Nova sigue 100% con Groq.
const USE_CLAUDE = !!process.env.ANTHROPIC_API_KEY && process.env.NOVA_USE_CLAUDE === '1';
const ONLY_CLAUDE = USE_CLAUDE && process.env.GROQ_FALLBACK !== '1';
const MODEL_CHAIN: Array<{ provider: 'groq' | 'claude'; model: string; reasoning?: 'low' | 'medium' | 'high' }> = [
  ...(USE_CLAUDE ? [{ provider: 'claude' as const, model: claudeModel }] : []),
  ...(ONLY_CLAUDE ? [] : groqModels.length ? groqModels : defaultGroqModels).map(model => ({ provider: 'groq' as const, model, reasoning: /gpt-oss/.test(model) ? ('low' as const) : undefined }))
];
const pausedUntil = new Map<string, number>(); // proveedor sin saldo / key invalida: se salta unos minutos
const deadModels = new Set<string>(); // modelos que respondieron 404 (retirados): no se vuelven a intentar en esta instancia

// Prueba cada modelo UNA vez (si hay limite de tokens o falla, pasa de inmediato al siguiente).
const chatWithFallback = async (clients: { groq: any; claude?: any }, messages: any[], tools: any[], startAt: number, deadline: number) => {
  const errors: string[] = [];
  let widened = false;
  for (let m = startAt; m < MODEL_CHAIN.length; m++) {
    const remaining = deadline - Date.now();
    if (remaining < 4000) { errors.push('sin tiempo'); break; }
    const { provider, model, reasoning } = MODEL_CHAIN[m];
    const client = clients[provider];
    if (!client) continue; // proveedor no configurado
    if (deadModels.has(model)) continue;
    if ((pausedUntil.get(provider) || 0) > Date.now()) continue;
    try {
      const params: any = { model, messages, tools, tool_choice: 'auto', temperature: 0.2 };
      if (reasoning && provider === 'groq') params.reasoning_effort = reasoning;
      if (provider === 'claude') params.max_tokens = 2048;
      const res = await client.chat.completions.create(params, { timeout: Math.min(22000, remaining - 2000), maxRetries: 0 });
      return { res, modelIndex: m };
    } catch (err: any) {
      const rawMsg = String((Array.isArray(err?.error) ? err.error[0]?.error?.message : err?.error?.error?.message) || err?.message || err).replace(/\s+/g, ' ');
      const detail = err?.status === 429 ? (/per day|TPD/i.test(rawMsg) ? 'limite diario' : 'limite por minuto') : rawMsg.slice(0, 100);
      console.error(`LLM fallo (${model}) status=${err?.status}:`, detail);
      if (err?.status === 404) deadModels.add(model);
      if (provider === 'claude' && !ONLY_CLAUDE && (err?.status === 401 || err?.status === 403 || /credit balance|billing|invalid x-api-key|authentication/i.test(rawMsg))) {
        pausedUntil.set('claude', Date.now() + 10 * 60 * 1000);
        console.error('Claude pausado 10 min (key invalida o sin saldo). Nova sigue con Groq.');
      }
      // El modelo quiso usar una herramienta que no le mandamos (o argumentos invalidos): reintenta con TODAS las herramientas
      if (err?.status === 400 && /tool call validation|not in request\.tools|tool_use_failed|failed to call a function/i.test(rawMsg) && !widened) {
        widened = true; tools = TOOLS; m--; continue;
      }
      errors.push(`${model.split('/').pop()}: ${err?.status || 'sin respuesta'} ${detail}`);
    }
  }
  throw new Error(errors.join(' | ') || 'LLM sin respuesta a tiempo');
};

// Atajos SIN LLM para los pasos mas comunes: responder "si/no" a una confirmacion pendiente y
// contestar la pregunta de alcance/notas con un "no / genérala / listo". Asi no dependen del modelo.
export const tryFastPath = async (ctx: AgentCtx): Promise<string | null> => {
  const text = ctx.userText.trim();
  if (text.length > 60 || text.startsWith('[')) return null;
  const { state } = ctx;

  if (/^\s*[¿]?(ayuda|help|men[uú]|comandos|qu[eé] puedes hacer)\s*[?!]*\s*$/i.test(text)) {
    return `Soy Nova, la asistente de TecnoPatch. Puedo:\n- Crear cotizaciones: dime cliente y partidas con precio sin IVA (acepto texto, audios, fotos y PDFs)\n- Duplicar una cotización para otro cliente\n- Editar precios, partidas, alcance o notas (te pido confirmación)\n- Dejar una cotización en un subtotal exacto o subirle un porcentaje\n- Cambiar el estatus y reenviar PDFs\n- Consultar cotizaciones, listar los clientes del CRM y darte un resumen de ventas\n- Reportes de servicio (tambien puedo eliminarlos): dicta un trabajo realizado (ej: \"hoy Felipe hizo levantamiento en Coci-inox, cobro 350\"), mandame las fotos y lo registro; consulta lo pendiente de pago o marcalo pagado\n- Agenda del CRM: agendar visitas y citas, ver tu agenda, reagendar o cancelar (ej: \"agenda a Kelly visita mañana 10am\")\n\nEscribe "cancela" para descartar un borrador.`;
  }

  if (state.pending && Date.now() - state.pending.at < 30 * 60 * 1000 && state.pending.msgId !== ctx.messageId) {
    if (YES.test(text)) {
      const r: any = await executeTool(ctx, 'confirmar_accion', {});
      if (r?.aplicado && r.mensaje) return r.mensaje;
      if (r?.aplicado) return r.pdf_enviado ? `Listo, apliqué el cambio a ${r.folio} y te mandé el PDF actualizado.` : `Listo, apliqué el cambio a ${r.folio}.`;
      return `No pude aplicar el cambio: ${r?.error || 'error desconocido'}`;
    }
    if (/^\s*(no|nel|cancela(r)?|mejor no|d[eé]jalo)(?![a-záéíóúñ])/i.test(text)) {
      await executeTool(ctx, 'cancelar_accion', {});
      return 'Listo, no hice ningún cambio.';
    }
    return null;
  }

  const d = state.draft;
  const complete = !!(d.clientId || d.newClient?.name) && d.items.length > 0 && d.items.every(i => i.precioUnitario > 0);
  if (state.extrasAsked && complete && WANTS_NOW.test(text)) {
    const r: any = await executeTool(ctx, 'crear_cotizacion', {});
    if (r?.creada) return `Listo, ahí tienes la cotización ${r.folio} de ${r.cliente}.`;
    if (r?.error) return `No pude generarla: ${r.error}`;
  }
  return null;
};

export const runAgent = async (clients: { groq: any; claude?: any }, ctx: AgentCtx, history: Msg[], deadline: number, persist?: () => Promise<void>): Promise<string> => {
  const messages: any[] = [
    { role: 'system', content: buildSystemPrompt(ctx.state, ctx.senderName) },
    ...history.map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: ctx.userText }
  ];
  const recent = history.slice(-3).map(m => m.content).join(' ').slice(-600);
  const selectedTools = selectTools(ctx.userText, ctx.state, recent);
  let modelIndex = 0;
  let sentPdfFlag = false;
  const origSend = ctx.sendPdf;
  ctx.sendPdf = async (b, f, c) => { sentPdfFlag = true; await origSend(b, f, c); };

  for (let step = 0; step < 7; step++) {
    if (deadline - Date.now() < 5000) {
      return sentPdfFlag ? 'Listo, ahi te lo mande.' : 'Me estoy tardando de mas con eso. Lo que ya me diste quedo guardado: mandame un "listo" y sigo.';
    }
    let result: { res: any; modelIndex: number };
    try {
      result = await chatWithFallback(clients, messages, selectedTools, modelIndex, deadline);
    } catch (e) {
      // un segundo intento completo tras una pausa corta (fallas transitorias o limite por minuto)
      if (deadline - Date.now() > 14000) { await sleep(2500); result = await chatWithFallback(clients, messages, selectedTools, 0, deadline); }
      else throw e;
    }
    const { res, modelIndex: used } = result;
    modelIndex = used;
    const msg = res.choices?.[0]?.message;
    const calls = msg?.tool_calls || [];
    if (!calls.length) {
      const text = String(msg?.content || '').trim();
      if (text) return text;
      return sentPdfFlag ? 'Listo, ahi te lo mande.' : 'No te entendi bien, ¿me lo puedes decir de otra forma?';
    }
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (const call of calls) {
      let args: any = {};
      try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch { args = {}; }
      const result = await executeTool(ctx, call.function?.name, args);
      console.log(`tool ${call.function?.name}:`, JSON.stringify(args).slice(0, 300), '->', JSON.stringify(result).slice(0, 300));
      messages.push({ role: 'tool', tool_call_id: call.id, name: call.function?.name, content: JSON.stringify(result).slice(0, 4000) });
      if (persist) { try { await persist(); } catch (e) { console.error('persist fallo:', e); } }
    }
  }
  return sentPdfFlag ? 'Listo, ahi te lo mande.' : 'Me enrede un poco con esa peticion; ¿me la repites mas cortita?';
};
