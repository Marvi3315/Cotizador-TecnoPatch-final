import { jsPDF } from 'jspdf';
import type { ServiceReport, ServiceReportPhoto } from '../types';
import { balanceOf, isInternal, paidOf, paymentsOf } from './reportMath';

const money = (n: number, cur?: string) => (Number(n) || 0).toLocaleString(cur === 'USD' ? 'en-US' : 'es-MX', { style: 'currency', currency: cur === 'USD' ? 'USD' : 'MXN' }) + (cur === 'USD' ? ' USD' : ' MXN');
const dateLabel = (iso: string, en = false) => iso ? new Date(`${iso}T12:00:00`).toLocaleDateString(en ? 'en-GB' : 'es-MX', { day: '2-digit', month: en ? 'short' : 'long', year: 'numeric' }) : '-';
const PAY_NOTES: Record<string, string> = { anticipo: 'Anticipo / Down payment', abono: 'Abono / Partial payment', liquidacion: 'Liquidación / Final payment', pago: 'Pago / Payment' };
const payNote = (n?: string) => { const k = (n || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); return PAY_NOTES[k] || (n || '').trim() || PAY_NOTES.pago; };

const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src;
});
const logoCache: { v?: string } = {};
const getLogo = async (): Promise<string | null> => {
  if (logoCache.v) return logoCache.v;
  try {
    const blob = await (await fetch('/logo.png')).blob();
    logoCache.v = await new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result)); fr.onerror = reject; fr.readAsDataURL(blob); });
    return logoCache.v;
  } catch { return null; }
};

