/** @author Pjh ui://super-agent/panel.html 单文件 MCP App 看板（SEP-1865，零外链，默认 CSP default-src 'none'）。 */

const PANEL_STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 12px; font: 13px/1.5 var(--font-sans, system-ui, -apple-system, sans-serif); background: var(--color-background-primary, #ffffff); color: var(--color-text-primary, #1f1f1f); }
h1 { font-size: 15px; margin: 0 0 8px; }
h2 { font-size: 13px; margin: 16px 0 6px; color: var(--color-text-secondary, #5f6368); }
header, .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
select, input, button { font: inherit; color: inherit; background: var(--color-background-secondary, #f1f3f4); border: 1px solid var(--color-border-primary, #dadce0); border-radius: 6px; padding: 3px 8px; }
button { cursor: pointer; }
button:disabled { cursor: default; color: var(--color-text-disabled, #9aa0a6); }
.pool, .ticket, .attention, .receipt { border: 1px solid var(--color-border-secondary, #e0e0e0); border-radius: 8px; padding: 8px 10px; margin-bottom: 6px; background: var(--color-background-secondary, #f8f9fa); }
.badge { display: inline-block; padding: 0 8px; border-radius: 10px; font-size: 12px; background: var(--color-background-tertiary, #e8eaed); }
.badge.nows { background: var(--color-background-info, #e8f0fe); color: var(--color-text-info, #1a73e8); }
.badge[data-status="running"], .badge[data-status="completed"] { background: var(--color-background-success, #e6f4ea); color: var(--color-text-success, #137333); }
.badge[data-status="failed"], .badge[data-status="needs_reconcile"], .badge[data-status="cancelled"] { background: var(--color-background-danger, #fce8e6); color: var(--color-text-danger, #c5221f); }
.badge[data-status="waiting"], .badge[data-status="paused"], .badge[data-status="pause_requested"] { background: var(--color-background-warning, #fef7e0); color: var(--color-text-warning, #b06000); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; }
.muted { color: var(--color-text-secondary, #5f6368); }
.error { color: var(--color-text-danger, #c5221f); }
pre { margin: 4px 0; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
`

const PANEL_SCRIPT = String.raw`
(function () {
  var NO_WORKSPACE = 'sa:no-workspace';
  var NO_WORKSPACE_LABEL = '无目录会话';
  var PROTOCOL_VERSION = '2026-01-26';
  var TERMINAL = { completed: true, cancelled: true };
  var RESUMABLE = { paused: true, failed: true, needs_reconcile: true };
  var UNSAFE_ID = /[\s"'$&|;<>\\\u0000-\u001f\u007f]/;

  var state = { surface: '', workspace: '', all: false, data: null, details: {}, error: '', hostCapabilities: null };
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

  function formatTokenUsageText(usage) {
    if (!usage) return '未上报';
    var parts = ['in ' + usage.inputTokens, 'cached ' + usage.cachedInputTokens, 'out ' + usage.outputTokens];
    if (usage.reasoningOutputTokens > 0) parts.push('reason ' + usage.reasoningOutputTokens);
    var cost = typeof usage.costUsd === 'number' ? ' · $' + Number(usage.costUsd).toFixed(4) : '';
    return usage.totalTokens + ' tok (' + parts.join(' / ') + ')' + cost;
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
      state.error = error.message;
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

    return h('header', { 'data-role': 'filters' },
      surfaceSelect, workspaceSelect,
      h('label', null, allBox, h('span', { text: ' 全局 (--all)' })),
      button('刷新', 'refresh', function () { refresh(); }));
  }

  function renderPools(data) {
    var box = h('section', { 'data-role': 'pools' },
      h('h2', { text: '并发池 · Token 汇总: ' + formatTokenUsageText(data.totalTokenUsage) }));
    (data.pools || []).forEach(function (pool) {
      box.append(h('div', { className: 'pool', 'data-pool': pool.poolKey,
        text: pool.poolKey + '  运行 ' + pool.activeSlots + '/' + pool.maxWorkers + '  排队 ' + pool.queuedCount + (pool.rateLimited ? '  限流退避中' : '') + '  ·  Token: ' + formatTokenUsageText(pool.tokenUsage) }));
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
    var head = h('div', { className: 'row' },
      h('strong', { text: ticket.id }),
      h('span', { className: 'badge', 'data-role': 'status', 'data-status': ticket.status, text: ticket.status }),
      h('span', { className: 'badge', text: ticket.surface }),
      workspaceBadge,
      h('span', { text: ticket.title }));
    var box = h('div', { className: 'ticket', 'data-ticket-id': ticket.id }, head);
    box.append(h('div', { className: 'muted', 'data-role': 'token-usage', text: 'Token 用量: ' + formatTokenUsageText(ticket.tokenUsage) }));
    if (ticket.waitReason) box.append(h('div', { className: 'muted', text: '等待: ' + ticket.waitReason }));

    var takeover = takeoverCommand(ticket.poolKey, ticket.threadId);
    if (takeover) box.append(h('div', { className: 'row' }, h('span', { className: 'muted', text: '接管:' }), h('code', { 'data-role': 'takeover', text: takeover })));

    var actions = h('div', { className: 'row' });
    if (!TERMINAL[ticket.status]) {
      if (RESUMABLE[ticket.status]) {
        actions.append(button('恢复', 'resume', function () { mutate('sa_control', { id: ticket.id, action: 'resume' }); }));
      } else {
        actions.append(button('暂停', 'pause', function () { mutate('sa_control', { id: ticket.id, action: 'pause' }); }));
      }
      actions.append(button('取消', 'cancel', function () { mutate('sa_control', { id: ticket.id, action: 'cancel' }); }));
    }
    actions.append(button(state.details[ticket.id] ? '收起' : '展开', 'expand', function () { toggleDetails(ticket); }));
    if (!noWorkspace) {
      actions.append(button('打开目录', 'open-directory', function () { openDirectory(ticket.workspace); }));
    }
    box.append(actions);

    var detail = state.details[ticket.id];
    if (detail) {
      detail.items.forEach(function (item) { box.append(h('pre', { 'data-role': 'detail', text: JSON.stringify(item) })); });
      if (detail.nextOffset !== null && detail.nextOffset !== undefined) {
        box.append(button('加载更多', 'read-more', function () { loadDetails(ticket, detail.nextOffset); }));
      }
    }
    return box;
  }

  function renderAttention(item) {
    var reply = h('input', { type: 'text', placeholder: '文字回复', 'data-role': 'attention-reply' });
    var box = h('div', { className: 'attention', 'data-attention-id': item.id },
      h('div', { text: item.ticketId + ' · ' + item.kind + ': ' + item.prompt }));
    var row = h('div', { className: 'row' },
      button('允许', 'allow', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: true }); }),
      button('拒绝', 'deny', function () { mutate('sa_resolve_attention', { attentionId: item.id, allow: false }); }),
      reply,
      button('回复', 'reply', function () {
        if (!reply.value) return;
        mutate('sa_resolve_attention', { attentionId: item.id, reply: reply.value });
      }));
    box.append(row);
    return box;
  }

  function render() {
    var data = state.data;
    root.textContent = '';
    root.append(h('h1', { text: 'Super Agent' }), renderFilters(data));
    if (state.error) root.append(h('div', { className: 'error', 'data-role': 'error', text: state.error }));
    if (!data) {
      root.append(h('div', { className: 'muted', text: '正在连接 Coordinator…' }));
      return;
    }
    var visibleIds = {};
    data.tickets.forEach(function (ticket) { visibleIds[ticket.id] = true; });

    root.append(renderPools(data));

    var attentions = (data.attentions || []).filter(function (item) { return visibleIds[item.ticketId]; });
    var attentionBox = h('section', { 'data-role': 'attentions' }, h('h2', { text: 'Attention (' + attentions.length + ')' }));
    attentions.forEach(function (item) { attentionBox.append(renderAttention(item)); });
    root.append(attentionBox);

    var ticketBox = h('section', { 'data-role': 'tickets' }, h('h2', { text: '工单 (' + data.tickets.length + ')' }));
    if (data.tickets.length === 0) ticketBox.append(h('div', { className: 'muted', text: '（无）' }));
    data.tickets.forEach(function (ticket) { ticketBox.append(renderTicket(ticket)); });
    root.append(ticketBox);

    var receipts = (data.outbox || []).filter(function (item) { return !item.ticketId || visibleIds[item.ticketId]; });
    var receiptBox = h('section', { 'data-role': 'outbox' }, h('h2', { text: 'Outbox 回执' }));
    receipts.slice(-8).forEach(function (item) {
      receiptBox.append(h('div', { className: 'receipt', 'data-outbox-status': item.status,
        text: '[' + item.status + '] ' + (item.ticketId || '-') + ' ' + item.kind + ': ' + item.text }));
    });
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
