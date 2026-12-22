import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Download, FileDown, Eraser, FileText, Pencil, Plus, Search, Trash, Wallet, X, CheckCircle2, Clock3, BarChart3, ImageIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  addReportPhoto, createServiceReport, deleteReportPhoto, deleteServiceReport, saveServiceReport,
  subscribeToReportPhotos, subscribeToServiceReports, fetchReportPhotos
} from '../sharedStore';
import { buildServiceReportPdf } from '../lib/reportPdf';
import { REPORT_KINDS, addPayment, balanceOf, isInternal, normalizeReport, paidOf, paymentsOf } from '../lib/reportMath';
import type { ClientRecord, ServiceReport, ServiceReportKind, ServiceReportPhoto, ServiceReportStatus } from '../types';

const DEFAULT_SERVICES = ['Levantamiento a Cliente', 'CCTV / Cámaras', 'Telefonía VoIP', 'Mantenimiento de Equipos', 'Cableado estructurado', 'Control de acceso', 'Redes / WiFi', 'Instalación', 'Soporte técnico', 'Otro'];
const DEFAULT_PROVIDER = 'Felipe';
const MAX_PHOTOS = 8;
const MAX_PHOTO_BYTES = 600 * 1024; // cada foto vive en un documento de Firestore (limite 1 MB en base64)

const round2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const mxn = (n: number) => (Number(n) || 0).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });
const usd = (n: number) => (Number(n) || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' }) + ' USD';
const isUsd = (r: { currency?: string }) => r.currency === 'USD';
const fmtR = (r: { currency?: string }, n: number) => (isUsd(r) ? usd(n) : mxn(n));
const todayIso = () => new Date().toLocaleDateString('en-CA');
const monthLabel = (ym: string) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('es-MX', { month: 'short', year: 'numeric' }); };
const dateLabel = (iso: string) => iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';

const blank = (): ServiceReport => ({
  id: '', folio: '', folioNum: 0, date: todayIso(), clientId: '', clientName: '', service: '', description: '', quantity: 1, unit: '', provider: DEFAULT_PROVIDER,
  cobro: 0, currency: 'MXN', status: 'Pendiente', kind: 'Servicio', payments: [], paidDate: '', notes: '', photoCount: 0, source: 'CRM', createdBy: '', createdAt: '', updatedAt: '', updatedBy: ''
});

// Reduce la foto (max 1600 px, JPG) hasta que quepa en un documento de Firestore
const compressPhoto = async (file: File): Promise<{ dataBase64: string; size: number; mime: string }> => {
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  let quality = 0.78;
  for (let i = 0; i < 6; i++) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob: Blob | null = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    if (blob && blob.size <= MAX_PHOTO_BYTES) {
      const dataBase64 = await new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result).split(',')[1] || ''); fr.onerror = reject; fr.readAsDataURL(blob); });
      return { dataBase64, size: blob.size, mime: 'image/jpeg' };
    }
    scale *= 0.8; quality = Math.max(0.5, quality - 0.06);
  }
  throw new Error('La foto sigue siendo muy pesada');
};

const openPhoto = (p: { mime: string; dataBase64: string }) => {
  const bytes = Uint8Array.from(atob(p.dataBase64), c => c.charCodeAt(0));
  window.open(URL.createObjectURL(new Blob([bytes], { type: p.mime })), '_blank');
};

// Firma con el dedo o el mouse; devuelve un PNG chico (se guarda dentro del reporte)
function SignaturePad({ value, onChange }: { value?: string; onChange: (v: string) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  useEffect(() => {
    const c = ref.current; if (!c) return;
    const ctx = c.getContext('2d')!; ctx.clearRect(0, 0, c.width, c.height);
    if (value) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, c.width, c.height); img.src = value; }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pos = (e: React.PointerEvent) => { const c = ref.current!, b = c.getBoundingClientRect(); return { x: (e.clientX - b.left) * c.width / b.width, y: (e.clientY - b.top) * c.height / b.height }; };
  const down = (e: React.PointerEvent) => { drawing.current = true; ref.current!.setPointerCapture(e.pointerId); const ctx = ref.current!.getContext('2d')!; const p = pos(e); ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.strokeStyle = '#0f172a'; ctx.beginPath(); ctx.moveTo(p.x, p.y); };
  const move = (e: React.PointerEvent) => { if (!drawing.current) return; const ctx = ref.current!.getContext('2d')!; const p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); };
  const up = () => { if (!drawing.current) return; drawing.current = false; onChange(ref.current!.toDataURL('image/png')); };
  const clear = () => { const c = ref.current!; c.getContext('2d')!.clearRect(0, 0, c.width, c.height); onChange(''); };
  return (
    <div>
      <canvas ref={ref} width={500} height={160} className="w-full h-32 rounded-lg border border-dashed border-slate-300 bg-white touch-none" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up} />
      <button type="button" className="mt-1 text-[11px] text-slate-500 flex items-center gap-1" onClick={clear}><Eraser size={12} /> Borrar firma</button>
    </div>
  );
}

