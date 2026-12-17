import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';
import { fromPaise } from '../utils/money.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FONTS_DIR = path.resolve(__dirname, '../assets/fonts');

const FONT_PATHS = {
  en: path.join(FONTS_DIR, 'NotoSans-Regular.ttf'),
  enBold: path.join(FONTS_DIR, 'NotoSans-Bold.ttf'),
  te: path.join(FONTS_DIR, 'NotoSansTelugu-Regular.ttf'),
  teBold: path.join(FONTS_DIR, 'NotoSansTelugu-Bold.ttf'),
};

function registerFonts(doc: PDFKit.PDFDocument) {
  for (const [key, fontPath] of Object.entries(FONT_PATHS)) {
    if (!fs.existsSync(fontPath)) {
      throw new Error(`Missing required statement PDF font asset (${key}): ${fontPath}`);
    }
  }
  doc.registerFont('NotoEN', FONT_PATHS.en);
  doc.registerFont('NotoENBold', FONT_PATHS.enBold);
  doc.registerFont('NotoTE', FONT_PATHS.te);
  doc.registerFont('NotoTEBold', FONT_PATHS.teBold);
}

const TELUGU_CHAR_RE = /[\u0C00-\u0C7F]/;

function splitScriptRuns(text: string): Array<{ text: string; script: 'en' | 'te' }> {
  const runs: Array<{ text: string; script: 'en' | 'te' }> = [];
  let curScript: 'en' | 'te' | null = null;
  let buf = '';
  for (const ch of text) {
    const isTe = TELUGU_CHAR_RE.test(ch);
    const s: 'en' | 'te' = isTe ? 'te' : 'en';
    if (curScript === null) {
      curScript = s;
      buf = ch;
    } else if (curScript === s || (!isTe && /[\s\d.,:/()\-+]/.test(ch) && curScript === 'en')) {
      buf += ch;
    } else {
      runs.push({ text: buf, script: curScript });
      curScript = s;
      buf = ch;
    }
  }
  if (buf && curScript) {
    runs.push({ text: buf, script: curScript });
  }
  return runs;
}

function pickFont(script: 'en' | 'te', bold: boolean): string {
  if (script === 'te') return bold ? 'NotoTEBold' : 'NotoTE';
  return bold ? 'NotoENBold' : 'NotoEN';
}

function drawText(
  doc: PDFKit.PDFDocument,
  rawText: string,
  x: number,
  y: number,
  opts: {
    width?: number;
    align?: 'left' | 'right' | 'center';
    bold?: boolean;
    fontSize?: number;
    color?: string;
    lineGap?: number;
  } = {}
): number {
  const { width, align = 'left', bold = false, fontSize = 8.5, color = '#0f172a', lineGap = 1.5 } = opts;
  const text = String(rawText ?? '');
  if (!text) return 0;

  doc.fontSize(fontSize).fillColor(color);
  const runs = splitScriptRuns(text);
  if (runs.length === 0) return 0;

  if (runs.length === 1) {
    doc.font(pickFont(runs[0].script, bold));
    const h = doc.heightOfString(runs[0].text, { width, align, lineGap });
    doc.text(runs[0].text, x, y, { width, align, lineGap });
    return h;
  }

  // Fallback to primary run measurement on mixed right/center text
  if ((align === 'right' || align === 'center') && width) {
    const widths = runs.map((r) => {
      doc.font(pickFont(r.script, bold));
      return doc.widthOfString(r.text);
    });
    const totalW = widths.reduce((s, w) => s + w, 0);
    if (totalW <= width) {
      let curX = align === 'right' ? x + width - totalW : x + (width - totalW) / 2;
      runs.forEach((run, i) => {
        doc.font(pickFont(run.script, bold));
        doc.text(run.text, curX, y, { lineBreak: false });
        curX += widths[i];
      });
      return Math.ceil(fontSize * 1.35) + lineGap;
    }
  }

  const startY = y;
  runs.forEach((run, i) => {
    doc.font(pickFont(run.script, bold));
    const isLast = i === runs.length - 1;
    if (i === 0) {
      doc.text(run.text, x, y, { width, align, lineGap, continued: !isLast });
    } else {
      doc.text(run.text, { width, align, lineGap, continued: !isLast });
    }
  });
  return Math.max(Math.ceil(fontSize * 1.35), doc.y - startY);
}

