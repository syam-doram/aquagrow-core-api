/**
 * Shared PDFKit EN + Telugu font registration, multi-script inline run splitter,
 * and IST date / Indian currency formatting helpers.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { fromPaise } from './money.js';

const FONTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/fonts');

const FONT_PATHS = {
  latinRegular: path.join(FONTS_DIR, 'NotoSans-Regular.ttf'),
  latinBold: path.join(FONTS_DIR, 'NotoSans-Bold.ttf'),
  teluguRegular: path.join(FONTS_DIR, 'NotoSansTelugu-Regular.ttf'),
  teluguBold: path.join(FONTS_DIR, 'NotoSansTelugu-Bold.ttf'),
};

export interface PdfFontSet {
  latinRegular: string;
  latinBold: string;
  teluguRegular: string;
  teluguBold: string;
}

export function registerPdfFonts(doc: any): PdfFontSet {
  let latinRegular = 'Helvetica';
  let latinBold = 'Helvetica-Bold';
  let teluguRegular = 'Helvetica';
  let teluguBold = 'Helvetica-Bold';

  if (fs.existsSync(FONT_PATHS.latinRegular)) {
    doc.registerFont('NotoSans', FONT_PATHS.latinRegular);
    latinRegular = 'NotoSans';
  }
  if (fs.existsSync(FONT_PATHS.latinBold)) {
    doc.registerFont('NotoSans-Bold', FONT_PATHS.latinBold);
    latinBold = 'NotoSans-Bold';
  } else {
    latinBold = latinRegular;
  }
  if (fs.existsSync(FONT_PATHS.teluguRegular)) {
    doc.registerFont('NotoSansTelugu', FONT_PATHS.teluguRegular);
    teluguRegular = 'NotoSansTelugu';
  }
  if (fs.existsSync(FONT_PATHS.teluguBold)) {
    doc.registerFont('NotoSansTelugu-Bold', FONT_PATHS.teluguBold);
    teluguBold = 'NotoSansTelugu-Bold';
  } else {
    teluguBold = teluguRegular;
  }

  return { latinRegular, latinBold, teluguRegular, teluguBold };
}

export function splitScriptRuns(text: string): Array<{ text: string; isTelugu: boolean }> {
  const input = String(text ?? '');
  if (!input) return [];
  const runs: Array<{ text: string; isTelugu: boolean }> = [];
  const regex = /([\u0C00-\u0C7F]+)|([^\u0C00-\u0C7F]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input)) !== null) {
    if (match[1]) runs.push({ text: match[1], isTelugu: true });
    else if (match[2]) runs.push({ text: match[2], isTelugu: false });
  }
  return runs;
}

export function drawMixedText(
  doc: any,
  fonts: PdfFontSet,
  rawText: string,
  x: number,
  y: number,
  opts: {
    fontSize?: number;
    bold?: boolean;
    color?: string;
    width?: number;
    align?: 'left' | 'right' | 'center';
    lineGap?: number;
    ellipsis?: boolean;
    lineBreak?: boolean;
    height?: number;
  } = {}
) {
  const text = String(rawText ?? '');
  if (!text) return;
  const fontSize = opts.fontSize ?? 9;
  const color = opts.color ?? '#0f172a';
  const bold = Boolean(opts.bold);
  const runs = splitScriptRuns(text);
  const hasTelugu = runs.some((r) => r.isTelugu);

  doc.fillColor(color).fontSize(fontSize);

  const latinFont = bold ? fonts.latinBold : fonts.latinRegular;
  const telFont = bold ? fonts.teluguBold : fonts.teluguRegular;

  if (!hasTelugu) {
    doc.font(latinFont).text(text, x, y, {
      width: opts.width,
      align: opts.align || 'left',
      lineGap: opts.lineGap ?? 1.5,
      ...(opts.height != null ? { height: opts.height } : {}),
      ...(opts.ellipsis ? { ellipsis: true } : {}),
      ...(opts.lineBreak === false ? { lineBreak: false } : {}),
    });
    return;
  }

  // Inline script switching when both English & Telugu glyphs appear on the same label
  const allTelugu = runs.every((r) => r.isTelugu || /^\s+$/.test(r.text));
  if (allTelugu) {
    doc.font(telFont).text(text, x, y, {
      width: opts.width,
      align: opts.align || 'left',
      lineGap: opts.lineGap ?? 1.5,
      ...(opts.height != null ? { height: opts.height } : {}),
      ...(opts.ellipsis ? { ellipsis: true } : {}),
      ...(opts.lineBreak === false ? { lineBreak: false } : {}),
    });
    return;
  }

  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const isLast = i === runs.length - 1;
    doc.font(r.isTelugu ? telFont : latinFont);
    if (i === 0) {
      doc.text(r.text, x, y, {
        width: opts.width,
        align: opts.align || 'left',
        lineGap: opts.lineGap ?? 1.5,
        ...(opts.height != null ? { height: opts.height } : {}),
        ...(opts.ellipsis ? { ellipsis: true } : {}),
        ...(opts.lineBreak === false ? { lineBreak: false } : {}),
        continued: !isLast,
      });
    } else {
      doc.text(r.text, {
        continued: !isLast,
      });
    }
  }
}

export function fmtInrPaise(paise: number): string {
  const n = Math.round(Number(paise || 0));
  const absFormatted = fromPaise(Math.abs(n)).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `-₹${absFormatted}` : `₹${absFormatted}`;
}

export function fmtDateIst(val?: string | Date | null): string {
  if (!val) return '-';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    const [yyyy, mm, dd] = val.trim().split('-');
    return `${dd}-${mm}-${yyyy}`;
  }
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function fmtDateTimeIst(val?: string | Date | null): string {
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
