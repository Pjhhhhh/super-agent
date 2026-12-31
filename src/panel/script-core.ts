/** @author Pjh */
import { INTERNAL_ROUTER_PROMPT_PREFIX, ROUTER_EMPTY_CWD_SUFFIX } from '../window-session-ledger.ts'

export const PANEL_SCRIPT_CORE = String.raw`
(function () {
  const NO_WORKSPACE = 'sa:no-workspace';
  const NO_WORKSPACE_LABEL = '无目录会话';
  const PROTOCOL_VERSION = '2026-01-26';
  const TERMINAL = { completed: true, cancelled: true };
  const INACTIVE = { completed: true, cancelled: true, failed: true, paused: true };
  const RESUMABLE = { paused: true, failed: true, needs_reconcile: true };
  const UNSAFE_ID = /[\s"'$&|;<>\\\u0000-\u001f\u007f]/;
  const TAB_KEYS = ['overview', 'sessions', 'tickets', 'outbox'];
  const DEFAULT_OUTBOX_VISIBLE = 12;

  const state = {
    surface: '',
    workspace: '',
    all: false,
    includeArchived: false,
    statusFilter: 'all',
    showAllOutbox: false,
    tab: 'overview',
    kpiCollapsed: true,
    spotlightCollapsed: false,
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
    return state.surface + '|' + state.workspace + '|' + (state.all ? '1' : '0')
      + '|' + (state.includeArchived ? '1' : '0')
      + '|' + state.statusFilter
      + '|' + (state.showAllOutbox ? '1' : '0')
      + '|' + detailKeys;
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
        else if (key === 'hidden') el.hidden = value;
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
    if (state.all) {
      const allArgs = { all: true };
      if (state.includeArchived) allArgs.includeArchived = true;
      return allArgs;
    }
    const args = {};
    if (state.surface) args.surface = state.surface;
    if (state.workspace) args.workspace = state.workspace;
    if (state.includeArchived) args.includeArchived = true;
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
    const allPools = data.pools || [];
    const pools = allPools.filter(function (p) {
      return isPoolEnabled(data, p) || Number(p.activeSlots || 0) > 0 || Number(p.queuedCount || 0) > 0;
    });
    const disabledPoolsWithUsage = allPools.filter(function (p) {
      return pools.indexOf(p) === -1 && p.tokenUsage && Number(p.tokenUsage.totalTokens || 0) > 0;
    });
    const rawRouters = data.routerSessions || [];
    const SLOT_HOLDING = { launching: 1, running: 1, verifying: 1, pause_requested: 1, cancel_requested: 1 };
    const activeTicketMap = {};
    tickets.forEach(function (t) {
      if (t && t.id && !INACTIVE[t.status]) activeTicketMap[t.id] = true;
    });
    const routers = rawRouters.filter(function (s) {
      if (!s) return false;
      const titleText = String(s.title || '').trim();
      const wsText = String(s.workspace || '');
      if (titleText.indexOf(${JSON.stringify(INTERNAL_ROUTER_PROMPT_PREFIX)}) === 0) return false;
      if (wsText.slice(-${ROUTER_EMPTY_CWD_SUFFIX.length}) === ${JSON.stringify(ROUTER_EMPTY_CWD_SUFFIX)}) return false;
      if (s.status === 'active') return true;
      if (Number(s.activeTicketCount || 0) > 0) return true;
      if (Array.isArray(s.ticketIds) && s.ticketIds.some(function (id) { return Boolean(activeTicketMap[id]); })) return true;
      return false;
    });
    const activeRouters = routers;
    const turningRouters = routers.filter(function (s) { return s.status === 'active'; });
    const pendingDeliveryTickets = tickets.filter(isPendingDeliveryTicket);
    const doneCount = tickets.filter(function (t) { return t.status === 'completed' && (!t.deliveryStage || t.deliveryStage === 'delivered'); }).length;
    const pendingDeliveryCount = pendingDeliveryTickets.length;
    const failedOrCancelledCount = tickets.filter(function (t) { return t.status === 'failed' || t.status === 'cancelled'; }).length;
    const activeCount = tickets.filter(function (t) { return !INACTIVE[t.status]; }).length;
    const heldSlots = tickets.filter(function (t) { return typeof t.holdsSlot === 'boolean' ? t.holdsSlot : Boolean(SLOT_HOLDING[t.status]); }).length;
    const reconcileCount = tickets.filter(function (t) { return t.status === 'needs_reconcile'; }).length;
    const usedSlots = pools.reduce(function (acc, p) { return acc + Number(p.activeSlots || 0); }, 0);
    const totalSlots = pools.reduce(function (acc, p) { return acc + Number(p.maxWorkers || 0); }, 0);
    const queuedSlots = pools.reduce(function (acc, p) { return acc + Number(p.queuedCount || 0); }, 0);
    const sentCount = receipts.filter(function (r) { return r.status === 'sent'; }).length;
    return {
      tickets: tickets,
      pools: pools,
      disabledPoolsWithUsage: disabledPoolsWithUsage,
      routers: routers,
      activeRouters: activeRouters,
      turningRouters: turningRouters,
      pendingDeliveryTickets: pendingDeliveryTickets,
      doneCount: doneCount,
      pendingDeliveryCount: pendingDeliveryCount,
      failedOrCancelledCount: failedOrCancelledCount,
      activeCount: activeCount,
      heldSlots: heldSlots,
      reconcileCount: reconcileCount,
      usedSlots: usedSlots,
      totalSlots: totalSlots,
      queuedSlots: queuedSlots,
      sentCount: sentCount
    };
  }
`
