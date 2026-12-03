import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  where,
  type DocumentReference,
  type Unsubscribe
} from 'firebase/firestore';

import { db } from './firebase';
import type { ClientDocumentMeta, ClientFiscal, ClientInventoryLog, ClientInventoryRecord, ClientRecord, InvoiceRecord, MeetingRecord, QuoteHistoryItem, ServiceReport, ServiceReportPhoto } from './types';

const cleanForFirestore = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const cleanQuoteForFirestore = (quote: QuoteHistoryItem): QuoteHistoryItem => cleanForFirestore({
  ...quote,
  items: quote.items.map(item => ({
    quantity: Number(item.quantity) || 0,
    unitPriceMxn: Number(item.unitPriceMxn) || 0,
    product: {
      producto_id: item.product.producto_id || '',
      modelo: item.product.modelo || '',
      total_existencia: Number(item.product.total_existencia) || 0,
      titulo: item.product.titulo || '',
      marca: item.product.marca || '',
      img_portada: item.product.img_portada || '',
      garantia: item.product.garantia || '',
      sat_key: item.product.sat_key || '',
      sat_description: item.product.sat_description || '',
      pvol: item.product.pvol || '',
      peso: item.product.peso || '',
      alto: item.product.alto || '',
      largo: item.product.largo || '',
      ancho: item.product.ancho || '',
      link: item.product.link || '',
      precios: {
        precio_1: item.product.precios?.precio_1 || '0',
        precio_especial: item.product.precios?.precio_especial || '0',
        precio_descuento: item.product.precios?.precio_descuento || '0',
        precio_lista: item.product.precios?.precio_lista || '0'
      },
      isManual: Boolean(item.product.isManual),
      manualCategory: item.product.manualCategory || '',
      unit: item.product.unit || ''
    }
  }))
});

const requireDb = () => {
  if (!db) {
    throw new Error('Firebase no esta configurado. Agrega las variables VITE_FIREBASE_* en Vercel y en .env local.');
  }
  return db;
};

const confirmWrite = async (docRef: DocumentReference, label: string) => {
  const snapshot = await getDocFromServer(docRef);
  if (!snapshot.exists()) {
    throw new Error(`Firestore no confirmo en servidor el guardado de ${label}. Revisa reglas, App Check o variables de Vercel.`);
  }
};

export function subscribeToQuotes(onData: (quotes: QuoteHistoryItem[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  const quotesQuery = query(collection(database, 'quoteHistory'), orderBy('savedAt', 'desc'), limit(80));

  return onSnapshot(
    quotesQuery,
    snapshot => onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() }) as QuoteHistoryItem)),
    error => onError(error)
  );
}

export function subscribeToClients(onData: (clients: ClientRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  const clientsQuery = query(collection(database, 'clients'), orderBy('createdAt', 'desc'));

  return onSnapshot(
    clientsQuery,
    snapshot => onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() }) as ClientRecord)),
    error => onError(error)
  );
}

export function subscribeToMeetings(onData: (meetings: MeetingRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  const meetingsQuery = query(collection(database, 'meetings'), orderBy('date', 'asc'));

  return onSnapshot(
    meetingsQuery,
    snapshot => onData(
      snapshot.docs
        .map(item => ({ id: item.id, ...item.data() }) as MeetingRecord)
        .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))
    ),
    error => onError(error)
  );
}

export async function saveSharedQuote(quote: QuoteHistoryItem) {
  const database = requireDb();
  const quoteRef = doc(database, 'quoteHistory', quote.id);
  await setDoc(quoteRef, cleanQuoteForFirestore({ ...quote, savedAt: Date.now() }));
  await confirmWrite(quoteRef, 'la cotizacion');
}

export async function deleteSharedQuote(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'quoteHistory', id));
}

export async function deleteSharedClient(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'clients', id));
}

export async function deleteSharedMeeting(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'meetings', id));
}

export async function saveSharedClient(client: ClientRecord) {
  const database = requireDb();
  const clientRef = doc(database, 'clients', client.id);
  await setDoc(clientRef, cleanForFirestore(client));
  await confirmWrite(clientRef, 'el cliente');
}

