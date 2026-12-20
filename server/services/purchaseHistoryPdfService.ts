/**
 * Shared Farmer & Culture Date-Wise Product Purchase History PDF Service
 * Renders A4 multi-page grouped purchase history with EN + Telugu fonts.
 * Confidentiality rule: NEVER renders wholesale purchase cost, landed cost, or margins.
 */
import PDFDocument from 'pdfkit';
import {
  drawMixedText,
  fmtDateIst,
  fmtDateTimeIst,
  fmtInrPaise,
  registerPdfFonts,
} from '../utils/pdfFonts.js';

export async function generatePurchaseHistoryPdfBuffer(history: any): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 32,
    bufferPages: true,
    info: {
      Title: `Purchase History - ${history.farmerCode || ''} ${history.farmerName || ''}`.trim(),
      Author: 'KAKATIYA AQUA NEEDS',
      Subject: 'Farmer Date-Wise Product Purchase History',
    },
  });

  const fonts = registerPdfFonts(doc);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = 32;
  const pageWidth = 595.28;
  const usableWidth = pageWidth - left * 2;
  const pageHeight = 841.89;
  const bottomLimit = pageHeight - 48;

  let y = 28;

  const drawHeader = (continuation = false) => {
    doc.rect(left, y, usableWidth, continuation ? 34 : 52).fill('#0f172a');
    drawMixedText(doc, fonts, 'KAKATIYA AQUA NEEDS', left + 10, y + 8, {
      bold: true,
      fontSize: continuation ? 11 : 14,
      color: '#ffffff',
      width: usableWidth * 0.58,
    });
    if (!continuation) {
      drawMixedText(doc, fonts, 'Farmer Date-Wise Product Purchase Statement', left + 10, y + 28, {
        fontSize: 8.5,
        color: '#cbd5e1',
        width: usableWidth * 0.58,
      });
    }
    drawMixedText(doc, fonts, 'PURCHASE HISTORY', left + usableWidth * 0.6, y + 9, {
      bold: true,
      fontSize: 10.5,
      color: '#38bdf8',
      width: usableWidth * 0.4 - 10,
      align: 'right',
    });
    drawMixedText(doc, fonts, `Generated: ${fmtDateTimeIst(new Date())}`, left + usableWidth * 0.5, y + (continuation ? 21 : 32), {
      fontSize: 7.5,
      color: '#94a3b8',
      width: usableWidth * 0.5 - 10,
      align: 'right',
    });
    y += continuation ? 42 : 60;
  };

  const ensureSpace = (neededHeight: number) => {
    if (y + neededHeight > bottomLimit) {
      doc.addPage();
      y = 28;
      drawHeader(true);
    }
  };

  drawHeader(false);

  // Farmer & Filter Scope Strip
  doc.rect(left, y, usableWidth, 42).fillAndStroke('#f8fafc', '#cbd5e1');
  drawMixedText(
    doc,
    fonts,
    `Farmer: ${history.farmerName || '-'} (${history.farmerCode || '-'})   |   Phone: ${history.phoneNumber || '-'}   |   Village: ${history.village || '-'}`,
    left + 8,
    y + 7,
    { bold: true, fontSize: 8.5, width: usableWidth - 16 }
  );
  const f = history.filters || {};
  const scopeText = `Scope: Culture=${f.cultureId || 'all'}  |  Mode=${f.paymentMode || 'all'}  |  Category=${f.category || 'all'}  |  Period=${f.from ? fmtDateIst(f.from) : 'Start'} to ${f.to ? fmtDateIst(f.to) : 'Today'}`;
  drawMixedText(doc, fonts, scopeText, left + 8, y + 23, { fontSize: 7.8, color: '#475569', width: usableWidth - 16 });
  y += 50;

  // Cash vs Credit vs Total KPI boxes
  const boxW = (usableWidth - 18) / 4;
  const kpis = [
    { label: 'Selected Period Total', val: fmtInrPaise(history.totalPurchasedPaise || 0), bg: '#eff6ff', border: '#93c5fd', col: '#1e3a8a' },
    { label: 'Cash Purchases (Settled)', val: fmtInrPaise(history.cashPurchasedPaise || 0), bg: '#ecfdf5', border: '#6ee7b7', col: '#065f46' },
    { label: 'Credit Purchases (Appu)', val: fmtInrPaise(history.creditPurchasedPaise || 0), bg: '#fffbeb', border: '#fcd34d', col: '#92400e' },
    { label: 'Returns Credited', val: fmtInrPaise(history.totalReturnedPaise || 0), bg: '#f8fafc', border: '#cbd5e1', col: '#334155' },
  ];
  kpis.forEach((k, idx) => {
    const bx = left + idx * (boxW + 6);
    doc.rect(bx, y, boxW, 34).fillAndStroke(k.bg, k.border);
    drawMixedText(doc, fonts, k.label, bx + 6, y + 5, { fontSize: 7, color: '#475569', width: boxW - 12 });
    drawMixedText(doc, fonts, k.val, bx + 6, y + 17, { bold: true, fontSize: 9.5, color: k.col, width: boxW - 12 });
  });
  y += 42;

  // Category Breakdown Strip (Feed, Medicine, Minerals, Other)
  const cb = history.categoryBreakdown || {};
  const catLine = `Category Totals:   Feed: ${fmtInrPaise(cb.Feed?.grossPaise || 0)}   |   Medicine: ${fmtInrPaise(cb.Medicine?.grossPaise || 0)}   |   Minerals: ${fmtInrPaise(cb.Minerals?.grossPaise || 0)}   |   Other: ${fmtInrPaise(cb.Other?.grossPaise || 0)}`;
  doc.rect(left, y, usableWidth, 18).fillAndStroke('#f1f5f9', '#cbd5e1');
  drawMixedText(doc, fonts, catLine, left + 8, y + 5, { bold: true, fontSize: 7.5, color: '#1e293b', width: usableWidth - 16 });
  y += 26;

  const colW = [168, 62, 60, 62, 50, 58, 71]; // total ~ 531
  const headers = ['Product / Brand & Cat', 'Qty', 'Appr. Rate', 'Disc.', 'GST', 'Cycle', 'Line Total'];

  const drawTableHeaders = () => {
    doc.rect(left, y, usableWidth, 18).fill('#1e293b');
    let cx = left + 4;
    headers.forEach((h, i) => {
      drawMixedText(doc, fonts, h, cx, y + 5, {
        bold: true,
        fontSize: 7.3,
        color: '#ffffff',
        width: colW[i] - 4,
        align: [2, 3, 6].includes(i) ? 'right' : 'left',
      });
      cx += colW[i];
    });
    y += 18;
  };

  const groups: any[] = Array.isArray(history.dateGroups) ? history.dateGroups : [];
  if (groups.length === 0) {
    doc.rect(left, y, usableWidth, 28).stroke('#cbd5e1');
    drawMixedText(doc, fonts, 'No purchases recorded for the selected filters.', left + 10, y + 10, { fontSize: 8.5, color: '#64748b' });
    y += 32;
  }

  for (const dg of groups) {
    ensureSpace(58);
    doc.rect(left, y, usableWidth, 20).fillAndStroke('#e2e8f0', '#94a3b8');
    drawMixedText(
      doc,
      fonts,
      `Purchase Date: ${fmtDateIst(dg.dateKey)} (${dg.invoiceCount} bill${dg.invoiceCount === 1 ? '' : 's'})`,
      left + 6,
      y + 6,
      { bold: true, fontSize: 8.2, color: '#0f172a', width: usableWidth * 0.5 }
    );
    drawMixedText(
      doc,
      fonts,
      `Cash: ${fmtInrPaise(dg.cashTotalPaise || 0)}  |  Credit: ${fmtInrPaise(dg.creditTotalPaise || 0)}  |  Date Total: ${fmtInrPaise(dg.dateTotalPaise || 0)}`,
      left + usableWidth * 0.42,
      y + 6,
      { bold: true, fontSize: 7.8, color: '#0f172a', width: usableWidth * 0.58 - 6, align: 'right' }
    );
    y += 22;

    for (const inv of dg.invoices || []) {
      ensureSpace(44);
      const isCred = Boolean(inv.isCreditPurchase);
      doc.rect(left, y, usableWidth, 17).fillAndStroke(isCred ? '#fffbeb' : '#ecfdf5', '#cbd5e1');
      drawMixedText(
        doc,
        fonts,
        `Invoice ${inv.invoiceNumber || '-'}  •  ${isCred ? 'CREDIT / APPU' : 'CASH / INSTANT'} (${inv.paymentMode || '-'})  •  Cycle: ${inv.cultureCode || 'General'}`,
        left + 6,
        y + 4.5,
        { bold: true, fontSize: 7.6, color: '#1e293b', width: usableWidth * 0.68 }
      );
      drawMixedText(
        doc,
        fonts,
        `Bill Total: ${fmtInrPaise(inv.totalAmountPaise || 0)}`,
        left + usableWidth * 0.68,
        y + 4.5,
        { bold: true, fontSize: 7.8, color: isCred ? '#92400e' : '#065f46', width: usableWidth * 0.32 - 6, align: 'right' }
      );
      y += 18;
      drawTableHeaders();

      for (const it of inv.items || []) {
        ensureSpace(24);
        const brandStr = [it.company || it.brand, it.category].filter(Boolean).join(' · ');
        doc.rect(left, y, usableWidth, 21).stroke('#e2e8f0');
        let cx = left + 4;

        drawMixedText(doc, fonts, it.productName || 'Item', cx, y + 3, { bold: true, fontSize: 7.4, width: colW[0] - 4, ellipsis: true });
        if (brandStr) {
          drawMixedText(doc, fonts, brandStr, cx, y + 12, { fontSize: 6.5, color: '#64748b', width: colW[0] - 4, ellipsis: true });
        }
        cx += colW[0];

        drawMixedText(doc, fonts, `${it.quantity ?? 0} ${it.unit || ''}`, cx, y + 6, { fontSize: 7.2, width: colW[1] - 4 });
        cx += colW[1];

        drawMixedText(doc, fonts, fmtInrPaise(it.approvedRatePaise ?? it.unitPricePaise ?? 0), cx, y + 6, { fontSize: 7.2, width: colW[2] - 4, align: 'right' });
        cx += colW[2];

        drawMixedText(doc, fonts, fmtInrPaise(it.discountPaise || 0), cx, y + 6, { fontSize: 7.2, width: colW[3] - 4, align: 'right' });
        cx += colW[3];

        drawMixedText(doc, fonts, it.gstTreatment || '0% GST', cx, y + 6, { fontSize: 6.5, color: '#475569', width: colW[4] - 4 });
        cx += colW[4];

        drawMixedText(doc, fonts, inv.cultureCode || '-', cx, y + 6, { fontSize: 7, width: colW[5] - 4 });
        cx += colW[5];

        drawMixedText(doc, fonts, fmtInrPaise(it.lineTotalPaise || 0), cx, y + 6, { bold: true, fontSize: 7.4, width: colW[6] - 4, align: 'right' });
        y += 21;
      }
      y += 4;
    }
    y += 4;
  }

  // Page X of Y Footer
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    drawMixedText(
      doc,
      fonts,
      `KAKATIYA AQUA NEEDS — Approved Selling Rates Only (Purchase Costs Redacted)   |   Page ${i + 1} of ${range.count}`,
      left,
      pageHeight - 28,
      { fontSize: 7, color: '#64748b', width: usableWidth, align: 'center' }
    );
  }

  doc.end();
  return done;
}
