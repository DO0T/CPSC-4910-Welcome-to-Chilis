import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import LogoutButton from './logoutbutton.jsx';
import './driverdashboard.css';
import './sponsordashboard.css';
import './sponsordrivers.css';
import './sponsorreports.css';
import { AUDIT_CATEGORIES, downloadCsv, isoDate, today } from './reportUtils.js';

const API_BASE_URL = import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:5000' : 'http://52.23.134.146:5000');

const REPORT_TYPES = {
  all: 'All audit logs',
  points: 'Driver point changes (with reasons)',
};

const EMPTY_FILTERS = { reportType: 'all', category: 'All', driverId: '', startDate: '', endDate: '' };

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date);
}

function SponsorReports() {
  const navigate = useNavigate();
  const [drivers, setDrivers] = useState([]);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  // The filters the current results were loaded with, so the CSV always matches the table.
  const [applied, setApplied] = useState(EMPTY_FILTERS);
  const [logs, setLogs] = useState({ data: [], loading: true, error: '' });

  const api = useCallback(async (path) => {
    const token = sessionStorage.getItem('authToken');
    if (!token) {
      navigate('/login', { replace: true });
      throw new Error('Please log in to continue.');
    }
    const response = await fetch(`${API_BASE_URL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 401) {
      sessionStorage.removeItem('authToken');
      navigate('/login', { replace: true });
      throw new Error('Your session expired. Please log in again.');
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || data.error || 'Request failed.');
    return data;
  }, [navigate]);

  const runReport = useCallback(async (nextFilters) => {
    setLogs((current) => ({ ...current, loading: true, error: '' }));
    try {
      const params = new URLSearchParams();
      const category = nextFilters.reportType === 'points' ? 'Point Change' : nextFilters.category;
      if (category && category !== 'All') params.set('category', category);
      if (nextFilters.driverId) params.set('driverId', nextFilters.driverId);
      if (nextFilters.startDate) params.set('startDate', nextFilters.startDate);
      if (nextFilters.endDate) params.set('endDate', nextFilters.endDate);
      const data = await api(`/api/sponsor/audit-logs?${params.toString()}`);
      setLogs({ data, loading: false, error: '' });
      setApplied(nextFilters);
    } catch (error) {
      setLogs({ data: [], loading: false, error: error.message });
    }
  }, [api]);

  useEffect(() => {
    api('/api/sponsor/drivers').then(setDrivers).catch(() => setDrivers([]));
    runReport(EMPTY_FILTERS);
  }, [api, runReport]);

  function handleSubmit(event) {
    event.preventDefault();
    if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
      setLogs((current) => ({ ...current, error: 'The start date must be on or before the end date.' }));
      return;
    }
    runReport(filters);
  }

  function resetFilters() {
    setFilters(EMPTY_FILTERS);
    runReport(EMPTY_FILTERS);
  }

  function driverLabel(log) {
    const match = drivers.find((driver) => driver.id === log.driverId);
    if (match) return match.name;
    if (log.userRole === 'Driver' && log.userName) return log.userName;
    return log.driverId ? `Driver #${log.driverId}` : '';
  }

  function fileName() {
    const parts = ['sponsor', applied.reportType === 'points' ? 'point_changes' : 'audit_logs'];
    if (applied.driverId) {
      const driver = drivers.find((item) => String(item.id) === String(applied.driverId));
      parts.push((driver?.name || `driver_${applied.driverId}`).replace(/[^a-z0-9]+/gi, '_').toLowerCase());
    }
    if (applied.startDate || applied.endDate) parts.push(`${applied.startDate || 'start'}_to_${applied.endDate || 'today'}`);
    else parts.push(today());
    return `${parts.join('_')}.csv`;
  }

  function handleDownload() {
    if (!logs.data.length) return;
    if (applied.reportType === 'points') {
      downloadCsv(
        fileName(),
        ['Log ID', 'Date', 'Driver', 'Driver Email', 'Point Change', 'Reason', 'Status'],
        logs.data.map((log) => [
          log.id, isoDate(log.date), driverLabel(log), log.username || '',
          log.pointChange ?? '', log.reason || '', log.status || '',
        ])
      );
    } else {
      downloadCsv(
        fileName(),
        ['Log ID', 'Date', 'User', 'Email', 'Category', 'Status', 'Details'],
        logs.data.map((log) => [
          log.id, isoDate(log.date), log.userName || driverLabel(log) || 'System', log.username || '',
          log.category, log.status || '', log.details,
        ])
      );
    }
  }

  const pointsReport = applied.reportType === 'points';

  return (
    <main className="dashboard-page sponsor-dashboard">
      <div className="dashboard-content">
        <header className="dashboard-topbar">
          <div>
            <p className="dashboard-eyebrow">Sponsor tools</p>
            <h1 className="dashboard-greeting">Reports</h1>
            <p className="dashboard-section-description">
              Filter your organization&apos;s audit logs and download them as CSV.
            </p>
          </div>
          <nav className="dashboard-nav" aria-label="Account actions">
            <Link className="sponsor-dashboard-link" to="/sponsor-dashboard">Dashboard</Link>
            <Link className="sponsor-dashboard-link" to="/sponsor-drivers">Drivers &amp; points</Link>
            <LogoutButton />
          </nav>
        </header>

        <section className="dashboard-card" aria-labelledby="report-filters-heading">
          <header className="dashboard-card-header">
            <p className="dashboard-eyebrow">Filters</p>
            <h2 id="report-filters-heading" className="sponsor-section-title">Build a report</h2>
          </header>
          <form className="sponsor-form sponsor-report-form" onSubmit={handleSubmit}>
            <div className="sponsor-form-field">
              <label htmlFor="report-type">Report</label>
              <select id="report-type" value={filters.reportType}
                onChange={(event) => setFilters({ ...filters, reportType: event.target.value })}>
                {Object.entries(REPORT_TYPES).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
            <div className="sponsor-form-field">
              <label htmlFor="report-category">Category</label>
              <select id="report-category" value={filters.reportType === 'points' ? 'Point Change' : filters.category}
                disabled={filters.reportType === 'points'}
                onChange={(event) => setFilters({ ...filters, category: event.target.value })}>
                <option value="All">All categories</option>
                {AUDIT_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
              </select>
            </div>
            <div className="sponsor-form-field">
              <label htmlFor="report-driver">Driver</label>
              <select id="report-driver" value={filters.driverId}
                onChange={(event) => setFilters({ ...filters, driverId: event.target.value })}>
                <option value="">All drivers</option>
                {drivers.map((driver) => (
                  <option key={driver.id} value={driver.id}>{driver.name} ({driver.email})</option>
                ))}
              </select>
            </div>
            <div className="sponsor-form-field">
              <label htmlFor="report-start">Start date</label>
              <input id="report-start" type="date" value={filters.startDate} max={filters.endDate || undefined}
                onChange={(event) => setFilters({ ...filters, startDate: event.target.value })} />
            </div>
            <div className="sponsor-form-field">
              <label htmlFor="report-end">End date</label>
              <input id="report-end" type="date" value={filters.endDate} min={filters.startDate || undefined}
                onChange={(event) => setFilters({ ...filters, endDate: event.target.value })} />
            </div>
            <div className="sponsor-form-footer sponsor-report-actions">
              <button type="submit" className="sponsor-primary-button" disabled={logs.loading}>
                {logs.loading ? 'Loading…' : 'Run report'}
              </button>
              <button type="button" className="sponsor-cancel-button" onClick={resetFilters} disabled={logs.loading}>
                Clear filters
              </button>
              <button type="button" className="sponsor-approve-button" onClick={handleDownload}
                disabled={logs.loading || logs.data.length === 0}>
                Download CSV ({logs.data.length})
              </button>
            </div>
          </form>
        </section>

        <section className="dashboard-card" aria-labelledby="report-results-heading">
          <header className="dashboard-card-header">
            <p className="dashboard-eyebrow">Results</p>
            <h2 id="report-results-heading" className="sponsor-section-title">{REPORT_TYPES[applied.reportType]}</h2>
          </header>
          {logs.error && <p className="dashboard-message" role="alert">{logs.error}</p>}
          {logs.loading ? (
            <p className="dashboard-message" role="status">Loading report…</p>
          ) : logs.error ? null : logs.data.length === 0 ? (
            <p className="dashboard-message">No audit log entries match these filters.</p>
          ) : (
            <div className="sponsor-report-table-wrapper">
              <table className="sponsor-report-table">
                <thead>
                  {pointsReport ? (
                    <tr><th>Date</th><th>Driver</th><th>Points</th><th>Reason</th></tr>
                  ) : (
                    <tr><th>Date</th><th>User</th><th>Category</th><th>Status</th><th>Details</th></tr>
                  )}
                </thead>
                <tbody>
                  {logs.data.map((log) => pointsReport ? (
                    <tr key={log.id}>
                      <td>{formatDateTime(log.date)}</td>
                      <td>{driverLabel(log)}<span className="sponsor-list-detail">{log.username}</span></td>
                      <td className={log.pointChange < 0 ? 'sponsor-points-negative' : ''}>
                        {log.pointChange > 0 ? '+' : ''}{log.pointChange ?? '—'}
                      </td>
                      <td>{log.reason || '—'}</td>
                    </tr>
                  ) : (
                    <tr key={log.id}>
                      <td>{formatDateTime(log.date)}</td>
                      <td>{log.userName || driverLabel(log) || 'System'}<span className="sponsor-list-detail">{log.username}</span></td>
                      <td>{log.category}</td>
                      <td>{log.status}</td>
                      <td>{log.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

export default SponsorReports;
