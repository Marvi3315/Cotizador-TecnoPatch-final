// Reportes de servicio (trabajos realizados por proveedores como Felipe): folio, fotos y consultas.
// Mismo esquema que usa el CRM web (colecciones serviceReports y serviceReportPhotos).

export const REPORT_DEFAULT_PROVIDER = 'Felipe';
export const REPORT_MAX_PHOTOS = 8;
export const REPORT_PHOTO_WINDOW_MS = 30 * 60 * 1000; // una foto se pega al reporte si llega dentro de este margen
const MAX_PHOTO_BYTES = 600 * 1024; // cada foto vive en un documento de Firestore (limite 1 MB en base64)

// Crea el reporte con folio REP-0001, REP-0002... El folio es el id del documento: create() falla si ya existe,
// asi que dos reportes simultaneos nunca repiten folio.
export const createReportDoc = async (db: any, data: Record<string, any>): Promise<any> => {
  const top = await db.collection('serviceReports').orderBy('folioNum', 'desc').limit(1).get();
  let next = (top.empty ? 0 : Number(top.docs[0].data()?.folioNum) || 0) + 1;
  for (let attempt = 0; attempt < 8; attempt++, next++) {
    const folio = `REP-${String(next).padStart(4, '0')}`;
    const report = { ...data, id: folio, folio, folioNum: next };
    try {
      await db.collection('serviceReports').doc(folio).create(report);
      return report;
    } catch (e: any) {
      if (e?.code === 6 || /already exists/i.test(String(e?.message || ''))) continue;
      throw e;
    }
  }
  throw new Error('No se pudo reservar un folio de reporte.');
};

// Reduce la foto (max 1600 px, JPG) para que quepa en Firestore. Si sharp no esta disponible, solo acepta fotos ya ligeras.
const shrink = async (buffer: Buffer, mime: string): Promise<{ buf: Buffer; mime: string }> => {
  try {
    const sharp = (await import('sharp')).default;
    let quality = 78;
    let width = 1600;
    for (let i = 0; i < 5; i++) {
      const out = await sharp(buffer).rotate().resize({ width, height: width, fit: 'inside', withoutEnlargement: true }).jpeg({ quality, mozjpeg: true }).toBuffer();
      if (out.length <= MAX_PHOTO_BYTES) return { buf: out, mime: 'image/jpeg' };
      width = Math.round(width * 0.8); quality = Math.max(50, quality - 6);
    }
    throw new Error('La foto sigue siendo muy pesada.');
  } catch (e: any) {
    if (buffer.length <= MAX_PHOTO_BYTES && /^image\/(jpeg|png|webp)$/.test(mime)) return { buf: buffer, mime };
    throw e;
  }
};

// Guarda una foto. Con reportId la pega al reporte; sin reportId queda "huerfana" y se adopta al crear el siguiente reporte del mismo vendedor.
export const saveReportPhoto = async (db: any, opts: { reportId: string | null; from: string; by: string; buffer: Buffer; mime: string }) => {
  const { buf, mime } = await shrink(opts.buffer, opts.mime);
  const id = `ph-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await db.collection('serviceReportPhotos').doc(id).set({
    id, reportId: opts.reportId, from: opts.from, by: opts.by, mime, size: buf.length, dataBase64: buf.toString('base64'), at: Date.now()
  });
  if (opts.reportId) {
    const ref = db.collection('serviceReports').doc(opts.reportId);
    const snap = await ref.get();
    await ref.set({ photoCount: (Number(snap.data()?.photoCount) || 0) + 1, updatedAt: new Date().toISOString() }, { merge: true });
  }
  return id;
};

export const countReportPhotos = async (db: any, reportId: string): Promise<number> => {
  const snap = await db.collection('serviceReportPhotos').where('reportId', '==', reportId).get();
  return snap.size;
};

// Fotos que el vendedor mando antes de dictar el reporte
export const adoptPendingPhotos = async (db: any, from: string, reportId: string): Promise<number> => {
  const snap = await db.collection('serviceReportPhotos').where('from', '==', from).where('reportId', '==', null).get();
  const fresh = snap.docs.filter((d: any) => Date.now() - (Number(d.data()?.at) || 0) < REPORT_PHOTO_WINDOW_MS).slice(0, REPORT_MAX_PHOTOS);
  await Promise.all(fresh.map((d: any) => d.ref.set({ reportId }, { merge: true })));
  if (fresh.length) {
    const ref = db.collection('serviceReports').doc(reportId);
    const cur = await ref.get();
    await ref.set({ photoCount: (Number(cur.data()?.photoCount) || 0) + fresh.length }, { merge: true });
  }
  return fresh.length;
};