type QueuedPhoto = { key: string; name: string; dataBase64: string; size: number; mime: string };
type Props = { clients: ClientRecord[]; userName: string };

const labelCls = 'mb-1 block text-[10px] font-black uppercase tracking-widest text-slate-500';
const selectCls = 'h-10 w-full rounded-md border border-slate-200 px-3 text-sm bg-white';
const card = 'rounded-xl border bg-white p-4 shadow-sm';

export function ServiceReportsModule({ clients, userName }: Props) {
  const [reports, setReports] = useState<ServiceReport[]>([]);
  const [view, setView] = useState<'historial' | 'resumen'>('historial');
  const [search, setSearch] = useState('');
  const [month, setMonth] = useState('Todos');
  const [provider, setProvider] = useState('Todos');
  const [status, setStatus] = useState<'Todos' | ServiceReportStatus>('Todos');
  const [kindFilter, setKindFilter] = useState<'Todos' | ServiceReportKind>('Todos');
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(todayIso());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<ServiceReport | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [queued, setQueued] = useState<QueuedPhoto[]>([]);
  const [photos, setPhotos] = useState<ServiceReportPhoto[]>([]);
  const [busyPhoto, setBusyPhoto] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => subscribeToServiceReports(setReports, e => toast.error(`No se pudieron cargar los reportes: ${e.message}`)), []);
  useEffect(() => {
    if (!form || isNew) { setPhotos([]); return; }
    return subscribeToReportPhotos(form.id, setPhotos, e => console.error('fotos:', e));
  }, [form?.id, isNew]);

  const services = useMemo(() => Array.from(new Set([...DEFAULT_SERVICES, ...reports.map(r => r.service).filter(Boolean)])), [reports]);
  const providers = useMemo(() => Array.from(new Set([DEFAULT_PROVIDER, 'TecnoPatch', ...reports.map(r => r.provider).filter(Boolean)])), [reports]);
  const months = useMemo(() => Array.from(new Set(reports.map(r => (r.date || '').slice(0, 7)).filter(Boolean))).sort().reverse(), [reports]);

  const visible = reports.filter(r => {
    if (month !== 'Todos' && !(r.date || '').startsWith(month)) return false;
    if (provider !== 'Todos' && r.provider !== provider) return false;
    if (status !== 'Todos' && (isInternal(r) || r.status !== status)) return false;
    if (kindFilter !== 'Todos' && (r.kind || 'Servicio') !== kindFilter) return false;
    const q = search.trim().toLowerCase();
    return !q || `${r.folio} ${r.clientName} ${r.service} ${r.description} ${r.provider}`.toLowerCase().includes(q);
  });
  const billable = (rows: ServiceReport[]) => rows.filter(r => !isInternal(r) && !isUsd(r));
  const visUsd = visible.filter(r => !isInternal(r) && isUsd(r));
  const visUsdTotal = visUsd.reduce((s, r) => s + (r.cobro || 0), 0);
  const visTotal = billable(visible).reduce((s, r) => s + (r.cobro || 0), 0);
  const visPending = billable(visible).reduce((s, r) => s + balanceOf(r), 0);
  const visInternal = visible.filter(r => isInternal(r)).length;

  const thisMonth = todayIso().slice(0, 7);
  const stats = useMemo(() => {
    const real = reports.filter(r => !isInternal(r) && !isUsd(r));
    const pend = real.filter(r => balanceOf(r) > 0.004);
    const mRep = real.filter(r => (r.date || '').startsWith(thisMonth));
    return {
      pending: pend.reduce((s, r) => s + balanceOf(r), 0), pendingCount: pend.length,
      paidMonth: real.reduce((s, r) => s + paymentsOf(r).filter(p => (p.date || '').startsWith(thisMonth)).reduce((x, p) => x + (Number(p.amount) || 0), 0), 0),
      monthCount: mRep.length, monthTotal: mRep.reduce((s, r) => s + (r.cobro || 0), 0)
    };
  }, [reports, thisMonth]);

  const byProvider = useMemo(() => {
    const map = new Map<string, { n: number; pend: number; paid: number }>();
    for (const r of reports.filter(x => !isInternal(x) && !isUsd(x))) {
      const k = r.provider || 'Sin proveedor';
      const e = map.get(k) || { n: 0, pend: 0, paid: 0 };
      e.n++; e.pend += balanceOf(r); e.paid += paidOf(r);
      map.set(k, e);
    }
    return [...map.entries()].sort((a, b) => b[1].pend - a[1].pend);
  }, [reports]);
  const byMonth = useMemo(() => {
    const map = new Map<string, { n: number; total: number; pend: number; paid: number }>();
    for (const r of reports.filter(x => !isInternal(x) && !isUsd(x))) {
      const k = (r.date || '').slice(0, 7); if (!k) continue;
      const e = map.get(k) || { n: 0, total: 0, pend: 0, paid: 0 };
      e.n++; e.total += r.cobro || 0; e.pend += balanceOf(r); e.paid += paidOf(r);
      map.set(k, e);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12);
  }, [reports]);

  const openNew = () => { setPayAmount(''); setPayDate(todayIso()); setForm({ ...blank() }); setIsNew(true); setQueued([]); };
  const openEdit = (r: ServiceReport) => { setForm(normalizeReport(r)); setIsNew(false); setQueued([]); };
  const patch = (p: Partial<ServiceReport>) => setForm(f => f ? { ...f, ...p } : f);
  const setClientText = (text: string) => {
    const c = clients.find(x => (x.company || x.name).toLowerCase() === text.trim().toLowerCase());
    patch({ clientName: text, clientId: c ? c.id : '' });
  };

  const addFiles = async (files: FileList | null) => {
    if (!files || !form) return;
    const total = (isNew ? queued.length : photos.length);
    if (total + files.length > MAX_PHOTOS) { toast.error(`Maximo ${MAX_PHOTOS} fotos por reporte.`); return; }
    setBusyPhoto(true);
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) { toast.error(`${file.name}: solo se aceptan imagenes.`); continue; }
        const c = await compressPhoto(file);
        if (isNew) setQueued(q => [...q, { key: `${Date.now()}-${Math.random()}`, name: file.name, ...c }]);
        else await addReportPhoto(form.id, { mime: c.mime, size: c.size, dataBase64: c.dataBase64, by: userName });
      }
    } catch (e: any) { toast.error(`No se pudo agregar la foto: ${e?.message || e}`); }
    finally { setBusyPhoto(false); if (fileRef.current) fileRef.current.value = ''; }
  };

  const save = async () => {
    if (!form) return;
    if (!form.clientName.trim()) { toast.error('Escribe el cliente.'); return; }
    if (!form.service.trim()) { toast.error('Escribe o elige el servicio.'); return; }
    if (!form.provider.trim()) { toast.error('Escribe el proveedor.'); return; }
    const now = new Date().toISOString();
    const base = {
      ...form, clientName: form.clientName.trim(), service: form.service.trim(), provider: form.provider.trim(), description: form.description.trim(), notes: form.notes.trim(),
      quantity: Number(form.quantity) || 0, cobro: round2(form.cobro), updatedAt: now, updatedBy: userName
    };
    const norm = normalizeReport(base);
    Object.assign(base, { status: norm.status, paidDate: norm.paidDate, payments: norm.payments, kind: norm.kind });
    try {
      setSaving(true);
      if (isNew) {
        const { id, folio, folioNum, ...rest } = base;
        const created = await createServiceReport({ ...rest, photoCount: 0, source: 'CRM', createdBy: userName, createdAt: now });
        for (const q of queued) await addReportPhoto(created.id, { mime: q.mime, size: q.size, dataBase64: q.dataBase64, by: userName });
        toast.success(`Reporte ${created.folio} guardado`);
      } else {
        await saveServiceReport(base);
        toast.success('Reporte actualizado');
      }
      setForm(null);
    } catch (e: any) { toast.error(`No se pudo guardar: ${e?.message || e}`); }
    finally { setSaving(false); }
  };

  const pdf = async (r: ServiceReport, mode: 'cliente' | 'interno' | 'recibo') => {
    try {
      const ph = !form || isNew || form.id !== r.id ? await fetchReportPhotos(r.id) : photos;
      await buildServiceReportPdf(r, ph, mode);
    } catch (e: any) { toast.error(`No se pudo generar el PDF: ${e?.message || e}`); }
  };

  const setPaid = async (rows: ServiceReport[], paid: boolean) => {
    try {
      const now = new Date().toISOString();
      const targets = rows.filter(r => !isInternal(r));
      if (!targets.length) { toast.info('Los favores y compensaciones no llevan pago.'); return; }
      await Promise.all(targets.map(r => {
        const next = paid ? (balanceOf(r) > 0.004 ? addPayment(r, balanceOf(r), todayIso(), 'Liquidacion') : r) : normalizeReport({ ...r, payments: [], status: 'Pendiente', paidDate: '' });
        return saveServiceReport({ ...next, updatedAt: now, updatedBy: userName });
      }));
      toast.success(paid ? `${targets.length} liquidado(s)` : `${targets.length} marcado(s) como pendiente`);
      setSelected(new Set());
    } catch (e: any) { toast.error(`No se pudo actualizar: ${e?.message || e}`); }
  };

  const remove = async (r: ServiceReport) => {
    if (!window.confirm(`Eliminar el reporte ${r.folio} de ${r.clientName}? Se borran tambien sus fotos.`)) return;
    try { await deleteServiceReport(r.id); toast.success('Reporte eliminado'); } catch (e: any) { toast.error(`No se pudo eliminar: ${e?.message || e}`); }
  };

  const exportCsv = (rows: ServiceReport[]) => {
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['Folio', 'Fecha', 'Cliente', 'Servicio', 'Descripcion', 'Cantidad', 'Unidad', 'Proveedor', 'Tipo', 'Moneda', 'Cobro', 'Pagado', 'Saldo', 'Estado', 'Fecha de pago', 'Fotos', 'Origen', 'Capturo'];
    const lines = rows.map(r => [r.folio, r.date, r.clientName, r.service, r.description, r.quantity, r.unit, r.provider, r.kind || 'Servicio', r.currency === 'USD' ? 'USD' : 'MXN', r.cobro, paidOf(r), balanceOf(r), r.status, r.paidDate, r.photoCount || 0, r.source, r.createdBy].map(esc).join(','));
    const blob = new Blob(['﻿' + [head.map(esc).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = `reportes-servicio-${todayIso()}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const selRows = reports.filter(r => selected.has(r.id));
  const selTotal = selRows.reduce((s, r) => s + balanceOf(r), 0);
  const allVisibleSelected = visible.length > 0 && visible.every(r => selected.has(r.id));

  return (
    <div className="space-y-5">
      <div className="flex gap-2">
        <Button variant={view === 'historial' ? 'default' : 'outline'} onClick={() => setView('historial')}><FileText size={14} className="mr-2" />Historial</Button>
        <Button variant={view === 'resumen' ? 'default' : 'outline'} onClick={() => setView('resumen')}><BarChart3 size={14} className="mr-2" />Resumen</Button>
      </div>

      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
        <div className={card}><p className={`${labelCls} flex items-center gap-1`}><Clock3 size={11} /> Pendiente de pago</p><p className="text-xl font-black text-amber-600">{mxn(stats.pending)}</p><p className="text-xs text-slate-500">{stats.pendingCount} reportes</p></div>
        <div className={card}><p className={`${labelCls} flex items-center gap-1`}><CheckCircle2 size={11} /> Pagado este mes</p><p className="text-xl font-black text-emerald-600">{mxn(stats.paidMonth)}</p></div>
        <div className={card}><p className={labelCls}>Reportes del mes</p><p className="text-xl font-black text-slate-900">{stats.monthCount}</p></div>
        <div className={card}><p className={labelCls}>Cobro del mes</p><p className="text-xl font-black text-slate-900">{mxn(stats.monthTotal)}</p></div>
      </div>

      {view === 'resumen' ? (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
          <div className="rounded-xl border bg-white shadow-sm overflow-hidden">
            <h3 className="p-4 pb-2 text-sm font-black text-slate-800">Por proveedor</h3>
            <table className="w-full text-sm"><thead className="bg-slate-50 text-[10px] uppercase tracking-widest text-slate-500"><tr><th className="p-3 text-left">Proveedor</th><th className="p-3 text-right">Reportes</th><th className="p-3 text-right">Pendiente</th><th className="p-3 text-right">Pagado</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{byProvider.map(([k, v]) => <tr key={k}><td className="p-3 font-bold">{k}</td><td className="p-3 text-right">{v.n}</td><td className="p-3 text-right font-bold text-amber-600">{mxn(v.pend)}</td><td className="p-3 text-right text-emerald-600">{mxn(v.paid)}</td></tr>)}
                {!byProvider.length && <tr><td colSpan={4} className="p-6 text-center text-slate-400 font-bold">Sin reportes todavia.</td></tr>}</tbody></table>
          </div>
          <div className="rounded-xl border bg-white shadow-sm overflow-hidden">
            <h3 className="p-4 pb-2 text-sm font-black text-slate-800">Por mes</h3>
            <table className="w-full text-sm"><thead className="bg-slate-50 text-[10px] uppercase tracking-widest text-slate-500"><tr><th className="p-3 text-left">Mes</th><th className="p-3 text-right">Reportes</th><th className="p-3 text-right">Total</th><th className="p-3 text-right">Pendiente</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{byMonth.map(([k, v]) => <tr key={k}><td className="p-3 font-bold capitalize">{monthLabel(k)}</td><td className="p-3 text-right">{v.n}</td><td className="p-3 text-right">{mxn(v.total)}</td><td className="p-3 text-right text-amber-600">{mxn(v.pend)}</td></tr>)}
                {!byMonth.length && <tr><td colSpan={4} className="p-6 text-center text-slate-400 font-bold">Sin reportes todavia.</td></tr>}</tbody></table>
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="p-3 border-b border-slate-100 flex flex-col gap-2">
            <div className="flex flex-col lg:flex-row gap-2">
              <div className="relative flex-1"><Search size={14} className="absolute left-3 top-3 text-slate-400" /><Input className="pl-9" placeholder="Buscar cliente, servicio, folio..." value={search} onChange={e => setSearch(e.target.value)} /></div>
              <select className={selectCls + ' lg:max-w-[170px]'} value={month} onChange={e => setMonth(e.target.value)}><option value="Todos">Todos los meses</option>{months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}</select>
              <select className={selectCls + ' lg:max-w-[170px]'} value={provider} onChange={e => setProvider(e.target.value)}><option value="Todos">Todos los proveedores</option>{providers.map(p => <option key={p} value={p}>{p}</option>)}</select>
              <select className={selectCls + ' lg:max-w-[150px]'} value={status} onChange={e => setStatus(e.target.value as any)}><option value="Todos">Todos los estados</option><option value="Pendiente">Pendiente</option><option value="Parcial">Con abonos</option><option value="Pagado">Pagado</option></select>
              <select className={selectCls + ' lg:max-w-[150px]'} value={kindFilter} onChange={e => setKindFilter(e.target.value as any)}><option value="Todos">Todos los tipos</option>{REPORT_KINDS.map(k => <option key={k} value={k}>{k}</option>)}</select>
            </div>
            <div className="flex flex-wrap gap-2 justify-between items-center">
              <p className="text-xs text-slate-500">{visible.length} reportes · total {mxn(visTotal)} · por pagar <b className="text-amber-600">{mxn(visPending)}</b>{visUsd.length > 0 && <> · {visUsd.length} en USD ({usd(visUsdTotal)})</>}{visInternal > 0 && <> · {visInternal} interno(s)</>}</p>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => exportCsv(visible)} disabled={!visible.length}><Download size={14} className="mr-2" />Excel (CSV)</Button>
                <Button onClick={openNew}><Plus size={14} className="mr-2" />Nuevo reporte</Button>
              </div>
            </div>
            {selected.size > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-blue-50 border border-blue-100 p-2 text-sm">
                <b>{selected.size} seleccionado(s) · saldo {mxn(selTotal)}</b>
                <Button size="sm" onClick={() => setPaid(selRows, true)}><Wallet size={13} className="mr-1" />Liquidar saldo</Button>
                <Button size="sm" variant="outline" onClick={() => setPaid(selRows, false)}>Borrar abonos</Button>
                <Button size="sm" variant="outline" onClick={() => exportCsv(selRows)}>CSV de la seleccion</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Quitar seleccion</Button>
              </div>
            )}
          </div>

          {visible.length === 0 ? (
            <div className="p-10 text-center text-slate-400 font-bold">{reports.length ? 'No hay reportes con esos filtros.' : 'Aun no hay reportes. Crea el primero aqui o dictaselo a Nova por WhatsApp.'}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-[10px] uppercase tracking-widest text-slate-500">
                  <tr><th className="p-3 w-8"><input type="checkbox" checked={allVisibleSelected} onChange={e => setSelected(e.target.checked ? new Set(visible.map(r => r.id)) : new Set())} /></th>
                    <th className="p-3 text-left">Folio</th><th className="p-3 text-left">Fecha</th><th className="p-3 text-left">Cliente</th><th className="p-3 text-left">Servicio</th><th className="p-3 text-left">Proveedor</th><th className="p-3 text-right">Cobro</th><th className="p-3 text-left">Estado</th><th className="p-3" /></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visible.map(r => (
                    <tr key={r.id} className="hover:bg-slate-50">
                      <td className="p-3"><input type="checkbox" checked={selected.has(r.id)} onChange={e => { const n = new Set(selected); e.target.checked ? n.add(r.id) : n.delete(r.id); setSelected(n); }} /></td>
                      <td className="p-3 font-black text-blue-600 whitespace-nowrap">{r.folio}{r.source === 'WhatsApp' && <span className="ml-1 text-[10px] text-emerald-600" title="Capturado por WhatsApp">WA</span>}</td>
                      <td className="p-3 whitespace-nowrap">{dateLabel(r.date)}</td>
                      <td className="p-3 text-slate-800 font-medium">{r.clientName}</td>
                      <td className="p-3 text-slate-600"><div>{r.service}</div>{(r.quantity > 1 || r.unit) && <div className="text-[11px] text-slate-400">{r.quantity} {r.unit}</div>}{(r.photoCount || 0) > 0 && <div className="text-[11px] text-slate-400 flex items-center gap-1"><Camera size={10} />{r.photoCount}</div>}</td>
                      <td className="p-3 font-bold">{r.provider}</td>
                      <td className={`p-3 text-right font-black whitespace-nowrap ${r.cobro < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{fmtR(r, r.cobro)}{r.status === 'Parcial' && <div className="text-[11px] font-bold text-amber-600">saldo {fmtR(r, balanceOf(r))}</div>}</td>
                      <td className="p-3">{isInternal(r)
                        ? <Badge className="text-[10px] bg-violet-50 text-violet-700 border-violet-100">{r.kind}</Badge>
                        : <Badge className={`text-[10px] ${r.status === 'Pagado' ? 'bg-emerald-50 text-emerald-700 border-emerald-100' : r.status === 'Parcial' ? 'bg-sky-50 text-sky-700 border-sky-100' : 'bg-amber-50 text-amber-700 border-amber-100'}`}>{r.status === 'Parcial' ? 'Con abonos' : r.status}</Badge>}</td>
                      <td className="p-3"><div className="flex gap-1 justify-end">
                        <Button variant="ghost" size="icon" title={r.status === 'Pagado' ? 'Borrar abonos (pendiente)' : 'Liquidar saldo'} onClick={() => setPaid([r], r.status !== 'Pagado')}><Wallet size={15} /></Button>
                        <Button variant="ghost" size="icon" title="PDF para el cliente" onClick={() => pdf(r, 'cliente')}><FileDown size={15} /></Button>
                        <Button variant="ghost" size="icon" title="Editar" onClick={() => openEdit(r)}><Pencil size={15} /></Button>
                        <Button variant="ghost" size="icon" title="Eliminar" className="text-slate-400 hover:text-red-600" onClick={() => remove(r)}><Trash size={15} /></Button>
                      </div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <Dialog open={!!form} onOpenChange={o => { if (!o) setForm(null); }}>
        <DialogContent className="w-[calc(100vw-1.5rem)] sm:max-w-2xl max-h-[92vh] overflow-y-auto rounded-2xl">
          <DialogHeader className="pr-10"><DialogTitle className="text-xl font-black">{isNew ? 'Nuevo reporte de servicio' : `Reporte ${form?.folio}`}</DialogTitle><DialogDescription>Trabajo realizado, con cantidad, cobro y fotos de evidencia.</DialogDescription></DialogHeader>
          {form && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div><label className={labelCls}>Fecha del servicio</label><Input type="date" value={form.date} onChange={e => patch({ date: e.target.value })} /></div>
              <div><label className={labelCls}>Proveedor / quien lo hizo</label><Input list="rep-providers" value={form.provider} onChange={e => patch({ provider: e.target.value })} /><datalist id="rep-providers">{providers.map(p => <option key={p} value={p} />)}</datalist></div>
              <div className="sm:col-span-2"><label className={labelCls}>Cliente</label><Input list="rep-clients" value={form.clientName} placeholder="Escribe o elige un cliente del CRM" onChange={e => setClientText(e.target.value)} /><datalist id="rep-clients">{clients.map(c => <option key={c.id} value={c.company || c.name} />)}</datalist>
                {form.clientName && !form.clientId && <p className="mt-1 text-[11px] text-slate-400">No coincide con un cliente del CRM; se guarda solo con el nombre.</p>}</div>
              <div className="sm:col-span-2"><label className={labelCls}>Direccion del servicio</label><Input value={form.address || ''} onChange={e => patch({ address: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelCls}>Servicio</label><Input list="rep-services" value={form.service} onChange={e => patch({ service: e.target.value })} /><datalist id="rep-services">{services.map(s => <option key={s} value={s} />)}</datalist></div>
              <div><label className={labelCls}>Cantidad</label><Input type="number" min={0} step="any" value={form.quantity || ''} onChange={e => patch({ quantity: Number(e.target.value) || 0 })} /></div>
              <div><label className={labelCls}>Unidad (camaras, equipos, horas...)</label><Input value={form.unit} onChange={e => patch({ unit: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelCls}>Descripcion del trabajo</label><textarea className="w-full min-h-[80px] rounded-lg border border-slate-200 p-3 text-sm outline-none focus:ring-1 focus:ring-blue-600" value={form.description} onChange={e => patch({ description: e.target.value })} /></div>
              <div><label className={labelCls}>Tipo de movimiento</label><select className={selectCls} value={form.kind || 'Servicio'} onChange={e => patch({ kind: e.target.value as ServiceReportKind })}>{REPORT_KINDS.map(k => <option key={k} value={k}>{k === 'Servicio' ? 'Servicio (se cobra / se paga)' : `${k} (interno, no se cobra)`}</option>)}</select></div>
              <div><label className={labelCls}>{isInternal(form) ? 'Valor de referencia' : 'Cobro (puede ser negativo)'} · {isUsd(form) ? 'USD' : 'MXN'}</label><Input type="number" step="0.01" value={form.cobro || ''} onChange={e => patch({ cobro: Number(e.target.value) || 0 })} /></div>
              <div><label className={labelCls}>Moneda del pago</label><select className={selectCls} value={form.currency === 'USD' ? 'USD' : 'MXN'} onChange={e => patch({ currency: e.target.value as 'MXN' | 'USD' })}><option value="MXN">Pesos (MXN)</option><option value="USD">Dolares (USD)</option></select></div>
              {!isInternal(form) && (
                <div className="sm:col-span-2 rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className={labelCls + ' mb-0'}>Pagos al proveedor (anticipos y abonos)</label>
                    <div className="flex items-center gap-2 text-xs">
                      <Badge className={`text-[10px] ${normalizeReport(form).status === 'Pagado' ? 'bg-emerald-50 text-emerald-700 border-emerald-100' : normalizeReport(form).status === 'Parcial' ? 'bg-sky-50 text-sky-700 border-sky-100' : 'bg-amber-50 text-amber-700 border-amber-100'}`}>{normalizeReport(form).status === 'Parcial' ? 'Con abonos' : normalizeReport(form).status}</Badge>
                      <span>Pagado <b className="text-emerald-600">{fmtR(form, paidOf(form))}</b></span><span>Saldo <b className="text-amber-600">{fmtR(form, balanceOf(form))}</b></span>
                    </div>
                  </div>
                  {paymentsOf(form).map(p => (
                    <div key={p.id} className="flex items-center justify-between rounded-md bg-white border border-slate-100 px-3 py-1.5 text-sm">
                      <span>{dateLabel(p.date)}{p.note ? <span className="text-slate-400"> · {p.note}</span> : null}</span>
                      <span className="flex items-center gap-2"><b>{fmtR(form, p.amount)}</b><button type="button" className="text-slate-400 hover:text-red-600" title="Quitar pago" onClick={() => patch({ payments: paymentsOf(form).filter(x => x.id !== p.id), status: 'Pendiente' })}><X size={14} /></button></span>
                    </div>
                  ))}
                  <div className="flex flex-wrap gap-2">
                    <Input className="w-32" type="number" step="0.01" placeholder="Monto" value={payAmount} onChange={e => setPayAmount(e.target.value)} />
                    <Input className="w-40" type="date" value={payDate} onChange={e => setPayDate(e.target.value)} />
                    <Button type="button" variant="outline" size="sm" className="h-10" onClick={() => { const n = Number(payAmount); if (!n) { toast.error('Escribe el monto del pago.'); return; } setForm(f => f ? addPayment(f, n, payDate || todayIso()) : f); setPayAmount(''); }}><Plus size={13} className="mr-1" />Agregar pago</Button>
                    {balanceOf(form) > 0.004 && <Button type="button" variant="ghost" size="sm" className="h-10" onClick={() => setForm(f => f ? addPayment(f, balanceOf(f), payDate || todayIso(), 'Liquidacion') : f)}>Liquidar saldo</Button>}
                  </div>
                </div>
              )}
              <div><label className={labelCls}>Tecnico que lo realizo</label><Input value={form.technician || ''} placeholder={form.provider} onChange={e => patch({ technician: e.target.value })} /></div>
              <div><label className={labelCls}>Quien recibe / atiende</label><Input value={form.contactName || ''} onChange={e => patch({ contactName: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelCls}>Cargo de quien recibe</label><Input value={form.contactRole || ''} onChange={e => patch({ contactRole: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelCls}>Firma del cliente (opcional)</label><SignaturePad value={form.signature} onChange={v => patch({ signature: v })} /></div>
              <div className="sm:col-span-2"><label className={labelCls}>Notas internas</label><Input value={form.notes} onChange={e => patch({ notes: e.target.value })} /></div>

              <div className="sm:col-span-2 border-t border-slate-100 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <label className={labelCls + ' mb-0'}>Fotos ({isNew ? queued.length : photos.length}/{MAX_PHOTOS})</label>
                  <input ref={fileRef} type="file" accept="image/*" multiple className="hidden" onChange={e => addFiles(e.target.files)} />
                  <Button variant="outline" size="sm" disabled={busyPhoto} onClick={() => fileRef.current?.click()}><Camera size={14} className="mr-2" />{busyPhoto ? 'Procesando...' : 'Agregar fotos'}</Button>
                </div>
                {(isNew ? queued.length : photos.length) === 0 ? (
                  <p className="mt-2 text-xs text-slate-400 flex items-center gap-1"><ImageIcon size={12} /> Sin fotos. Tambien se pueden mandar por WhatsApp a Nova justo despues de dictar el reporte.</p>
                ) : (
                  <div className="mt-2 grid grid-cols-3 sm:grid-cols-4 gap-2">
                    {(isNew ? queued.map(q => ({ id: q.key, mime: q.mime, dataBase64: q.dataBase64, size: q.size })) : photos).map((p: any) => (
                      <div key={p.id} className="relative group rounded-lg overflow-hidden border border-slate-200 aspect-square bg-slate-100">
                        <img src={`data:${p.mime};base64,${p.dataBase64}`} alt="Evidencia" className="w-full h-full object-cover cursor-zoom-in" onClick={() => openPhoto(p)} />
                        <button className="absolute top-1 right-1 rounded-full bg-black/60 text-white p-1" title="Quitar foto" onClick={() => isNew ? setQueued(q => q.filter(x => x.key !== p.id)) : deleteReportPhoto(p).catch((e: any) => toast.error(`No se pudo borrar: ${e?.message || e}`))}><X size={12} /></button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="sm:col-span-2 flex flex-wrap justify-end gap-2">
                {!isNew && <><Button variant="outline" onClick={() => pdf(form, 'cliente')}><FileDown size={14} className="mr-2" />PDF cliente</Button><Button variant="outline" onClick={() => pdf(form, 'interno')}><FileDown size={14} className="mr-2" />PDF interno</Button><Button variant="outline" onClick={() => pdf(form, 'recibo')}><FileDown size={14} className="mr-2" />Recibo</Button></>}
                <Button variant="ghost" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save} disabled={saving || busyPhoto}>{saving ? 'Guardando...' : 'Guardar reporte'}</Button></div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
