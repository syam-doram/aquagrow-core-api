/**
 * Server-Side Invoice PDF Generator
 * ─────────────────────────────────────────────────────────────────────────────
 * Renders customer-facing A4 Tax/Retail Invoice PDFs using `buildInvoicePrintContract`.
 * Strictly enforces Staff/Customer confidentiality (purchase costs, landed costs,
 * profit margins, and GSTIN fabrication are never exposed) and bundles SIL OFL
 * Noto Sans + Noto Sans Telugu TrueType fonts for crisp English, ₹, and Telugu rendering.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { computeReceiptDisplaySummary, type ReceiptDisplaySummary } from './billingPricingEngine.js';
import { buildInvoicePrintContract } from './billingService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FONTS_DIR = path.resolve(__dirname, '../assets/fonts');

const FONT_PATHS = {
  en: path.join(FONTS_DIR, 'NotoSans-Regular.ttf'),
  enBold: path.join(FONTS_DIR, 'NotoSans-Bold.ttf'),
  te: path.join(FONTS_DIR, 'NotoSansTelugu-Regular.ttf'),
  teBold: path.join(FONTS_DIR, 'NotoSansTelugu-Bold.ttf'),
};

export interface TextScriptRun {
  text: string;
  script: 'en' | 'te';
}

function isTeluguCodePoint(cp: number): boolean {
  return cp >= 0x0c00 && cp <= 0x0c7f;
}

/**
 * Splits mixed Unicode text cleanly into Latin/Symbol (`en`) and Telugu (`te`) runs
 * so `₹`, English letters, numbers, and Telugu syllables/conjuncts render with the right font.
 */
export function splitScriptRuns(input: string): TextScriptRun[] {
  const str = String(input ?? '');
  if (!str) return [];

  const chars = Array.from(str);
  const runs: TextScriptRun[] = [];
  let currentScript: 'en' | 'te' | null = null;
  let buffer = '';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0) ?? 0;

    let chScript: 'en' | 'te';
    if (isTeluguCodePoint(cp)) {
      chScript = 'te';
    } else if ((cp === 0x200c || cp === 0x200d) && currentScript === 'te') {
      chScript = 'te';
    } else if (ch === ' ' && currentScript === 'te') {
      // Keep single spaces inside continuous Telugu phrases in the Telugu font run for smoother kerning
      const nextCp = chars[i + 1]?.codePointAt(0) ?? 0;
      chScript = isTeluguCodePoint(nextCp) ? 'te' : 'en';
    } else {
      chScript = 'en';
    }

    if (currentScript === null) {
      currentScript = chScript;
      buffer = ch;
    } else if (chScript === currentScript) {
      buffer += ch;
    } else {
      runs.push({ text: buffer, script: currentScript });
      currentScript = chScript;
      buffer = ch;
    }
  }

  if (buffer && currentScript) {
    runs.push({ text: buffer, script: currentScript });
  }
  return runs;
}

