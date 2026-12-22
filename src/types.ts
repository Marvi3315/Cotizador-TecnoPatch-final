export interface Product {
  producto_id: string;
  modelo: string;
  total_existencia: number;
  titulo: string;
  marca: string;
  img_portada: string;
  garantia: string;
  sat_key: string;
  sat_description: string;
  pvol: string;
  peso: string;
  alto: string;
  largo: string;
  ancho: string;
  link: string;
  precios: {
    precio_1: string;
    precio_especial: string;
    precio_descuento: string;
    precio_lista: string;
  };
  isManual?: boolean;
  manualCategory?: string;
  unit?: string;
}

export interface QuoteItem {
  product: Product;
  quantity: number;
  unitPriceMxn: number;
}

export interface QuoteHistoryItem {
  id: string;
  quoteNumber?: string;
  date: string;
  items: QuoteItem[];
  subtotal: number;
  tax: number;
  total: number;
  includeTax: boolean;
  currency: 'MXN' | 'USD';
  exchangeRate: number;
  clientName?: string;
  clientCompany?: string;
  clientPhone?: string;
  clientEmail?: string;
  clientRfc?: string;
  clientContactRole?: string;
  projectType?: string;
  projectScope?: string;
  quoteNotes?: string;
  marginPercent?: number;
  showModelsInPdf?: boolean;
  quoteStatus?: 'Borrador' | 'Enviada' | 'Seguimiento' | 'Aceptada' | 'Rechazada';
  salesRep?: string;
  validityDays?: number;
  advancePercent?: number;
  paymentTerms?: string;
  nextFollowUpDate?: string;
  followUpNote?: string;
  lostReason?: string;
  savedAt?: number;
}

export interface ClientRecord {
  id: string;
  name: string;
  company: string;
  phone: string;
  email: string;
  rfc?: string;
  contactRole?: string;
  address: string;
  source: string;
  status: 'Prospecto' | 'Cotizado' | 'Seguimiento' | 'Cliente' | 'Pausado';
  owner: string;
  notes: string;
  createdAt: string;
}

export interface MeetingRecord {
  id: string;
  clientId: string;
  clientName: string;
  title: string;
  date: string;
  time: string;
  type: 'Visita tecnica' | 'Seguimiento' | 'Cierre' | 'Instalacion' | 'Otro';
  owner: string;
  location: string;
  status: 'Programada' | 'Realizada' | 'Reagendada' | 'Cancelada';
  notes: string;
}

export interface UserProfile {
  id: string;
  uid: string;
  email: string;
  name: string;
  role: 'admin' | 'ventas' | 'lectura';
  active: boolean;
  createdAt: string;
  createdBy?: string;
  lastLoginAt?: string;
}

export type ClientInventoryType =
  | 'dispositivo'
  | 'red'
  | 'correo'
  | 'hosting'
  | 'dominio'
  | 'camara'
  | 'dvr-nvr'
  | 'router'
  | 'access-point'
  | 'impresora'
  | 'computadora'
  | 'software'
  | 'plataforma'
  | 'otro';

export type ClientInventoryStatus = 'activo' | 'reemplazado' | 'mantenimiento' | 'baja' | 'pendiente';

export interface ClientInventoryRecord {
  id: string;
  clientId: string;
  clientName: string;
  type: ClientInventoryType;
  name: string;
  brand: string;
  model: string;
  serialNumber: string;
  macAddress: string;
  ipAddress: string;
  accessUrl: string;
  username: string;
  password: string;
  location: string;
  responsible: string;
  status: ClientInventoryStatus;
  registeredAt: string;
  updatedAt: string;
  internalNotes: string;
  clientNotes: string;
  createdBy?: string;
  updatedBy?: string;
}

export interface ClientInventoryLog {
  id: string;
  clientId: string;
  clientName: string;
  recordId: string;
  recordName: string;
  action: string;
  userId: string;
  userName: string;
  userEmail: string;
  createdAt: string;
}

// ---- Datos fiscales, documentos y facturas por cliente ----
export interface ClientFiscal {
  id: string; // = id del cliente
  rfc: string;
  razonSocial: string;
  regimenFiscal: string;
  codigoPostal: string;
  usoCfdi: string;
  formaPago: string;
  metodoPago: string;
  emailsFactura: string;
  apNombre: string;
  apEmail: string;
  apTelefono: string;
  diasCredito: number;
  limiteCredito: number;
  requiereOrdenCompra: boolean;
  portalProveedores: string;
  notasFacturacion: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ClientDocumentMeta {
  id: string;
  clientId: string;
  kind: string;
  name: string;
  mime: string;
  size: number;
  uploadedAt: string;
  uploadedBy: string;
}

export type InvoiceStatus = 'Emitida' | 'Enviada' | 'Parcial' | 'Pagada' | 'Cancelada';

export interface InvoiceRecord {
  id: string;
  folio: string;
  uuid: string;
  clientId: string;
  clientName: string;
  quoteNumber: string;
  orderNumber: string;
  issueDate: string;
  dueDate: string;
  subtotal: number;
  total: number;
  paidAmount: number;
  paidDate: string;
  status: InvoiceStatus;
  paymentComplement: boolean;
  notes: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

// ---- Reportes de servicio (trabajos realizados por proveedores como Felipe) ----
export type ServiceReportStatus = 'Pendiente' | 'Parcial' | 'Pagado';
export type ServiceReportKind = 'Servicio' | 'Favor' | 'Compensación';
export interface ServiceReportPayment { id: string; date: string; amount: number; note?: string }

export interface ServiceReport {
  id: string; // = folio (REP-0001)
  folio: string;
  folioNum: number;
  date: string; // YYYY-MM-DD
  clientId: string;
  clientName: string;
  service: string;
  description: string;
  quantity: number;
  unit: string;
  provider: string;
  cobro: number; // puede ser negativo (descuentos / ajustes)
  status: ServiceReportStatus; // se calcula a partir de los abonos
  currency?: 'MXN' | 'USD'; // moneda del cobro y los pagos (sin tipo de cambio)
  kind?: ServiceReportKind; // Servicio (se cobra / se paga) o movimiento interno (Favor, Compensacion)
  payments?: ServiceReportPayment[]; // abonos pagados al proveedor
  paidDate: string;
  notes: string;
  photoCount: number;
  address?: string;
  contactName?: string; // quien recibe / atiende
  contactRole?: string;
  technician?: string;
  signature?: string; // PNG dataURL de la firma del cliente
  source: 'CRM' | 'WhatsApp';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ServiceReportPhoto {
  id: string;
  reportId: string | null;
  mime: string;
  size: number;
  dataBase64: string;
  at: number;
  by: string;
}