export async function saveSharedMeeting(meeting: MeetingRecord) {
  const database = requireDb();
  const meetingRef = doc(database, 'meetings', meeting.id);
  await setDoc(meetingRef, cleanForFirestore(meeting));
  await confirmWrite(meetingRef, 'la cita');
}

export function subscribeToInventory(onData: (records: ClientInventoryRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  const inventoryQuery = query(collection(database, 'clientInventory'), orderBy('updatedAt', 'desc'), limit(300));

  return onSnapshot(
    inventoryQuery,
    snapshot => onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() }) as ClientInventoryRecord)),
    error => onError(error)
  );
}

export function subscribeToInventoryLogs(clientId: string, onData: (logs: ClientInventoryLog[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  const logsQuery = query(
    collection(database, 'clientInventoryLogs'),
    where('clientId', '==', clientId || '__none__'),
    limit(80)
  );

  return onSnapshot(
    logsQuery,
    snapshot => onData(
      snapshot.docs
        .map(item => ({ id: item.id, ...item.data() }) as ClientInventoryLog)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    ),
    error => onError(error)
  );
}

export async function saveSharedInventoryRecord(record: ClientInventoryRecord) {
  const database = requireDb();
  const recordRef = doc(database, 'clientInventory', record.id);
  await setDoc(recordRef, cleanForFirestore(record));
  await confirmWrite(recordRef, 'el registro de inventario');
}

export async function deleteSharedInventoryRecord(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'clientInventory', id));
}

export async function saveSharedInventoryLog(log: ClientInventoryLog) {
  const database = requireDb();
  const logRef = doc(database, 'clientInventoryLogs', log.id);
  await setDoc(logRef, cleanForFirestore(log));
}


// ---------------- Datos fiscales / documentos / facturas ----------------
export async function getClientFiscal(clientId: string): Promise<ClientFiscal | null> {
  const database = requireDb();
  const snap = await getDoc(doc(database, 'clientFiscal', clientId));
  return snap.exists() ? ({ id: snap.id, ...snap.data() } as ClientFiscal) : null;
}

export async function saveClientFiscal(fiscal: ClientFiscal) {
  const database = requireDb();
  const ref = doc(database, 'clientFiscal', fiscal.id);
  await setDoc(ref, cleanForFirestore(fiscal));
  await confirmWrite(ref, 'los datos fiscales');
}

export function subscribeToAllClientFiscal(onData: (rows: ClientFiscal[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  return onSnapshot(
    collection(database, 'clientFiscal'),
    snapshot => onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() }) as ClientFiscal)),
    error => onError(error)
  );
}

export function subscribeToClientDocuments(clientId: string, onData: (docs: ClientDocumentMeta[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  return onSnapshot(
    query(collection(database, 'clientDocuments'), where('clientId', '==', clientId || '__none__'), limit(100)),
    snapshot => onData(
      snapshot.docs
        .map(item => ({ id: item.id, ...item.data() }) as ClientDocumentMeta)
        .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    ),
    error => onError(error)
  );
}

// El archivo vive en un documento aparte para que la lista sea ligera (limite de Firestore: 1 MB por documento)
export async function saveClientDocument(meta: ClientDocumentMeta, dataBase64: string) {
  const database = requireDb();
  const fileRef = doc(database, 'clientDocumentFiles', meta.id);
  await setDoc(fileRef, { clientId: meta.clientId, mime: meta.mime, dataBase64 });
  await confirmWrite(fileRef, 'el archivo');
  const metaRef = doc(database, 'clientDocuments', meta.id);
  await setDoc(metaRef, cleanForFirestore(meta));
  await confirmWrite(metaRef, 'el documento');
}

export async function getClientDocumentData(id: string): Promise<{ mime: string; dataBase64: string } | null> {
  const database = requireDb();
  const snap = await getDoc(doc(database, 'clientDocumentFiles', id));
  return snap.exists() ? (snap.data() as { mime: string; dataBase64: string }) : null;
}

export async function deleteClientDocument(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'clientDocumentFiles', id));
  await deleteDoc(doc(database, 'clientDocuments', id));
}

export function subscribeToInvoices(onData: (rows: InvoiceRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  return onSnapshot(
    query(collection(database, 'invoices'), limit(1000)),
    snapshot => onData(
      snapshot.docs
        .map(item => ({ id: item.id, ...item.data() }) as InvoiceRecord)
        .sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || ''))
    ),
    error => onError(error)
  );
}