function fmtInrPaise(paise: any): string {
  const n = Number(paise || 0) / 100;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtIstDateTime(val?: any): string {
  if (!val) return '—';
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

function registerFonts(doc: PDFKit.PDFDocument) {
  for (const [key, fontPath] of Object.entries(FONT_PATHS)) {
    if (!fs.existsSync(fontPath)) {
      throw new Error(`Missing required invoice PDF font asset (${key}): ${fontPath}`);
    }
  }
  doc.registerFont('NotoEN', FONT_PATHS.en);
  doc.registerFont('NotoENBold', FONT_PATHS.enBold);
  doc.registerFont('NotoTE', FONT_PATHS.te);
  doc.registerFont('NotoTEBold', FONT_PATHS.teBold);
}

function pickFont(script: 'en' | 'te', bold: boolean): string {
  if (script === 'te') return bold ? 'NotoTEBold' : 'NotoTE';
  return bold ? 'NotoENBold' : 'NotoEN';
}

function drawMixedText(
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
  const { width, align = 'left', bold = false, fontSize = 9, color = '#0f172a', lineGap = 2 } = opts;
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

  // PDFKit resets line alignment on `continued: true` across font changes, causing overlap on right/center aligns.
  // Pre-measuring mixed script runs and placing X manually eliminates overlap cleanly.
  if (runs.length > 1 && (align === 'right' || align === 'center') && width) {
    const runWidths = runs.map((r) => {
      doc.font(pickFont(r.script, bold));
      return doc.widthOfString(r.text);
    });
    const totalW = runWidths.reduce((s, w) => s + w, 0);
    if (totalW <= width) {
      let curX = align === 'right' ? x + width - totalW : x + (width - totalW) / 2;
      runs.forEach((run, idx) => {
        doc.font(pickFont(run.script, bold));
        doc.text(run.text, curX, y, { lineBreak: false });
        curX += runWidths[idx];
      });
      return Math.ceil(fontSize * 1.35) + lineGap;
    }
  }

  // Approximate combined height using primary script present so left-aligned wrapping never collides
  const dominantScript = runs.some((r) => r.script === 'te') ? 'te' : 'en';
  doc.font(pickFont(dominantScript, bold));
  const estHeight = doc.heightOfString(text, { width, align: 'left', lineGap }) + 2;

  runs.forEach((run, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === runs.length - 1;
    doc.font(pickFont(run.script, bold));
    if (isFirst) {
      doc.text(run.text, x, y, { width, align: 'left', lineGap, continued: !isLast });
    } else {
      doc.text(run.text, { width, align: 'left', lineGap, continued: !isLast });
    }
  });
  return estHeight;
}

function formatCompanyAddress(addr: any): string {
  if (!addr) return '';
  if (typeof addr === 'string') return addr.trim();
  if (typeof addr === 'object') {
    return [addr.line1, addr.city, addr.state, addr.pincode]
      .map((s) => (s != null ? String(s).trim() : ''))
      .filter(Boolean)
      .join(', ');
  }
  return String(addr).trim();
}

export async function generateInvoicePdfBuffer(
  invoiceId: string,
  options: { filenameHint?: string } = {}
): Promise<{
  buffer: Buffer;
  filename: string;
  invoiceNumber: string;
  documentTitle: string;
  contract: any;
}> {
  // Always build via billing_staff redaction so customer/WhatsApp PDFs NEVER include purchase costs, landed costs, or profit.
  const contract: any = await buildInvoicePrintContract(invoiceId, 'billing_staff');
  const inv = contract.invoice || {};
  const invoiceNumber = String(inv.invoiceNumber || inv._id || invoiceId);
  const safeFileBase = invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = options.filenameHint || `${safeFileBase}.pdf`;
  const documentTitle = String(contract.documentTitle || 'RETAIL INVOICE');

  const teluguDocTitle =
    contract.documentType === 'TAX_INVOICE'
      ? 'పన్ను ఇన్‌వాయిస్'
      : contract.documentType === 'BILL_OF_SUPPLY'
        ? 'సరఫరా బిల్లు'
        : 'రిటైల్ ఇన్‌వాయిస్';

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 34,
        compress: true,
        info: {
          Title: `${invoiceNumber} - Kakatiya Aqua Needs`,
          Author: contract.company?.name || 'KAKATIYA AQUA NEEDS',
          Subject: `${documentTitle} ${invoiceNumber}`,
        },
      });
      registerFonts(doc);

      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageLeft = 34;
      const pageWidth = doc.page.width - 68;
      const pageBottom = doc.page.height - 46;

      // ── Header Band ────────────────────────────────────────────────────────
      let y = 34;
      const shopName = String(contract.company?.name || 'KAKATIYA AQUA NEEDS');
      const shopAddr = formatCompanyAddress(contract.company?.address);
      const shopPhone = contract.company?.phoneNumber || contract.company?.phone || '';
      const shopGstin = contract.taxRegistration?.isGstRegistered && contract.company?.gstin ? String(contract.company.gstin) : '';

      drawMixedText(doc, shopName, pageLeft, y, { width: 320, bold: true, fontSize: 15, color: '#065f46' });
      drawMixedText(doc, 'కాకతీయ అక్వా నీడ్స్ · Aquaculture Inputs & Farm ERP', pageLeft, y + 19, {
        width: 330,
        fontSize: 8.5,
        color: '#475569',
      });
      let leftHdrY = y + 32;
      if (shopAddr || shopPhone) {
        leftHdrY +=
          drawMixedText(
            doc,
            [shopAddr, shopPhone ? `Ph: ${shopPhone}` : ''].filter(Boolean).join(' · '),
            pageLeft,
            leftHdrY,
            { width: 325, fontSize: 8, color: '#475569' }
          ) + 2;
      }
      if (shopGstin) {
        leftHdrY +=
          drawMixedText(doc, `GSTIN: ${shopGstin}`, pageLeft, leftHdrY, {
            width: 325,
            bold: true,
            fontSize: 8.5,
            color: '#0f172a',
          }) + 2;
      } else {
        leftHdrY +=
          drawMixedText(doc, 'Unregistered Composition / Retail Invoice (No GSTIN)', pageLeft, leftHdrY, {
            width: 325,
            fontSize: 8,
            color: '#64748b',
          }) + 2;
      }

      drawMixedText(doc, documentTitle, pageLeft + pageWidth - 210, y, {
        width: 210,
        align: 'right',
        bold: true,
        fontSize: 12,
        color: '#0f172a',
      });
      drawMixedText(doc, teluguDocTitle, pageLeft + pageWidth - 210, y + 15, {
        width: 210,
        align: 'right',
        bold: true,
        fontSize: 9.5,
        color: '#475569',
      });
      drawMixedText(doc, `Invoice #: ${invoiceNumber}`, pageLeft + pageWidth - 210, y + 30, {
        width: 210,
        align: 'right',
        bold: true,
        fontSize: 9.5,
        color: '#065f46',
      });
      drawMixedText(doc, fmtIstDateTime(inv.createdAt || contract.generatedAt), pageLeft + pageWidth - 210, y + 44, {
        width: 210,
        align: 'right',
        fontSize: 8,
        color: '#475569',
      });

      y = Math.max(leftHdrY, y + 60) + 6;
      doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).lineWidth(1.5).strokeColor('#047857').stroke();
      y += 10;

      // ── Customer & Payment Summary Cards ───────────────────────────────────
      const cust = contract.customer || {};
      const halfW = (pageWidth - 12) / 2;
      const rightX = pageLeft + halfW + 12;

      const custNameLine = `${cust.name || 'Walk-in Customer'}${cust.farmerCode ? ` (${cust.farmerCode})` : ''}`;
      const custPhoneLine = `Phone: ${cust.whatsappNumber || cust.phoneNumber || '—'}`;
      const custPlaceLine = [cust.village, cust.address].filter(Boolean).join(', ') || '—';
      const cultureLine = contract.culture ? `Culture: ${contract.culture.cultureId} (${contract.culture.cropType || ''})` : '';

      const payModeLine = `Mode: ${String(inv.billingMode || 'cash').toUpperCase()} / ${inv.paymentMode || 'Cash'}`;
      const payStatLine = `Status: ${String(inv.paymentStatus || inv.status || 'finalized').toUpperCase()}`;
      const paidPaise = inv.paidAmountPaise ?? Math.round(Number(inv.paidAmount || 0) * 100);
      const duePaise = inv.creditAmountPaise ?? Math.round(Number(inv.creditAmount || 0) * 100);
      const payAmtLine = `Paid: ${fmtInrPaise(paidPaise)}   |   Due: ${fmtInrPaise(duePaise)}`;

      const cardHeight = cultureLine ? 90 : 76;
      const boxStartY = y;
      doc.save();
      doc.roundedRect(pageLeft, boxStartY, halfW, cardHeight, 4).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.roundedRect(rightX, boxStartY, halfW, cardHeight, 4).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.restore();

      drawMixedText(doc, 'CUSTOMER DETAILS / వినియోగదారు వివరాలు', pageLeft + 8, boxStartY + 6, {
        width: halfW - 16,
        bold: true,
        fontSize: 7.5,
        color: '#64748b',
      });
      let cy = boxStartY + 18;
      cy += drawMixedText(doc, custNameLine, pageLeft + 8, cy, { width: halfW - 16, bold: true, fontSize: 9.5 }) + 1;
      cy += drawMixedText(doc, custPhoneLine, pageLeft + 8, cy, { width: halfW - 16, fontSize: 8.2, color: '#334155' }) + 1;
      cy += drawMixedText(doc, custPlaceLine, pageLeft + 8, cy, { width: halfW - 16, fontSize: 8, color: '#475569' }) + 1;
      if (cultureLine) {
        drawMixedText(doc, cultureLine, pageLeft + 8, cy, { width: halfW - 16, fontSize: 8, color: '#047857' });
      }

      drawMixedText(doc, 'PAYMENT SUMMARY / చెల్లింపు వివరాలు', rightX + 8, boxStartY + 6, {
        width: halfW - 16,
        bold: true,
        fontSize: 7.5,
        color: '#64748b',
      });
      let py = boxStartY + 18;
      py += drawMixedText(doc, payModeLine, rightX + 8, py, { width: halfW - 16, bold: true, fontSize: 9 }) + 2;
      py += drawMixedText(doc, payStatLine, rightX + 8, py, { width: halfW - 16, fontSize: 8.2, color: '#334155' }) + 2;
      drawMixedText(doc, payAmtLine, rightX + 8, py, { width: halfW - 16, bold: true, fontSize: 8.8, color: '#065f46' });

      y = boxStartY + cardHeight + 10;

      // ── Items Table (matches latest Print / PDF layout: no MRP, no separate GST col, conditional Addl Disc) ──
      const receiptSummary: ReceiptDisplaySummary =
        contract.receiptSummary || computeReceiptDisplaySummary(inv, contract.discountSummary);
      const showAddlDiscCol = receiptSummary.hasAnyProductDiscount;

      const cols = showAddlDiscCol
        ? [
            { key: 'idx', label: '#', x: pageLeft, w: 18, align: 'left' as const },
            { key: 'product', label: 'Product / Batch', x: pageLeft + 20, w: 182, align: 'left' as const },
            { key: 'hsn', label: 'HSN', x: pageLeft + 204, w: 56, align: 'left' as const },
            { key: 'qty', label: 'Qty', x: pageLeft + 262, w: 56, align: 'right' as const },
            { key: 'rate', label: 'Approved Rate', x: pageLeft + 320, w: 74, align: 'right' as const },
            { key: 'disc', label: 'Addl Disc', x: pageLeft + 396, w: 58, align: 'right' as const },
            { key: 'total', label: 'Total', x: pageLeft + 456, w: pageWidth - 456, align: 'right' as const },
          ]
        : [
            { key: 'idx', label: '#', x: pageLeft, w: 18, align: 'left' as const },
            { key: 'product', label: 'Product / Batch', x: pageLeft + 20, w: 222, align: 'left' as const },
            { key: 'hsn', label: 'HSN', x: pageLeft + 244, w: 60, align: 'left' as const },
            { key: 'qty', label: 'Qty', x: pageLeft + 306, w: 62, align: 'right' as const },
            { key: 'rate', label: 'Approved Rate', x: pageLeft + 370, w: 78, align: 'right' as const },
            { key: 'total', label: 'Total', x: pageLeft + 450, w: pageWidth - 450, align: 'right' as const },
          ];
      const colByKey = Object.fromEntries(cols.map((c) => [c.key, c])) as Record<string, (typeof cols)[number]>;

      const drawTableHeader = (hdrY: number) => {
        doc.save();
        doc.rect(pageLeft, hdrY, pageWidth, 20).fill('#065f46');
        doc.restore();
        for (const c of cols) {
          drawMixedText(doc, c.label, c.x + 2, hdrY + 5, {
            width: c.w - 4,
            align: c.align,
            bold: true,
            fontSize: 7.8,
            color: '#ffffff',
          });
        }
        return hdrY + 22;
      };

      y = drawTableHeader(y);

      receiptSummary.lines.forEach((lineEntry, idx) => {
        const it = lineEntry.item || {};
        const prodTitle = String(it.productName || it.productId?.name || 'Item');
        const hsnText = String(it.hsnCode || it.productId?.hsnCode || '—');
        const batchText =
          it.batchNumber ||
          (Array.isArray(it.batchAllocations)
            ? it.batchAllocations.map((b: any) => b.batchNumber).filter(Boolean).join(', ')
            : '');
        const subMeta = [
          it.productCode ? String(it.productCode) : '',
          batchText ? `Batch: ${batchText}` : '',
        ]
          .filter(Boolean)
          .join(' · ');

        doc.font(splitScriptRuns(prodTitle).some((r) => r.script === 'te') ? 'NotoTEBold' : 'NotoENBold').fontSize(8.3);
        const hTitle = doc.heightOfString(prodTitle, { width: colByKey.product.w - 4 });
        let hMeta = 0;
        if (subMeta) {
          doc.font('NotoEN').fontSize(7);
          hMeta = doc.heightOfString(subMeta, { width: colByKey.product.w - 4 });
        }
        const rowHeight = Math.max(28, hTitle + hMeta + 10);

        if (y + rowHeight > pageBottom - 120) {
          doc.addPage();
          y = 34;
          y = drawTableHeader(y);
        }

        if (idx % 2 === 1) {
          doc.save();
          doc.rect(pageLeft, y - 1, pageWidth, rowHeight).fill('#f8fafc');
          doc.restore();
        }

        drawMixedText(doc, String(idx + 1), colByKey.idx.x + 2, y + 3, {
          width: colByKey.idx.w - 4,
          fontSize: 8,
        });
        const titleUsed = drawMixedText(doc, prodTitle, colByKey.product.x + 2, y + 3, {
          width: colByKey.product.w - 4,
          bold: true,
          fontSize: 8.3,
        });
        if (subMeta) {
          drawMixedText(doc, subMeta, colByKey.product.x + 2, y + 3 + Math.max(10, titleUsed), {
            width: colByKey.product.w - 4,
            fontSize: 7,
            color: '#475569',
          });
        }

        drawMixedText(doc, hsnText, colByKey.hsn.x + 2, y + 3, {
          width: colByKey.hsn.w - 4,
          align: 'left',
          fontSize: 7.8,
          color: '#334155',
        });

        drawMixedText(doc, `${it.quantity} ${it.unit || 'unit'}`, colByKey.qty.x + 2, y + 3, {
          width: colByKey.qty.w - 4,
          align: 'right',
          fontSize: 8,
        });

        const ratePaise = it.approvedRatePaise ?? it.unitPricePaise ?? Math.round(Number(it.unitPrice || 0) * 100);
        const basisLabel = it.sellingTaxBasis === 'exclusive' || it.gstInclusive === false ? 'Excl. GST' : 'Incl. GST';
        const gstPct = it.gstPercent ?? 0;
        drawMixedText(doc, fmtInrPaise(ratePaise), colByKey.rate.x + 2, y + 3, {
          width: colByKey.rate.w - 4,
          align: 'right',
          fontSize: 8,
        });
        drawMixedText(doc, `${gstPct}% ${basisLabel}`, colByKey.rate.x + 2, y + 13, {
          width: colByKey.rate.w - 4,
          align: 'right',
          fontSize: 6.8,
          color: '#64748b',
        });

        if (showAddlDiscCol && colByKey.disc) {
          drawMixedText(
            doc,
            lineEntry.productDiscPaise > 0 ? `-${fmtInrPaise(lineEntry.productDiscPaise)}` : '—',
            colByKey.disc.x + 2,
            y + 3,
            {
              width: colByKey.disc.w - 4,
              align: 'right',
              fontSize: 8,
              color: lineEntry.productDiscPaise > 0 ? '#b45309' : '#64748b',
            }
          );
        }

        drawMixedText(doc, fmtInrPaise(lineEntry.displayTotalPaise), colByKey.total.x + 2, y + 3, {
          width: colByKey.total.w - 4,
          align: 'right',
          bold: true,
          fontSize: 8.5,
          color: '#065f46',
        });

        y += rowHeight;
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
      });

      y += 10;
      if (y > pageBottom - 140) {
        doc.addPage();
        y = 34;
      }

      // ── Notes (Left) & Totals Box (Right) — matches Print / PDF summary ────
      const taxableP = Number(inv.subtotalPaise ?? Math.round(Number(inv.subtotal || 0) * 100));
      const gstTotalP = Number(inv.gstTotalPaise ?? Math.round(Number(inv.gstTotal || 0) * 100));
      const hasGst = gstTotalP > 0;

      const leftBlockW = 290;
      let notesEndY = y;
      if (inv.discountReason) {
        notesEndY += drawMixedText(doc, `Discount Note: ${inv.discountReason}`, pageLeft, notesEndY, {
          width: leftBlockW,
          fontSize: 7.8,
          color: '#b45309',
        });
      }

      const totW = 215;
      const totX = pageLeft + pageWidth - totW;
      let ty = y;
      const drawTotalRow = (label: string, val: string, opts: { bold?: boolean; color?: string } = {}) => {
        drawMixedText(doc, label, totX, ty, { width: 120, bold: opts.bold, fontSize: opts.bold ? 9.5 : 8.2, color: opts.color || '#334155' });
        drawMixedText(doc, val, totX + 120, ty, { width: totW - 120, align: 'right', bold: opts.bold, fontSize: opts.bold ? 9.5 : 8.2, color: opts.color || '#0f172a' });
        ty += opts.bold ? 16 : 13;
      };

      if (receiptSummary.billDiscountPaise > 0) {
        drawTotalRow('Subtotal', fmtInrPaise(receiptSummary.itemsSubtotalPaise));
        drawTotalRow('Discount', `-${fmtInrPaise(receiptSummary.billDiscountPaise)}`, { color: '#b45309' });
        doc.moveTo(totX, ty).lineTo(totX + totW, ty).lineWidth(1).strokeColor('#0f172a').stroke();
        ty += 5;
        drawTotalRow('Grand Total / మొత్తం', fmtInrPaise(receiptSummary.grandTotalPaise), { bold: true, color: '#065f46' });
        if (hasGst) {
          drawMixedText(
            doc,
            `Taxable: ${fmtInrPaise(taxableP)} · GST: ${fmtInrPaise(gstTotalP)}`,
            totX,
            ty,
            { width: totW, align: 'right', fontSize: 7.4, color: '#64748b' }
          );
          ty += 12;
        }
      } else {
        drawTotalRow('Taxable Value', fmtInrPaise(taxableP));
        drawTotalRow('GST Total', fmtInrPaise(gstTotalP));
        doc.moveTo(totX, ty).lineTo(totX + totW, ty).lineWidth(1).strokeColor('#0f172a').stroke();
        ty += 5;
        drawTotalRow('Grand Total / మొత్తం', fmtInrPaise(receiptSummary.grandTotalPaise), { bold: true, color: '#065f46' });
      }

      y = Math.max(notesEndY, ty) + 10;

      // ── Approved Usage Instructions (EN + Telugu safe) ──────────────────────
      const dosages: any[] = Array.isArray(contract.dosageSummary) ? contract.dosageSummary : [];
      if (dosages.length > 0) {
        if (y > pageBottom - 70) {
          doc.addPage();
          y = 34;
        }
        drawMixedText(doc, 'APPROVED USAGE INSTRUCTIONS / వాడకం సూచనలు', pageLeft, y, {
          width: pageWidth,
          bold: true,
          fontSize: 8,
          color: '#065f46',
        });
        y += 13;
        for (const d of dosages) {
          const line = [
            `${d.productName}:`,
            d.dosage ? `Dosage: ${d.dosage}` : '',
            d.timing ? `Timing: ${d.timing}` : '',
            d.applicationMethod ? `Method: ${d.applicationMethod}` : '',
            d.precautions ? `Precautions: ${d.precautions}` : '',
          ]
            .filter(Boolean)
            .join(' | ');
          y += drawMixedText(doc, line, pageLeft + 4, y, { width: pageWidth - 8, fontSize: 7.8, color: '#334155' }) + 2;
        }
        y += 6;
      }

      // ── Bilingual Footer ───────────────────────────────────────────────────
      const footerY = Math.max(y + 12, doc.page.height - 54);
      doc.moveTo(pageLeft, footerY - 6).lineTo(pageLeft + pageWidth, footerY - 6).lineWidth(0.5).strokeColor('#cbd5e1').stroke();
      drawMixedText(
        doc,
        'Thank you for choosing KAKATIYA AQUA NEEDS! · కాకతీయ అక్వా నీడ్స్‌ను ఎంచుకున్నందుకు ధన్యవాదములు!',
        pageLeft,
        footerY,
        { width: pageWidth - 130, fontSize: 8, color: '#475569' }
      );
      drawMixedText(doc, 'Authorized Signatory', pageLeft + pageWidth - 125, footerY, {
        width: 125,
        align: 'right',
        bold: true,
        fontSize: 8,
        color: '#0f172a',
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });

  return { buffer, filename, invoiceNumber, documentTitle, contract };
}

