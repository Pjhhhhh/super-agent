/** @author Pjh */
export const PANEL_STYLE_BASE = `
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
  --sa-track-bg: rgba(15, 23, 42, 0.1);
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
    --sa-track-bg: rgba(255, 255, 255, 0.1);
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
  box-shadow: inset 0 -1px 0 var(--sa-border);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.tab-bar::-webkit-scrollbar { display: none; }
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
  gap: 9px;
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
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 7px;
  padding-top: 2px;
}
.policy-surfaces select { max-width: none; width: 100%; font-size: 11.5px; padding: 5px 8px; }
.policy-hints {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
  font-size: 11px;
  color: var(--sa-fg-2);
}
.hint-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--sa-muted-bg);
  border: 1px solid var(--sa-border);
  font-size: 11px;
  color: var(--sa-fg-2);
}
.hint-chip.muted-chip { color: var(--sa-fg-3); background: transparent; }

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

.attention-banner,
.pending-banner {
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
.attention-banner:hover,
.pending-banner:hover { border-color: var(--sa-warn-fg); }
.attention-banner-main { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-width: 0; flex: 1; }
.attention-banner-prompt {
  font-size: 11.5px;
  opacity: 0.9;
  max-width: 100%;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.attention-banner-cta { font-size: 11.5px; font-weight: 600; white-space: nowrap; flex-shrink: 0; }
`
