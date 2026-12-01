// api/muse-quote-pdf.ts
// Endpoint interno para Muse, la IA interna del Cotizador TecnoPatch.
// POST /api/muse-quote-pdf -> crea la cotizacion en Firestore (historial) y devuelve el PDF.
// GET  /api/muse-quote-pdf?folio=COT-2026-7394 -> vuelve a descargar el PDF de una cotizacion guardada.
//
// Auth: header `x-api-key` igual a process.env.MUSE_API_KEY.
// No usa Syscom: las partidas llegan con costo o precio de venta directo.
// Las cuentas (subtotal, IVA, total) las hace este codigo, nunca el modelo,
// asi ya no hay confusion con muchas partidas.
//
// Instalacion: copiar este archivo a api/muse-quote-pdf.ts en el repo,
// poner MUSE_API_KEY en Vercel (Settings -> Environment Variables) y redeploy.

import { randomUUID } from 'crypto';
import { getAdminDb } from './_lib/firebaseAdmin.js';
import { buildQuotePdfBuffer, type PdfQuoteData } from './_lib/quotePdf.js';
import { reserveQuoteNumber } from './_lib/quoteNumber.js';

export const config = { maxDuration: 60 };

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

type IncomingItem = {
  nombre: string;
  cantidad?: number;
  costo?: number;
  precioUnitario?: number;
  margen?: number;
  categoria?: string;
  unidad?: string;
};

const DEFAULT_MARGIN = 30;
const IVA_RATE = 0.16;

function checkApiKey(req: any, res: any): boolean {
  const configured = process.env.MUSE_API_KEY;
  if (!configured) {
    res.status(500).json({ error: 'Falta configurar MUSE_API_KEY en las variables de entorno de Vercel.' });
    return false;
  }
  const provided = req.headers['x-api-key'];
  if (!provided || provided !== configured) {
    res.status(401).json({ error: 'No autorizado' });
    return false;
  }
  return true;
}

// Precio de venta a partir del costo, misma formula de la app:
// Precio Venta = Costo / (1 - % Margen). Margen por defecto 30%.
function unitPriceOf(item: IncomingItem): number {
  if (typeof item.precioUnitario === 'number' && Number.isFinite(item.precioUnitario)) {
    return round2(item.precioUnitario);
  }
  const costo = Number(item.costo) || 0;
  const margen = typeof item.margen === 'number' && Number.isFinite(item.margen) ? item.margen : DEFAULT_MARGIN;
  if (margen >= 100) throw new Error(`Margen invalido en "${item.nombre}": debe ser menor a 100.`);
  return round2(costo / (1 - margen / 100));
}

function buildPdfData(doc: any): PdfQuoteData {
  const items = (doc.items || []).map((it: any) => ({
    nombre: it.product?.titulo || 'Producto sin nombre',
    cantidad: Number(it.quantity) || 1,
    precioUnitario: Number(it.unitPriceMxn) || 0,
    categoria: it.product?.manualCategory || 'Partida manual',
    unidad: it.product?.unit || '',
  }));
  return {
    quoteNumber: doc.quoteNumber,
    date: doc.date,
    clientName: doc.clientName || '',
    clientCompany: doc.clientCompany || '',
    clientPhone: doc.clientPhone || '',
    clientRfc: doc.clientRfc || '',
    projectType: doc.projectType || '',
    projectScope: doc.projectScope || '',
    technicalNotes: doc.quoteNotes || '',
    items,
    subtotal: Number(doc.subtotal) || 0,
    tax: Number(doc.tax) || 0,
    total: Number(doc.total) || 0,
    includeTax: Boolean(doc.includeTax),
    validityDays: Number(doc.validityDays) || 15,
    exchangeRate: Number(doc.exchangeRate) || 18,
  };
}

function sendPdf(res: any, quoteNumber: string, pdf: Buffer, subtotal: number, tax: number, total: number) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${quoteNumber}.pdf"`);
  res.setHeader('X-Quote-Number', quoteNumber);
  res.setHeader('X-Quote-Subtotal', String(subtotal));
  res.setHeader('X-Quote-Tax', String(tax));
  res.setHeader('X-Quote-Total', String(total));
  return res.status(200).send(pdf);
}

