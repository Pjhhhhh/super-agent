/** @author Pjh ui://super-agent/panel.html 单文件 MCP App 看板（SEP-1865，零外链，默认 CSP default-src 'none'）。 */

const PANEL_STYLE = `
:root {
  color-scheme: light dark;
  --sa-bg: var(--color-background-primary, #f7f8fa);
  --sa-card: var(--color-background-secondary, #ffffff);
  --sa-muted-bg: var(--color-background-tertiary, #eef0f3);
  --sa-fg: var(--color-text-primary, #17191c);
  --sa-fg-2: var(--color-text-secondary, #5c6370);
  --sa-fg-3: var(--color-text-tertiary, #8a919e);
  --sa-border: var(--color-border-secondary, rgba(128, 134, 148, 0.24));
  --sa-border-strong: var(--color-border-primary, rgba(128, 134, 148, 0.4));
  --sa-info-bg: var(--color-background-info, rgba(37, 99, 235, 0.12));
  --sa-info-fg: var(--color-text-info, #2563eb);
  --sa-ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.14));
  --sa-ok-fg: var(--color-text-success, #16a34a);
  --sa-warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.15));
  --sa-warn-fg: var(--color-text-warning, #d97706);
  --sa-err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.14));
  --sa-err-fg: var(--color-text-danger, #dc2626);
}
@media (prefers-color-scheme: dark) {
  :root {
    --sa-bg: var(--color-background-primary, #111317);
    --sa-card: var(--color-background-secondary, #181b20);
    --sa-muted-bg: var(--color-background-tertiary, #22262d);
    --sa-fg: var(--color-text-primary, #eef1f5);
    --sa-fg-2: var(--color-text-secondary, #9aa3b2);
    --sa-fg-3: var(--color-text-tertiary, #6e7787);
    --sa-border: var(--color-border-secondary, rgba(255, 255, 255, 0.1));
    --sa-border-strong: var(--color-border-primary, rgba(255, 255, 255, 0.18));
    --sa-info-bg: var(--color-background-info, rgba(96, 165, 250, 0.16));
    --sa-info-fg: var(--color-text-info, #60a5fa);
    --sa-ok-bg: var(--color-background-success, rgba(74, 222, 128, 0.15));
    --sa-ok-fg: var(--color-text-success, #4ade80);
    --sa-warn-bg: var(--color-background-warning, rgba(251, 191, 36, 0.16));
    --sa-warn-fg: var(--color-text-warning, #fbbf24);
    --sa-err-bg: var(--color-background-danger, rgba(248, 113, 113, 0.16));
    --sa-err-fg: var(--color-text-danger, #f87171);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 14px 14px 20px;
  font: 12.5px/1.5 var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  background: var(--sa-bg);
  color: var(--sa-fg);
  font-variant-numeric: tabular-nums;
}
main { max-width: 980px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
h1, h2, h3, p { margin: 0; }
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.brand { display: flex; align-items: center; gap: 8px; }
.brand h1 { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
.top-meta { display: flex; align-items: center; gap: 8px; }
.conn-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
  border: 1px solid var(--sa-border);
}
.conn-pill[data-conn="live"] { background: var(--sa-ok-bg); color: var(--sa-ok-fg); border-color: transparent; }
.conn-pill[data-conn="error"] { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: transparent; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; display: inline-block; }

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
button { cursor: pointer; font-weight: 500; transition: border-color 120ms ease, opacity 120ms ease; }
button:hover:not(:disabled) { border-color: var(--sa-border-strong); }
button:disabled { cursor: default; color: var(--color-text-disabled, var(--sa-fg-3)); opacity: 0.6; }
button.primary { background: var(--sa-info-bg); color: var(--sa-info-fg); border-color: transparent; }
button.danger { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: transparent; }
button.compact { padding: 3px 9px; font-size: 11.5px; }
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

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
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
  gap: 3px;
}
.kpi-label { font-size: 11px; color: var(--sa-fg-2); font-weight: 500; }
.kpi-value { font-size: 17px; font-weight: 650; letter-spacing: -0.02em; }
.kpi-sub { font-size: 11px; color: var(--sa-fg-3); word-break: break-word; }

.section { display: flex; flex-direction: column; gap: 7px; }
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px;
}
.section-head h2 {
  font-size: 12px;
  font-weight: 600;
  color: var(--sa-fg-2);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.count-pill {
  display: inline-block;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--sa-muted-bg);
  color: var(--sa-fg-2);
}

.pools-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 8px;
}
.pool {
  border: 1px solid var(--sa-border);
  border-radius: 10px;
  padding: 10px 11px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pool-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.pool-name { font-weight: 600; font-size: 12.5px; }
.pool-slots { font-size: 12px; font-weight: 600; color: var(--sa-fg-2); }
.bar-track {
  height: 5px;
  border-radius: 999px;
  background: var(--sa-muted-bg);
  overflow: hidden;
}
.bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--sa-info-fg);
  min-width: 0;
}
.bar-fill[data-warn="true"] { background: var(--sa-warn-fg); }
.pool-meta { font-size: 11.5px; color: var(--sa-fg-2); line-height: 1.4; word-break: break-word; }

.row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.between { justify-content: space-between; }
.ticket, .attention, .receipt {
  border: 1px solid var(--sa-border);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ticket { border-left: 3px solid var(--sa-border-strong); }
.ticket[data-ticket-status="running"], .ticket[data-ticket-status="verifying"] { border-left-color: var(--sa-ok-fg); }
.ticket[data-ticket-status="waiting"], .ticket[data-ticket-status="paused"] { border-left-color: var(--sa-warn-fg); }
.ticket[data-ticket-status="failed"], .ticket[data-ticket-status="needs_reconcile"] { border-left-color: var(--sa-err-fg); }
.attention { border-left: 3px solid var(--sa-warn-fg); }

.badge {
  display: inline-flex;
  align-items: center;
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
.ticket-title { font-weight: 500; font-size: 12.5px; }
.ticket-meta { font-size: 11.5px; color: var(--sa-fg-2); }
.takeover-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 7px;
  background: var(--sa-muted-bg);
  font-size: 11.5px;
  overflow-x: auto;
}
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; font-size: 11.5px; }
pre {
  margin: 4px 0 0;
  padding: 8px;
  border-radius: 7px;
  background: var(--sa-muted-bg);
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11.5px;
}

.empty-card {
  border: 1px dashed var(--sa-border-strong);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.empty-title { font-size: 13px; font-weight: 600; color: var(--sa-fg); }
.empty-desc { font-size: 12px; color: var(--sa-fg-2); line-height: 1.55; }
.inline-hint {
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
  font-size: 12px;
  color: var(--sa-fg-3);
}
.receipt { padding: 7px 11px; flex-direction: row; align-items: center; flex-wrap: wrap; gap: 7px; font-size: 12px; }
.policy-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--sa-card);
  border: 1px solid var(--sa-border);
}
.policy-surfaces { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.router-card {
  border: 1px solid var(--sa-border);
  border-left: 3px solid var(--sa-info-fg);
  border-radius: 10px;
  padding: 9px 12px;
  background: var(--sa-card);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.router-card[data-router-status="idle"] { border-left-color: var(--sa-border-strong); }
.error-banner {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--sa-err-bg);
  color: var(--sa-err-fg);
  font-size: 12px;
}
.muted { color: var(--sa-fg-2); }
`