function fmtInrPaise(paise: number): string {
  const n = Number(paise || 0);
  const absFormatted = fromPaise(Math.abs(n)).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `-₹${absFormatted}` : `₹${absFormatted}`;
}

function fmtDateIst(val?: string | Date | null): string {
  if (!val) return '-';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function fmtDateTimeIst(val?: string | Date | null): string {
  if (!val) return '-';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return (
    d.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }) + ' IST'
  );
}

function humanizeEntryType(type: string): string {
  const map: Record<string, string> = {
    GoodsReceiptPayable: 'Booked GRN',
    GoodsReceiptReversal: 'GRN Reversal',
    SupplierReimbursableExpense: 'Supplier Expense',
    SupplierExpenseReversal: 'Expense Reversal',
    ConsignmentSettlement: 'Consignment Settle',
    SupplierPayment: 'Payment',
    SupplierAdvance: 'Advance Parked',
    AdvanceAllocation: 'Advance Applied',
    SupplierPaymentReversed: 'Payment (Reversed)',
    SupplierPaymentReversal: 'Payment Reversal',
    SupplierReturnCreditNote: 'Credit Note',
  };
  return map[type] || type;
}

export interface SupplierStatementPdfParams {
  supplier: any;
  ledgerData: {
    entries: any[];
    openingBalancePaise: number;
    closingBalancePaise: number;
    periodCreditsPaise: number;
    periodDebitsPaise: number;
    periodAdvancesPaise: number;
    unallocatedAdvancePaise: number;
    outstandingPaise: number;
    orphanGrnsCount?: number;
  };
  fromDate?: string;
  toDate?: string;
}