/**
 * Generates an isolated synthetic A4 PDF for Sandbox template header testing.
 * Never queries or exposes any farmer, invoice, or financial data.
 */
export async function generateSandboxTestPdfBuffer(): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 40,
        compress: true,
        info: {
          Title: 'SANDBOX-TEST - Kakatiya Aqua Needs',
          Author: 'KAKATIYA AQUA NEEDS',
          Subject: 'WhatsApp Cloud API Sandbox Verification Document',
        },
      });
      registerFonts(doc);
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      drawMixedText(doc, 'KAKATIYA AQUA NEEDS — SANDBOX TEST', 40, 48, {
        width: 515,
        bold: true,
        fontSize: 15,
        color: '#065f46',
      });
      drawMixedText(doc, 'కాకతీయ అక్వా నీడ్స్ · వాట్సాప్ శాండ్‌బాక్స్ పరీక్ష పత్రం', 40, 70, {
        width: 515,
        fontSize: 10,
        color: '#475569',
      });
      doc.moveTo(40, 92).lineTo(555, 92).lineWidth(1).strokeColor('#047857').stroke();
      drawMixedText(
        doc,
        'Reference: SANDBOX-TEST-001\nEnvironment: Staging Sandbox Only (No real farmer or invoice record used)\nAmount Sample: ₹100.00 (TEST_ONLY)',
        40,
        108,
        { width: 515, fontSize: 10, color: '#0f172a' }
      );
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
