import type { Frame, Page } from '@playwright/test';
import { Readable } from 'node:stream';

export async function waitForNativePdfViewer(page: Page, parent?: Frame) {
  const isViewer = (frame: Frame) =>
    frame
      .url()
      .startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/') &&
    (!parent || frame.parentFrame() === parent);
  return (
    page.frames().find(isViewer) ??
    page.waitForEvent('framenavigated', { predicate: isViewer, timeout: 8_000 })
  );
}

function pdfParts(padding: number, label = '') {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << >> /Contents 4 0 R >>',
  ];
  let head = '%PDF-1.7\n';
  if (label) head += `% ${label}\n`;
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(head);
    head += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  offsets.push(Buffer.byteLength(head));
  head += `4 0 obj\n<< /Length ${padding} >>\nstream\n`;
  const end = '\nendstream\nendobj\n';
  const xref = Buffer.byteLength(head + end) + padding;
  const tail = `${end}xref\n0 5\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { head: Buffer.from(head), tail: Buffer.from(tail) };
}

export function samplePdf(label = ''): Buffer {
  const { head, tail } = pdfParts(0, label);
  return Buffer.concat([head, tail]);
}

export function paddedPdf(padding: number) {
  const { head, tail } = pdfParts(padding);
  function* chunks() {
    yield head;
    const spaces = Buffer.alloc(256 * 1024, 0x20);
    for (let remaining = padding; remaining > 0; remaining -= spaces.length)
      yield spaces.subarray(0, Math.min(remaining, spaces.length));
    yield tail;
  }
  return {
    length: head.length + padding + tail.length,
    body: Readable.from(chunks(), { objectMode: false }),
  };
}
