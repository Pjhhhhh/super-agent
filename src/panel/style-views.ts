/** @author Pjh */
export const PANEL_STYLE_VIEWS = `
.section { display: flex; flex-direction: column; gap: 8px; }
.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 0 2px;
}
.section-head h2 {
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.03em;
  color: var(--sa-fg-2);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.count-pill {
  display: inline-block;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10.5px;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
}

.pool-list { display: flex; flex-direction: column; gap: 7px; }
.pool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.pool-row:hover { border-color: var(--sa-border-strong); background: var(--sa-elevated); }
.pool-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.pool-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pool-name { font-weight: 600; font-size: 12.5px; }
.pool-meta { font-size: 11px; color: var(--sa-fg-2); word-break: break-word; }
.pool-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.pool-track { width: 88px; }
.pool-closed-note {
  padding: 7px 11px;
  border-radius: 8px;
  background: transparent;
  border: 1px dashed var(--sa-border);
  font-size: 11px;
  color: var(--sa-fg-3);
}
@media (max-width: 520px) {
  .pool-row { flex-direction: column; align-items: stretch; gap: 8px; }
  .pool-right { justify-content: space-between; }
  .pool-track { flex: 1; width: auto; }
}
.pool-slots { font-size: 11.5px; font-weight: 600; color: var(--sa-fg-2); white-space: nowrap; }
.pool-arrow { color: var(--sa-fg-3); font-size: 14px; line-height: 1; }

.bar-track {
  height: 5px;
  border-radius: 999px;
  background: var(--sa-track-bg);
  overflow: hidden;
}
.bar-fill {
  position: relative;
  height: 100%;
  border-radius: 999px;
  background: var(--sa-ok-fg);
  min-width: 0;
  overflow: hidden;
  transition: width 360ms cubic-bezier(0.22, 1, 0.36, 1);
}
.bar-fill[data-warn="true"] { background: var(--sa-warn-fg); }
.bar-fill[data-active="true"]::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 45%;
  background: linear-gradient(90deg, transparent, var(--sa-shimmer), transparent);
  animation: sa-shimmer 1.8s ease-in-out infinite;
}

.team-stack { display: flex; flex-direction: column; gap: 7px; }
.team-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  transition: border-color 140ms ease;
}
.team-card:hover { border-color: var(--sa-border-strong); }
.team-card.interactive { width: 100%; text-align: left; cursor: pointer; justify-content: space-between; }
.team-card-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.team-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.team-name { font-size: 13px; font-weight: 650; }
.team-sub { font-size: 11.5px; color: var(--sa-fg-2); word-break: break-word; overflow-wrap: anywhere; }

.pixel-frame {
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background-color: var(--sa-pixel-bg);
  background-image: radial-gradient(var(--sa-pixel-grid) 1px, transparent 1px);
  background-size: 6px 6px;
  border: 1px solid var(--sa-border);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
}
.pixel-frame.sm { width: 34px; height: 34px; border-radius: 8px; }
.pixel-sprite {
  width: 27px;
  height: 24px;
  position: relative;
  animation: sa-float 3.2s ease-in-out infinite;
}
.pixel-sprite.sm {
  width: 21px;
  height: 21px;
  animation: none;
}
.pixel-art {
  position: absolute;
  top: 0;
  left: 0;
  width: 3px;
  height: 3px;
  background: transparent;
}
.pixel-coordinator {
  box-shadow:
    6px 0 0 #fbbf24, 18px 0 0 #fbbf24,
    9px 3px 0 #818cf8, 15px 3px 0 #818cf8,
    6px 6px 0 #10b981, 9px 6px 0 #10b981, 12px 6px 0 #34d399, 15px 6px 0 #10b981, 18px 6px 0 #10b981,
    3px 9px 0 #10b981, 6px 9px 0 #34d399, 9px 9px 0 #fef08a, 12px 9px 0 #34d399, 15px 9px 0 #fef08a, 18px 9px 0 #34d399, 21px 9px 0 #10b981,
    0 12px 0 #818cf8, 3px 12px 0 #10b981, 6px 12px 0 #6ee7b7, 9px 12px 0 #34d399, 12px 12px 0 #6ee7b7, 15px 12px 0 #34d399, 18px 12px 0 #6ee7b7, 21px 12px 0 #10b981, 24px 12px 0 #818cf8,
    0 15px 0 #6366f1, 6px 15px 0 #059669, 9px 15px 0 #10b981, 12px 15px 0 #34d399, 15px 15px 0 #10b981, 18px 15px 0 #059669, 24px 15px 0 #6366f1,
    9px 18px 0 #059669, 12px 18px 0 #10b981, 15px 18px 0 #059669,
    12px 21px 0 #34d399;
}
.pixel-router {
  box-shadow:
    9px 0 0 #60a5fa,
    6px 3px 0 #60a5fa, 9px 3px 0 #93c5fd, 12px 3px 0 #60a5fa,
    3px 6px 0 #6366f1, 6px 6px 0 #93c5fd, 9px 6px 0 #e0f2fe, 12px 6px 0 #93c5fd, 15px 6px 0 #6366f1,
    0 9px 0 #60a5fa, 3px 9px 0 #93c5fd, 6px 9px 0 #e0f2fe, 9px 9px 0 #34d399, 12px 9px 0 #e0f2fe, 15px 9px 0 #93c5fd, 18px 9px 0 #60a5fa,
    3px 12px 0 #6366f1, 6px 12px 0 #93c5fd, 9px 12px 0 #e0f2fe, 12px 12px 0 #93c5fd, 15px 12px 0 #6366f1,
    6px 15px 0 #60a5fa, 9px 15px 0 #93c5fd, 12px 15px 0 #60a5fa,
    9px 18px 0 #60a5fa;
}
.pixel-watchdog {
  box-shadow:
    6px 0 0 #34d399, 12px 0 0 #34d399,
    3px 3px 0 #10b981, 6px 3px 0 #6ee7b7, 9px 3px 0 #34d399, 12px 3px 0 #6ee7b7, 15px 3px 0 #10b981,
    3px 6px 0 #059669, 6px 6px 0 #fef08a, 9px 6px 0 #10b981, 12px 6px 0 #fef08a, 15px 6px 0 #059669,
    3px 9px 0 #059669, 6px 9px 0 #34d399, 9px 9px 0 #6ee7b7, 12px 9px 0 #34d399, 15px 9px 0 #059669,
    6px 12px 0 #10b981, 9px 12px 0 #34d399, 12px 12px 0 #10b981,
    6px 15px 0 #059669, 12px 15px 0 #059669;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
}
.toolbar select {
  max-width: 100%;
  min-width: 0;
  flex: 1 1 130px;
}
.toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 7px;
  background: var(--sa-muted-bg);
  border: 1px solid var(--sa-border);
  cursor: pointer;
  font-size: 12px;
  user-select: none;
}
.toggle-chip input { margin: 0; padding: 0; width: 13px; height: 13px; }

.filter-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  color: var(--sa-fg-2);
}
.filter-pill[data-active="true"] {
  background: var(--sa-fg);
  color: var(--sa-bg);
  border-color: var(--sa-fg);
}
.filter-pill[data-tone="warn"]:not([data-active="true"]) {
  background: var(--sa-warn-bg);
  color: var(--sa-warn-fg);
  border-color: transparent;
}

.row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.between { justify-content: space-between; }

.ticket, .attention, .receipt, .router-card {
  border: 1px solid var(--sa-border);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 140ms ease;
}
.ticket:hover, .attention:hover, .router-card:hover { border-color: var(--sa-border-strong); }
.ticket { border-left: 3px solid var(--sa-border-strong); }
.ticket[data-ticket-status="running"], .ticket[data-ticket-status="verifying"] { border-left-color: var(--sa-ok-fg); }
.ticket[data-ticket-status="waiting"], .ticket[data-ticket-status="paused"] { border-left-color: var(--sa-warn-fg); }
.ticket[data-ticket-status="failed"], .ticket[data-ticket-status="needs_reconcile"] { border-left-color: var(--sa-err-fg); }
.ticket[data-pending-delivery="true"] { border-left-color: var(--sa-warn-fg); }
.attention { border-left: 3px solid var(--sa-warn-fg); }
.approval-spotlight {
  border: 1px solid var(--sa-warn-fg);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--sa-warn-bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.spotlight-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.spotlight-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.spotlight-card {
  border: 1px solid var(--sa-border-strong);
  border-left: 3px solid var(--sa-warn-fg);
  border-radius: 9px;
  padding: 9px 11px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.spotlight-card[data-focused="true"] {
  border-color: var(--sa-warn-fg);
  box-shadow: 0 0 0 2px rgba(217, 119, 6, 0.22);
}
.spotlight-prompt {
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  color: var(--sa-fg);
}
.option-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.diag-banner {
  border: 1px solid var(--sa-warn-fg);
  border-radius: 10px;
  padding: 8px 11px;
  background: var(--sa-warn-bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--sa-fg);
  word-break: break-word;
  overflow-wrap: anywhere;
}
.router-card { border-left: 3px solid var(--sa-info-fg); gap: 8px; }
.router-card[data-router-status="idle"] { border-left-color: var(--sa-border-strong); }
.router-top { display: flex; align-items: flex-start; gap: 10px; }
.router-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
.router-title { font-size: 12px; font-weight: 550; color: var(--sa-fg); word-break: break-word; overflow-wrap: anywhere; }
.router-ledger {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--sa-muted-bg);
  font-size: 11px;
  color: var(--sa-fg-2);
}
@media (max-width: 580px) {
  .router-ledger { grid-template-columns: 1fr; }
}
.ledger-cell { word-break: break-word; }

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
}
.badge.nows { background: var(--sa-info-bg); color: var(--sa-info-fg); }
.badge[data-status="running"], .badge[data-status="verifying"], .badge[data-status="completed"], .badge[data-status="sent"], .badge[data-status="delivered"] {
  background: var(--sa-ok-bg); color: var(--sa-ok-fg);
}
.badge[data-status="failed"], .badge[data-status="needs_reconcile"], .badge[data-status="cancelled"], .badge[data-status="dropped"] {
  background: var(--sa-err-bg); color: var(--sa-err-fg);
}
.badge[data-status="waiting"], .badge[data-status="paused"], .badge[data-status="pause_requested"], .badge[data-status="pending"],
.badge[data-status="committed_unmerged"], .badge[data-status="delivery_unconfirmed"], .badge[data-status="pending_delivery"] {
  background: var(--sa-warn-bg); color: var(--sa-warn-fg);
}

.ticket-title { font-weight: 550; font-size: 12.5px; word-break: break-word; overflow-wrap: anywhere; }
.ticket-meta { font-size: 11.5px; color: var(--sa-fg-2); word-break: break-word; overflow-wrap: anywhere; }
.ticket-summary {
  font-size: 12px;
  color: var(--sa-fg);
  background: var(--sa-muted-bg);
  padding: 6px 8px;
  border-radius: 7px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  line-height: 1.45;
}
.takeover-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--sa-muted-bg);
  font-size: 11.5px;
  overflow-x: auto;
  overflow-y: hidden;
}
code { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); user-select: all; font-size: 11.5px; }
pre {
  margin: 4px 0 0;
  padding: 8px;
  border-radius: 7px;
  background: var(--sa-muted-bg);
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11.5px;
}

.topology-card {
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.topo-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.topo-node {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--sa-muted-bg);
  border: 1px solid var(--sa-border);
  min-width: 72px;
  text-align: center;
}
.topo-node[data-active="true"] { border-color: var(--sa-ok-fg); }
.topo-node-name { font-size: 11.5px; font-weight: 600; }
.topo-node-sub { font-size: 10.5px; color: var(--sa-fg-2); }
.topo-link {
  position: relative;
  flex: 1;
  height: 2px;
  min-width: 14px;
  background: var(--sa-border-strong);
  border-radius: 999px;
  overflow: hidden;
}
.topo-link[data-flowing="true"]::after {
  content: "";
  position: absolute;
  top: -1px;
  width: 16px;
  height: 4px;
  border-radius: 999px;
  background: var(--sa-ok-fg);
  animation: sa-flow 1.8s linear infinite;
}
@media (max-width: 520px) {
  .topo-row { flex-wrap: wrap; justify-content: center; }
  .topo-link { flex: 0 0 18px; }
}

.empty-card {
  border: 1px dashed var(--sa-border-strong);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.empty-title { font-size: 13px; font-weight: 600; color: var(--sa-fg); }
.empty-desc { font-size: 12px; color: var(--sa-fg-2); line-height: 1.55; }
.inline-hint {
  padding: 9px 12px;
  border-radius: 9px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  font-size: 12px;
  color: var(--sa-fg-3);
}
.receipt {
  padding: 9px 11px;
  flex-direction: column;
  align-items: stretch;
  gap: 5px;
  font-size: 12px;
}
.receipt-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; }
.receipt-body {
  font-size: 12px;
  color: var(--sa-fg);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  line-height: 1.45;
}
.error-banner {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--sa-err-bg);
  color: var(--sa-err-fg);
  font-size: 12px;
}
.muted { color: var(--sa-fg-2); }
.time-meta { font-size: 11px; color: var(--sa-fg-3); }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`