export async function generateSupplierStatementPdfBuffer(
  params: SupplierStatementPdfParams
): Promise<Buffer> {
  const { supplier, ledgerData, fromDate, toDate } = params;
  const entries = Array.isArray(ledgerData.entries) ? ledgerData.entries : [];

  const doc = new PDFDocument({
    size: 'A4',
    margin: 34,
    bufferPages: true,
    info: {
      Title: `Supplier Statement - ${supplier.code || ''} ${supplier.name || ''}`.trim(),
      Author: 'KAKATIYA AQUA NEEDS',
      Subject: 'Supplier Chronological Financial Statement',
    },
  });

  registerFonts(doc);

  const chunks: Buffer[] = [];
  const pdfDone = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = 34;
  const pageWidth = 595.28;
  const usableWidth = pageWidth - left * 2; // ~527.28pt
  const pageHeight = 841.89;
  const bottomLimit = pageHeight - 54;

  // ── Header Banner ──────────────────────────────────────────────────────────
  let y = 32;
  doc.rect(left, y, usableWidth, 58).fill('#0f172a');
  drawText(doc, 'KAKATIYA AQUA NEEDS', left + 12, y + 10, {
    bold: true,
    fontSize: 15,
    color: '#ffffff',
    width: usableWidth * 0.62,
  });
  drawText(doc, 'Aquaculture Inputs & Wholesale Procurement ERP', left + 12, y + 32, {
    fontSize: 8.5,
    color: '#cbd5e1',
    width: usableWidth * 0.62,
  });
  drawText(doc, 'SUPPLIER STATEMENT', left + usableWidth * 0.6, y + 11, {
    bold: true,
    fontSize: 11.5,
    color: '#38bdf8',
    width: usableWidth * 0.4 - 12,
    align: 'right',
  });
  const periodLabel =
    fromDate || toDate
      ? `Period: ${fromDate ? fmtDateIst(fromDate) : 'Start'} to ${toDate ? fmtDateIst(toDate) : 'Today'}`
      : 'Period: Complete Ledger History';
  drawText(doc, periodLabel, left + usableWidth * 0.52, y + 29, {
    fontSize: 8,
    color: '#e2e8f0',
    width: usableWidth * 0.48 - 12,
    align: 'right',
  });
  drawText(doc, `Generated: ${fmtDateTimeIst(new Date())}`, left + usableWidth * 0.52, y + 41, {
    fontSize: 7.5,
    color: '#94a3b8',
    width: usableWidth * 0.48 - 12,
    align: 'right',
  });

  y += 66;

  // ── Supplier Info Box ──────────────────────────────────────────────────────
  doc.rect(left, y, usableWidth, 56).fill('#f8fafc').strokeColor('#cbd5e1').lineWidth(0.75).stroke();
  const col1X = left + 10;
  const col2X = left + usableWidth * 0.53;
  drawText(
    doc,
    `${supplier.name || 'Supplier'}${supplier.code ? ` (${supplier.code})` : ''}`,
    col1X,
    y + 8,
    { bold: true, fontSize: 10.5, width: usableWidth * 0.5 }
  );
  const locationParts = [supplier.address, supplier.city, supplier.state, supplier.pincode].filter(Boolean);
  drawText(
    doc,
    `Location: ${locationParts.length > 0 ? locationParts.join(', ') : '-'}`,
    col1X,
    y + 24,
    { fontSize: 8, color: '#475569', width: usableWidth * 0.5 }
  );
  drawText(
    doc,
    `Phone: ${supplier.phoneNumber || '-'}${supplier.supplierType ? `  |  Type: ${String(supplier.supplierType).toUpperCase()}` : ''}`,
    col1X,
    y + 37,
    { fontSize: 8, color: '#475569', width: usableWidth * 0.5 }
  );

  drawText(doc, `GSTIN: ${supplier.gstin || 'Not Recorded'}`, col2X, y + 10, {
    bold: true,
    fontSize: 8.5,
    color: '#0f172a',
    width: usableWidth * 0.45,
    align: 'right',
  });
  drawText(
    doc,
    `Payment Terms: ${Number(supplier.paymentTermsDays || 0) > 0 ? `${supplier.paymentTermsDays} Days` : 'Due on Receipt'}`,
    col2X,
    y + 25,
    { fontSize: 8, color: '#475569', width: usableWidth * 0.45, align: 'right' }
  );
  drawText(
    doc,
    `Current Lifetime Outstanding: ${fmtInrPaise(ledgerData.outstandingPaise)}`,
    col2X,
    y + 39,
    {
      bold: true,
      fontSize: 8.5,
      color: ledgerData.outstandingPaise > 0 ? '#b45309' : '#047857',
      width: usableWidth * 0.45,
      align: 'right',
    }
  );

  y += 64;

  // ── 5-Box Statement Summary Strip ──────────────────────────────────────────
  const boxes = [
    { label: 'Opening Balance', value: fmtInrPaise(ledgerData.openingBalancePaise), accent: '#334155' },
    { label: 'Period Purchases/Charges', value: fmtInrPaise(ledgerData.periodCreditsPaise), accent: '#b45309' },
    { label: 'Period Payments/Credits', value: fmtInrPaise(ledgerData.periodDebitsPaise), accent: '#047857' },
    { label: 'Closing Balance', value: fmtInrPaise(ledgerData.closingBalancePaise), accent: '#0f172a' },
    { label: 'Unallocated Advances', value: fmtInrPaise(ledgerData.unallocatedAdvancePaise), accent: '#0369a1' },
  ];
  const gap = 6;
  const boxW = (usableWidth - gap * (boxes.length - 1)) / boxes.length;
  boxes.forEach((b, idx) => {
    const bx = left + idx * (boxW + gap);
    doc.rect(bx, y, boxW, 38).fill('#ffffff').strokeColor('#cbd5e1').lineWidth(0.75).stroke();
    drawText(doc, b.label, bx + 6, y + 6, { fontSize: 7, color: '#64748b', width: boxW - 12 });
    drawText(doc, b.value, bx + 6, y + 19, { bold: true, fontSize: 9, color: b.accent, width: boxW - 12 });
  });

  y += 46;

  if (Number(ledgerData.orphanGrnsCount || 0) > 0) {
    doc.rect(left, y, usableWidth, 20).fill('#fffbeb').strokeColor('#fcd34d').lineWidth(0.75).stroke();
    drawText(
      doc,
      `Note: Includes ${ledgerData.orphanGrnsCount} unresolved orphan GRN record(s) awaiting reconciliation (physical stock & liability preserved per owner Option B decision).`,
      left + 8,
      y + 6,
      { fontSize: 7.5, color: '#92400e', width: usableWidth - 16 }
    );
    y += 26;
  }

  // ── Table Column Layout (Sum = usableWidth ~527pt) ─────────────────────────
  const cols = [
    { key: 'date', label: 'Date', width: 56, align: 'left' as const },
    { key: 'type', label: 'Transaction Type', width: 78, align: 'left' as const },
    { key: 'ref', label: 'Reference', width: 82, align: 'left' as const },
    { key: 'desc', label: 'Description', width: 133, align: 'left' as const },
    { key: 'credit', label: 'Payable (+)', width: 58, align: 'right' as const },
    { key: 'debit', label: 'Reduction (-)', width: 58, align: 'right' as const },
    { key: 'balance', label: 'Running Bal', width: 62, align: 'right' as const },
  ];

  const drawTableHeader = (headerY: number): number => {
    doc.rect(left, headerY, usableWidth, 22).fill('#1e293b');
    let cx = left;
    cols.forEach((col) => {
      drawText(doc, col.label, cx + 4, headerY + 6, {
        bold: true,
        fontSize: 7.5,
        color: '#ffffff',
        width: col.width - 8,
        align: col.align,
      });
      cx += col.width;
    });
    return headerY + 22;
  };

  y = drawTableHeader(y);

  // Opening Balance Bring-Forward Row
  doc.rect(left, y, usableWidth, 20).fill('#f1f5f9').strokeColor('#cbd5e1').lineWidth(0.5).stroke();
  drawText(doc, fromDate ? fmtDateIst(fromDate) : '-', left + 4, y + 6, { fontSize: 7.5, color: '#475569', width: cols[0].width - 8 });
  drawText(doc, 'Opening Balance', left + cols[0].width + 4, y + 6, { bold: true, fontSize: 7.5, color: '#334155', width: cols[1].width + cols[2].width + cols[3].width - 8 });
  drawText(doc, fmtInrPaise(ledgerData.openingBalancePaise), left + usableWidth - cols[6].width + 4, y + 6, {
    bold: true,
    fontSize: 7.5,
    color: '#0f172a',
    width: cols[6].width - 8,
    align: 'right',
  });
  y += 20;

  if (entries.length === 0) {
    doc.rect(left, y, usableWidth, 28).fill('#ffffff').strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    drawText(doc, 'No ledger transactions recorded within the selected period.', left + 8, y + 9, {
      fontSize: 8.5,
      color: '#64748b',
      width: usableWidth - 16,
      align: 'center',
    });
    y += 28;
  } else {
    entries.forEach((entry, idx) => {
      const creditPaise = Number(entry.creditPaise || 0);
      const debitPaise = Number(entry.debitPaise || 0);
      const runningBalPaise = Number(entry.runningBalancePaise || 0);
      const advParked = Number(entry.advanceParkedPaise || 0);

      let descStr = String(entry.description || '-');
      if (entry.isOrphanGrn) {
        descStr = `[RECONCILIATION REQUIRED] ${descStr}`;
      }
      if (advParked > 0 && creditPaise === 0 && debitPaise === 0) {
        descStr = `${descStr} (Unallocated Advance Parked: ${fmtInrPaise(advParked)})`;
      } else if (advParked > 0) {
        descStr = `${descStr} (+ Advance Parked: ${fmtInrPaise(advParked)})`;
      }

      doc.font('NotoEN').fontSize(7.5);
      const descH = doc.heightOfString(descStr, { width: cols[3].width - 8, lineGap: 1.5 });
      const refStr = String(entry.reference || '-');
      const refH = doc.heightOfString(refStr, { width: cols[2].width - 8, lineGap: 1.5 });
      const rowH = Math.max(20, Math.ceil(Math.max(descH, refH)) + 10);

      if (y + rowH > bottomLimit) {
        doc.addPage();
        y = 34;
        y = drawTableHeader(y);
      }

      const bg = entry.isOrphanGrn ? '#fffbeb' : idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      doc.rect(left, y, usableWidth, rowH).fill(bg).strokeColor('#e2e8f0').lineWidth(0.5).stroke();

      let cx = left;
      drawText(doc, fmtDateIst(entry.date), cx + 4, y + 5, {
        fontSize: 7.5,
        color: '#334155',
        width: cols[0].width - 8,
      });
      cx += cols[0].width;

      drawText(doc, humanizeEntryType(String(entry.type || '')), cx + 4, y + 5, {
        bold: true,
        fontSize: 7.5,
        color: entry.type === 'AdvanceAllocation' ? '#0369a1' : '#1e293b',
        width: cols[1].width - 8,
      });
      cx += cols[1].width;

      drawText(doc, refStr, cx + 4, y + 5, {
        fontSize: 7.5,
        color: '#0f172a',
        width: cols[2].width - 8,
      });
      cx += cols[2].width;

      drawText(doc, descStr, cx + 4, y + 5, {
        fontSize: 7.5,
        color: '#334155',
        width: cols[3].width - 8,
      });
      cx += cols[3].width;

      drawText(doc, creditPaise > 0 ? fmtInrPaise(creditPaise) : '-', cx + 4, y + 5, {
        fontSize: 7.5,
        color: creditPaise > 0 ? '#b45309' : '#94a3b8',
        width: cols[4].width - 8,
        align: 'right',
      });
      cx += cols[4].width;

      drawText(doc, debitPaise > 0 ? fmtInrPaise(debitPaise) : '-', cx + 4, y + 5, {
        fontSize: 7.5,
        color: debitPaise > 0 ? '#047857' : '#94a3b8',
        width: cols[5].width - 8,
        align: 'right',
      });
      cx += cols[5].width;

      drawText(doc, fmtInrPaise(runningBalPaise), cx + 4, y + 5, {
        bold: true,
        fontSize: 7.5,
        color: '#0f172a',
        width: cols[6].width - 8,
        align: 'right',
      });

      y += rowH;
    });
  }

  // Closing Summary Row
  if (y + 52 > bottomLimit) {
    doc.addPage();
    y = 34;
  }
  doc.rect(left, y, usableWidth, 22).fill('#e2e8f0').strokeColor('#94a3b8').lineWidth(0.75).stroke();
  drawText(doc, 'CLOSING STATEMENT SUMMARY', left + 6, y + 6, {
    bold: true,
    fontSize: 8,
    color: '#0f172a',
    width: cols[0].width + cols[1].width + cols[2].width + cols[3].width - 8,
  });
  let sumX = left + cols[0].width + cols[1].width + cols[2].width + cols[3].width;
  drawText(doc, fmtInrPaise(ledgerData.periodCreditsPaise), sumX + 4, y + 6, {
    bold: true,
    fontSize: 8,
    color: '#b45309',
    width: cols[4].width - 8,
    align: 'right',
  });
  sumX += cols[4].width;
  drawText(doc, fmtInrPaise(ledgerData.periodDebitsPaise), sumX + 4, y + 6, {
    bold: true,
    fontSize: 8,
    color: '#047857',
    width: cols[5].width - 8,
    align: 'right',
  });
  sumX += cols[5].width;
  drawText(doc, fmtInrPaise(ledgerData.closingBalancePaise), sumX + 4, y + 6, {
    bold: true,
    fontSize: 8.5,
    color: '#0f172a',
    width: cols[6].width - 8,
    align: 'right',
  });

  y += 30;
  drawText(
    doc,
    `Note: Supplier advances paid (${fmtInrPaise(ledgerData.unallocatedAdvancePaise)} currently unallocated) are tracked separately until allocated against eligible Purchase Orders. Advance allocations reduce payable at allocation time without recording a duplicate cash outflow.`,
    left,
    y,
    { fontSize: 7.5, color: '#64748b', width: usableWidth }
  );

  // Page X of Y Footers across all buffered pages
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    drawText(
      doc,
      `KAKATIYA AQUA NEEDS · Supplier Statement (${supplier.code || supplier.name || ''}) · Page ${i + 1} of ${range.count}`,
      left,
      pageHeight - 30,
      { fontSize: 7.5, color: '#64748b', width: usableWidth, align: 'center' }
    );
  }

  doc.end();
  return pdfDone;
}
