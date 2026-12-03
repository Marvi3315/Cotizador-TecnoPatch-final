import { getAdminDb } from './_lib/firebaseAdmin.js';
import { saveReportPhoto, countReportPhotos, REPORT_MAX_PHOTOS, REPORT_PHOTO_WINDOW_MS } from './_lib/reports.js';
import { sendWhatsAppText, uploadWhatsAppMedia, sendWhatsAppDocument, downloadWhatsAppMedia } from './_lib/whatsapp.js';
import { runAgent, tryFastPath, emptyState, emptyDraft, type AgentState } from './_lib/agent.js';
import OpenAI, { toFile } from 'openai';
import crypto from 'crypto';

// bodyParser desactivado para poder verificar la firma de Meta sobre el cuerpo crudo
export const config = { maxDuration: 60, api: { bodyParser: false } };

// Groq (interfaz compatible con OpenAI)
const groq = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: 'https://api.groq.com/openai/v1',
  maxRetries: 0, // sin reintentos automaticos del SDK: el agente maneja el fallback y el limite de tiempo
});

// Claude por la interfaz compatible con OpenAI de Anthropic (opcional: solo si existe ANTHROPIC_API_KEY)
const claude = process.env.ANTHROPIC_API_KEY
  ? new OpenAI({ apiKey: process.env.ANTHROPIC_API_KEY, baseURL: 'https://api.anthropic.com/v1/', maxRetries: 0 })
  : undefined;

const readRawBody = (req: any): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const normalizePhone = (n: string) => String(n || '').replace(/\D/g, '').replace(/^521/, '52');


// Cerrojo por vendedor: si llegan dos mensajes casi juntos, se procesan en orden (evita pisar el borrador)
const acquireLock = async (db: any, key: string, owner: string, waitMs: number): Promise<boolean> => {
  const ref = db.collection('whatsappLocks').doc(key);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    try {
      const got = await db.runTransaction(async (t: any) => {
        const snap = await t.get(ref);
        const lock = snap.exists ? snap.data() : null;
        if (!lock || Number(lock.until) < Date.now() || lock.owner === owner) {
          t.set(ref, { owner, until: Date.now() + 55000 });
          return true;
        }
        return false;
      });
      if (got) return true;
    } catch (e) {
      console.error('cerrojo fallo:', e);
      return false;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
};
const releaseLock = async (db: any, key: string, owner: string) => {
  try {
    const ref = db.collection('whatsappLocks').doc(key);
    await db.runTransaction(async (t: any) => {
      const snap = await t.get(ref);
      if (snap.exists && snap.data()?.owner === owner) t.set(ref, { owner: '', until: 0 });
    });
  } catch (e) { console.error('liberar cerrojo fallo:', e); }
};

type ChatMessage = { role: 'user' | 'assistant'; content: string };
const DRAFT_TTL_MS = 12 * 60 * 60 * 1000;

// Extrae el texto de un PDF (cotizaciones de otros proveedores, listas de productos, etc.)
const extractPdfText = async (buffer: Buffer): Promise<string> => {
  try {
    // @ts-ignore - se importa el modulo interno para evitar el modo debug de pdf-parse
    const mod: any = await import('pdf-parse/lib/pdf-parse.js');
    const parse = mod.default || mod;
    const data = await parse(buffer);
    return String(data?.text || '').replace(/\n{3,}/g, '\n\n').trim();
  } catch (err) {
    console.error('Error extrayendo texto del PDF:', err);
    return '';
  }
};
// Transcribe una nota de voz de WhatsApp usando Whisper de Groq (gratis)
const transcribeAudio = async (buffer: Buffer, mimeType: string): Promise<string> => {
  const extension = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') ? 'mp4' : mimeType.includes('mpeg') ? 'mp3' : 'ogg';
  const file = await toFile(buffer, `audio.${extension}`, { type: mimeType });
  const transcription = await groq.audio.transcriptions.create({
    file,
    model: 'whisper-large-v3-turbo',
    language: 'es',
    temperature: 0,
    prompt: 'TecnoPatch, Nova, cotizacion, cita, agenda, reporte de servicio, Felipe, CCTV, camaras Hikvision, Dahua, NVR, DVR, cableado, VoIP, control de acceso, switch, access point, anticipo, abono, saldo, mantenimiento, levantamiento, visita tecnica, Guadalajara, IVA, pesos.'
  });
  return transcription.text || '';
};

// Analiza una imagen (foto, screenshot, lista escrita). Prueba varios modelos de vision en orden:
// si uno esta caido, retirado o sin cuota, pasa al siguiente (todos de Groq).
// (llama-4-scout y qwen3.6 ya fueron retirados por Groq; se puede cambiar con GROQ_VISION_MODELS sin tocar codigo)
const VISION_MODELS = (process.env.GROQ_VISION_MODELS || 'qwen/qwen3.8-27b').split(',').map(x => x.trim()).filter(Boolean);

const analyzeImage = async (buffer: Buffer, mimeType: string, caption?: string): Promise<string> => {
  const safeMime = /^image\/(jpeg|png|webp|gif)$/.test(mimeType) ? mimeType : 'image/jpeg';
  const base64 = buffer.toString('base64');
  const dataUrl = `data:${safeMime};base64,${base64}`;

  const visionPrompt = `Eres los ojos de Nova, asistente de TecnoPatch (telecomunicaciones, CCTV, cableado y redes). Un vendedor te mando esta imagen por WhatsApp${caption ? ` con el comentario: "${caption}"` : ''}.

Describe con precision lo que ves, pensando en que esta informacion se va a usar para armar una cotizacion o dar una recomendacion tecnica:
- Si es una lista de productos, screenshot de specs, o cotizacion vieja: transcribe EXACTAMENTE los nombres, modelos, cantidades y precios que alcances a leer (no inventes numeros que no veas claro).
- Si es un screenshot de una conversacion o de una respuesta del bot: transcribe el texto tal cual se lee.
- Si es una foto de una instalacion, equipo existente, o sitio de trabajo: describe que equipo identificas, su estado aparente, y cualquier detalle relevante para una instalacion o venta (espacio disponible, cableado existente, etc).
- Si no es ninguna de esas cosas, describe brevemente que es.

Responde solo con la descripcion en texto plano, en español, sin JSON ni markdown.`;

  let lastError: any = null;

  for (const model of VISION_MODELS) {
    try {
      const completion = await groq.chat.completions.create({
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: visionPrompt }, { type: 'image_url', image_url: { url: dataUrl } }] as any }],
        temperature: 0.2,
        max_tokens: 1800
      } as any);
      const text = completion.choices[0]?.message?.content?.trim();
      if (text) return text;
    } catch (err: any) {
      lastError = err;
      console.error(`Vision fallo (${model}) status=${err?.status}:`, err?.message || err);
    }
  }

  throw lastError || new Error('Ningun modelo de vision pudo leer la imagen');
};