async function handlePost(req: any, res: any) {
  const body = req.body || {};
  const clientName = typeof body.clientName === 'string' ? body.clientName.trim() : '';
  const rawItems: IncomingItem[] = Array.isArray(body.items) ? body.items : [];

  if (!clientName) return res.status(400).json({ error: 'Falta clientName.' });
  if (!rawItems.length) return res.status(400).json({ error: 'Falta items: se necesita al menos una partida.' });

  const includeTax = body.includeTax !== false;
  const validityDays = Number(body.validityDays) || 15;
  const exchangeRate = Number(body.exchangeRate) || 18;

  // Armar partidas con precio de venta calculado por codigo.
  const items = rawItems.map((raw) => {
    const nombre = typeof raw.nombre === 'string' ? raw.nombre.trim() : '';
    if (!nombre) throw new Error('Cada partida necesita nombre.');
    const cantidad = Number(raw.cantidad) || 1;
    if (cantidad <= 0) throw new Error(`Cantidad invalida en "${nombre}".`);
    const unitPriceMxn = unitPriceOf(raw);
    return {
      quantity: cantidad,
      unitPriceMxn,
      product: {
        producto_id: `manual-${randomUUID()}`,
        modelo: '',
        total_existencia: 0,
        titulo: nombre,
        marca: '',
        img_portada: '',
        garantia: '',
        sat_key: '',
        sat_description: '',
        pvol: '',
        peso: '',
        alto: '',
        largo: '',
        ancho: '',
        link: '',
        precios: {
          precio_1: String(unitPriceMxn),
          precio_especial: String(unitPriceMxn),
          precio_descuento: String(unitPriceMxn),
          precio_lista: String(unitPriceMxn),
        },
        isManual: true,
        manualCategory: typeof raw.categoria === 'string' ? raw.categoria : 'Partida manual',
        unit: typeof raw.unidad === 'string' ? raw.unidad : '',
      },
    };
  });

  const subtotal = round2(items.reduce((acc, it) => acc + it.unitPriceMxn * it.quantity, 0));
  const tax = includeTax ? round2(subtotal * IVA_RATE) : 0;
  const total = round2(subtotal + tax);

  const db = getAdminDb();
  const quoteNumber = await reserveQuoteNumber(db);
  const date = new Date().toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric' });

  const quoteDoc: any = {
    id: randomUUID(),
    quoteNumber,
    date,
    items,
    subtotal,
    tax,
    total,
    includeTax,
    currency: 'MXN',
    exchangeRate,
    clientName,
    clientCompany: body.clientCompany || '',
    clientPhone: body.clientPhone || '',
    clientEmail: body.clientEmail || '',
    clientRfc: body.clientRfc || '',
    clientContactRole: body.clientContactRole || '',
    projectType: body.projectType || '',
    projectScope: body.projectScope || '',
    quoteNotes: body.technicalNotes || '',
    marginPercent: Number(body.marginPercent) || DEFAULT_MARGIN,
    showModelsInPdf: false,
    quoteStatus: 'Borrador',
    salesRep: body.salesRep || 'Muse',
    validityDays,
    advancePercent: 60,
    paymentTerms: '60% anticipo, 40% contra entrega',
    savedAt: Date.now(),
    createdVia: 'muse-api',
  };

  await db.collection('quoteHistory').doc(quoteDoc.id).set(quoteDoc);

  const pdf = buildQuotePdfBuffer(buildPdfData(quoteDoc));
  return sendPdf(res, quoteNumber, pdf, subtotal, tax, total);
}

async function handleGet(req: any, res: any) {
  const folio = typeof req.query?.folio === 'string' ? req.query.folio.trim() : '';
  if (!folio) return res.status(400).json({ error: 'Falta ?folio=COT-2026-0000.' });

  const db = getAdminDb();
  const snap = await db.collection('quoteHistory').where('quoteNumber', '==', folio).limit(1).get();
  if (snap.empty) return res.status(404).json({ error: `No se encontro la cotizacion ${folio}.` });

  const doc = snap.docs[0].data();
  const pdf = buildQuotePdfBuffer(buildPdfData(doc));
  return sendPdf(res, folio, pdf, Number(doc.subtotal) || 0, Number(doc.tax) || 0, Number(doc.total) || 0);
}

export default async function handler(req: any, res: any) {
  try {
    if (!checkApiKey(req, res)) return;
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'GET') return await handleGet(req, res);
    return res.status(405).json({ error: 'Metodo no permitido' });
  } catch (error: any) {
    console.error('muse-quote-pdf error:', error);
    return res.status(500).json({ error: error.message || 'Error inesperado' });
  }
}
