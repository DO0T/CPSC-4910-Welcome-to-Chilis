import { useState } from 'react';
import SmartTable from './SmartTable.jsx';
import { downloadCsv, isoDate, purchaseStatusLabel, today } from './reportUtils.js';

const API_BASE_URL = import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:5000' : 'http://52.23.134.146:5000');

const EMPTY_FILTERS = { groupBy: 'sponsor', mode: 'summary', sponsorId: '', driverId: '', startDate: '', endDate: '' };

function dollars(value) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(value) || 0);
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value)
    : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}

/** Admin tab: generate sales reports by sponsor or by driver and download them as CSV. */
export default function AdminSalesReports({ sponsors, drivers, getToken }) {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function runReport(event) {
    event?.preventDefault();
    if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
      setError('The start date must be on or before the end date.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ groupBy: filters.groupBy, mode: filters.mode });
      for (const key of ['sponsorId', 'driverId', 'startDate', 'endDate']) {
        if (filters[key]) params.set(key, filters[key]);
      }
      const response = await fetch(`${API_BASE_URL}/api/admin/reports/sales?${params}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Could not build the sales report');
      setReport({ ...data, filters });
    } catch (requestError) {
      setError(requestError.message);
      setReport(null);
    } finally {
      setLoading(false);
    }
  }

  function handleDownload() {
    if (!report?.rows.length) return;
    const { groupBy, mode, filters: used } = report;
    const range = used.startDate || used.endDate
      ? `${used.startDate || 'start'}_to_${used.endDate || 'today'}` : today();
    const filename = `sales_by_${groupBy}_${mode}_${range}.csv`;

    if (mode === 'detail') {
      downloadCsv(filename,
        ['Purchase ID', 'Date', 'Sponsor', 'Driver', 'Driver Email', 'Item', 'Points', 'Dollar Value (USD)', 'Status'],
        report.rows.map((row) => [row.purchaseId, isoDate(row.purchasedAt), row.sponsorName, row.driverName,
          row.driverEmail, row.itemTitle, row.points, row.dollars.toFixed(2), purchaseStatusLabel(row.status)]));
    } else if (groupBy === 'sponsor') {
      downloadCsv(filename,
        ['Sponsor ID', 'Sponsor', 'Point Value (USD)', 'Drivers Purchasing', 'Orders', 'Cancelled Orders', 'Points Spent', 'Sales (USD)'],
        report.rows.map((row) => [row.sponsorId, row.sponsorName, row.pointValue ?? '', row.driverCount,
          row.orderCount, row.cancelledCount, row.points, row.dollars.toFixed(2)]));
    } else {
      downloadCsv(filename,
        ['Driver ID', 'Driver', 'Driver Email', 'Sponsor', 'Orders', 'Cancelled Orders', 'Points Spent', 'Sales (USD)'],
        report.rows.map((row) => [row.driverId, row.driverName, row.driverEmail, row.sponsorName,
          row.orderCount, row.cancelledCount, row.points, row.dollars.toFixed(2)]));
    }
  }

  const totals = report?.mode === 'summary'
    ? report.rows.reduce((sum, row) => ({
      orders: sum.orders + row.orderCount, points: sum.points + row.points, dollars: sum.dollars + row.dollars,
    }), { orders: 0, points: 0, dollars: 0 })
    : null;

  return (
    <section className="admin-card" aria-labelledby="sales-heading">
      <header className="admin-card-header">
        <div>
          <p className="admin-eyebrow">Reporting</p>
          <h2 id="sales-heading">Sales Reports</h2>
        </div>
        <button type="button" className="admin-btn-primary" onClick={handleDownload}
          disabled={!report?.rows.length || loading}>
          Download CSV ({report?.rows.length || 0})
        </button>
      </header>

      <form className="admin-form-grid" onSubmit={runReport}>
        <div className="admin-field">
          <label htmlFor="sales-group">Group sales by</label>
          <select id="sales-group" value={filters.groupBy}
            onChange={(e) => setFilters({ ...filters, groupBy: e.target.value })}>
            <option value="sponsor">Sponsor</option>
            <option value="driver">Driver</option>
          </select>
        </div>
        <div className="admin-field">
          <label htmlFor="sales-mode">Report type</label>
          <select id="sales-mode" value={filters.mode}
            onChange={(e) => setFilters({ ...filters, mode: e.target.value })}>
            <option value="summary">Summary totals</option>
            <option value="detail">Every purchase (detail)</option>
          </select>
        </div>
        <div className="admin-field">
          <label htmlFor="sales-sponsor">Sponsor</label>
          <select id="sales-sponsor" value={filters.sponsorId}
            onChange={(e) => setFilters({ ...filters, sponsorId: e.target.value })}>
            <option value="">All sponsors</option>
            {sponsors.map((sponsor) => (
              <option key={sponsor.id} value={sponsor.id}>{sponsor.companyName}</option>
            ))}
          </select>
        </div>
        <div className="admin-field">
          <label htmlFor="sales-driver">Driver</label>
          <select id="sales-driver" value={filters.driverId}
            onChange={(e) => setFilters({ ...filters, driverId: e.target.value })}>
            <option value="">All drivers</option>
            {drivers.map((driver) => (
              <option key={driver.id} value={driver.id}>{driver.name} ({driver.email})</option>
            ))}
          </select>
        </div>
        <div className="admin-field">
          <label htmlFor="sales-start">Start Date</label>
          <input id="sales-start" type="date" value={filters.startDate} max={filters.endDate || undefined}
            onChange={(e) => setFilters({ ...filters, startDate: e.target.value })} />
        </div>
        <div className="admin-field">
          <label htmlFor="sales-end">End Date</label>
          <input id="sales-end" type="date" value={filters.endDate} min={filters.startDate || undefined}
            onChange={(e) => setFilters({ ...filters, endDate: e.target.value })} />
        </div>
        <div className="admin-form-footer">
          <button type="submit" className="admin-btn-primary" disabled={loading}>
            {loading ? 'Generating…' : 'Generate Report'}
          </button>
        </div>
      </form>

      {error && <p className="admin-dialog-error" role="alert">{error}</p>}

      {report && (
        <div className="admin-table-wrapper">
          {totals && (
            <p className="admin-field-hint">
              {totals.orders.toLocaleString()} orders · {totals.points.toLocaleString()} points · {dollars(totals.dollars)} in sales
              (cancelled orders excluded; dollars use each sponsor&apos;s current point value)
            </p>
          )}
          <SmartTable className="admin-table">
            <thead>
              {report.mode === 'detail' ? (
                <tr><th>Date</th><th>Sponsor</th><th>Driver</th><th>Item</th><th>Points</th><th>Value</th><th>Status</th></tr>
              ) : report.groupBy === 'sponsor' ? (
                <tr><th>Sponsor</th><th>Drivers</th><th>Orders</th><th>Cancelled</th><th>Points</th><th>Sales</th></tr>
              ) : (
                <tr><th>Driver</th><th>Sponsor</th><th>Orders</th><th>Cancelled</th><th>Points</th><th>Sales</th></tr>
              )}
            </thead>
            <tbody>
              {report.rows.length === 0 ? (
                <tr><td colSpan="7">No purchases match these filters.</td></tr>
              ) : report.mode === 'detail' ? report.rows.map((row) => (
                <tr key={row.purchaseId}>
                  <td data-sort-value={row.purchasedAt}>{formatDate(row.purchasedAt)}</td>
                  <td>{row.sponsorName}</td>
                  <td>{row.driverName}</td>
                  <td>{row.itemTitle}</td>
                  <td>{row.points.toLocaleString()}</td>
                  <td data-sort-value={row.dollars}>{dollars(row.dollars)}</td>
                  <td>{purchaseStatusLabel(row.status)}</td>
                </tr>
              )) : report.rows.map((row) => (
                <tr key={`${row.driverId || ''}-${row.sponsorId}`}>
                  {report.groupBy === 'sponsor' ? (
                    <>
                      <td>{row.sponsorName}</td>
                      <td>{row.driverCount}</td>
                    </>
                  ) : (
                    <>
                      <td>{row.driverName}</td>
                      <td>{row.sponsorName}</td>
                    </>
                  )}
                  <td>{row.orderCount}</td>
                  <td>{row.cancelledCount}</td>
                  <td>{row.points.toLocaleString()}</td>
                  <td data-sort-value={row.dollars}>{dollars(row.dollars)}</td>
                </tr>
              ))}
            </tbody>
          </SmartTable>
        </div>
      )}
    </section>
  );
}