// mode 'cliente': sin cobro ni notas internas (para entregar). mode 'interno': con proveedor, cobro y estado (contabilidad).
export async function buildServiceReportPdf(r: ServiceReport, photos: ServiceReportPhoto[], mode: 'cliente' | 'interno' | 'recibo'): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
  const W = 215.9, H = 279.4, M = 14, CW = W - M * 2;
  const blue: [number, number, number] = [30, 64, 175], gray: [number, number, number] = [100, 116, 139], dark: [number, number, number] = [15, 23, 42];
  let y = 0;
  const RC = mode === 'recibo';
  const L = (es: string, en: string) => (RC ? `${es} / ${en}` : es);
  const mxn = (n: number) => money(n, r.currency);

  const header = async () => {
    doc.setFillColor(...blue); doc.rect(0, 0, W, 26, 'F');
    const logo = await getLogo();
    if (logo) { try { doc.setFillColor(255, 255, 255); doc.roundedRect(M - 1, 3, 20, 20, 2, 2, 'F'); doc.addImage(logo, 'PNG', M, 4, 18, 18); } catch { /* sin logo */ } }
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
    doc.text(mode === 'recibo' ? 'RECIBO DE SERVICIO / SERVICE RECEIPT' : 'REPORTE DE SERVICIO', M + (logo ? 24 : 0), 13);
    doc.setFontSize(8.5); doc.setFont('helvetica', 'normal'); doc.text('TecnoPatch · Telecomunicaciones, CCTV y redes', M + (logo ? 24 : 0), 19);
    if (RC) { doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text(dateLabel(r.date, true), W - M, 15, { align: 'right' }); }
    else { doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.text(r.folio, W - M, 12, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.text(dateLabel(r.date), W - M, 19, { align: 'right' }); }
    y = 34;
  };
  const ensure = async (h: number) => { if (y + h > H - 16) { doc.addPage(); await header(); } };
  const section = (t: string) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...blue); doc.text(t.toUpperCase(), M, y); doc.setDrawColor(...blue); doc.setLineWidth(0.3); doc.line(M, y + 1.5, W - M, y + 1.5); y += 7; };
  const field = (label: string, value: string, x: number, w: number) => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.setTextColor(...gray); doc.text(label.toUpperCase(), x, y);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(...dark);
    const lines = doc.splitTextToSize(value || '-', w); doc.text(lines, x, y + 4.5); return lines.length;
  };

  await header();
  section(L('Datos del servicio', 'Service details'));
  const half = CW / 2 - 3;
  let n = Math.max(field(L('Cliente', 'Client'), r.clientName, M, half), field(L('Servicio', 'Service'), r.service, M + half + 6, half));
  y += 5 + n * 4.6 + 3;
  n = Math.max(field(L('Dirección', 'Address'), r.address || '', M, half), field(L('Cantidad', 'Quantity'), `${r.quantity || 1}${r.unit ? ` ${r.unit}` : ''}`, M + half + 6, half));
  y += 5 + n * 4.6 + 3;
  if (r.technician || r.contactName) {
    n = Math.max(field(L('Técnico que realizó el servicio', 'Technician'), r.technician || r.provider || '', M, half), field(L('Atendió', 'Attended by'), [r.contactName, r.contactRole].filter(Boolean).join(' · '), M + half + 6, half));
    y += 5 + n * 4.6 + 3;
  }
  if (mode === 'interno') {
    doc.setFillColor(241, 245, 249); doc.roundedRect(M, y - 2, CW, 15, 2, 2, 'F');
    const q = CW / 4 - 2;
    const internal = isInternal(r);
    field(internal ? 'Tipo' : 'Proveedor', internal ? (r.kind || '') : r.provider, M + 3, q);
    field(internal ? 'Valor de referencia' : 'Cobro', mxn(r.cobro), M + 3 + (q + 2), q);
    field(internal ? 'Proveedor' : 'Pagado', internal ? r.provider : mxn(paidOf(r)), M + 3 + (q + 2) * 2, q);
    field(internal ? 'Estado' : 'Saldo', internal ? 'Sin cobro (interno)' : (balanceOf(r) <= 0.004 ? 'Liquidado' : mxn(balanceOf(r))), M + 3 + (q + 2) * 3, q);
    y += 17;
  }

  if (mode === 'recibo') {
    const pays = paymentsOf(r); const total = Number(r.cobro) || 0; const paid = paidOf(r); const bal = balanceOf(r);
    await ensure(40 + pays.length * 6); section('Pago / Payment');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...gray);
    doc.text('FECHA / DATE', M, y); doc.text('CONCEPTO / DESCRIPTION', M + 34, y); doc.text('MONTO / AMOUNT', W - M, y, { align: 'right' }); y += 5;
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(...dark);
    for (const p of pays) { await ensure(7); doc.text(dateLabel(p.date, true), M, y); doc.text(payNote(p.note), M + 34, y); doc.text(mxn(p.amount), W - M, y, { align: 'right' }); y += 5.5; }
    if (!pays.length) { doc.text('Sin pagos registrados / No payments recorded', M, y); y += 5.5; }
    y += 1; doc.setDrawColor(226, 232, 240); doc.line(M, y, W - M, y); y += 6;
    const row = (l: string, v: string, bold = false) => { doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(bold ? 11 : 9.5); doc.setTextColor(...dark); doc.text(l, W - M - 92, y); doc.text(v, W - M, y, { align: 'right' }); y += bold ? 7 : 5.5; };
    row('Total del servicio / Total', mxn(total)); row('Pagado / Paid', mxn(paid)); row(bal <= 0.004 ? 'PAGADO / PAID IN FULL' : 'Saldo pendiente / Balance due', bal <= 0.004 ? mxn(0) : mxn(bal), true);
    y += 3;
  }
  if (r.description?.trim()) {
    await ensure(24); section(L('Descripción del trabajo', 'Work performed'));
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(...dark);
    for (const line of doc.splitTextToSize(r.description.trim(), CW) as string[]) { await ensure(6); doc.text(line, M, y); y += 5; }
    y += 3;
  }
  if (mode === 'interno' && r.notes?.trim()) {
    await ensure(16); section('Notas internas');
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(...dark);
    for (const line of doc.splitTextToSize(r.notes.trim(), CW) as string[]) { await ensure(6); doc.text(line, M, y); y += 4.6; }
    y += 3;
  }

  if (photos.length && mode !== 'recibo') {
    await ensure(60); section(`Evidencia fotográfica (${photos.length})`);
    const cw = (CW - 6) / 2, ch = 62;
    for (let i = 0; i < photos.length; i += 2) {
      await ensure(ch + 6);
      for (let j = 0; j < 2 && i + j < photos.length; j++) {
        const p = photos[i + j]; const x = M + j * (cw + 6);
        try {
          const src = `data:${p.mime};base64,${p.dataBase64}`;
          const img = await loadImage(src);
          const k = Math.min(cw / img.width, ch / img.height); const w = img.width * k, h = img.height * k;
          doc.setDrawColor(226, 232, 240); doc.setLineWidth(0.2); doc.rect(x, y, cw, ch);
          doc.addImage(src, /png/i.test(p.mime) ? 'PNG' : 'JPEG', x + (cw - w) / 2, y + (ch - h) / 2, w, h);
        } catch { /* foto danada: se omite */ }
      }
      y += ch + 5;
    }
  }

  if (mode === 'recibo') {
    await ensure(30); y += 2;
    doc.setFont('helvetica', 'italic'); doc.setFontSize(8.5); doc.setTextColor(...gray);
    for (const t of ['Este documento es un comprobante de servicio y pago; no es una factura fiscal (CFDI).', 'This document is a receipt of service and payment; it is not a tax invoice.']) { doc.text(t, M, y); y += 4.5; }
    y += 4;
  }
  // Firmas
  await ensure(46); y += 4; section(L('Conformidad', 'Acknowledgment'));
  const colW = CW / 2 - 6, sy = y + 20;
  if (r.signature) { try { doc.addImage(r.signature, 'PNG', M + 4, y - 2, 50, 20); } catch { /* sin firma */ } }
  doc.setDrawColor(...gray); doc.setLineWidth(0.3);
  doc.line(M, sy, M + colW, sy); doc.line(M + colW + 12, sy, M + colW * 2 + 12, sy);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...dark);
  doc.text(r.contactName || L('Nombre de quien recibe', 'Name of recipient'), M + colW / 2, sy + 5, { align: 'center' });
  doc.text(r.technician || r.provider || L('Técnico', 'Technician'), M + colW + 12 + colW / 2, sy + 5, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...gray);
  doc.text(r.contactRole ? `${RC ? 'Recibe / Received by' : 'Recibe'} · ${r.contactRole}` : L('Recibe de conformidad', 'Received by'), M + colW / 2, sy + 9.5, { align: 'center' });
  doc.text(L('Técnico que realizó el servicio', 'Technician'), M + colW + 12 + colW / 2, sy + 9.5, { align: 'center' });

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i); doc.setFontSize(7.5); doc.setTextColor(...gray);
    doc.text(RC ? 'Recibo / Receipt · TecnoPatch' : `${r.folio} · ${mode === 'interno' ? 'Uso interno' : 'TecnoPatch'}`, M, H - 8); doc.text(`${RC ? 'Página / Page' : 'Página'} ${i} ${RC ? '/' : 'de'} ${pages}`, W - M, H - 8, { align: 'right' });
  }
  const safe = (r.clientName || 'cliente').replace(/[^\w\-]+/g, '_').slice(0, 30);
  doc.save(mode === 'recibo' ? `Recibo_${safe}_${r.date}.pdf` : `${r.folio}_${safe}${mode === 'interno' ? '_interno' : ''}.pdf`);
}