export default async function handler(req: any, res: any) {
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden');
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Metodo no permitido' });
  }

  const startedAt = Date.now();
  let dedupeRef: any = null;
  let lockInfo: { db: any; key: string; owner: string } | null = null;
  try {
    // Cuerpo: crudo si el parser esta desactivado; si Vercel ya lo parseo, se usa tal cual
    let body: any = req.body;
    let rawBody: string | null = null;
    if (body === undefined) {
      rawBody = await readRawBody(req);
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { body = {}; }
    } else if (typeof body === 'string') {
      rawBody = body;
      try { body = JSON.parse(body); } catch { body = {}; }
    }

    // Verificacion de firma de Meta (se activa al definir WHATSAPP_APP_SECRET en Vercel)
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (appSecret) {
      const sigHeader = String(req.headers?.['x-hub-signature-256'] || '');
      const payload = rawBody ?? JSON.stringify(body).replace(/[\u0080-\uffff]/g, (c: string) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(payload).digest('hex');
      const ok = sigHeader.length === expected.length && crypto.timingSafeEqual(Buffer.from(sigHeader), Buffer.from(expected));
      if (!ok) {
        console.error('whatsapp-webhook: firma invalida, peticion rechazada.');
        return res.status(403).json({ error: 'Firma invalida' });
      }
    }

    const entry = body?.entry?.[0];
    const value = entry?.changes?.[0]?.value;
    const message = value?.messages?.[0];

    if (!message) {
      return res.status(200).json({ ok: true });
    }

    const from = normalizePhone(message.from as string);

    // Lista de numeros autorizados (opcional): WHATSAPP_ALLOWED_NUMBERS=5233xxxxxxxx,5233yyyyyyyy
    const allowed = (process.env.WHATSAPP_ALLOWED_NUMBERS || '').split(',').map(normalizePhone).filter(Boolean);
    if (allowed.length > 0 && !allowed.includes(from)) {
      console.warn('whatsapp-webhook: numero no autorizado, ignorado:', from);
      return res.status(200).json({ ok: true, ignored: true });
    }
    const messageId = message.id as string;
    const db = getAdminDb();

    // Deduplicacion de reintentos de Meta (dos fases: si una ejecucion muere a la mitad, el reintento si se procesa)
    dedupeRef = db.collection('whatsappProcessedMessages').doc(messageId);
    const dedupeSnap = await dedupeRef.get();
    if (dedupeSnap.exists) {
      const d: any = dedupeSnap.data() || {};
      if (d.status === 'done' || d.status === undefined || Date.now() - (Number(d.processedAt) || 0) < 90000) {
        return res.status(200).json({ ok: true, duplicate: true });
      }
    }
    await dedupeRef.set({ processedAt: Date.now(), status: 'processing' });

    const supported = ['text', 'audio', 'image', 'document'];
    if (!supported.includes(message.type)) {
      await sendWhatsAppText(from, 'Puedo leer texto, notas de voz, fotos y PDFs. Mandame cualquiera de esos.');
      return res.status(200).json({ ok: true });
    }

    let userText: string | undefined;
    let imageMedia: { buffer: Buffer; mimeType: string } | null = null;
    let imageCaption = '';

    if (message.type === 'text') {
      userText = message.text?.body?.trim();
    } else if (message.type === 'audio') {
      try {
        const mediaId = message.audio?.id;
        if (!mediaId) throw new Error('Sin id de audio');
        const { buffer, mimeType } = await downloadWhatsAppMedia(mediaId);
        userText = (await transcribeAudio(buffer, mimeType)).trim();
        console.log('audio transcrito:', userText);
      } catch (err) {
        console.error('Error transcribiendo audio:', err);
        await sendWhatsAppText(from, 'No pude escuchar bien tu nota de voz. ¿Me la repites o me la escribes?');
        return res.status(200).json({ ok: true });
      }
      if (!userText) {
        await sendWhatsAppText(from, 'No logre entender tu nota de voz. ¿Me la repites o me la escribes?');
        return res.status(200).json({ ok: true });
      }
    } else if (message.type === 'image') {
      try {
        const mediaId = message.image?.id;
        if (!mediaId) throw new Error('Sin id de imagen');
        imageCaption = message.image?.caption?.trim() || '';
        imageMedia = await downloadWhatsAppMedia(mediaId);
        userText = '[imagen]'; // se analiza (o se adjunta a un reporte) cuando ya se conoce el estado de la sesion
      } catch (err) {
        console.error('Error descargando imagen:', err);
        await sendWhatsAppText(from, 'No pude ver bien tu imagen. ¿Me la mandas de nuevo o me la describes por texto?');
        return res.status(200).json({ ok: true });
      }
    } else {
      // document
      try {
        const doc = message.document;
        const mime = String(doc?.mime_type || '');
        if (!doc?.id) throw new Error('Sin id de documento');
        if (!mime.includes('pdf')) {
          await sendWhatsAppText(from, 'Por ahora solo leo PDFs como documento. Si es otro tipo de archivo, mandame una foto o captura.');
          return res.status(200).json({ ok: true });
        }
        const caption = (doc.caption || '').trim();
        const { buffer } = await downloadWhatsAppMedia(doc.id);
        const text = await extractPdfText(buffer);
        if (!text) {
          await sendWhatsAppText(from, 'Ese PDF parece escaneado o sin texto que pueda leer. Mandamelo como foto/captura y lo reviso.');
          return res.status(200).json({ ok: true });
        }
        userText = `[El vendedor mando un PDF${doc.filename ? ` (${doc.filename})` : ''}. Texto extraido:]\n${text.slice(0, 9000)}${caption ? `\n\n[Comentario del vendedor: "${caption}"]` : ''}`;
      } catch (err) {
        console.error('Error leyendo PDF:', err);
        await sendWhatsAppText(from, 'No pude leer ese PDF. ¿Me lo mandas como foto o me pasas los datos por texto?');
        return res.status(200).json({ ok: true });
      }
    }

    if (!userText) {
      return res.status(200).json({ ok: true });
    }

    const senderName = value?.contacts?.[0]?.profile?.name || from;

    // Cerrojo por vendedor (espera hasta 20 s a que termine su mensaje anterior)
    const gotLock = await acquireLock(db, from, messageId, 25000);
    if (gotLock) lockInfo = { db, key: from, owner: messageId };
    else {
      // El mensaje anterior de este vendedor sigue en proceso: NO se procesa en paralelo (evita cotizaciones duplicadas)
      console.warn('whatsapp-webhook: sin cerrojo para', from, '- el mensaje anterior sigue en proceso');
      await sendWhatsAppText(from, 'Sigo terminando tu mensaje anterior, dame un momento. Si en un minuto no te llega, mandame de nuevo lo ultimo.');
      return res.status(200).json({ ok: true, busy: true });
    }
    console.log(`timing ${messageId.slice(-6)}: cerrojo ${Date.now() - startedAt}ms`);

    // Sesion: historial + estado del agente (borrador, pendiente de confirmacion)
    const sessionRef = db.collection('whatsappSessions').doc(from);
    const sessionSnap = await sessionRef.get();
    const sessionData: any = sessionSnap.exists ? sessionSnap.data() : {};
    const priorMessages: ChatMessage[] = sessionData?.messages || [];
    const saved: Partial<AgentState> = sessionData?.state || {};
    const state: AgentState = { ...emptyState(), ...saved, draft: { ...emptyDraft(), ...(saved.draft || {}) } };
    if (Date.now() - (Number(sessionData?.updatedAt) || 0) > DRAFT_TTL_MS) {
      state.draft = emptyDraft(); state.extrasAsked = false; state.pending = null;
    }

    const saveSession = async (extra: ChatMessage[]) => {
      await sessionRef.set({ messages: [...priorMessages, ...extra].slice(-30), state, updatedAt: Date.now() }, { merge: true });
    };

    // Fotos: si hay un reporte de servicio reciente (o la foto dice que es evidencia) se guarda en el reporte; si no, se lee con vision
    if (imageMedia) {
      const quoteCaption = /cotiz|lista|precio|presupuesto|partida|material|pedido|orden de compra/i.test(imageCaption);
      const recent = !quoteCaption && state.lastReport && Date.now() - state.lastReport.at < REPORT_PHOTO_WINDOW_MS && !state.draft.items.length;
      const wantsReport = !quoteCaption && /reporte|evidencia|foto del trabajo|trabajo realizado/i.test(imageCaption);
      if (recent || wantsReport) {
        try {
          let reply: string;
          if (recent && state.lastReport) {
            const n = (await countReportPhotos(db, state.lastReport.id));
            if (n >= REPORT_MAX_PHOTOS) reply = `El reporte ${state.lastReport.folio} ya tiene el maximo de ${REPORT_MAX_PHOTOS} fotos.`;
            else {
              await saveReportPhoto(db, { reportId: state.lastReport.id, from, by: senderName, buffer: imageMedia.buffer, mime: imageMedia.mimeType });
              state.lastReport.at = Date.now();
              reply = `Foto agregada a ${state.lastReport.folio} (${n + 1} ${n + 1 === 1 ? 'foto' : 'fotos'}).`;
            }
          } else {
            await saveReportPhoto(db, { reportId: null, from, by: senderName, buffer: imageMedia.buffer, mime: imageMedia.mimeType });
            reply = 'Foto guardada. Dictame el reporte (cliente, servicio y cobro) y se la agrego.';
          }
          await sendWhatsAppText(from, reply);
          await saveSession([{ role: 'user', content: `[Foto del trabajo${imageCaption ? `: ${imageCaption}` : ''}]` }, { role: 'assistant', content: reply }]);
        } catch (err) {
          console.error('Error guardando foto de reporte:', err);
          await sendWhatsAppText(from, 'No pude guardar esa foto. ¿Me la mandas otra vez?');
        }
        return res.status(200).json({ ok: true });
      }
      try {
        const description = await analyzeImage(imageMedia.buffer, imageMedia.mimeType, imageCaption);
        userText = `[El vendedor mando una imagen. Esto es lo que se ve en la foto:]\n${description}${imageCaption ? `\n\n[Comentario del vendedor junto a la foto: "${imageCaption}"]` : ''}`;
      } catch (err) {
        console.error('Error analizando imagen:', err);
        await sendWhatsAppText(from, 'No pude ver bien tu imagen. ¿Me la mandas de nuevo o me la describes por texto?');
        return res.status(200).json({ ok: true });
      }
    }

    // Comando rapido para empezar de cero
    if (userText.length < 40 && /^\s*(cancela(r)?|borra(r)?|olvida(lo)?|empezar de nuevo|empecemos de nuevo|nueva cotizaci[oó]n|reiniciar?)(?![a-záéíóúñ])/i.test(userText)) {
      state.draft = emptyDraft(); state.extrasAsked = false; state.pending = null;
      const msg = 'Listo, descarte el borrador y cualquier cambio pendiente. Cuando quieras empezamos otra: dime cliente, productos con cantidad y precio.';
      await sendWhatsAppText(from, msg);
      await saveSession([{ role: 'user', content: userText }, { role: 'assistant', content: msg }]);
      return res.status(200).json({ ok: true, reset: true });
    }

    const ctx = {
      db, from, senderName, userText, messageId, state,
      sendPdf: async (buffer: Buffer, filename: string, caption: string) => {
        const mediaId = await uploadWhatsAppMedia(buffer, filename);
        await sendWhatsAppDocument(from, mediaId, filename, caption);
      },
      // Avisa al resto del equipo (WHATSAPP_NOTIFY_NUMBERS; si no existe, usa WHATSAPP_ALLOWED_NUMBERS)
      notify: async (text: string) => {
        const list = (process.env.WHATSAPP_NOTIFY_NUMBERS || process.env.WHATSAPP_ALLOWED_NUMBERS || '').split(',').map(normalizePhone).filter(Boolean);
        const others = list.filter(n => n !== normalizePhone(from));
        await Promise.all(others.map(n => sendWhatsAppText(n, text).catch(e => console.error('aviso fallo para', n, e))));
      }
    };

    // Guardar de inmediato el mensaje del vendedor: si algo se corta, el contexto no se pierde
    await saveSession([{ role: 'user', content: userText.slice(0, 3000) }]);

    let reply: string;
    try {
      const fast = await tryFastPath(ctx);
      if (fast) {
        reply = fast;
      } else {
        const history = priorMessages.slice(-8).map(m => ({ role: m.role, content: m.content.slice(0, 700) }));
        const deadline = startedAt + 50000; // Vercel corta a los 60 s
        reply = await runAgent({ groq, claude }, ctx, history, deadline, () => saveSession([{ role: 'user', content: userText.slice(0, 3000) }]));
      }
    } catch (err: any) {
      console.error('Error en el agente:', err);
      try { await db.collection('whatsappErrors').add({ at: Date.now(), from, userText: userText.slice(0, 300), error: String(err?.message || err).slice(0, 800) }); } catch { /* ignorar */ }
      const adminNums = (process.env.WHATSAPP_ADMIN_NUMBERS || '').split(',').map(normalizePhone).filter(Boolean);
      const showDetail = adminNums.includes(from); // solo admins ven el detalle tecnico; el resto ve un mensaje limpio (el detalle queda en whatsappErrors)
      reply = `Tuve un tropiezo, pero lo que me dijiste quedo guardado. Mandame un "listo" o repite lo ultimo y sigo.${showDetail ? `\n\n(detalle tecnico: ${String(err?.message || err).slice(0, 420)})` : ''}`;
    }

    console.log(`timing ${messageId.slice(-6)}: agente listo ${Date.now() - startedAt}ms`);
    await sendWhatsAppText(from, reply);
    await saveSession([{ role: 'user', content: userText.slice(0, 3000) }, { role: 'assistant', content: reply }]);
    console.log(`timing ${messageId.slice(-6)}: total ${Date.now() - startedAt}ms`);
    return res.status(200).json({ ok: true });
  } catch (error: any) {
    console.error('whatsapp-webhook error:', error);
    return res.status(200).json({ ok: false, error: error.message || 'Error inesperado' });
  } finally {
    if (lockInfo) await releaseLock(lockInfo.db, lockInfo.key, lockInfo.owner);
    if (dedupeRef) { try { await dedupeRef.set({ status: 'done', finishedAt: Date.now() }, { merge: true }); } catch { /* ignorar */ } }
  }
}