export async function saveInvoice(invoice: InvoiceRecord) {
  const database = requireDb();
  const ref = doc(database, 'invoices', invoice.id);
  await setDoc(ref, cleanForFirestore(invoice));
  await confirmWrite(ref, 'la factura');
}

export async function deleteInvoice(id: string) {
  const database = requireDb();
  await deleteDoc(doc(database, 'invoices', id));
}


// ---------------- Reportes de servicio ----------------
export function subscribeToServiceReports(onData: (rows: ServiceReport[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  return onSnapshot(
    query(collection(database, 'serviceReports'), limit(3000)),
    snapshot => onData(
      snapshot.docs
        .map(item => ({ id: item.id, ...item.data() }) as ServiceReport)
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.folioNum || 0) - (a.folioNum || 0))
    ),
    error => onError(error)
  );
}

export async function saveServiceReport(report: ServiceReport) {
  const database = requireDb();
  const ref = doc(database, 'serviceReports', report.id);
  await setDoc(ref, cleanForFirestore(report), { merge: true });
  await confirmWrite(ref, 'el reporte');
}

// El folio es el id del documento: si dos personas crean a la vez, la transaccion evita repetirlo.
export async function createServiceReport(data: Omit<ServiceReport, 'id' | 'folio' | 'folioNum'>): Promise<ServiceReport> {
  const database = requireDb();
  const top = await getDocs(query(collection(database, 'serviceReports'), orderBy('folioNum', 'desc'), limit(1)));
  let next = (top.docs[0]?.data()?.folioNum || 0) + 1;
  for (let attempt = 0; attempt < 8; attempt++, next++) {
    const folio = `REP-${String(next).padStart(4, '0')}`;
    const ref = doc(database, 'serviceReports', folio);
    const report: ServiceReport = { ...data, id: folio, folio, folioNum: next };
    const created = await runTransaction(database, async tx => {
      if ((await tx.get(ref)).exists()) return false;
      tx.set(ref, cleanForFirestore(report));
      return true;
    });
    if (created) return report;
  }
  throw new Error('No se pudo reservar un folio, intenta de nuevo.');
}

export async function deleteServiceReport(id: string) {
  const database = requireDb();
  const photos = await getDocs(query(collection(database, 'serviceReportPhotos'), where('reportId', '==', id)));
  await Promise.all(photos.docs.map(p => deleteDoc(p.ref)));
  await deleteDoc(doc(database, 'serviceReports', id));
}

export function subscribeToReportPhotos(reportId: string, onData: (rows: ServiceReportPhoto[]) => void, onError: (error: Error) => void): Unsubscribe {
  const database = requireDb();
  return onSnapshot(
    query(collection(database, 'serviceReportPhotos'), where('reportId', '==', reportId || '__none__'), limit(20)),
    snapshot => onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() }) as ServiceReportPhoto).sort((a, b) => a.at - b.at)),
    error => onError(error)
  );
}

export async function addReportPhoto(reportId: string, photo: { mime: string; size: number; dataBase64: string; by: string }) {
  const database = requireDb();
  const id = `ph-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const ref = doc(database, 'serviceReportPhotos', id);
  await setDoc(ref, { id, reportId, ...photo, at: Date.now() });
  await confirmWrite(ref, 'la foto');
  await setDoc(doc(database, 'serviceReports', reportId), { photoCount: increment(1) }, { merge: true });
}

export async function deleteReportPhoto(photo: ServiceReportPhoto) {
  const database = requireDb();
  await deleteDoc(doc(database, 'serviceReportPhotos', photo.id));
  if (photo.reportId) await setDoc(doc(database, 'serviceReports', photo.reportId), { photoCount: increment(-1) }, { merge: true });
}

export async function fetchReportPhotos(reportId: string): Promise<ServiceReportPhoto[]> {
  const database = requireDb();
  const snap = await getDocs(query(collection(database, 'serviceReportPhotos'), where('reportId', '==', reportId), limit(20)));
  return snap.docs.map(item => ({ id: item.id, ...item.data() }) as ServiceReportPhoto).sort((a, b) => a.at - b.at);
}