const PANEL_SCRIPT = String.raw`
(function () {
  var NO_WORKSPACE = 'sa:no-workspace';
  var NO_WORKSPACE_LABEL = '无目录会话';
  var PROTOCOL_VERSION = '2026-01-26';
  var TERMINAL = { completed: true, cancelled: true };
  var RESUMABLE = { paused: true, failed: true, needs_reconcile: true };
  var UNSAFE_ID = /[\s"'$&|;<>\\\u0000-\u001f\u007f]/;

  var state = { surface: '', workspace: '', all: false, data: null, details: {}, error: '', hostCapabilities: null, updatedAt: '' };
  var pending = {};
  var nextId = 1;
  var root = document.getElementById('app');

  function formatWorkspaceLabel(workspace) {
    if (workspace === NO_WORKSPACE) return NO_WORKSPACE_LABEL;
    var parts = String(workspace).split('/');
    return parts[parts.length - 1] || String(workspace);
  }

  function takeoverCommand(poolKey, threadId) {
    if (!threadId || UNSAFE_ID.test(threadId) || threadId.indexOf(String.fromCharCode(96)) !== -1) return null;
    return poolKey === 'codex-cli' ? 'codex resume ' + threadId : 'agy --conversation ' + threadId;
  }

  function formatCompactTokens(usage) {
    if (!usage) return '未上报';
    var n = Number(usage.totalTokens || 0);
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M tok';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k tok';
    return n + ' tok';
  }

  function formatTokenUsageText(usage) {
    if (!usage) return '未上报';
    var parts = ['in ' + usage.inputTokens, 'cached ' + usage.cachedInputTokens, 'out ' + usage.outputTokens];
    if (usage.reasoningOutputTokens > 0) parts.push('reason ' + usage.reasoningOutputTokens);
    var cost = typeof usage.costUsd === 'number' ? ' · $' + Number(usage.costUsd).toFixed(4) : '';
    return usage.totalTokens + ' tok (' + parts.join(' / ') + ')' + cost;
  }

  function nowClock() {
    var d = new Date();
    var hh = ('0' + d.getHours()).slice(-2);
    var mm = ('0' + d.getMinutes()).slice(-2);
    var ss = ('0' + d.getSeconds()).slice(-2);
    return hh + ':' + mm + ':' + ss;
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function post(message) { window.parent.postMessage(message, '*'); }

  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: '2.0', id: id, method: method, params: params });
    });
  }

  function notify(method, params) { post({ jsonrpc: '2.0', method: method, params: params }); }

  function callTool(name, args) {
    return request('tools/call', { name: name, arguments: args }).then(function (result) {
      if (result && result.isError) {
        var text = result.content && result.content[0] && result.content[0].text;
        throw new Error(text || name + ' 调用失败');
      }
      return result;
    });
  }

  function applyHostContext(ctx) {
    if (!ctx) return;
    var rootStyle = document.documentElement.style;
    if (ctx.theme) rootStyle.setProperty('color-scheme', ctx.theme);
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) {
      Object.keys(vars).forEach(function (key) {
        if (key.indexOf('--') === 0 && typeof vars[key] === 'string') rootStyle.setProperty(key, vars[key]);
      });
    }
  }

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.method === undefined && message.id !== undefined) {
      var entry = pending[message.id];
      if (!entry) return;
      delete pending[message.id];
      if (message.error) entry.reject(new Error(message.error.message || 'JSON-RPC 错误'));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-result') {
      var structured = message.params && message.params.structuredContent;
      if (structured && structured.tickets) acceptData(structured);
    } else if (message.method === 'ui/notifications/host-context-changed') {
      applyHostContext(message.params);
    } else if (message.method === 'ping' && message.id !== undefined) {
      post({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (message.id !== undefined) {
      post({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
  });

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (key === 'text') el.textContent = value;
        else if (key === 'className') el.className = value;
        else if (key === 'disabled') el.disabled = value;
        else el.setAttribute(key, value);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      if (arguments[i]) el.append(arguments[i]);
    }
    return el;
  }

  function button(label, action, onClick, extra) {
    var attrs = { text: label, type: 'button', 'data-action': action };
    if (extra) Object.keys(extra).forEach(function (key) { attrs[key] = extra[key]; });
    var el = h('button', attrs);
    el.addEventListener('click', onClick);
    return el;
  }

  function currentArgs() {
    if (state.all) return { all: true };
    var args = {};
    if (state.surface) args.surface = state.surface;
    if (state.workspace) args.workspace = state.workspace;
    return args;
  }

  function acceptData(data) {
    state.data = data;
    state.error = '';
    state.updatedAt = nowClock();
    render();
  }

  function refresh() {
    return callTool('sa_status', currentArgs()).then(function (result) {
      acceptData(result.structuredContent);
    }).catch(function (error) {
      state.error = error.message;
      render();
    });
  }

  function mutate(name, args) {
    var payload = { opId: uuid() };
    Object.keys(args).forEach(function (key) { payload[key] = args[key]; });
    return callTool(name, payload).then(refresh).catch(function (error) {
      var msg = (error && error.message) ? String(error.message) : String(error);
      if (msg.indexOf('not found') !== -1 || msg.indexOf('permission_denied') !== -1) {
        msg += '（宿主 MCP 工具列表仍为旧缓存，请在 MCP 设置中刷新 super-agent 或重启客户端后重试）';
      }
      state.error = msg;
      render();
    });
  }

  function loadDetails(ticket, offset) {
    return callTool('sa_read', { ref: ticket.ref, offset: offset, limit: 10 }).then(function (result) {
      var page = result.structuredContent;
      var previous = offset === 0 ? [] : (state.details[ticket.id] ? state.details[ticket.id].items : []);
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

  function renderHeader() {
    var connState = state.error ? 'error' : (state.data ? 'live' : 'connecting');
    var connLabel = state.error ? '连接异常' : (state.data ? 'Coordinator 运行中' : '连接中…');
    var pill = h('span', { className: 'conn-pill', 'data-conn': connState },
      h('span', { className: 'dot' }),
      h('span', { text: connLabel }));
    var timeEl = state.updatedAt ? h('span', { className: 'muted', text: '更新于 ' + state.updatedAt }) : null;
    return h('div', { className: 'topbar' },
      h('div', { className: 'brand' }, h('h1', { text: 'Super Agent' }), pill),
      h('div', { className: 'top-meta' },
        timeEl,
        button('刷新', 'refresh', function () { refresh(); }, { className: 'compact' })));
  }

  function resolveEffectiveSurfaceMode(policy, surface) {
    if (!policy) return 'passthrough';
    var override = policy.surfaces && policy.surfaces[surface] ? policy.surfaces[surface] : 'inherit';
    return override === 'inherit' ? (policy.defaultMode || 'passthrough') : override;
  }

  function renderPolicyBar(data) {
    var policy = (data && data.policy) || {
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' }
    };
    var isDefaultAuto = policy.defaultMode === 'auto-route';
    var toggleLabel = isDefaultAuto ? '自动路由: 已启用' : '自动路由: 原生直通';
    var toggleActionLabel = isDefaultAuto ? '切回原生直通' : '开启默认自动路由';
    var defaultBadge = h('span', {
      className: 'badge',
      'data-role': 'policy-default-badge',
      'data-status': isDefaultAuto ? 'running' : 'paused',
      text: toggleLabel
    });
    var toggleBtn = button(toggleActionLabel, 'toggle-default-policy', function () {
      mutate('sa_policy', {
        action: 'set',
        defaultMode: isDefaultAuto ? 'passthrough' : 'auto-route',
        resetSurfaces: true
      });
    }, { className: isDefaultAuto ? 'compact' : 'compact primary' });

    var surfacesBox = h('div', { className: 'policy-surfaces' });
    ['agy-app', 'agy-cli', 'codex-cli'].forEach(function (surf) {
      var mode = (policy.surfaces && policy.surfaces[surf]) || 'inherit';
      var effLabel = policy.defaultMode === 'auto-route' ? '自动路由' : '原生直通';
      var sel = h('select', { 'data-role': 'surface-policy', 'data-surface': surf });
      sel.append(h('option', { value: 'inherit', text: surf + ': 跟随默认（' + effLabel + '）' }));
      sel.append(h('option', { value: 'auto-route', text: surf + ': 自动路由（覆盖）' }));
      sel.append(h('option', { value: 'passthrough', text: surf + ': 原生直通（覆盖）' }));
      sel.value = mode;
      sel.addEventListener('change', function () {
        mutate('sa_policy', { action: 'set', surface: surf, mode: sel.value });
      });
      surfacesBox.append(sel);
    });

    return h('section', { className: 'policy-bar', 'data-role': 'policy-bar' },
      h('div', { className: 'row' },
        h('span', { className: 'kpi-label', text: 'Policy 自动路由' }),
        defaultBadge,
        toggleBtn),
      surfacesBox);
  }

  function renderFilters(data) {
    var surfaceSelect = h('select', { 'data-role': 'surface-filter' });
    [['', '全部接入端'], ['agy-app', 'agy-app'], ['agy-cli', 'agy-cli'], ['codex-cli', 'codex-cli']].forEach(function (pair) {
      surfaceSelect.append(h('option', { value: pair[0], text: pair[1] }));
    });
    surfaceSelect.value = state.surface;
    surfaceSelect.disabled = state.all;
    surfaceSelect.addEventListener('change', function () { state.surface = surfaceSelect.value; refresh(); });

    var workspaceSelect = h('select', { 'data-role': 'workspace-filter' });
    workspaceSelect.append(h('option', { value: '', text: '全部工作目录' }));
    var workspaces = (data && data.workspaces) || [];
    var hasNoWorkspace = workspaces.indexOf(NO_WORKSPACE) !== -1;
    var noWorkspaceViable = state.surface === '' || state.surface === 'agy-app' || state.surface === 'agy-cli';
    if (hasNoWorkspace || noWorkspaceViable) {
      workspaceSelect.append(h('option', { value: NO_WORKSPACE, text: NO_WORKSPACE_LABEL }));
    }
    workspaces.filter(function (ws) { return ws !== NO_WORKSPACE; }).forEach(function (ws) {
      workspaceSelect.append(h('option', { value: ws, text: ws }));
    });
    workspaceSelect.value = state.workspace;
    workspaceSelect.disabled = state.all;
    workspaceSelect.addEventListener('change', function () { state.workspace = workspaceSelect.value; refresh(); });

    var allBox = h('input', { type: 'checkbox', 'data-role': 'all-toggle' });
    allBox.checked = state.all;
    allBox.addEventListener('change', function () { state.all = allBox.checked; refresh(); });

    return h('header', { className: 'toolbar', 'data-role': 'filters' },
      surfaceSelect,
      workspaceSelect,
      h('label', { className: 'toggle-chip' }, allBox, h('span', { text: ' 全部范围 (--all)' })));
  }

  function renderKpiSummary(data, attentions) {
    var tickets = data.tickets || [];
    var pools = data.pools || [];
    var routers = data.routerSessions || [];
    var activeCount = tickets.filter(function (t) { return !TERMINAL[t.status] && t.status !== 'paused'; }).length;
    var activeRouters = routers.filter(function (s) { return s.status === 'active'; }).length;
    var usedSlots = pools.reduce(function (acc, p) { return acc + Number(p.activeSlots || 0); }, 0);
    var totalSlots = pools.reduce(function (acc, p) { return acc + Number(p.maxWorkers || 0); }, 0);
    var queuedSlots = pools.reduce(function (acc, p) { return acc + Number(p.queuedCount || 0); }, 0);
    var slotPct = totalSlots > 0 ? Math.min(100, Math.round((usedSlots / totalSlots) * 100)) : 0;
    var splitSub = (data.routerSelfTokenUsage || data.workerPoolTokenUsage)
      ? ('Router 协调 ' + formatCompactTokens(data.routerSelfTokenUsage) + ' + Worker 执行 ' + formatCompactTokens(data.workerPoolTokenUsage))
      : formatTokenUsageText(data.totalTokenUsage);

    return h('section', { className: 'kpi-grid', 'data-role': 'kpi-summary' },
      h('div', { className: 'kpi-card' },
        h('span', { className: 'kpi-label', text: '活跃会话与工单' }),
        h('div', { className: 'kpi-value', text: activeCount + ' / ' + tickets.length }),
        h('span', { className: 'kpi-sub', text: '活跃 Router: ' + activeRouters + ' · 待审批 Attention: ' + attentions.length })),
      h('div', { className: 'kpi-card' },
        h('span', { className: 'kpi-label', text: '并发槽位' }),
        h('div', { className: 'kpi-value', text: usedSlots + ' / ' + totalSlots }),
        h('div', { className: 'bar-track' }, h('div', { className: 'bar-fill', style: 'width:' + slotPct + '%' })),
        h('span', { className: 'kpi-sub', text: '排队中: ' + queuedSlots })),
      h('div', { className: 'kpi-card' },
        h('span', { className: 'kpi-label', text: '全机 Token 总消耗' }),
        h('div', { className: 'kpi-value', text: formatCompactTokens(data.totalTokenUsage) }),
        h('span', { className: 'kpi-sub', text: splitSub })));
  }

  function renderPools(data) {
    var pools = data.pools || [];
    var poolUsageSummary = data.workerPoolTokenUsage !== undefined ? data.workerPoolTokenUsage : data.totalTokenUsage;
    var box = h('section', { className: 'section', 'data-role': 'pools' },
      h('div', { className: 'section-head' },
        h('h2', { text: '三端 Worker 并发池' }, h('span', { className: 'count-pill', text: String(pools.length) })),
        h('span', { className: 'ticket-meta', text: 'Worker 池汇总: ' + formatTokenUsageText(poolUsageSummary) })));

    var grid = h('div', { className: 'pools-grid' });
    pools.forEach(function (pool) {
      var active = Number(pool.activeSlots || 0);
      var maxW = Number(pool.maxWorkers || 0);
      var pct = maxW > 0 ? Math.min(100, Math.round((active / maxW) * 100)) : 0;
      var card = h('div', { className: 'pool', 'data-pool': pool.poolKey },
        h('div', { className: 'pool-top' },
          h('span', { className: 'pool-name', text: pool.poolKey }),
          h('span', { className: 'pool-slots', text: '运行 ' + active + '/' + maxW })),
        h('div', { className: 'bar-track' },
          h('div', { className: 'bar-fill', 'data-role': 'pool-bar', 'data-warn': pool.rateLimited ? 'true' : 'false', style: 'width:' + pct + '%' })),
        h('div', { className: 'pool-meta', text: '排队 ' + pool.queuedCount + (pool.rateLimited ? ' · 限流退避中' : '') + ' · Token: ' + formatTokenUsageText(pool.tokenUsage) }));
      grid.append(card);
    });
    box.append(grid);
    return box;
  }

  function renderRouterSessions(data) {
    var routers = data.routerSessions || [];
    var box = h('section', { className: 'section', 'data-role': 'router-sessions' },
      h('div', { className: 'section-head' },
        h('h2', { text: '接入主会话 (Router)' }, h('span', { className: 'count-pill', text: String(routers.length) })),
        h('span', { className: 'ticket-meta', text: 'Router 协调开销: ' + formatTokenUsageText(data.routerSelfTokenUsage) })));
    if (routers.length === 0) {
      box.append(h('div', { className: 'inline-hint', text: '当前无已接入的自动路由 Router 主会话（开启自动路由后下一轮新发话自动挂载）' }));
      return box;
    }
    routers.forEach(function (session) {
      var noWs = session.workspace === NO_WORKSPACE;
      var shortId = String(session.clientSessionId || '').slice(0, 8);
      var prefix = session.isPartial ? '≥ ' : '';
      var usageText = '自身: ' + formatTokenUsageText(session.selfTokenUsage)
        + ' · 派生 Ticket (' + ((session.ticketIds && session.ticketIds.length) || 0) + '): ' + formatCompactTokens(session.spawnedWorkerTokenUsage)
        + ' · 归因小计: ' + prefix + formatCompactTokens(session.attributedTokenUsage);
      var card = h('div', {
        className: 'router-card',
        'data-router-session': session.clientSessionId,
        'data-router-status': session.status
      },
      h('div', { className: 'row between' },
        h('div', { className: 'row' },
          h('strong', { text: shortId || '-' }),
          h('span', { className: 'badge', 'data-status': session.status === 'active' ? 'running' : 'paused', text: session.status }),
          h('span', { className: 'badge', text: session.surface }),
          h('span', {
            className: noWs ? 'badge nows' : 'badge',
            title: noWs ? NO_WORKSPACE_LABEL : session.workspace,
            text: formatWorkspaceLabel(session.workspace)
          })),
        h('span', { className: 'ticket-title', text: session.title || '只读 Router 主会话' })),
      h('div', { className: 'ticket-meta', 'data-role': 'router-token-usage', text: usageText }));
      box.append(card);
    });
    return box;
  }

  function renderTicket(ticket) {
    var noWorkspace = ticket.workspace === NO_WORKSPACE;
    var workspaceBadge = h('span', {
      className: noWorkspace ? 'badge nows' : 'badge',
      'data-role': 'workspace',
      title: noWorkspace ? NO_WORKSPACE_LABEL : ticket.workspace,
      text: formatWorkspaceLabel(ticket.workspace)
    });
    var head = h('div', { className: 'row between' },
      h('div', { className: 'row' },
        h('strong', { text: ticket.id }),
        h('span', { className: 'badge', 'data-role': 'status', 'data-status': ticket.status, text: ticket.status }),
        h('span', { className: 'badge', text: ticket.surface }),
        workspaceBadge),
      h('span', { className: 'ticket-title', text: ticket.title }));

    var box = h('div', { className: 'ticket', 'data-ticket-id': ticket.id, 'data-ticket-status': ticket.status }, head);
    box.append(h('div', { className: 'ticket-meta', 'data-role': 'token-usage', text: 'Token 用量: ' + formatTokenUsageText(ticket.tokenUsage) }));
    if (ticket.waitReason) box.append(h('div', { className: 'ticket-meta', text: '等待原因: ' + ticket.waitReason }));

    var takeover = takeoverCommand(ticket.poolKey, ticket.threadId);
    if (takeover) {
      box.append(h('div', { className: 'takeover-box' }, h('span', { className: 'muted', text: '接管:' }), h('code', { 'data-role': 'takeover', text: takeover })));
    }

    var actions = h('div', { className: 'row' });
    if (!TERMINAL[ticket.status]) {
      if (RESUMABLE[ticket.status]) {
        actions.append(button('恢复', 'resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }, { className: 'compact primary' }));
      } else {
        actions.append(button('暂停', 'pause', function () { mutate('sa_control', { id: ticket.id, action: 'pause' }); }, { className: 'compact' }));
      }
      actions.append(button('取消', 'cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }, { className: 'compact danger' }));
    }
    actions.append(button(state.details[ticket.id] ? '收起' : '展开', 'expand', function () { toggleDetails(ticket); }, { className: 'compact' }));
    if (!noWorkspace) {
      actions.append(button('打开目录', 'open-directory', function () { openDirectory(ticket.workspace); }, { className: 'compact' }));
    }
    box.append(actions);

    var detail = state.details[ticket.id];
    if (detail) {
      detail.items.forEach(function (item) { box.append(h('pre', { 'data-role': 'detail', text: JSON.stringify(item, null, 2) })); });
      if (detail.nextOffset !== null && detail.nextOffset !== undefined) {
        box.append(button('加载更多', 'read-more', function () { loadDetails(ticket, detail.nextOffset); }, { className: 'compact' }));
      }
    }
    return box;
  }

  function renderAttention(item) {
    var reply = h('input', { type: 'text', placeholder: '输入补充答复或审批备注…', 'data-role': 'attention-reply' });
    var box = h('div', { className: 'attention', 'data-attention-id': item.id },
      h('div', { className: 'row' },
        h('strong', { text: item.ticketId }),
        h('span', { className: 'badge', 'data-status': 'waiting', text: item.kind }),
        h('span', { text: item.prompt })));
    var row = h('div', { className: 'row' },
      button('允许', 'allow', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: true }); }, { className: 'compact primary' }),
      button('拒绝', 'deny', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: false }); }, { className: 'compact danger' }),
      reply,
      button('回复', 'reply', function () {
        if (!reply.value) return;
        mutate('sa_resolve_attention', { attentionId: item.id, reply: reply.value });
      }, { className: 'compact' }));
    box.append(row);
    return box;
  }

  function render() {
    var data = state.data;
    root.textContent = '';
    root.append(renderHeader(), renderPolicyBar(data), renderFilters(data));
    if (state.error) root.append(h('div', { className: 'error-banner', 'data-role': 'error', text: state.error }));
    if (!data) {
      root.append(h('div', { className: 'inline-hint', text: '正在连接 Coordinator 守护进程…' }));
      return;
    }

    var visibleIds = {};
    data.tickets.forEach(function (ticket) { visibleIds[ticket.id] = true; });
    var attentions = (data.attentions || []).filter(function (item) { return visibleIds[item.ticketId]; });

    root.append(renderKpiSummary(data, attentions));
    root.append(renderPools(data));
    root.append(renderRouterSessions(data));

    var attentionBox = h('section', { className: 'section', 'data-role': 'attentions' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Attention 审批与提问' }, h('span', { className: 'count-pill', text: String(attentions.length) }))));
    if (attentions.length === 0) {
      attentionBox.append(h('div', { className: 'inline-hint', text: '暂无挂起的审批或人工确认请求' }));
    } else {
      attentions.forEach(function (item) { attentionBox.append(renderAttention(item)); });
    }
    root.append(attentionBox);

    var ticketBox = h('section', { className: 'section', 'data-role': 'tickets' },
      h('div', { className: 'section-head' },
        h('h2', { text: '工单队列' }, h('span', { className: 'count-pill', text: String(data.tickets.length) }))));
    if (data.tickets.length === 0) {
      var targetSurf = state.surface || 'agy-app';
      var isTargetAuto = resolveEffectiveSurfaceMode(data.policy, targetSurf) === 'auto-route'
        || (!state.surface && data.policy && data.policy.defaultMode === 'auto-route');
      var emptyTitle = isTargetAuto ? '自动路由已启用，等待下一轮新发话' : '当前处于「原生直通」策略（未开启自动路由）';
      var emptyDesc = isTargetAuto
        ? '策略切换不回溯接管历史消息；请在已开启自动路由的端发送下一条指令，主会话将作为只读 Router 自动执行 Eval 拆单并在此同步进度与分账 Token。'
        : '此时宿主原生会话直接执行，不会进入本面板（历史对话不回溯）。点击右侧按钮开启后，从下一轮新发话起自动经只读 Router 拆单执行；当前也可显式调用 sa_submit 或终端派单：';
      var emptyActions = !isTargetAuto
        ? button('开启默认自动路由', 'enable-auto-route', function () {
            mutate('sa_policy', { action: 'set', defaultMode: 'auto-route', resetSurfaces: true });
          }, { className: 'compact primary' })
        : null;
      ticketBox.append(h('div', { className: 'empty-card', 'data-role': 'empty-tickets' },
        h('div', { className: 'row between' }, h('div', { className: 'empty-title', text: emptyTitle }), emptyActions),
        h('div', { className: 'empty-desc', text: emptyDesc }),
        h('div', { className: 'takeover-box' }, h('code', { text: 'super-agent on   # 或 super-agent submit --workspace <项目目录> --message "你的工单要求"' }))));
    } else {
      data.tickets.forEach(function (ticket) { ticketBox.append(renderTicket(ticket)); });
    }
    root.append(ticketBox);

    var receipts = (data.outbox || []).filter(function (item) { return !item.ticketId || visibleIds[item.ticketId]; });
    var receiptBox = h('section', { className: 'section', 'data-role': 'outbox' },
      h('div', { className: 'section-head' },
        h('h2', { text: 'Outbox 回投' }, h('span', { className: 'count-pill', text: String(receipts.length) }))));
    if (receipts.length === 0) {
      receiptBox.append(h('div', { className: 'inline-hint', text: '暂无回执记录' }));
    } else {
      receipts.slice(-8).forEach(function (item) {
        receiptBox.append(h('div', { className: 'receipt', 'data-outbox-status': item.status },
          h('span', { className: 'badge', 'data-status': item.status, text: item.status }),
          h('strong', { text: item.ticketId || '-' }),
          h('span', { className: 'badge', text: item.kind }),
          h('span', { text: item.text })));
      });
    }
    root.append(receiptBox);

    try { notify('ui/notifications/size-changed', { height: document.documentElement.scrollHeight }); } catch (error) {}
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
    return refresh();
  }).catch(function (error) {
    state.error = error.message;
    render();
  });
  setInterval(function () { refresh(); }, 3000);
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
