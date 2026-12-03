import PDFDocument from 'pdfkit';

export interface PdfTable {
  school: string;
  title: string;
  subtitle?: string;
  columns: { label: string; width: number; align?: 'left' | 'center' | 'right' }[];
  rows: (string | number | null | undefined)[][];
  landscape?: boolean;
  footnote?: string;
}

/** Renders a simple branded table report (school header, title, session/date line, paginated table). */
export function tablePdf(t: PdfTable): Promise<Buffer> {
  return new Promise(resolve => {
    const doc = new PDFDocument({ size: 'A4', layout: t.landscape ? 'landscape' : 'portrait', margin: 36 });
    const chunks: Buffer[] = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const left = doc.page.margins.left;
    const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const total = t.columns.reduce((n, c) => n + c.width, 0);
    const widths = t.columns.map(c => (c.width / total) * usable);

    const header = () => {
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#243B53').text(t.school, left, 36);
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#1B2733').text(t.title);
      if (t.subtitle) doc.font('Helvetica').fontSize(9).fillColor('#4B5B6B').text(t.subtitle);
      doc.moveDown(0.6);
      let x = left;
      const y = doc.y;
      doc.rect(left, y - 2, usable, 18).fill('#E6F1F4');
      doc.fillColor('#243B53').font('Helvetica-Bold').fontSize(8.5);
      t.columns.forEach((c, i) => { doc.text(c.label, x + 3, y + 2, { width: widths[i] - 6, align: c.align ?? 'left', lineBreak: false }); x += widths[i]; });
      doc.y = y + 18;
    };
    header();
    doc.font('Helvetica').fontSize(8.5).fillColor('#1B2733');
    t.rows.forEach((row, ri) => {
      const heights = row.map((cell, i) => doc.heightOfString(String(cell ?? ''), { width: widths[i] - 6 }));
      const h = Math.max(14, ...heights.map(x => x + 5));
      if (doc.y + h > doc.page.height - doc.page.margins.bottom - 20) {
        doc.addPage();
        header();
        doc.font('Helvetica').fontSize(8.5).fillColor('#1B2733');
      }
      const y = doc.y;
      if (ri % 2 === 1) doc.rect(left, y, usable, h).fill('#F6F8FA').fillColor('#1B2733');
      let x = left;
      row.forEach((cell, i) => { doc.text(String(cell ?? ''), x + 3, y + 3, { width: widths[i] - 6, align: t.columns[i].align ?? 'left' }); x += widths[i]; });
      doc.y = y + h;
    });
    if (!t.rows.length) doc.text('No records.', left, doc.y + 6);
    doc.moveDown(1).font('Helvetica').fontSize(7.5).fillColor('#66788A')
      .text(`${t.footnote ? t.footnote + ' · ' : ''}Generated ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi' })} · School Portal`, left);
    doc.end();
  });
}

/** CSV with BOM so Excel opens Urdu and other Unicode text correctly. */
export function csv(header: string[], rows: (string | number | null | undefined)[][]): string {
  const esc = (v: unknown) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿' + [header, ...rows].map(r => r.map(esc).join(',')).join('\r\n') + '\r\n';
}
