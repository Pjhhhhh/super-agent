/** @author Pjh */

const PANEL_STYLE = `
:root {
  color-scheme: light dark;
  --sa-bg: var(--color-background-primary, #f5f6f8);
  --sa-card: var(--color-background-secondary, #ffffff);
  --sa-muted-bg: var(--color-background-tertiary, #eceef2);
  --sa-elevated: var(--color-background-secondary, #ffffff);
  --sa-fg: var(--color-text-primary, #111318);
  --sa-fg-2: var(--color-text-secondary, #5a6270);
  --sa-fg-3: var(--color-text-tertiary, #8790a0);
  --sa-border: var(--color-border-secondary, rgba(15, 23, 42, 0.09));
  --sa-border-strong: var(--color-border-primary, rgba(15, 23, 42, 0.18));
  --sa-info-bg: var(--color-background-info, rgba(37, 99, 235, 0.11));
  --sa-info-fg: var(--color-text-info, #2563eb);
  --sa-ok-bg: var(--color-background-success, rgba(16, 185, 129, 0.13));
  --sa-ok-fg: var(--color-text-success, #059669);
  --sa-warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.13));
  --sa-warn-fg: var(--color-text-warning, #d97706);
  --sa-err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.12));
  --sa-err-fg: var(--color-text-danger, #dc2626);
  --sa-pixel-bg: #151922;
  --sa-pixel-grid: rgba(255, 255, 255, 0.055);
  --sa-shimmer: rgba(255, 255, 255, 0.45);
}
@media (prefers-color-scheme: dark) {
  :root {
    --sa-bg: var(--color-background-primary, #0d0f13);
    --sa-card: var(--color-background-secondary, #14171d);
    --sa-muted-bg: var(--color-background-tertiary, #1b1f27);
    --sa-elevated: var(--color-background-tertiary, #1b1f27);
    --sa-fg: var(--color-text-primary, #edf0f5);
    --sa-fg-2: var(--color-text-secondary, #9aa3b2);
    --sa-fg-3: var(--color-text-tertiary, #667085);
    --sa-border: var(--color-border-secondary, rgba(255, 255, 255, 0.08));
    --sa-border-strong: var(--color-border-primary, rgba(255, 255, 255, 0.16));
    --sa-info-bg: var(--color-background-info, rgba(96, 165, 250, 0.15));
    --sa-info-fg: var(--color-text-info, #60a5fa);
    --sa-ok-bg: var(--color-background-success, rgba(52, 211, 153, 0.14));
    --sa-ok-fg: var(--color-text-success, #34d399);
    --sa-warn-bg: var(--color-background-warning, rgba(251, 191, 36, 0.14));
    --sa-warn-fg: var(--color-text-warning, #fbbf24);
    --sa-err-bg: var(--color-background-danger, rgba(248, 113, 113, 0.15));
    --sa-err-fg: var(--color-text-danger, #f87171);
    --sa-pixel-bg: #0b0e14;
    --sa-pixel-grid: rgba(255, 255, 255, 0.05);
    --sa-shimmer: rgba(255, 255, 255, 0.35);
  }
}

* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 12px 14px 20px;
  font: 12.5px/1.5 var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  background: var(--sa-bg);
  color: var(--sa-fg);
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}
main { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
h1, h2, h3, p { margin: 0; }

@keyframes sa-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.84); }
}
@keyframes sa-tab-in {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes sa-float {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-2.5px); }
}
@keyframes sa-shimmer {
  0% { transform: translateX(-120%); }
  100% { transform: translateX(220%); }
}
@keyframes sa-flow {
  0% { left: -12%; opacity: 0; }
  18% { opacity: 1; }
  82% { opacity: 1; }
  100% { left: 102%; opacity: 0; }
}

.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.brand { display: flex; align-items: center; gap: 8px; }
.brand h1 { font-size: 15px; font-weight: 650; letter-spacing: -0.02em; }
.top-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.top-time { font-size: 11px; color: var(--sa-fg-3); }
.conn-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 550;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
  border: 1px solid var(--sa-border);
}
.conn-pill[data-conn="live"] { background: var(--sa-ok-bg); color: var(--sa-ok-fg); border-color: transparent; }
.conn-pill[data-conn="error"] { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: transparent; }
.pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  display: inline-block;
  flex-shrink: 0;
}
.conn-pill[data-conn="live"] .pulse-dot,
.pulse-dot[data-pulse="true"] {
  animation: sa-pulse 2.2s ease-in-out infinite;
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.22);
}
.pulse-dot[data-tone="warn"] {
  color: var(--sa-warn-fg);
  box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.22);
}
.pulse-dot[data-tone="idle"] { color: var(--sa-fg-3); box-shadow: none; }
.pulse-dot[data-tone="ok"] { color: var(--sa-ok-fg); }

select, input, button {
  font: inherit;
  color: inherit;
  background: var(--sa-muted-bg);
  border: 1px solid var(--sa-border);
  border-radius: 7px;
  padding: 4px 9px;
  line-height: 1.35;
}
select { max-width: 240px; }
select:disabled { opacity: 0.55; cursor: not-allowed; }
button {
  cursor: pointer;
  font-weight: 500;
  transition: border-color 140ms ease, background-color 140ms ease, opacity 140ms ease;
}
button:hover:not(:disabled) { border-color: var(--sa-border-strong); }
button:disabled { cursor: default; color: var(--color-text-disabled, var(--sa-fg-3)); opacity: 0.6; }
button.primary { background: var(--sa-info-bg); color: var(--sa-info-fg); border-color: transparent; }
button.primary:hover:not(:disabled) { border-color: var(--sa-info-fg); }
button.danger { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: transparent; }
button.danger:hover:not(:disabled) { border-color: var(--sa-err-fg); }
button.compact { padding: 3px 9px; font-size: 11.5px; }
button.ghost { background: transparent; border-color: var(--sa-border); color: var(--sa-fg-2); }
button.ghost:hover:not(:disabled) { color: var(--sa-fg); border-color: var(--sa-border-strong); }

.tab-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  border-bottom: 1px solid var(--sa-border);
  overflow-x: auto;
}
.tab-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px 8px;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  margin-bottom: -1px;
  color: var(--sa-fg-2);
  font-size: 12px;
  font-weight: 550;
  white-space: nowrap;
  cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease;
}
.tab-btn:hover:not(:disabled) { color: var(--sa-fg); border-bottom-color: var(--sa-border-strong); }
.tab-btn[data-active="true"],
.tab-btn[data-active="true"]:hover:not(:disabled) {
  color: var(--sa-fg);
  border-bottom-color: var(--sa-fg);
}
.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
}
.tab-btn[data-active="true"] .tab-count {
  background: var(--sa-fg);
  color: var(--sa-bg);
}
.tab-alert-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--sa-warn-fg);
  animation: sa-pulse 2s ease-in-out infinite;
}

.tab-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  animation: sa-tab-in 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
.tab-panel[data-tab-hidden="true"] { display: none; }

.policy-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: 12px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  transition: border-color 160ms ease;
}
.policy-card:hover { border-color: var(--sa-border-strong); }
.policy-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.eyebrow {
  font-size: 10.5px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--sa-fg-3);
}
.policy-title { font-size: 14.5px; font-weight: 650; letter-spacing: -0.015em; line-height: 1.35; }
.policy-desc { font-size: 12px; color: var(--sa-fg-2); line-height: 1.45; }
.policy-surfaces {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  padding-top: 2px;
}
.policy-surfaces select { max-width: none; width: 100%; font-size: 11.5px; padding: 5px 8px; }
@media (max-width: 580px) {
  .policy-surfaces { grid-template-columns: 1fr; }
}

.kpi-accordion { display: flex; flex-direction: column; }
.kpi-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  text-align: left;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.kpi-toggle:hover { border-color: var(--sa-border-strong); }
.kpi-toggle-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.kpi-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
  flex-shrink: 0;
}
.kpi-check[data-state="ok"] { background: var(--sa-ok-bg); color: var(--sa-ok-fg); }
.kpi-check[data-state="active"] { background: var(--sa-info-bg); color: var(--sa-info-fg); }
.kpi-toggle-text { font-size: 12px; font-weight: 550; color: var(--sa-fg); }
.kpi-toggle-meta { font-size: 11.5px; color: var(--sa-fg-2); }
.kpi-chevron {
  font-size: 12px;
  color: var(--sa-fg-3);
  display: inline-block;
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
  flex-shrink: 0;
}
.kpi-toggle[data-collapsed="true"] .kpi-chevron { transform: rotate(-90deg); }

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  overflow: hidden;
  max-height: 420px;
  opacity: 1;
  margin-top: 8px;
  transition: max-height 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease, margin-top 200ms ease;
}
.kpi-grid[data-collapsed="true"] {
  max-height: 0;
  opacity: 0;
  margin-top: 0;
  pointer-events: none;
}
@media (max-width: 560px) {
  .kpi-grid { grid-template-columns: 1fr; }
}
.kpi-card {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.kpi-label { font-size: 11px; color: var(--sa-fg-2); font-weight: 500; }
.kpi-value { font-size: 17px; font-weight: 650; letter-spacing: -0.02em; }
.kpi-sub { font-size: 11px; color: var(--sa-fg-3); word-break: break-word; }

.attention-banner {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--sa-warn-bg);
  border: 1px solid rgba(251, 191, 36, 0.28);
  color: var(--sa-warn-fg);
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, opacity 140ms ease;
}
.attention-banner:hover { border-color: var(--sa-warn-fg); }
.attention-banner-main { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-width: 0; flex: 1; }
.attention-banner-prompt {
  font-size: 11.5px;
  opacity: 0.9;
  max-width: 100%;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.attention-banner-cta { font-size: 11.5px; font-weight: 600; white-space: nowrap; flex-shrink: 0; }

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
  background: var(--sa-muted-bg);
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
.team-sub { font-size: 11.5px; color: var(--sa-fg-2); }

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
.option-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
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
.badge[data-status="running"], .badge[data-status="verifying"], .badge[data-status="completed"], .badge[data-status="sent"] {
  background: var(--sa-ok-bg); color: var(--sa-ok-fg);
}
.badge[data-status="failed"], .badge[data-status="needs_reconcile"], .badge[data-status="cancelled"] {
  background: var(--sa-err-bg); color: var(--sa-err-fg);
}
.badge[data-status="waiting"], .badge[data-status="paused"], .badge[data-status="pause_requested"], .badge[data-status="pending"] {
  background: var(--sa-warn-bg); color: var(--sa-warn-fg);
}

.ticket-title { font-weight: 550; font-size: 12.5px; word-break: break-word; overflow-wrap: anywhere; }
.ticket-meta { font-size: 11.5px; color: var(--sa-fg-2); word-break: break-word; overflow-wrap: anywhere; }
.team-sub { font-size: 11.5px; color: var(--sa-fg-2); word-break: break-word; overflow-wrap: anywhere; }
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
.receipt-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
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

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`

