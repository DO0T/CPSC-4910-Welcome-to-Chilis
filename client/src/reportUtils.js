// Shared helpers for CSV report downloads and purchase status labels.

// Every purchase starts as COMPLETED in the database; it is shown as "Ordered".
export const PURCHASE_STATUS_LABELS = {
  COMPLETED: 'Ordered',
  PROCESSING: 'Processing',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export function purchaseStatusLabel(status) {
  return PURCHASE_STATUS_LABELS[status] || status || '';
}

export const AUDIT_CATEGORIES = ['Driver Application', 'Point Change', 'Password Change', 'Login Attempt'];

// Quotes every field and neutralizes spreadsheet formulas (=, +, -, @) so a
// value such as a reason or name can never run as a formula in Excel.
export function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(headers, rows) {
  return [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

export function isoDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function downloadCsv(filename, headers, rows) {
  // The BOM makes Excel read the file as UTF-8.
  const blob = new Blob(['﻿' + toCsv(headers, rows)], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}
