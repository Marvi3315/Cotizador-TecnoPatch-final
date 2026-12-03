import type { ServiceReport, ServiceReportPayment, ServiceReportStatus } from '../types';

export const REPORT_KINDS = ['Servicio', 'Favor', 'Compensación'] as const;
const round2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Favor y Compensacion son movimientos internos: no se cobran ni cuentan en pendiente/pagado
export const isInternal = (r: Pick<ServiceReport, 'kind'>) => !!r.kind && r.kind !== 'Servicio';

// Los reportes viejos con estado "Pagado" y sin abonos cuentan como pagados completos
export const paymentsOf = (r: ServiceReport): ServiceReportPayment[] => {
  if (r.payments?.length) return r.payments;
  if (r.status === 'Pagado' && !isInternal(r)) return [{ id: 'legacy', date: r.paidDate || r.date, amount: Number(r.cobro) || 0 }];
  return [];
};
export const paidOf = (r: ServiceReport) => (isInternal(r) ? 0 : round2(paymentsOf(r).reduce((s, p) => s + (Number(p.amount) || 0), 0)));
export const balanceOf = (r: ServiceReport) => (isInternal(r) ? 0 : round2((Number(r.cobro) || 0) - paidOf(r)));
export const statusOf = (r: ServiceReport): ServiceReportStatus => {
  if (isInternal(r)) return 'Pagado';
  if (!paymentsOf(r).length) return 'Pendiente';
  return balanceOf(r) <= 0.004 ? 'Pagado' : 'Parcial';
};

// Deja el reporte consistente: abonos materializados, estado y fecha de pago calculados
export const normalizeReport = (r: ServiceReport): ServiceReport => {
  const internal = isInternal(r);
  const payments = internal ? [] : paymentsOf(r).map(p => ({ ...p, amount: round2(p.amount) }));
  const base = { ...r, kind: r.kind || 'Servicio', payments };
  const status = statusOf(base);
  const paidDate = status === 'Pagado' && !internal ? ([...payments].sort((a, b) => a.date.localeCompare(b.date)).pop()?.date || '') : '';
  return { ...base, status, paidDate };
};

export const addPayment = (r: ServiceReport, amount: number, date: string, note = ''): ServiceReport =>
  normalizeReport({ ...r, payments: [...paymentsOf(r), { id: `pg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, date, amount: round2(amount), note }] });