const PANEL_SCRIPT = String.raw`
(function () {
  const NO_WORKSPACE = 'sa:no-workspace';
  const NO_WORKSPACE_LABEL = '无目录会话';
  const PROTOCOL_VERSION = '2026-01-26';
  const TERMINAL = { completed: true, cancelled: true };
  const INACTIVE = { completed: true, cancelled: true, failed: true, paused: true };
  const RESUMABLE = { paused: true, failed: true, needs_reconcile: true };
  const UNSAFE_ID = /[\s"'$&|;<>\\\u0000-\u001f\u007f]/;
  const TAB_KEYS = ['overview', 'tickets', 'sessions', 'outbox'];

  const state = {
    surface: '',
    workspace: '',
    all: false,
    tab: 'overview',
    kpiCollapsed: true,
    spotlightCollapsed: false,
    showIdleSessions: false,
    seenAttentionIds: {},
    focusAttentionId: '',
    resolvingIds: {},
    attentionDrafts: {},
    attentionHints: {},
    data: null,
    details: {},
    error: '',
    hostCapabilities: null,
    updatedAt: '',
    lastFingerprint: '',
    lastUiKey: ''
  };
  let domRefs = {
    timeEl: null,
    tabButtons: {},
    tabPanels: {},
    kpiToggleEl: null,
    kpiSummaryEl: null
  };
  const pending = {};
  let nextId = 1;
  const root = document.getElementById('app');

  function formatWorkspaceLabel(workspace) {
    if (workspace === NO_WORKSPACE) return NO_WORKSPACE_LABEL;
    const parts = String(workspace).split('/');
    return parts[parts.length - 1] || String(workspace);
  }

  function formatTriggerRef(eventRef) {
    const raw = String(eventRef || '');
    if (raw.indexOf('event:') === 0) {
      return 'event:' + raw.slice(6, 14);
    }
    return raw.slice(0, 8);
  }

  function takeoverCommand(poolKey, threadId) {
    if (!threadId || UNSAFE_ID.test(threadId) || threadId.indexOf(String.fromCharCode(96)) !== -1) return null;
    if (poolKey === 'codex-cli') return 'codex resume ' + threadId;
    if (poolKey === 'agy-cli') return 'super-agent takeover ' + threadId;
    return 'agy --conversation ' + threadId;
  }

  function stripMachinePrefix(text) {
    return String(text || '')
      .trim()
      .replace(/^\[\s*T-\d+\s*\|\s*kind=(?:approval|question)\s*\|\s*gen=\d+\s*\|\s*ws=[^\]]+\]\s*/i, '')
      .replace(/^工单\s+T-\d+\s+/, '');
  }

  function formatTicketStatusLabel(status) {
    const map = {
      running: '运行中',
      waiting: '待确认',
      needs_reconcile: '需人工核对',
      paused: '已暂停',
      completed: '已完成',
      failed: '已失败',
      cancelled: '已取消',
      queued: '排队中',
      launching: '启动中',
      verifying: '验收中',
      pause_requested: '暂停中',
      cancel_requested: '取消中'
    };
    return map[status] || String(status || '');
  }

  function formatOutboxStatusLabel(status) {
    const map = { sent: '已回投', pending: '待回投', withdrawn: '已撤回' };
    return map[status] || String(status || '');
  }

  function formatOutboxKindLabel(kind) {
    const map = { reply: '结果', notice: '通知', question: '提问' };
    return map[kind] || String(kind || '');
  }

  function formatApprovalOptionLabel(optText) {
    const map = {
      allow_once: '允许一次',
      allow_always: '始终允许',
      reject_once: '拒绝本次',
      reject_always: '始终拒绝'
    };
    return map[optText] || optText;
  }

  function formatPoolCompactTokens(usage) {
    if (!usage) return '未上报';
    const compact = formatCompactTokens(usage);
    const input = Number(usage.inputTokens || 0);
    const cached = Number(usage.cachedInputTokens || 0);
    if (input > 0 && cached > 0) {
      return compact + '（缓存 ' + Math.round((cached / input) * 100) + '%）';
    }
    return compact;
  }

  function isTicketTerminal(status) {
    return status === 'completed' || status === 'cancelled' || status === 'failed';
  }

  function ticketNumericId(id) {
    const m = /^T-(\d+)$/i.exec(String(id || ''));
    return m ? Number(m[1]) : 0;
  }

  function sortTicketsForDisplay(tickets) {
    return tickets.slice().sort(function (a, b) {
      const aTerm = isTicketTerminal(a.status) ? 1 : 0;
      const bTerm = isTicketTerminal(b.status) ? 1 : 0;
      if (aTerm !== bTerm) return aTerm - bTerm;
      const aTime = String(a.updatedAt || a.checkpointAt || a.createdAt || '');
      const bTime = String(b.updatedAt || b.checkpointAt || b.createdAt || '');
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return ticketNumericId(b.id) - ticketNumericId(a.id);
    });
  }

  function formatCompactTokens(usage) {
    if (!usage) return '未上报';
    const n = Number(usage.totalTokens || 0);
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M tok';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k tok';
    return n + ' tok';
  }

  function formatTokenUsageText(usage) {
    if (!usage) return '未上报';
    const uncached = Math.max(0, Number(usage.inputTokens || 0) - Number(usage.cachedInputTokens || 0));
    const hitRate = usage.inputTokens > 0 ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 100) : 0;
    const parts = ['new in ' + uncached, 'cached ' + usage.cachedInputTokens + ' (' + hitRate + '%)', 'out ' + usage.outputTokens];
    if (usage.reasoningOutputTokens > 0) parts.push('reason ' + usage.reasoningOutputTokens);
    const cost = typeof usage.costUsd === 'number' ? ' · $' + Number(usage.costUsd).toFixed(4) : '';
    const subTotal = usage.subagentTokenUsage && Number(usage.subagentTokenUsage.totalTokens || 0) > 0
      ? Number(usage.subagentTokenUsage.totalTokens)
      : 0;
    const workerTotal = usage.workerTokenUsage && typeof usage.workerTokenUsage.totalTokens === 'number'
      ? Number(usage.workerTokenUsage.totalTokens)
      : Math.max(0, Number(usage.totalTokens || 0) - subTotal);
    const splitSuffix = subTotal > 0 ? ' [Worker ' + workerTotal + ' + Subagent ' + subTotal + ']' : '';
    return usage.totalTokens + ' tok (' + parts.join(' / ') + ')' + splitSuffix + cost;
  }

  function nowClock() {
    const d = new Date();
    const hh = ('0' + d.getHours()).slice(-2);
    const mm = ('0' + d.getMinutes()).slice(-2);
    const ss = ('0' + d.getSeconds()).slice(-2);
    return hh + ':' + mm + ':' + ss;
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function isFormFocused() {
    if (typeof document === 'undefined' || !document.activeElement) return false;
    const tag = String(document.activeElement.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'SELECT';
  }

  function currentUiKey() {
    const detailKeys = Object.keys(state.details).sort().map(function (id) {
      const d = state.details[id];
      const count = d && d.items ? d.items.length : 0;
      const next = d && d.nextOffset !== undefined ? d.nextOffset : '';
      return id + ':' + count + ':' + next;
    }).join(',');
    return state.surface + '|' + state.workspace + '|' + (state.all ? '1' : '0') + '|' + (state.showIdleSessions ? '1' : '0') + '|' + detailKeys;
  }

  function snapshotFingerprint(data) {
    try { return JSON.stringify(data); } catch (e) { return String(Date.now()); }
  }

  function post(message) { window.parent.postMessage(message, '*'); }

  function request(method, params) {
    return new Promise(function (resolve, reject) {
      const id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: '2.0', id: id, method: method, params: params });
    });
  }

  function notify(method, params) { post({ jsonrpc: '2.0', method: method, params: params }); }

  function notifySizeChanged() {
    try { notify('ui/notifications/size-changed', { height: document.documentElement.scrollHeight }); } catch (error) {}
  }

  function callTool(name, args) {
    return request('tools/call', { name: name, arguments: args }).then(function (result) {
      if (result && result.isError) {
        const text = result.content && result.content[0] && result.content[0].text;
        throw new Error(text || name + ' 调用失败');
      }
      return result;
    });
  }

  function applyHostContext(ctx) {
    if (!ctx) return;
    const rootStyle = document.documentElement.style;
    if (ctx.theme) rootStyle.setProperty('color-scheme', ctx.theme);
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) {
      Object.keys(vars).forEach(function (key) {
        if (key.indexOf('--') === 0 && typeof vars[key] === 'string') rootStyle.setProperty(key, vars[key]);
      });
    }
  }

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.method === undefined && message.id !== undefined) {
      const entry = pending[message.id];
      if (!entry) return;
      delete pending[message.id];
      if (message.error) entry.reject(new Error(message.error.message || 'JSON-RPC 错误'));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-result') {
      const structured = message.params && message.params.structuredContent;
      if (structured && typeof structured.focusAttentionId === 'string' && structured.focusAttentionId) {
        state.focusAttentionId = structured.focusAttentionId;
        state.spotlightCollapsed = false;
      }
      if (structured && Array.isArray(structured.tickets)) acceptData(structured, false, false);
    } else if (message.method === 'ui/notifications/host-context-changed') {
      applyHostContext(message.params);
    } else if (message.method === 'ping' && message.id !== undefined) {
      post({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (message.id !== undefined) {
      post({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
  });

  function h(tag, attrs) {
    const el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        const value = attrs[key];
        if (key === 'text') el.textContent = value;
        else if (key === 'className') el.className = value;
        else if (key === 'disabled') el.disabled = value;
        else el.setAttribute(key, value);
      });
    }
    for (let i = 2; i < arguments.length; i++) {
      if (arguments[i]) el.append(arguments[i]);
    }
    return el;
  }

  function button(label, action, onClick, extra) {
    const attrs = { text: label, type: 'button', 'data-action': action };
    if (extra) Object.keys(extra).forEach(function (key) { attrs[key] = extra[key]; });
    const el = h('button', attrs);
    el.addEventListener('click', onClick);
    return el;
  }

  function currentArgs() {
    if (state.all) return { all: true };
    const args = {};
    if (state.surface) args.surface = state.surface;
    if (state.workspace) args.workspace = state.workspace;
    return args;
  }

  function switchTab(nextTab) {
    if (TAB_KEYS.indexOf(nextTab) === -1) return;
    state.tab = nextTab;
    TAB_KEYS.forEach(function (key) {
      const active = key === nextTab;
      if (domRefs.tabButtons[key]) {
        domRefs.tabButtons[key].setAttribute('data-active', active ? 'true' : 'false');
        domRefs.tabButtons[key].setAttribute('aria-selected', active ? 'true' : 'false');
      }
      if (domRefs.tabPanels[key]) {
        domRefs.tabPanels[key].setAttribute('data-tab-hidden', active ? 'false' : 'true');
      }
    });
    notifySizeChanged();
  }

  function toggleKpi() {
    state.kpiCollapsed = !state.kpiCollapsed;
    const collapsedStr = state.kpiCollapsed ? 'true' : 'false';
    if (domRefs.kpiToggleEl) {
      domRefs.kpiToggleEl.setAttribute('data-collapsed', collapsedStr);
      domRefs.kpiToggleEl.setAttribute('aria-expanded', state.kpiCollapsed ? 'false' : 'true');
    }
    if (domRefs.kpiSummaryEl) {
      domRefs.kpiSummaryEl.setAttribute('data-collapsed', collapsedStr);
    }
    notifySizeChanged();
  }

  function acceptData(data, forceRender, fromBackground) {
    const fp = snapshotFingerprint(data);
    const uiKey = currentUiKey();
    const hadError = Boolean(state.error);
    const hadData = Boolean(state.data);
    const unchanged = hadData && !hadError && fp === state.lastFingerprint && uiKey === state.lastUiKey;
    state.updatedAt = nowClock();

    if (unchanged && !forceRender) {
      state.data = data;
      if (domRefs.timeEl) domRefs.timeEl.textContent = '更新于 ' + state.updatedAt;
      return;
    }
    if (fromBackground && isFormFocused()) return;

    state.data = data;
    state.error = '';
    state.lastFingerprint = fp;
    state.lastUiKey = uiKey;
    render();
  }

  function refresh(fromBackground, forceRender) {
    return callTool('sa_status', currentArgs()).then(function (result) {
      acceptData(result.structuredContent, Boolean(forceRender), Boolean(fromBackground));
    }).catch(function (error) {
      const msg = (error && error.message) ? String(error.message) : String(error);
      if (fromBackground && isFormFocused()) return;
      if (state.error === msg) return;
      state.error = msg;
      render();
    });
  }

  function resolveMutationRevision(args, attention) {
    if (args.targetTicketId) {
      const targetCand = attention && Array.isArray(attention.ambiguousCandidates)
        ? attention.ambiguousCandidates.find(function (c) { return c.ticketId === args.targetTicketId; })
        : null;
      if (targetCand && typeof targetCand.foregroundRevision === 'number') return targetCand.foregroundRevision;
      const targetTicket = (state.data.tickets || []).find(function (item) { return item.id === args.targetTicketId; });
      if (targetTicket && typeof targetTicket.foregroundRevision === 'number') return targetTicket.foregroundRevision;
    }
    if (attention && Array.isArray(attention.ambiguousCandidates) && attention.ambiguousCandidates.length > 0) {
      const pool = attention.ambiguousCandidates.filter(function (c) { return c.heldByCaller !== false; });
      const candidates = pool.length > 0 ? pool : attention.ambiguousCandidates;
      let maxRev = 0;
      candidates.forEach(function (c) {
        if (typeof c.foregroundRevision === 'number' && c.foregroundRevision > maxRev) maxRev = c.foregroundRevision;
      });
      return maxRev;
    }
    const ticket = (state.data.tickets || []).find(function (item) { return item.id === (args.id || (attention && attention.ticketId)); });
    return ticket && typeof ticket.foregroundRevision === 'number' ? ticket.foregroundRevision : 0;
  }

  function mutate(name, args) {
    const payload = { opId: uuid() };
    const attId = args.attentionId ? String(args.attentionId) : '';
    if (name === 'sa_resolve_attention' && attId) {
      if (state.resolvingIds[attId]) return Promise.resolve();
      state.resolvingIds[attId] = true;
      render();
    }
    const attention = attId && (state.data.attentions || []).find(function (item) { return item.id === attId; });
    const rev = resolveMutationRevision(args, attention);
    if (rev > 0) payload.foregroundRevision = rev;
    Object.keys(args).forEach(function (key) { payload[key] = args[key]; });
    return callTool(name, payload).then(function () {
      if (attId) {
        delete state.resolvingIds[attId];
        delete state.attentionDrafts[attId];
        delete state.attentionHints[attId];
        if (state.focusAttentionId === attId) state.focusAttentionId = '';
      }
      return refresh(false, true);
    }).catch(function (error) {
      if (attId) delete state.resolvingIds[attId];
      let msg = (error && error.message) ? String(error.message) : String(error);
      if (msg.indexOf('not found') !== -1 || msg.indexOf('permission_denied') !== -1) {
        msg += '（宿主 MCP 工具列表仍为旧缓存，请在 MCP 设置中刷新 super-agent 或重启客户端后重试）';
      }
      state.error = msg;
      render();
    });
  }

  function loadDetails(ticket, offset) {
    return callTool('sa_read', { ref: ticket.ref, offset: offset, limit: 10 }).then(function (result) {
      const page = result.structuredContent;
      let previous = [];
      if (offset !== 0 && state.details[ticket.id]) previous = state.details[ticket.id].items;
      state.details[ticket.id] = { items: previous.concat(page.items), nextOffset: page.nextOffset };
      render();
    }).catch(function (error) {
      state.error = error.message;
      render();
    });
  }

  function toggleDetails(ticket) {
    if (state.details[ticket.id]) {
      delete state.details[ticket.id];
      render();
      return;
    }
    loadDetails(ticket, 0);
  }

  function openDirectory(path) {
    request('com.google.antigravity/toggle-aux-pane', { tabType: 'fileView', uri: 'file://' + path }).catch(function () {});
  }

  function resolveEffectiveSurfaceMode(policy, surface) {
    if (!policy) return 'passthrough';
    const override = policy.surfaces && policy.surfaces[surface] ? policy.surfaces[surface] : 'inherit';
    return override === 'inherit' ? (policy.defaultMode || 'passthrough') : override;
  }

  function computeMetrics(data, receipts) {
    const tickets = data.tickets || [];
    const pools = data.pools || [];
    const routers = data.routerSessions || [];
    const SLOT_HOLDING = { launching: 1, running: 1, verifying: 1, pause_requested: 1, cancel_requested: 1 };
    const activeRouters = routers.filter(function (s) { return s.status === 'active'; });
    const doneCount = tickets.filter(function (t) { return t.status === 'completed'; }).length;
    const activeCount = tickets.filter(function (t) { return !INACTIVE[t.status]; }).length;
    const heldSlots = tickets.filter(function (t) {
      return typeof t.holdsSlot === 'boolean' ? t.holdsSlot : Boolean(SLOT_HOLDING[t.status]);
    }).length;
    const reconcileCount = tickets.filter(function (t) { return t.status === 'needs_reconcile'; }).length;
    const usedSlots = pools.reduce(function (acc, p) { return acc + Number(p.activeSlots || 0); }, 0);
    const totalSlots = pools.reduce(function (acc, p) { return acc + Number(p.maxWorkers || 0); }, 0);
    const queuedSlots = pools.reduce(function (acc, p) { return acc + Number(p.queuedCount || 0); }, 0);
    const sentCount = receipts.filter(function (r) { return r.status === 'sent'; }).length;
    return {
      tickets: tickets,
      pools: pools,
      routers: routers,
      activeRouters: activeRouters,
      doneCount: doneCount,
      activeCount: activeCount,
      heldSlots: heldSlots,
      reconcileCount: reconcileCount,
      usedSlots: usedSlots,
      totalSlots: totalSlots,
      queuedSlots: queuedSlots,
      sentCount: sentCount
    };
  }

  function renderHeader() {
    let connState = 'connecting';
    let connLabel = '连接中…';
    let connTitle = '正在连接 Coordinator';
    if (state.error) {
      connState = 'error';
      connLabel = '连接异常';
      connTitle = '连接异常';
    } else if (state.data) {
      connState = 'live';
      connLabel = 'Live';
      connTitle = 'Coordinator 运行中';
    }
    const pill = h('span', { className: 'conn-pill', 'data-conn': connState, title: connTitle },
      h('span', { className: 'pulse-dot' }),
      h('span', { text: connLabel }));
    const timeEl = h('span', {
      className: 'top-time',
      'data-role': 'updated-at',
      text: state.updatedAt ? ('更新于 ' + state.updatedAt) : ''
    });
    domRefs.timeEl = timeEl;
    return h('div', { className: 'topbar', 'data-role': 'topbar' },
      h('div', { className: 'brand' }, h('h1', { text: 'Super Agent' })),
      h('div', { className: 'top-meta' },
        pill,
        timeEl,
        button('刷新', 'refresh', function () { refresh(false, true); }, { className: 'compact ghost' })));
  }

  function renderTabBar(counts, attentionCount, activeCount, reconcileCount) {
    const bar = h('nav', { className: 'tab-bar', 'data-role': 'tab-bar', role: 'tablist' });
    const defs = [
      { key: 'overview', label: '总览', count: null, alert: false, running: 0 },
      { key: 'tickets', label: '工单', count: counts.tickets, alert: attentionCount > 0 || reconcileCount > 0, running: activeCount },
      { key: 'sessions', label: '会话', count: counts.sessions, alert: false, running: 0 },
      { key: 'outbox', label: '回执', count: counts.outbox, alert: false, running: 0 }
    ];
    domRefs.tabButtons = {};
    defs.forEach(function (def) {
      const active = state.tab === def.key;
      const btn = h('button', {
        type: 'button',
        role: 'tab',
        className: 'tab-btn',
        'data-tab': def.key,
        'data-active': active ? 'true' : 'false',
        'aria-selected': active ? 'true' : 'false'
      },
      h('span', { text: def.label }),
      def.count !== null ? h('span', { className: 'tab-count', text: String(def.count) }) : null,
      def.running > 0 ? h('span', { className: 'pulse-dot', 'data-tone': 'ok', 'data-pulse': 'true', title: '运行中 ' + def.running }) : null,
      def.alert ? h('span', { className: 'tab-alert-dot', title: attentionCount > 0 ? '存在待审批 Attention' : '存在需人工核对工单' }) : null);
      btn.addEventListener('click', function () { switchTab(def.key); });
      domRefs.tabButtons[def.key] = btn;
      bar.append(btn);
    });
    return bar;
  }

  function renderScopeBanner(data, m) {
    const hiddenRunning = Math.max(0, m.usedSlots - m.heldSlots);
    const filter = data && data.filter;
    const serverScoped = Boolean(filter && !filter.all && (filter.surface || filter.workspace));
    if (hiddenRunning <= 0 && !(serverScoped && !state.surface && !state.workspace && !state.all)) {
      return null;
    }
    const parts = [];
    if (hiddenRunning > 0) {
      parts.push('当前筛选范围外有 ' + hiddenRunning + ' 个运行中任务');
    }
    if (serverScoped) {
      const scopeTags = [];
      if (filter.surface) scopeTags.push(String(filter.surface));
      if (filter.workspace) scopeTags.push(formatWorkspaceLabel(filter.workspace));
      parts.push('当前视图范围：' + scopeTags.join(' · '));
    }
    const showAllBtn = button('显示全部', 'show-all-scope', function () {
      state.all = true;
      state.surface = '';
      state.workspace = '';
      switchTab('tickets');
      refresh(false, true);
    }, { className: 'compact primary', 'data-action': 'show-all-scope' });
    return h('section', { className: 'diag-banner', 'data-role': 'scope-banner' },
      h('div', { className: 'row between' },
        h('span', { text: parts.join('（') + (hiddenRunning > 0 && serverScoped ? '）' : '') }),
        showAllBtn));
  }

  function renderPolicyCard(data) {
    const policy = (data && data.policy) || {
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' }
    };
    const isDefaultAuto = policy.defaultMode === 'auto-route';
    const toggleLabel = isDefaultAuto ? '自动路由: 已启用' : '自动路由: 原生直通';
    const toggleActionLabel = isDefaultAuto ? '切回原生直通' : '开启默认自动路由';
    const heroTitle = isDefaultAuto ? '三端自动路由门控已开启' : '当前默认原生直通，按需切换自动路由';
    const heroDesc = isDefaultAuto
      ? '前台新发话默认进入只读 Router 执行 Eval 拆单与并发调度，不撤销既有 Mandate。'
      : '默认由宿主原生直通执行；开启后新发话自动经只读 Router 拆单并独立分账核算 Token。';

    const defaultBadge = h('span', {
      className: 'badge',
      'data-role': 'policy-default-badge',
      'data-status': isDefaultAuto ? 'running' : 'paused',
      text: toggleLabel
    });
    const toggleBtn = button(toggleActionLabel, 'toggle-default-policy', function () {
      mutate('sa_policy', {
        action: 'set',
        defaultMode: isDefaultAuto ? 'passthrough' : 'auto-route'
      });
    }, { className: isDefaultAuto ? 'compact' : 'compact primary' });

    const surfacesBox = h('div', { className: 'policy-surfaces' });
    ['agy-app', 'agy-cli', 'codex-cli'].forEach(function (surf) {
      const mode = (policy.surfaces && policy.surfaces[surf]) || 'inherit';
      const effLabel = isDefaultAuto ? '自动路由' : '原生直通';
      const sel = h('select', { 'data-role': 'surface-policy', 'data-surface': surf });
      sel.append(h('option', { value: 'inherit', text: surf + ': 跟随默认（' + effLabel + '）' }));
      sel.append(h('option', { value: 'auto-route', text: surf + ': 自动路由（覆盖）' }));
      sel.append(h('option', { value: 'passthrough', text: surf + ': 原生直通（覆盖）' }));
      sel.value = mode;
      sel.addEventListener('change', function () {
        mutate('sa_policy', { action: 'set', surface: surf, mode: sel.value });
      });
      surfacesBox.append(sel);
    });

    return h('section', { className: 'policy-card', 'data-role': 'policy-bar' },
      h('div', { className: 'policy-top' },
        h('span', { className: 'eyebrow', text: 'POLICY · AUTO-ROUTE GATE' }),
        h('div', { className: 'row' }, defaultBadge, toggleBtn)),
      h('div', { className: 'policy-title', text: heroTitle }),
      h('div', { className: 'policy-desc', text: heroDesc }),
      surfacesBox);
  }

  function renderKpiAccordion(data, attentions, m) {
    const slotPct = m.totalSlots > 0 ? Math.min(100, Math.round((m.usedSlots / m.totalSlots) * 100)) : 0;
    const splitBase = (data.routerSelfTokenUsage || data.workerPoolTokenUsage)
      ? ('Router 协调 ' + formatCompactTokens(data.routerSelfTokenUsage) + ' + Worker 执行 ' + formatCompactTokens(data.workerPoolTokenUsage))
      : formatTokenUsageText(data.totalTokenUsage);
    const splitSub = data.watchdogTokenUsage
      ? (splitBase + ' + Watchdog ' + formatCompactTokens(data.watchdogTokenUsage))
      : splitBase;

    const collapsedStr = state.kpiCollapsed ? 'true' : 'false';
    let checkState = 'idle';
    let checkGlyph = '○';
    if (m.activeCount > 0) {
      checkState = 'active';
      checkGlyph = '●';
    } else if (m.tickets.length > 0 && m.doneCount === m.tickets.length) {
      checkState = 'ok';
      checkGlyph = '✓';
    }

    let summaryHead = '暂无活跃工单';
    if (m.tickets.length > 0) {
      if (m.activeCount > 0) summaryHead = '运行中 ' + m.activeCount + ' · 已完成 ' + m.doneCount + ' / ' + m.tickets.length + ' 工单';
      else summaryHead = m.doneCount + ' / ' + m.tickets.length + ' 工单已完成';
    }
    const summaryMeta = '槽位 ' + m.usedSlots + '/' + m.totalSlots + ' · 总消耗 ' + formatCompactTokens(data.totalTokenUsage);

    const toggleBtn = h('button', {
      type: 'button',
      className: 'kpi-toggle',
      'data-action': 'toggle-kpi',
      'data-collapsed': collapsedStr,
      'aria-expanded': state.kpiCollapsed ? 'false' : 'true'
    },
    h('span', { className: 'kpi-toggle-left' },
      h('span', { className: 'kpi-check', 'data-state': checkState, text: checkGlyph }),
      h('span', { className: 'kpi-toggle-text', text: summaryHead }),
      h('span', { className: 'kpi-toggle-meta', text: summaryMeta })),
    h('span', { className: 'kpi-chevron', text: '▾' }));
    toggleBtn.addEventListener('click', toggleKpi);

    const kpiGrid = h('section', {
      className: 'kpi-grid',
      'data-role': 'kpi-summary',
      'data-collapsed': collapsedStr
    },
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '活跃会话与工单' }),
      h('div', { className: 'kpi-value', text: m.activeCount + ' / ' + m.tickets.length }),
      h('span', { className: 'kpi-sub', text: '活跃 Router: ' + m.activeRouters.length + ' · 待审批 Attention: ' + attentions.length })),
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '并发槽位' }),
      h('div', { className: 'kpi-value', text: m.usedSlots + ' / ' + m.totalSlots }),
      h('div', { className: 'bar-track' }, h('div', { className: 'bar-fill', style: 'width:' + slotPct + '%' })),
      h('span', { className: 'kpi-sub', text: '排队中: ' + m.queuedSlots })),
    h('div', { className: 'kpi-card' },
      h('span', { className: 'kpi-label', text: '全机 Token 总消耗' }),
      h('div', { className: 'kpi-value', text: formatCompactTokens(data.totalTokenUsage) }),
      h('span', { className: 'kpi-sub', text: splitSub })));

    domRefs.kpiToggleEl = toggleBtn;
    domRefs.kpiSummaryEl = kpiGrid;

    return h('div', { className: 'kpi-accordion' }, toggleBtn, kpiGrid);
  }

  function renderNeedsReconcileBanner(tickets) {
    const reconcileList = (Array.isArray(tickets) ? tickets : []).filter(function (t) {
      return t && t.status === 'needs_reconcile';
    });
    if (reconcileList.length === 0) return null;
    const list = h('div', { className: 'spotlight-list' });
    reconcileList.forEach(function (ticket) {
      const label = ticket.title || ticket.id;
      const reason = stripMachinePrefix(ticket.waitReason) || '请核对执行状态';
      const card = h('div', {
        className: 'spotlight-card',
        'data-role': 'needs-reconcile-card',
        'data-ticket-id': ticket.id
      },
      h('div', { className: 'row between' },
        h('div', { className: 'row' },
          h('strong', { text: label }),
          h('span', { className: 'badge', 'data-status': 'needs_reconcile', text: '需人工核对' }))),
      h('div', { className: 'spotlight-prompt', text: reason }),
      h('div', { className: 'row' },
        button('恢复重试', 'reconcile-resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }, { className: 'compact primary' }),
        button('取消释放', 'reconcile-cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }, { className: 'compact danger' }),
        button('前往工单', 'jump-reconcile-tickets', function () { switchTab('tickets'); }, { className: 'compact' })));
      list.append(card);
    });
    return h('section', { className: 'approval-spotlight', 'data-role': 'needs-reconcile-banner' },
      h('div', { className: 'spotlight-head' },
        h('div', { className: 'row' },
          h('strong', { text: '需人工核对 (' + reconcileList.length + ')' }),
          h('span', { className: 'badge', 'data-status': 'needs_reconcile', text: String(reconcileList.length) }))),
      list);
  }

  function renderAttentionBanner(attentions) {
    if (attentions.length === 0) return null;
    const firstPrompt = attentions[0] && attentions[0].prompt ? String(attentions[0].prompt) : '';
    const banner = h('button', {
      type: 'button',
      className: 'attention-banner',
      'data-action': 'jump-attentions'
    },
    h('span', { className: 'attention-banner-main' },
      h('span', { className: 'pulse-dot', 'data-pulse': 'true', 'data-tone': 'warn' }),
      h('strong', { text: '待审批 Attention (' + attentions.length + ')' }),
      firstPrompt ? h('span', { className: 'attention-banner-prompt', text: firstPrompt }) : null),
    h('span', { className: 'attention-banner-cta', text: '前往处理 ›' }));
    banner.addEventListener('click', function () { switchTab('tickets'); });
    return banner;
  }

  function renderPools(data, m) {
    const pools = m.pools;
    const poolUsageSummary = data.workerPoolTokenUsage !== undefined ? data.workerPoolTokenUsage : data.totalTokenUsage;
    const box = h('section', { className: 'section', 'data-role': 'pools' },
      h('div', { className: 'section-head' },
        h('h2', { text: '双执行池占用（AGY CLI / Codex CLI）' }, h('span', { className: 'count-pill', text: String(pools.length) })),
        h('span', { className: 'ticket-meta', title: formatTokenUsageText(poolUsageSummary), text: 'Worker 池汇总: ' + formatPoolCompactTokens(poolUsageSummary) })));

    if (pools.length === 0) {
      box.append(h('div', { className: 'inline-hint', text: '暂无并发池数据' }));
      return box;
    }

    const list = h('div', { className: 'pool-list' });
    pools.forEach(function (pool) {
      const active = Number(pool.activeSlots || 0);
      const maxW = Number(pool.maxWorkers || 0);
      const pct = maxW > 0 ? Math.min(100, Math.round((active / maxW) * 100)) : 0;
      let tone = 'idle';
      if (pool.rateLimited) tone = 'warn';
      else if (active > 0) tone = 'ok';
      const pulsing = active > 0 && !pool.rateLimited;
      const activatePool = function () {
        state.all = false;
        state.surface = pool.poolKey;
        switchTab('tickets');
        refresh(false, true);
      };
      const row = h('div', {
        className: 'pool-row',
        role: 'button',
        tabindex: '0',
        'data-pool': pool.poolKey,
        'data-pool-state': tone
      },
      h('div', { className: 'pool-left' },
        h('span', { className: 'pulse-dot', 'data-tone': tone, 'data-pulse': pulsing ? 'true' : 'false' }),
        h('div', { className: 'pool-info' },
          h('span', { className: 'pool-name', text: pool.poolKey }),
          h('span', {
            className: 'pool-meta',
            title: formatTokenUsageText(pool.tokenUsage),
            text: '排队 ' + pool.queuedCount + (pool.rateLimited ? ' · 冷却中（宿主余额未知）' : '') + (pool.legacyDrainingCount > 0 ? ' · 旧App退场 ' + pool.legacyDrainingCount : '') + ' · Token: ' + formatPoolCompactTokens(pool.tokenUsage)
          }))),
      h('div', { className: 'pool-right' },
        h('div', { className: 'bar-track pool-track' },
          h('div', {
            className: 'bar-fill',
            'data-role': 'pool-bar',
            'data-warn': pool.rateLimited ? 'true' : 'false',
            'data-active': active > 0 ? 'true' : 'false',
            style: 'width:' + pct + '%'
          })),
        h('span', { className: 'pool-slots', text: '本地占用 ' + active + '/' + maxW + '（非余额）' }),
        h('span', { className: 'pool-arrow', text: '›' })));

      row.addEventListener('click', activatePool);
      row.addEventListener('keydown', function (event) {
        if (event && (event.key === 'Enter' || event.key === ' ')) activatePool();
      });
      list.append(row);
    });
    box.append(list);
    return box;
  }

  function renderTeamSection(m) {
    const coordStatus = state.error ? '连接异常' : 'Coordinator 运行中';
    const coordSub = state.error
      ? '守护进程响应异常，可点击右上角刷新重试'
      : ('活跃 Worker ' + m.usedSlots + ' · 接入 Router ' + m.routers.length + ' · 协调与账本常驻在线');

    const coordCard = h('div', { className: 'team-card', 'data-role': 'coordinator-card' },
      h('div', { className: 'pixel-frame' },
        h('div', { className: 'pixel-sprite' }, h('div', { className: 'pixel-art pixel-coordinator' }))),
      h('div', { className: 'team-card-body' },
        h('div', { className: 'team-title-row' },
          h('span', { className: 'team-name', text: 'Coordinator' }),
          h('span', { className: 'badge', 'data-status': state.error ? 'failed' : 'running', text: coordStatus })),
        h('span', { className: 'team-sub', text: coordSub })));

    const stack = h('div', { className: 'team-stack' }, coordCard);
    if (m.activeRouters.length > 0) {
      const lead = m.activeRouters[0];
      const preview = h('button', { type: 'button', className: 'team-card interactive', 'data-action': 'jump-sessions' },
        h('div', { className: 'row' },
          h('div', { className: 'pixel-frame sm' },
            h('div', { className: 'pixel-sprite sm' }, h('div', { className: 'pixel-art pixel-router' }))),
          h('div', { className: 'team-card-body' },
            h('div', { className: 'team-title-row' },
              h('span', { className: 'pulse-dot', 'data-tone': 'ok', 'data-pulse': 'true' }),
              h('span', { className: 'team-name', text: '活跃 Router 会话 (' + m.activeRouters.length + ')' })),
            h('span', {
              className: 'team-sub',
              text: lead.surface + ' · ' + formatWorkspaceLabel(lead.workspace) + ' · ' + (lead.title || '只读 Router 主会话')
            }))),
        h('span', { className: 'pool-arrow', text: '›' }));
      preview.addEventListener('click', function () { switchTab('sessions'); });
      stack.append(preview);
    }

    return h('section', { className: 'section', 'data-role': 'team-section' },
      h('div', { className: 'section-head' }, h('h2', { text: '协作角色' })),
      stack);
  }

  function renderFilters(data) {
    const surfaceSelect = h('select', { 'data-role': 'surface-filter' });
    [['', '全部接入端'], ['agy-app', 'agy-app'], ['agy-cli', 'agy-cli'], ['codex-cli', 'codex-cli']].forEach(function (pair) {
      surfaceSelect.append(h('option', { value: pair[0], text: pair[1] }));
    });
    surfaceSelect.value = state.surface;
    surfaceSelect.disabled = state.all;
    surfaceSelect.addEventListener('change', function () { state.surface = surfaceSelect.value; refresh(false, false); });

    const workspaceSelect = h('select', { 'data-role': 'workspace-filter' });
    workspaceSelect.append(h('option', { value: '', text: '全部工作目录' }));
    const workspaces = (data && data.workspaces) || [];
    const hasNoWorkspace = workspaces.indexOf(NO_WORKSPACE) !== -1;
    const noWorkspaceViable = state.surface === '' || state.surface === 'agy-app' || state.surface === 'agy-cli';
    if (hasNoWorkspace || noWorkspaceViable) {
      workspaceSelect.append(h('option', { value: NO_WORKSPACE, text: NO_WORKSPACE_LABEL }));
    }
    workspaces.filter(function (ws) { return ws !== NO_WORKSPACE; }).forEach(function (ws) {
      workspaceSelect.append(h('option', { value: ws, text: ws }));
    });
    workspaceSelect.value = state.workspace;
    workspaceSelect.disabled = state.all;
    workspaceSelect.addEventListener('change', function () { state.workspace = workspaceSelect.value; refresh(false, false); });

    const allBox = h('input', { type: 'checkbox', 'data-role': 'all-toggle' });
    allBox.checked = state.all;
    allBox.addEventListener('change', function () { state.all = allBox.checked; refresh(false, false); });

    const hasActiveFilter = Boolean(state.surface || state.workspace || state.all);
    const resetBtn = hasActiveFilter
      ? button('重置', 'reset-filters', function () {
          state.surface = '';
          state.workspace = '';
          state.all = false;
          refresh(false, true);
        }, { className: 'compact ghost', 'data-action': 'reset-filters' })
      : null;

    return h('header', { className: 'toolbar', 'data-role': 'filters' },
      surfaceSelect,
      workspaceSelect,
      h('label', { className: 'toggle-chip' }, allBox, h('span', { text: ' 全部范围 (--all)' })),
      resetBtn);
  }

  function attentionKindLabel(item, isAmbiguous) {
    if (isAmbiguous) return '多义路由';
    if (item.kind === 'approval') return '待审批';
    if (item.kind === 'question') return '待答复';
    if (item.kind === 'takeover_review_conflict') return '待确认改派';
    return String(item.kind || '待确认');
  }

  function classifyApprovalOption(optText) {
    const normalized = String(optText || '').trim().replace(/[。！!？?，,、；;]+$/g, '').trim();
    if (!normalized) return 'unknown';
    if (/^(?:allow_once|allow_always|approve_once|approve_always)$/i.test(normalized)) return 'allow';
    if (/^(?:reject_once|reject_always|deny_once|deny_always)$/i.test(normalized)) return 'deny';
    if (/^(?:reject|deny|cancel|abort|no|nope|refuse|disallow|disapprove|forbid|block|decline)(?:$|[\s_:-])|\b(?:do\s+not|don't|not)\s+(?:allow|approve|permit|accept|confirm|proceed)\b|reject_(?:once|always)|deny_(?:once|always)/i.test(normalized)) {
      return 'deny';
    }
    if (/(?:拒绝|否决|取消|驳回|打回|禁止|不予|不批准|不允许|不同意|不通过|不接受|不确认|不可|不要|不行|不放行|不执行|不得|暂不)|^否$/.test(normalized)) {
      return 'deny';
    }
    if (/^(?:allow|approve|yes|ok|okay|confirm|accept|permit)(?:$|[\s_:-](?:once|always|this|all|it)$)|^(?:允许|批准|同意|确认|放行|通过|准许|同意执行|允许一次|仅本次允许|始终允许|本次允许|允许本次)$/i.test(normalized)) {
      return 'allow';
    }
    return 'unknown';
  }

  function buildAttentionActions(item, isAmbiguous, busy) {
    const draft = state.attentionDrafts[item.id] || '';
    const savedHint = state.attentionHints[item.id] || '';
    const reply = h('input', { type: 'text', placeholder: '输入补充答复或审批备注…', 'data-role': 'attention-reply', value: draft, disabled: busy });
    reply.addEventListener('input', function () {
      state.attentionDrafts[item.id] = reply.value;
    });
    if (item.kind === 'takeover_review_conflict') {
      return h('div', { className: 'row' },
        button('授权改派到新体系', 'allow', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: true, decision: 'reassign' }); }, { className: 'compact primary', disabled: busy }),
        button('保留原体系复核', 'reply', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: true, decision: 'keep_original' }); }, { className: 'compact', disabled: busy }),
        button('暂保持暂停', 'deny', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: false, decision: 'keep_paused' }); }, { className: 'compact danger', disabled: busy }));
    }
    if (isAmbiguous) {
      const candidates = Array.isArray(item.ambiguousCandidates) && item.ambiguousCandidates.length > 0
        ? item.ambiguousCandidates
        : [{ ticketId: item.ticketId, title: '', surface: item.surface, clientSessionId: item.clientSessionId }];
      const leadCand = candidates[0] || {};
      const row = h('div', { className: 'row', 'data-role': 'ambiguous-actions' });
      candidates.forEach(function (cand) {
        const label = '转入 ' + cand.ticketId + (cand.title ? ' · ' + cand.title : '');
        const ownerPayload = {};
        if (cand.surface) ownerPayload.surface = cand.surface;
        if (cand.clientSessionId) ownerPayload.clientSessionId = cand.clientSessionId;
        row.append(button(label, 'route-candidate', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, allow: true, targetTicketId: cand.ticketId }, ownerPayload));
        }, { className: 'compact primary', 'data-target-ticket': cand.ticketId, disabled: busy }));
      });
      const fallbackOwner = {};
      if (leadCand.surface) fallbackOwner.surface = leadCand.surface;
      if (leadCand.clientSessionId) fallbackOwner.clientSessionId = leadCand.clientSessionId;
      row.append(
        button('暂不处理', 'defer', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, defer: true }, fallbackOwner));
        }, { className: 'compact', disabled: busy }),
        button('忽略事件', 'dismiss', function () {
          mutate('sa_resolve_attention', Object.assign({ attentionId: item.id, allow: false }, fallbackOwner));
        }, { className: 'compact danger', disabled: busy })
      );
      return row;
    }
    const wrap = h('div', { className: 'section' });
    const unknownHint = h('div', { className: 'inline-hint', 'data-role': 'approval-option-hint', hidden: !savedHint, text: savedHint });
    const isApproval = item.kind === 'approval';
    if (Array.isArray(item.options) && item.options.length > 0) {
      const pills = h('div', { className: 'option-pills', 'data-role': 'attention-options' });
      item.options.forEach(function (opt) {
        const optText = String(opt);
        if (isApproval) {
          const intent = classifyApprovalOption(optText);
          const btnClass = intent === 'allow' ? 'compact primary' : intent === 'deny' ? 'compact danger' : 'compact';
          pills.append(button(formatApprovalOptionLabel(optText), 'option', function () {
            if (intent === 'allow') {
              mutate('sa_resolve_attention', { attentionId: item.id, allow: true, reply: optText });
              return;
            }
            if (intent === 'deny') {
              mutate('sa_resolve_attention', { attentionId: item.id, allow: false, reply: optText });
              return;
            }
            reply.value = optText;
            const hintMsg = '选项「' + optText + '」含义未明确，请点击「允许」或「拒绝」确认';
            state.attentionDrafts[item.id] = optText;
            state.attentionHints[item.id] = hintMsg;
            unknownHint.hidden = false;
            unknownHint.textContent = hintMsg;
          }, {
            className: btnClass,
            'data-role': 'attention-option',
            'data-option-value': optText,
            'data-option-intent': intent,
            disabled: busy
          }));
        } else {
          pills.append(button(optText, 'option', function () {
            mutate('sa_resolve_attention', { attentionId: item.id, reply: optText });
          }, {
            className: 'compact',
            'data-role': 'attention-option',
            'data-option-value': optText,
            'data-option-intent': 'reply',
            disabled: busy
          }));
        }
      });
      wrap.append(pills);
    }
    wrap.append(unknownHint);
    wrap.append(h('div', { className: 'row' },
      button(busy ? '提交中…' : '允许', 'allow', function () {
        const note = reply.value.trim();
        mutate('sa_resolve_attention', note ? { attentionId: item.id, allow: true, reply: note } : { attentionId: item.id, allow: true });
      }, { className: 'compact primary', disabled: busy }),
      button('拒绝', 'deny', function () {
        const note = reply.value.trim();
        mutate('sa_resolve_attention', note ? { attentionId: item.id, allow: false, reply: note } : { attentionId: item.id, allow: false });
      }, { className: 'compact danger', disabled: busy }),
      reply,
      button('回复', 'reply', function () {
        const text = reply.value.trim();
        if (!text) return;
        if (isApproval) {
          const intent = classifyApprovalOption(text);
          if (intent === 'allow') {
            mutate('sa_resolve_attention', { attentionId: item.id, allow: true, reply: text });
            return;
          }
          if (intent === 'deny') {
            mutate('sa_resolve_attention', { attentionId: item.id, allow: false, reply: text });
            return;
          }
          const hintMsg = '输入「' + text + '」含义未明确，请点击「允许」或「拒绝」确认';
          state.attentionHints[item.id] = hintMsg;
          unknownHint.hidden = false;
          unknownHint.textContent = hintMsg;
          return;
        }
        mutate('sa_resolve_attention', { attentionId: item.id, reply: text });
      }, { className: 'compact', disabled: busy })));
    return wrap;
  }

  function renderAttention(item) {
    const isAmbiguous = Boolean(
      item.ambiguous
      || (typeof item.assignmentId === 'string' && item.assignmentId.indexOf('ambiguous-event:') === 0)
    );
    const busy = Boolean(state.resolvingIds[item.id]);
    const attentionTicket = (state.data.tickets || []).find(function (t) { return t.id === item.ticketId; });
    const attentionTitle = item.ticketTitle || (attentionTicket && attentionTicket.title) || '';
    const box = h('div', { className: 'attention', 'data-attention-id': item.id },
      h('div', { className: 'row' },
        h('strong', { text: attentionTitle || item.ticketId }),
        attentionTitle ? h('span', { className: 'badge muted', 'data-role': 'ticket-id', text: item.ticketId }) : null,
        h('span', { className: 'badge', 'data-status': 'waiting', text: attentionKindLabel(item, isAmbiguous) })),
      h('div', { className: 'spotlight-prompt', text: stripMachinePrefix(item.prompt) }));
    box.append(buildAttentionActions(item, isAmbiguous, busy));
    return box;
  }

  function renderApprovalSpotlight(attentions) {
    if (!attentions || attentions.length === 0) return null;
    const toggleLabel = state.spotlightCollapsed ? ('展开审批 (' + attentions.length + ')') : '收起';
    const box = h('section', { className: 'approval-spotlight', 'data-role': 'approval-spotlight' },
      h('div', { className: 'spotlight-head' },
        h('div', { className: 'row' },
          h('strong', { text: '应用内待审批与提问' }),
          h('span', { className: 'badge', 'data-status': 'waiting', text: String(attentions.length) })),
        button(toggleLabel, 'spotlight-toggle', function () {
          state.spotlightCollapsed = !state.spotlightCollapsed;
          render();
        }, { className: 'compact ghost', 'data-role': 'spotlight-toggle' })));
    if (!state.spotlightCollapsed) {
      const list = h('div', { className: 'spotlight-list' });
      attentions.forEach(function (item) {
        const isAmbiguous = Boolean(
          item.ambiguous
          || (typeof item.assignmentId === 'string' && item.assignmentId.indexOf('ambiguous-event:') === 0)
        );
        const busy = Boolean(state.resolvingIds[item.id]);
        const attentionTicket = (state.data.tickets || []).find(function (t) { return t.id === item.ticketId; });
        const attentionTitle = item.ticketTitle || (attentionTicket && attentionTicket.title) || '';
        const focused = state.focusAttentionId === item.id ? 'true' : 'false';
        const card = h('div', {
          className: 'spotlight-card',
          'data-role': 'spotlight-card',
          'data-attention-id': item.id,
          'data-focused': focused
        },
        h('div', { className: 'row between' },
          h('div', { className: 'row' },
            h('strong', { text: attentionTitle || item.ticketId }),
            attentionTitle ? h('span', { className: 'badge muted', text: item.ticketId }) : null,
            h('span', { className: 'badge', 'data-status': 'waiting', text: attentionKindLabel(item, isAmbiguous) }))),
        h('div', { className: 'spotlight-prompt', text: stripMachinePrefix(item.prompt) }),
        buildAttentionActions(item, isAmbiguous, busy));
        list.append(card);
      });
      box.append(list);
    }
    return box;
  }

  function renderWatchdogDiagnosesBanner(diagnoses, watchdogTokenUsage) {
    const allTickets = (state.data && Array.isArray(state.data.tickets)) ? state.data.tickets : [];
    const ticketById = {};
    allTickets.forEach(function (t) { if (t && t.id) ticketById[t.id] = t; });
    const seenTicket = {};
    const advisories = (Array.isArray(diagnoses) ? diagnoses : []).filter(function (d) {
      if (!d || d.advisorySent !== true) return false;
      const ticket = ticketById[d.ticketId];
      if (ticket && isTicketTerminal(ticket.status)) return false;
      if (ticket && typeof ticket.generation === 'number' && typeof d.generation === 'number' && d.generation < ticket.generation) return false;
      if (d.ticketId && seenTicket[d.ticketId]) return false;
      if (d.ticketId) seenTicket[d.ticketId] = true;
      return true;
    });
    if (advisories.length === 0) return null;
    const titleText = watchdogTokenUsage
      ? ('Watchdog 偏离提醒（只读建议 · 累计用量 ' + formatCompactTokens(watchdogTokenUsage) + '）')
      : 'Watchdog 偏离提醒（只读建议，未自动停止或改代码）';
    const box = h('section', { className: 'diag-banner', 'data-role': 'watchdog-advisories' },
      h('strong', { text: titleText }));
    advisories.slice(0, 3).forEach(function (item) {
      const label = item.verdict === 'looping' ? '疑似打转' : item.verdict === 'drifting' ? '疑似偏离目标' : '疑似停滞';
      const matched = ticketById[item.ticketId];
      const itemTitle = (matched && matched.title) ? matched.title : item.ticketId;
      box.append(h('div', { text: itemTitle + ' · ' + label + '：' + item.userMessage }));
    });
    return box;
  }

  function renderTicket(ticket) {
    const noWorkspace = ticket.workspace === NO_WORKSPACE;
    const workspaceBadge = h('span', {
      className: noWorkspace ? 'badge nows' : 'badge',
      'data-role': 'workspace',
      title: noWorkspace ? NO_WORKSPACE_LABEL : ticket.workspace,
      text: formatWorkspaceLabel(ticket.workspace)
    });
    const head = h('div', { className: 'row between' },
      h('div', { className: 'row' },
        h('strong', { className: 'ticket-title', text: ticket.title || ticket.id }),
        h('span', { className: 'badge', 'data-role': 'status', 'data-status': ticket.status, text: formatTicketStatusLabel(ticket.status) }),
        h('span', { className: 'badge', text: ticket.surface }),
        workspaceBadge),
      h('span', { className: 'badge muted', 'data-role': 'ticket-id', text: ticket.id }));

    const box = h('div', { className: 'ticket', 'data-ticket-id': ticket.id, 'data-ticket-status': ticket.status }, head);
    if (ticket.refs && ticket.refs.event) {
      box.append(h('div', {
        className: 'ticket-meta',
        'data-role': 'trigger-ref',
        title: String(ticket.refs.event),
        text: 'Trigger: ' + formatTriggerRef(ticket.refs.event)
      }));
    }
    box.append(h('div', { className: 'ticket-meta', 'data-role': 'token-usage', text: 'Token 用量: ' + formatTokenUsageText(ticket.tokenUsage) }));
    if (ticket.requestedModel || ticket.confirmedModel || ticket.modelMismatch || ticket.modelConfirmed || ticket.runtimeModelConfirmed || ticket.orchestratorConfig || ticket.orchestratorProof) {
      const orchCfg = ticket.orchestratorConfig || null;
      const orchProof = ticket.orchestratorProof || null;
      if (orchCfg || orchProof) {
        const mReq = ticket.requestedModel || 'default';
        const srcRaw = (orchProof && orchProof.source) || (orchCfg && orchCfg.source) || '';
        const srcUnspecified = orchCfg && orchCfg.plannerSource === 'agy-app-unspecified' && orchCfg.executorSource === 'agy-app-unspecified';
        const srcLabel = srcRaw === 'agy-app'
          ? (srcUnspecified ? 'AGY App (宿主默认未指定)' : (orchCfg && orchCfg.failed ? 'AGY App (读取失败)' : 'AGY App'))
          : srcRaw === 'agy-cli'
            ? 'AGY CLI'
            : srcRaw === 'explicit'
              ? '独立配置'
              : '默认';
        const roleStatusLabel = function (s) {
          if (s === 'confirmed') return '已确认';
          if (s === 'outer_only') return '外层已确认(档位未单独实证)';
          if (s === 'not_invoked') return '本轮未调用';
          if (s === 'alias_only') return '仅宿主别名';
          if (s === 'mismatch') return '不匹配';
          return '未确认';
        };
        const plannerReq = (orchProof && orchProof.planner && orchProof.planner.requested) || (orchCfg && orchCfg.planner) || mReq;
        const plannerActual = (orchProof && orchProof.planner && orchProof.planner.actual) || '未确认';
        const plannerState = orchProof && orchProof.planner ? roleStatusLabel(orchProof.planner.status) : (ticket.runtimeModelConfirmed === true ? '已确认' : '未确认');
        const execReq = (orchProof && orchProof.executor && orchProof.executor.requested) || (orchCfg && orchCfg.executor) || '默认';
        const execProof = orchProof && orchProof.executor ? orchProof.executor : null;
        let execLine = 'Executor: 要求=' + execReq + ' · 状态=未确认';
        if (execProof) {
          if (execProof.status === 'not_invoked') {
            execLine = 'Executor: 要求=' + execReq + ' · 状态=本轮未调用';
          } else if (execProof.status === 'alias_only') {
            execLine = 'Executor: 要求=' + execReq + ' · 宿主记录=' + (execProof.hostRecorded || '未记录') + ' · 实际模型=未确认 · 实际档位=未确认';
          } else if (execProof.status === 'confirmed') {
            execLine = 'Executor: 要求=' + execReq + ' · 实际=' + (execProof.actual || '未确认') + ' · 状态=已确认';
          } else if (execProof.status === 'mismatch') {
            execLine = 'Executor: 要求=' + execReq + ' · 实际=' + (execProof.actual || execProof.hostRecorded || '未知') + ' · 状态=不匹配';
          }
        }
        const evBox = h('div', { className: 'ticket-meta', 'data-role': 'model-evidence' },
          h('div', { text: 'Worker: ' + mReq + ' · 配置来源: ' + srcLabel }),
          h('div', { text: 'Planner: 要求=' + plannerReq + ' · 实际=' + plannerActual + ' · 状态=' + plannerState }),
          h('div', { text: execLine }));
        box.append(evBox);
      } else {
        const mReq = ticket.requestedModel || 'default';
        const mActual = ticket.confirmedModel || '未确认';
        const mStatus = ticket.modelMismatch
          ? '不匹配'
          : ticket.runtimeModelConfirmed === true
            ? '实际推理已验证'
            : ticket.modelConfirmed === true
              ? '配置已确认(缺推理记录)'
              : '未确认';
        const mEffort = ticket.confirmedReasoningEffort || ticket.requestedReasoningEffort || '';
        const mText = '模型=' + mActual + '(要求=' + mReq + ', 验证=' + mStatus + (mEffort ? ', 档位=' + mEffort : '') + ')';
        box.append(h('div', { className: 'ticket-meta', 'data-role': 'model-evidence', text: '模型证明: ' + mText }));
      }
    }
    const cleanSummary = ticket.summary ? stripMachinePrefix(ticket.summary) : '';
    const cleanWaitReason = ticket.waitReason ? stripMachinePrefix(ticket.waitReason) : '';
    if (cleanSummary && cleanSummary !== cleanWaitReason) {
      box.append(h('div', { className: 'ticket-summary', 'data-role': 'ticket-summary', text: cleanSummary }));
    }
    if (cleanWaitReason) {
      const reasonPrefix = ticket.status === 'needs_reconcile' ? '需人工核对原因: ' : '等待原因: ';
      box.append(h('div', { className: 'ticket-meta', text: reasonPrefix + cleanWaitReason }));
    }
    if (ticket.deliveryStage && ticket.deliveryStage !== 'working') {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'delivery-stage', text: '交付阶段: ' + ticket.deliveryStage }));
    }
    if (ticket.reviewStatus && ticket.reviewStatus !== 'not_required') {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'review-status', text: '复核状态: ' + ticket.reviewStatus }));
    }
    if (ticket.verification && ticket.verification.missing && ticket.verification.missing.length) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'verification-missing', text: '验收缺口: ' + ticket.verification.missing.join('; ') }));
    }
    if (ticket.childBlockers && ticket.childBlockers.length) {
      const blockerText = ticket.childBlockers.map(function (b) { return b.id + '(' + b.status + '): ' + b.reason; }).join('; ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'child-blockers', text: '阻塞子工单: ' + blockerText }));
    }
    if (ticket.stopState && ticket.stopState !== 'none') {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'stop-state', text: '停止状态: ' + ticket.stopState }));
    }
    if (ticket.retainedServices && ticket.retainedServices.length) {
      const svcText = ticket.retainedServices.map(function (s) { return s.label + (s.pid ? '(pid=' + s.pid + ')' : ''); }).join(', ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'retained-services', text: '保留服务: ' + svcText }));
    }
    if (ticket.inputDeliveries && ticket.inputDeliveries.length) {
      const inputText = ticket.inputDeliveries.map(function (d) { return d.kind + ':' + d.state; }).join(', ');
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'input-deliveries', text: '输入投递: ' + inputText }));
    }
    if (ticket.originSurface && ticket.originSurface !== ticket.surface) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'origin-surface', text: '原入口: ' + ticket.originSurface + ' → 当前: ' + ticket.surface + ' (执行池: ' + ticket.poolKey + ')' }));
    }
    if (ticket.migrationFrozen) {
      box.append(h('div', { className: 'ticket-meta', 'data-role': 'migration-frozen', text: '体系迁移冻结中，禁止旧代派生' }));
    }

    const takeover = takeoverCommand(ticket.poolKey, ticket.threadId);
    if (takeover) {
      box.append(h('div', { className: 'takeover-box' }, h('span', { className: 'muted', text: '接管:' }), h('code', { 'data-role': 'takeover', text: takeover })));
    }

    const actions = h('div', { className: 'row' });
    if (!TERMINAL[ticket.status]) {
      if (RESUMABLE[ticket.status]) {
        actions.append(button('恢复', 'resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }, { className: 'compact primary' }));
      } else {
        actions.append(button('暂停', 'pause', function () { mutate('sa_control', { id: ticket.id, action: 'pause' }); }, { className: 'compact' }));
      }
      if (ticket.status !== 'failed') {
        actions.append(button('取消', 'cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }, { className: 'compact danger' }));
      }
    }
    actions.append(button(state.details[ticket.id] ? '收起' : '展开', 'expand', function () { toggleDetails(ticket); }, { className: 'compact' }));
    if (!noWorkspace) {
      actions.append(button('打开目录', 'open-directory', function () { openDirectory(ticket.workspace); }, { className: 'compact' }));
    }
    box.append(actions);

    const detail = state.details[ticket.id];
    if (detail) {
      detail.items.forEach(function (item) { box.append(h('pre', { 'data-role': 'detail', text: JSON.stringify(item, null, 2) })); });
      if (detail.nextOffset !== null && detail.nextOffset !== undefined) {
        box.append(button('加载更多', 'read-more', function () { loadDetails(ticket, detail.nextOffset); }, { className: 'compact' }));
      }
    }
    return box;
  }

  function renderRouterSessions(data, m) {
    const routers = m.routers;
    const box = h('section', { className: 'section', 'data-role': 'router-sessions' },
      h('div', { className: 'section-head' },
        h('h2', { text: '接入主会话 (Router)' }, h('span', { className: 'count-pill', text: String(routers.length) })),
        h('span', { className: 'ticket-meta', title: formatTokenUsageText(data.routerSelfTokenUsage), text: 'Router 协调开销: ' + formatPoolCompactTokens(data.routerSelfTokenUsage) })));
    if (routers.length === 0) {
      box.append(h('div', { className: 'inline-hint', text: '当前无已接入的自动路由 Router 主会话（开启自动路由后下一轮新发话自动挂载）' }));
      return box;
    }
    const isMeaningfulSession = function (s) {
      if (s.status === 'active') return true;
      if (Array.isArray(s.ticketIds) && s.ticketIds.length > 0) return true;
      if (s.selfTokenUsage && Number(s.selfTokenUsage.totalTokens || 0) > 0) return true;
      if (s.spawnedWorkerTokenUsage && Number(s.spawnedWorkerTokenUsage.totalTokens || 0) > 0) return true;
      return false;
    };
    const meaningful = routers.filter(isMeaningfulSession);
    const idleEmpty = routers.filter(function (s) { return !isMeaningfulSession(s); });
    const shouldFold = routers.length > 5 && idleEmpty.length > 0;
    let visibleRouters = routers;
    let hiddenCount = 0;
    if (shouldFold && !state.showIdleSessions) {
      visibleRouters = meaningful.slice();
      if (visibleRouters.length < 3) {
        visibleRouters = visibleRouters.concat(idleEmpty.slice(0, 3 - visibleRouters.length));
      }
      hiddenCount = Math.max(0, routers.length - visibleRouters.length);
    }
    visibleRouters.forEach(function (session) {
      const noWs = session.workspace === NO_WORKSPACE;
      const shortId = String(session.clientSessionId || '').slice(0, 8);
      const prefix = session.isPartial ? '≥ ' : '';
      const isActive = session.status === 'active';
      const selfText = '自身: ' + formatPoolCompactTokens(session.selfTokenUsage);
      const spawnedText = '派生 Ticket (' + ((session.ticketIds && session.ticketIds.length) || 0) + '): ' + formatCompactTokens(session.spawnedWorkerTokenUsage);
      const attrText = '归因小计: ' + prefix + formatCompactTokens(session.attributedTokenUsage);
      const cleanTitle = String(session.title || '只读 Router 主会话').replace(/\s+/g, ' ').trim();

      const card = h('div', {
        className: 'router-card',
        'data-router-session': session.clientSessionId,
        'data-router-status': session.status
      },
      h('div', { className: 'router-top' },
        h('div', { className: 'pixel-frame sm' },
          h('div', { className: 'pixel-sprite sm' }, h('div', { className: 'pixel-art pixel-router' }))),
        h('div', { className: 'router-body' },
          h('div', { className: 'row' },
            h('span', { className: 'pulse-dot', 'data-tone': isActive ? 'ok' : 'idle', 'data-pulse': isActive ? 'true' : 'false' }),
            h('strong', { text: shortId || '-' }),
            h('span', { className: 'badge', 'data-status': isActive ? 'running' : 'paused', text: isActive ? '活跃' : '空闲' }),
            h('span', { className: 'badge', text: session.surface }),
            h('span', {
              className: noWs ? 'badge nows' : 'badge',
              title: noWs ? NO_WORKSPACE_LABEL : session.workspace,
              text: formatWorkspaceLabel(session.workspace)
            })),
          h('div', { className: 'router-title', text: cleanTitle }))),
      h('div', { className: 'router-ledger', 'data-role': 'router-token-usage' },
        h('span', { className: 'ledger-cell', title: formatTokenUsageText(session.selfTokenUsage), text: selfText }),
        h('span', { className: 'ledger-cell', text: spawnedText }),
        h('span', { className: 'ledger-cell', text: attrText })));
      box.append(card);
    });
    if (shouldFold) {
      if (!state.showIdleSessions && hiddenCount > 0) {
        box.append(button('展开其余 ' + hiddenCount + ' 条历史空闲会话', 'toggle-idle-sessions', function () {
          state.showIdleSessions = true;
          render();
        }, { className: 'compact ghost', 'data-action': 'toggle-idle-sessions' }));
      } else if (state.showIdleSessions) {
        box.append(button('收起历史空闲会话', 'toggle-idle-sessions', function () {
          state.showIdleSessions = false;
          render();
        }, { className: 'compact ghost', 'data-action': 'toggle-idle-sessions' }));
      }
    }
    return box;
  }

  function renderTopologyBar(m, receipts) {
    const triggerActive = m.tickets.length > 0 || m.activeRouters.length > 0;
    const link0Active = triggerActive;
    const link1Active = m.activeRouters.length > 0 || m.activeCount > 0;
    const link2Active = m.usedSlots > 0 || m.queuedSlots > 0;
    const link3Active = receipts.length > 0 || m.activeCount > 0;

    return h('section', { className: 'topology-card', 'data-role': 'topology' },
      h('span', { className: 'eyebrow', text: 'LIVE PIPELINE · TRIGGER → OUTBOX' }),
      h('div', { className: 'topo-row' },
        h('div', { className: 'topo-node', 'data-node': 'trigger', 'data-active': triggerActive ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Trigger' }),
          h('span', { className: 'topo-node-sub', text: 'source:local · ' + m.tickets.length + ' 条触发' })),
        h('div', { className: 'topo-link', 'data-flowing': link0Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'router', 'data-active': m.activeRouters.length > 0 ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Router' }),
          h('span', { className: 'topo-node-sub', text: m.activeRouters.length + '/' + m.routers.length + ' 活跃' })),
        h('div', { className: 'topo-link', 'data-flowing': link1Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'coordinator', 'data-active': !state.error ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Coordinator' }),
          h('span', { className: 'topo-node-sub', text: state.error ? '异常' : '在线' })),
        h('div', { className: 'topo-link', 'data-flowing': link2Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'pools', 'data-active': m.usedSlots > 0 ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: m.pools.length + ' Pools' }),
          h('span', { className: 'topo-node-sub', text: m.usedSlots + '/' + m.totalSlots + ' 槽位' })),
        h('div', { className: 'topo-link', 'data-flowing': link3Active ? 'true' : 'false' }),
        h('div', { className: 'topo-node', 'data-node': 'outbox', 'data-active': receipts.length > 0 ? 'true' : 'false' },
          h('span', { className: 'topo-node-name', text: 'Outbox' }),
          h('span', { className: 'topo-node-sub', text: m.sentCount + '/' + receipts.length + ' 已回投' }))));
  }

  function renderTicketsTab(data, attentions, m) {
    const attentionBox = h('section', { className: 'section', 'data-role': 'attentions' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Attention 审批与提问' }, h('span', { className: 'count-pill', text: String(attentions.length) }))));
    if (attentions.length === 0) {
      attentionBox.append(h('div', { className: 'inline-hint', text: '暂无挂起的审批或人工确认请求' }));
    } else {
      attentions.forEach(function (item) { attentionBox.append(renderAttention(item)); });
    }

    const tickets = m.tickets;
    const ticketBox = h('section', { className: 'section', 'data-role': 'tickets' },
      h('div', { className: 'section-head' },
        h('h2', { text: '工单队列' }, h('span', { className: 'count-pill', text: String(tickets.length) }))));
    if (tickets.length === 0) {
      const targetSurf = state.surface || 'agy-app';
      const isTargetAuto = resolveEffectiveSurfaceMode(data.policy, targetSurf) === 'auto-route'
        || (!state.surface && data.policy && data.policy.defaultMode === 'auto-route');
      const emptyTitle = isTargetAuto ? '自动路由已启用，等待下一轮新发话' : '当前处于「原生直通」策略（未开启自动路由）';
      const emptyDesc = isTargetAuto
        ? '策略切换不回溯接管历史消息；请在已开启自动路由的端发送下一条指令，主会话将作为只读 Router 自动执行 Eval 拆单并在此同步进度与分账 Token。'
        : '此时宿主原生会话直接执行，不会进入本面板（历史对话不回溯）。点击右侧按钮开启后，从下一轮新发话起自动经只读 Router 拆单执行；当前也可显式调用 sa_submit 或终端派单：';
      const emptyActions = !isTargetAuto
        ? button('开启默认自动路由', 'enable-auto-route', function () {
            mutate('sa_policy', { action: 'set', defaultMode: 'auto-route', resetSurfaces: true });
          }, { className: 'compact primary' })
        : null;
      ticketBox.append(h('div', { className: 'empty-card', 'data-role': 'empty-tickets' },
        h('div', { className: 'row between' }, h('div', { className: 'empty-title', text: emptyTitle }), emptyActions),
        h('div', { className: 'empty-desc', text: emptyDesc }),
        h('div', { className: 'takeover-box' }, h('code', { text: 'super-agent on   # 或 super-agent submit --workspace <项目目录> --message "你的工单要求"' }))));
    } else {
      sortTicketsForDisplay(tickets).forEach(function (ticket) { ticketBox.append(renderTicket(ticket)); });
    }

    return h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'tickets',
      'data-tab-hidden': state.tab === 'tickets' ? 'false' : 'true'
    }, renderFilters(data), renderScopeBanner(data, m), attentionBox, ticketBox);
  }

  function renderOutboxTab(m, receipts, ticketTitleById) {
    const receiptBox = h('section', { className: 'section', 'data-role': 'outbox' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Outbox 回投' }, h('span', { className: 'count-pill', text: String(receipts.length) }))));
    if (receipts.length === 0) {
      receiptBox.append(h('div', { className: 'inline-hint', text: '暂无回执记录' }));
    } else {
      receipts.slice(-12).reverse().forEach(function (item) {
        const displayTitle = (item.ticketId && ticketTitleById && ticketTitleById[item.ticketId])
          ? ticketTitleById[item.ticketId]
          : (item.ticketId || '-');
        receiptBox.append(h('div', { className: 'receipt', 'data-outbox-status': item.status },
          h('div', { className: 'receipt-head' },
            h('span', { className: 'badge', 'data-status': item.status, text: formatOutboxStatusLabel(item.status) }),
            h('strong', { text: displayTitle }),
            h('span', { className: 'badge', text: formatOutboxKindLabel(item.kind) })),
          h('div', { className: 'receipt-body', text: stripMachinePrefix(item.text) })));
      });
    }
    return h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'outbox',
      'data-tab-hidden': state.tab === 'outbox' ? 'false' : 'true'
    }, renderTopologyBar(m, receipts), receiptBox);
  }

  function render() {
    const data = state.data;
    state.lastUiKey = currentUiKey();
    domRefs = { timeEl: null, tabButtons: {}, tabPanels: {}, kpiToggleEl: null, kpiSummaryEl: null };
    root.textContent = '';
    root.append(renderHeader());
    if (state.error) root.append(h('div', { className: 'error-banner', 'data-role': 'error', text: state.error }));
    if (!data) {
      root.append(h('div', { className: 'inline-hint', text: '正在连接 Coordinator 守护进程…' }));
      return;
    }

    const tickets = data.tickets || [];
    const visibleIds = {};
    const ticketTitleById = {};
    tickets.forEach(function (ticket) {
      visibleIds[ticket.id] = true;
      if (ticket.title) ticketTitleById[ticket.id] = ticket.title;
    });
    const attentions = (data.attentions || []).filter(function (item) { return visibleIds[item.ticketId]; });
    let hasNewAttention = false;
    attentions.forEach(function (item) {
      if (!state.seenAttentionIds[item.id]) {
        state.seenAttentionIds[item.id] = true;
        hasNewAttention = true;
      }
    });
    if (hasNewAttention) state.spotlightCollapsed = false;
    const receipts = (data.outbox || []).filter(function (item) { return !item.ticketId || visibleIds[item.ticketId]; });
    const metrics = computeMetrics(data, receipts);
    const spotlight = renderApprovalSpotlight(attentions);
    if (spotlight) root.append(spotlight);

    root.append(renderTabBar({
      tickets: metrics.tickets.length,
      sessions: metrics.routers.length,
      outbox: receipts.length
    }, attentions.length, metrics.activeCount, metrics.reconcileCount));

    const overviewPanel = h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'overview',
      'data-tab-hidden': state.tab === 'overview' ? 'false' : 'true'
    },
    renderWatchdogDiagnosesBanner(data.recentWatchdogDiagnoses, data.watchdogTokenUsage),
    renderPolicyCard(data),
    renderKpiAccordion(data, attentions, metrics),
    renderScopeBanner(data, metrics),
    renderNeedsReconcileBanner(metrics.tickets),
    renderAttentionBanner(attentions),
    renderPools(data, metrics),
    renderTeamSection(metrics));

    const ticketsPanel = renderTicketsTab(data, attentions, metrics);

    const sessionsPanel = h('div', {
      className: 'tab-panel',
      'data-tab-panel': 'sessions',
      'data-tab-hidden': state.tab === 'sessions' ? 'false' : 'true'
    }, renderRouterSessions(data, metrics));

    const outboxPanel = renderOutboxTab(metrics, receipts, ticketTitleById);

    domRefs.tabPanels = {
      overview: overviewPanel,
      tickets: ticketsPanel,
      sessions: sessionsPanel,
      outbox: outboxPanel
    };

    root.append(overviewPanel, ticketsPanel, sessionsPanel, outboxPanel);
    notifySizeChanged();
  }

  render();
  request('ui/initialize', {
    protocolVersion: PROTOCOL_VERSION,
    appInfo: { name: 'super-agent-panel', version: '0.1.0' },
    appCapabilities: {}
  }).then(function (result) {
    state.hostCapabilities = (result && result.hostCapabilities) || {};
    applyHostContext(result && result.hostContext);
    notify('ui/notifications/initialized', {});
    return refresh(false, true);
  }).catch(function (error) {
    state.error = error.message;
    render();
  });
  setInterval(function () { refresh(true, false); }, 3000);
})();
`

export function renderPanelHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">`,
    '<title>Super Agent</title>',
    `<style>${PANEL_STYLE}</style>`,
    '</head>',
    '<body>',
    '<main id="app"></main>',
    `<script>${PANEL_SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('\n')
}
