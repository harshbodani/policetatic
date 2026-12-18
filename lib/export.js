const PDFDocument = require('pdfkit');

// Spreadsheet programs run text starting with = + - @ as a formula. Prefix those.
const cell = v => {
  let s = v instanceof Date ? v.toISOString() : String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
};
const csvLine = r => r.map(cell).join(',');

// The built-in PDF font only covers Latin-1; other scripts (Hindi, Gujarati) would print as junk.
const latin = s => String(s ?? '').replace(/[^\x20-\x7E\u00A0-\u00FF\n]/g, '?');
const fmt = d => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : '');

function pdf(res, { title, filters, stats, attendance, reports, truncated }) {
  const doc = new PDFDocument({ margin: 40, size: 'A4', info: { Title: title } });
  doc.pipe(res);
  const room = h => { if (doc.y + h > doc.page.height - 50) doc.addPage(); };
  doc.fontSize(18).text(latin(title));
  doc.fontSize(9).fillColor('#555').text('Generated ' + fmt(new Date()) + ' UTC. ' + latin(filters)).fillColor('#000').moveDown();
  doc.fontSize(11).text(stats.map(([k, v]) => `${k}: ${v}`).join('   |   ')).moveDown();

  doc.fontSize(13).text('Attendance').moveDown(0.3);
  doc.fontSize(8);
  for (const a of attendance) {
    room(12);
    doc.text(latin(`${fmt(a.check_in)}  →  ${a.check_out ? fmt(a.check_out) : 'on duty'}   ${a.name} (${a.badge})   ${a.in_loc || ''}${a.flag ? '   [' + a.flag + ']' : ''}`));
  }
  doc.moveDown().fontSize(13).text('Activity reports').moveDown(0.3);
  doc.fontSize(8);
  for (const r of reports) {
    room(34);
    doc.font('Helvetica-Bold').text(latin(`${fmt(r.created)}  ${r.type}  ${r.name} (${r.badge})  ${r.loc || ''}`));
    doc.font('Helvetica').text(latin(r.details).slice(0, 600)).moveDown(0.4);
  }
  if (truncated) doc.moveDown().fontSize(9).fillColor('#a00').text('Only the first rows are shown. Narrow the filters or use the CSV export for everything.');
  doc.end();
}

module.exports = { csvLine, pdf };
