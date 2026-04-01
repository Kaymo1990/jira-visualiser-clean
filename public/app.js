/* ============================================================
   app.js  –  Jira Epic Visualizer frontend
   ============================================================ */

const EPIC_API = '/api/graph';
const INCIDENT_GRAPH_API = '/api/incidents/graph';
const INCIDENT_FILTERS_API = '/api/incidents/filters';

// Fast local defaults so dropdowns are populated immediately.
// Keep this list in sync with your Atlassian Team directory as needed.
const INCIDENT_TEAM_PRESETS = [
  'Singularity',
  'Report Development Team',
];

const INCIDENT_STATUS_PRESETS = [
  'In Progress',
  'Postmortem',
  'Rejected',
  'Resolved',
];

let network = null;
let currentLayout = 'force';
let currentMode = 'epic';
let blockedFlaggedNodes = new Set();
let _nodesDS = null;   // vis DataSet kept for live filtering
let _edgesDS = null;
let _lastGraphNodes = []; // raw node data for filter re-runs
let nodeColorMap = {};    // Map of nodeId -> { borderColor, image, radius }

// ── DOM refs ─────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const epicKeyEl   = $('epicKey');
const depthEl     = $('depth');
const depthLabel  = $('depthLabel');
const fetchBtn    = $('fetchBtn');
const incidentFetchBtn = $('incidentFetchBtn');
const incidentKeyEl = $('incidentKey');
const incidentTeamEl = $('incidentTeam');
const incidentStatusListEl = $('incidentStatusList');
const incidentDepthEl = $('incidentDepth');
const incidentDepthLabelEl = $('incidentDepthLabel');
const tabEpicEl = $('tabEpic');
const tabIncidentEl = $('tabIncident');
const epicQueryPanelEl = $('epicQueryPanel');
const incidentQueryPanelEl = $('incidentQueryPanel');
const emptyOv     = $('emptyOverlay');
const loadingOv   = $('loadingOverlay');
const errorOv     = $('errorOverlay');
const errorMsg    = $('errorMsg');
const detailEl    = $('detail');
const detailContent = $('detail-content');
const toolbar     = $('toolbar');
const statsEl     = $('stats');
const graphWrapEl = $('graph-wrap');

// Base URL loaded from server config (used for Jira links)
let _jiraBaseUrl = '';
fetch('/api/config').then(r => r.json()).then(cfg => { _jiraBaseUrl = (cfg.baseUrl || '').replace(/\/$/, ''); }).catch(() => {});

const hoverCardEl = document.createElement('div');
hoverCardEl.className = 'node-hover-card hidden';
graphWrapEl.appendChild(hoverCardEl);

// Track real mouse position inside the graph area at all times
let _mouseX = 0, _mouseY = 0;
graphWrapEl.addEventListener('mousemove', e => {
  _mouseX = e.clientX;
  _mouseY = e.clientY;
});

// ── Depth slider ──────────────────────────────────────────────
depthEl.addEventListener('input', () => { depthLabel.textContent = depthEl.value; });
if (incidentDepthEl) {
  incidentDepthEl.addEventListener('input', () => {
    incidentDepthLabelEl.textContent = incidentDepthEl.value;
  });
}

// ── Node colour by issue type ─────────────────────────────────
const TYPE_COLORS = {
  'Epic':                        { bg: '#4c1d95', border: '#7c3aed', font: '#ede9fe' },
  'Story':                       { bg: '#0c4a6e', border: '#0369a1', font: '#e0f2fe' },
  'Task':                        { bg: '#78350f', border: '#b45309', font: '#fef3c7' },
  'Sub-task':                    { bg: '#064e3b', border: '#065f46', font: '#d1fae5' },
  'Subtask':                     { bg: '#064e3b', border: '#065f46', font: '#d1fae5' },
  'Bug':                         { bg: '#831843', border: '#be185d', font: '#fce7f3' },
  'Spike':                       { bg: '#1a3a4a', border: '#06b6d4', font: '#cffafe' },
  'Engineering Improvement':     { bg: '#1a2e1a', border: '#22c55e', font: '#dcfce7' },
  'Platform Incident':           { bg: '#3d3200', border: '#eab308', font: '#fef9c3' },
  'Platform Inicident':          { bg: '#3d3200', border: '#eab308', font: '#fef9c3' },
  'default':                     { bg: '#1f2937', border: '#374151', font: '#d1d5db' },
};

function colorFor(type) {
  return TYPE_COLORS[type] || TYPE_COLORS['default'];
}

const STATUS_BADGE = {
  'To Do':       { bg: '#1f2937', color: '#9ca3af' },
  'In Progress': { bg: '#1e3a5f', color: '#60a5fa' },
  'Done':        { bg: '#14532d', color: '#4ade80' },
  'default':     { bg: '#1f2937', color: '#9ca3af' },
};

// Statuses treated as "in production" (case-insensitive substring match)
const PROD_STATUS_PATTERNS = [
  'in production', 'released', 'live', 'deployed', 'in prod', 'production'
];

function isInProduction(status) {
  if (!status) return false;
  const s = status.toLowerCase();
  return PROD_STATUS_PATTERNS.some(p => s.includes(p));
}

function statusStyle(s) {
  return STATUS_BADGE[s] || STATUS_BADGE['default'];
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function compactText(value, maxLength = 700) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}

// ── Overlay helpers ───────────────────────────────────────────
function showOverlay(which) {
  [emptyOv, loadingOv, errorOv].forEach(el => el.classList.add('hidden'));
  if (which) which.classList.remove('hidden');
}

// ── Build vis-network dataset ─────────────────────────────────
function buildDatasets(graph) {
  blockedFlaggedNodes = new Set();
  nodeColorMap = {};  // Map nodeId -> { color, image, radius }

  const nodes = graph.nodes.map(n => {
    const c = colorFor(n.type);
    const isEpic = n.type === 'Epic' || n.isEpic;
    const isAlert = n.blocked || n.flagged;

    if (isAlert) blockedFlaggedNodes.add(n.id);

    const radius = isEpic ? 32 : 24;
    nodeColorMap[n.id] = {
      borderColor: c.border,
      image: n.avatarUrl || '/default-avatar.svg',
      radius,
    };

    return {
      id:    n.id,
      label: n.id,
      title: ' ',
      shape: 'dot',
      size:  radius,
      color: {
        background: 'transparent',
        border:     'transparent',
        highlight:  { background: 'transparent', border: 'transparent' },
        hover:      { background: 'transparent', border: 'transparent' },
      },
      borderWidth: 0,
      shadow: { enabled: false },
      font:  { color: '#fff', size: 12, face: 'monospace' },
      _data: n,   // keep original for detail panel
    };
  });

  const edges = graph.edges.map((e, i) => ({
    id:     i,
    from:   e.from,
    to:     e.to,
    label:  e.label || '',
    dashes: e.dashes,
    color:  { color: e.dashes ? '#4b5563' : '#58a6ff', opacity: 0.75, highlight: '#fff' },
    font:   { color: '#6b7280', size: 10, align: 'middle' },
    arrows: { to: { enabled: true, scaleFactor: 0.6 } },
    smooth: { type: 'dynamic' },
  }));

  return { nodes, edges };
}

function buildTooltip(n) {
  const summary = escapeHtml(compactText(n.title, 300));
  const description = escapeHtml(compactText(n.description, 900));
  const acceptanceCriteria = escapeHtml(compactText(n.acceptanceCriteria, 900));
  const descBlock = description
    ? `<div style="margin-top:8px;color:#d1d5db;white-space:pre-wrap"><b style="color:#9ca3af">Description:</b> ${description}</div>`
    : '';
  const acBlock = acceptanceCriteria
    ? `<div style="margin-top:8px;color:#d1d5db;white-space:pre-wrap"><b style="color:#9ca3af">Acceptance Criteria:</b> ${acceptanceCriteria}</div>`
    : '';
  const blockedBadge = n.blocked
    ? `<div style="margin-top:7px;background:#7f1d1d;border:1px solid #f85149;border-radius:4px;padding:3px 8px;color:#fca5a5;font-size:11px;font-weight:700">⛔ BLOCKED</div>`
    : '';
  const flaggedBadge = n.flagged
    ? `<div style="margin-top:${n.blocked ? 4 : 7}px;background:#78350f;border:1px solid #f59e0b;border-radius:4px;padding:3px 8px;color:#fde68a;font-size:11px;font-weight:700">🚩 FLAGGED / IMPEDIMENT</div>`
    : '';
  const prodBadge = isInProduction(n.status)
    ? `<div style="margin-top:7px;background:#14532d;border:1px solid #3fb950;border-radius:4px;padding:3px 8px;color:#86efac;font-size:11px;font-weight:700">✅ IN PRODUCTION</div>`
    : '';
  return `<div style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;max-width:300px;font-family:system-ui,sans-serif;font-size:12px;color:#e6edf3;box-shadow:0 4px 20px rgba(0,0,0,0.5)">
    <div style="font-weight:700;margin-bottom:5px;color:#58a6ff;font-size:13px">${escapeHtml(n.id)}</div>
    <div style="margin-bottom:8px;line-height:1.4;color:#e6edf3">${summary}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
      <span style="background:${colorFor(n.type).bg};color:${colorFor(n.type).font};border-radius:20px;padding:1px 8px;font-size:11px;font-weight:600">${escapeHtml(n.type)}</span>
      <span style="background:${statusStyle(n.status).bg};color:${statusStyle(n.status).color};border-radius:20px;padding:1px 8px;font-size:11px;font-weight:600">${escapeHtml(n.status)}</span>
    </div>
    <div style="color:#8b949e;margin-top:5px">Priority: <span style="color:#e6edf3">${escapeHtml(n.priority)}</span></div>
    <div style="color:#8b949e">Assignee: <span style="color:#e6edf3">${escapeHtml(n.assignee)}</span></div>
    ${descBlock}
    ${acBlock}
    ${blockedBadge}${flaggedBadge}${prodBadge}
  </div>`;
}

function showHoverCard(nodeData) {
  if (!nodeData) return;
  hoverCardEl.innerHTML = buildTooltip(nodeData);
  hoverCardEl.classList.remove('hidden');
  positionHoverCard();
}

function positionHoverCard() {
  const wrapRect = graphWrapEl.getBoundingClientRect();
  const offsetX = 16, offsetY = 16;
  const cardW = 370, cardH = 300;
  let left = (_mouseX - wrapRect.left) + offsetX;
  let top  = (_mouseY - wrapRect.top)  + offsetY;
  if (left + cardW > wrapRect.width)  left = (_mouseX - wrapRect.left) - cardW - offsetX;
  if (top  + cardH > wrapRect.height) top  = (_mouseY - wrapRect.top)  - cardH - offsetY;
  hoverCardEl.style.left = `${Math.max(4, left)}px`;
  hoverCardEl.style.top  = `${Math.max(4, top)}px`;
}

// Keep card following the cursor while hovering
graphWrapEl.addEventListener('mousemove', () => {
  if (!hoverCardEl.classList.contains('hidden')) positionHoverCard();
});

function hideHoverCard() {
  hoverCardEl.classList.add('hidden');
}

// ── Layout options ────────────────────────────────────────────
function getOptions(layout) {
  const base = {
    interaction: {
      hover: true,
      tooltipDelay: 99999, // disable built-in tooltip; we use our own hover card
      hideEdgesOnDrag: currentMode === 'incident',
      multiselect: false,
      dragView: true,
      zoomView: true,
      zoomSpeed: currentMode === 'incident' ? 1.2 : 1,
    },
    physics: { stabilization: { iterations: 200 } },
    edges: { smooth: { type: 'dynamic' } },
    nodes: { borderWidth: 2 },
  };

  if (layout === 'hierarchy') {
    base.layout = {
      hierarchical: {
        enabled: true,
        direction: 'UD',
        sortMethod: 'directed',
        levelSeparation: 110,
        nodeSpacing: 140,
      },
    };
    base.physics = { enabled: false };
  } else {
    base.layout = { hierarchical: { enabled: false } };
    base.physics = {
      enabled: true,
      barnesHut: {
        gravitationalConstant: currentMode === 'incident' ? -6500 : -8000,
        centralGravity: 0.3,
        springLength: currentMode === 'incident' ? 150 : 180,
        springConstant: 0.04,
        damping: 0.09,
      },
      stabilization: { iterations: currentMode === 'incident' ? 140 : 300 },
    };
  }
  return base;
}

// ── Render graph ──────────────────────────────────────────────
function renderGraph(graph, layout = 'force') {
  currentLayout = layout;
  const container = $('graph');
  const { nodes, edges } = buildDatasets(graph);
  _lastGraphNodes = nodes;

  _nodesDS = new vis.DataSet(nodes);
  _edgesDS = new vis.DataSet(edges);

  const data = { nodes: _nodesDS, edges: _edgesDS };

  if (network) { network.destroy(); network = null; }

  network = new vis.Network(container, data, getOptions(layout));

  // Draw red flag badge above blocked/flagged nodes
  // Cache for loaded images
  const imgCache = {};

  network.on('afterDrawing', (ctx) => {
    const allNodeIds = Object.keys(nodeColorMap);
    if (allNodeIds.length === 0) return;

    // Only draw nodes that are not hidden in the DataSet
    const visibleIds = allNodeIds.filter(id => {
      const nd = _nodesDS && _nodesDS.get(id);
      return nd && !nd.hidden;
    });

    const positions = network.getPositions(visibleIds);
    ctx.save();

    visibleIds.forEach(id => {
      const pos = positions[id];
      if (!pos) return;

      const meta = nodeColorMap[id];
      const x = pos.x;
      const y = pos.y;
      const r = meta.radius;
      const borderColor = meta.borderColor;
      const imgUrl = meta.image;

      // Draw outer circle (border)
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.fillStyle = borderColor;
      ctx.fill();

      // Draw inner circle (border thickness = 6px)
      ctx.beginPath();
      ctx.arc(x, y, r - 6, 0, 2 * Math.PI);
      ctx.fillStyle = '#0d1117';
      ctx.fill();

      // Draw image clipped to circle
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r - 7, 0, 2 * Math.PI);
      ctx.clip();

      // Load and draw image
      if (!imgCache[imgUrl]) {
        const img = new Image();
        img.src = imgUrl;
        imgCache[imgUrl] = img;
      }

      const img = imgCache[imgUrl];
      if (img.complete) {
        const size = (r - 7) * 2;
        ctx.drawImage(img, x - (r - 7), y - (r - 7), size, size);
      }

      ctx.restore();
    });

    // Draw flag emoji directly above blocked/flagged nodes (transparent background)
    if (blockedFlaggedNodes.size > 0) {
      // Only flag nodes that are currently visible
      const visibleFlagged = [...blockedFlaggedNodes].filter(id => {
        const nd = _nodesDS && _nodesDS.get(id);
        return nd && !nd.hidden;
      });
      if (visibleFlagged.length > 0) {
        const flagPositions = network.getPositions(visibleFlagged);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        visibleFlagged.forEach(id => {
          const pos = flagPositions[id];
          if (!pos) return;
          const nodeRadius = (nodeColorMap[id] && nodeColorMap[id].radius) || 24;
          const bx = pos.x;
          const by = pos.y - nodeRadius - 12;
          ctx.font = '18px serif';
          ctx.fillText('\ud83d\udea9', bx, by);
        });
      }
    }

    ctx.restore();
  });

  network.on('click', params => {
    if (params.nodes.length === 0) return;
    const nodeId = params.nodes[0];
    const node = nodes.find(n => n.id === nodeId);
    if (node) showDetail(node._data);
  });

  network.on('hoverNode', params => {
    const nodeId = params.node;
    const node = nodes.find(n => n.id === nodeId);
    if (!node) return;
    showHoverCard(node._data);
  });

  network.on('blurNode', () => {
    hideHoverCard();
  });

  network.on('dragStart', () => {
    hideHoverCard();
  });

  network.on('deselectNode', () => {
    detailEl.style.display = 'none';
  });

  // Stats
  $('statNodes').textContent = graph.meta.totalNodes;
  $('statEdges').textContent = graph.meta.totalEdges;

  const cacheEl = $('cacheStatus');
  if (cacheEl) {
    if (graph.meta.fromCache && graph.meta.cacheAgeSeconds != null) {
      const age = graph.meta.cacheAgeSeconds;
      const label = age < 60 ? `${age}s ago` : `${Math.floor(age / 60)}m ago`;
      cacheEl.textContent = `\u26A1 Cached (${label})`;
      cacheEl.style.color = 'var(--text-muted)';
    } else {
      cacheEl.textContent = '\u2714 Live data';
      cacheEl.style.color = '#3fb950';
    }
  }

  statsEl.style.display = 'flex';
  toolbar.style.display = 'flex';

  // Build status filter checkboxes from this graph's statuses
  buildStatusFilter(graph.nodes);
}

// ── Detail panel ──────────────────────────────────────────────
function showDetail(n) {
  const ss = statusStyle(n.status);
  const jiraUrl = _jiraBaseUrl ? `${_jiraBaseUrl}/browse/${encodeURIComponent(n.id)}` : null;
  const linkHtml = jiraUrl
    ? `<a class="jira-link" href="${jiraUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(n.id)} ↗</a>`
    : escapeHtml(n.id);
  detailContent.innerHTML = `
    <div class="field">
      <span class="field-name">Key: </span>
      ${linkHtml}
    </div>
    <div class="field" style="margin-bottom:8px">
      <span class="field-value" style="font-size:0.9rem">${escapeHtml(n.title)}</span>
    </div>
    <div class="field">
      <span class="field-name">Type: </span>
      <span class="badge" style="background:${colorFor(n.type).bg};color:${colorFor(n.type).font}">${escapeHtml(n.type)}</span>
    </div>
    <div class="field">
      <span class="field-name">Status: </span>
      <span class="badge" style="background:${ss.bg};color:${ss.color}">${escapeHtml(n.status)}</span>
    </div>
    <div class="field">
      <span class="field-name">Priority: </span>
      <span class="field-value">${escapeHtml(n.priority)}</span>
    </div>
    <div class="field">
      <span class="field-name">Assignee: </span>
      <span class="field-value">${escapeHtml(n.assignee)}</span>
    </div>
    <div class="field">
      <span class="field-name">Team: </span>
      <span class="field-value">${escapeHtml(n.team || 'Unassigned')}</span>
    </div>
  `;
  detailEl.style.display = 'block';
}

// ── Status filter ─────────────────────────────────────────────
function buildStatusFilter(rawNodes) {
  const filterSection = $('statusFilterSection');
  const filterList    = $('statusFilterList');
  if (!filterSection || !filterList) return;

  // Collapsible toggle
  const toggleEl   = $('statusFilterToggle');
  const chevronEl  = $('statusFilterChevron');
  const bodyEl     = $('statusFilterBody');
  if (toggleEl && !toggleEl._bound) {
    toggleEl._bound = true;
    toggleEl.addEventListener('click', () => {
      const open = bodyEl.style.display !== 'none';
      bodyEl.style.display = open ? 'none' : 'block';
      chevronEl.classList.toggle('open', !open);
    });
  }

  // Collect unique statuses preserving insertion order
  const statuses = [...new Set(rawNodes.map(n => n.status || 'Unknown').filter(Boolean))].sort();

  filterList.innerHTML = '';

  // "All / None" quick-toggle row
  const allRow = document.createElement('div');
  allRow.className = 'filter-all-row';
  allRow.innerHTML = `
    <button class="filter-quick" id="filterSelectAll">All</button>
    <button class="filter-quick" id="filterSelectNone">None</button>
    <span style="font-size:0.72rem;color:var(--text-muted);margin-left:4px" id="filterCount"></span>
  `;
  filterList.appendChild(allRow);

  statuses.forEach(status => {
    const ss  = statusStyle(status);
    const id  = `sf-${status.replace(/\s+/g, '-')}`;
    const row = document.createElement('label');
    row.className = 'filter-row';
    row.innerHTML = `
      <input type="checkbox" class="status-cb" data-status="${status}" checked />
      <span class="filter-dot" style="background:${ss.color};border-color:${ss.color}"></span>
      <span class="filter-label">${escapeHtml(status)}</span>
    `;
    filterList.appendChild(row);
  });

  filterSection.style.display = 'block';
  updateFilterCount();
  applyStatusFilter();

  filterList.addEventListener('change', () => {
    updateFilterCount();
    applyStatusFilter();
  });

  $('filterSelectAll').addEventListener('click', () => {
    filterList.querySelectorAll('.status-cb').forEach(cb => cb.checked = true);
    updateFilterCount();
    applyStatusFilter();
  });

  $('filterSelectNone').addEventListener('click', () => {
    filterList.querySelectorAll('.status-cb').forEach(cb => cb.checked = false);
    updateFilterCount();
    applyStatusFilter();
  });
}

function updateFilterCount() {
  const all    = document.querySelectorAll('.status-cb').length;
  const active = document.querySelectorAll('.status-cb:checked').length;
  const el = $('filterCount');
  if (el) el.textContent = `${active}/${all} shown`;
}

function applyStatusFilter() {
  if (!_nodesDS || !_edgesDS) return;

  const hiddenStatuses = new Set(
    [...document.querySelectorAll('.status-cb:not(:checked)')].map(cb => cb.dataset.status)
  );

  // Update node visibility
  const nodeUpdates = _lastGraphNodes.map(n => ({
    id:     n.id,
    hidden: hiddenStatuses.has(n._data.status),
  }));

  // Build set of currently visible node IDs
  const visibleIds = new Set(
    _lastGraphNodes
      .filter(n => !hiddenStatuses.has(n._data.status))
      .map(n => n.id)
  );

  _nodesDS.update(nodeUpdates);

  // Hide edges where either endpoint is hidden
  const edgeUpdates = _edgesDS.get().map(e => ({
    id:     e.id,
    hidden: !visibleIds.has(e.from) || !visibleIds.has(e.to),
  }));
  _edgesDS.update(edgeUpdates);
}

function setMode(mode) {
  currentMode = mode;
  const isEpic = mode === 'epic';

  tabEpicEl.classList.toggle('active', isEpic);
  tabIncidentEl.classList.toggle('active', !isEpic);

  epicQueryPanelEl.style.display = isEpic ? 'block' : 'none';
  incidentQueryPanelEl.style.display = isEpic ? 'none' : 'block';

  const epicsBrowser = $('epicsBrowserSection');
  if (epicsBrowser) epicsBrowser.style.display = isEpic ? 'block' : 'none';

  // Hide the post-render status filter in incident mode — it has its own status controls
  const statusFilterSection = $('statusFilterSection');
  if (!isEpic && statusFilterSection) statusFilterSection.style.display = 'none';
  if (isEpic && statusFilterSection) statusFilterSection.style.display = '';
}

async function loadIncidentFilters() {
  if (!incidentTeamEl || !incidentStatusListEl) return;

  try {
    const key = incidentKeyEl && incidentKeyEl.value
      ? incidentKeyEl.value.trim().toUpperCase()
      : '';
    const url = key
      ? `${INCIDENT_FILTERS_API}?incidentKey=${encodeURIComponent(key)}`
      : INCIDENT_FILTERS_API;
    const resp = await fetch(url);
    const json = await resp.json();
    if (!resp.ok) throw new Error(json.error || `Server returned ${resp.status}`);

    const mergedTeams = [...new Set([...(INCIDENT_TEAM_PRESETS || []), ...((json && json.teams) || [])])]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
    const mergedStatuses = [...new Set([...(INCIDENT_STATUS_PRESETS || []), ...((json && json.statuses) || [])])]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));

    populateIncidentFilters(mergedTeams, mergedStatuses);
  } catch (_) {
    // Keep fallback defaults; request errors are surfaced during graph load.
  }
}

function populateIncidentFilters(teams, statuses) {
  if (!incidentTeamEl || !incidentStatusListEl) return;

  const prevTeam = incidentTeamEl.value;
  const prevStatuses = new Set(
    [...incidentStatusListEl.querySelectorAll('.incident-status-cb:checked')]
      .map(cb => cb.value)
  );

  incidentTeamEl.innerHTML = '<option value="">All teams</option>';
  teams.forEach(team => {
    const opt = document.createElement('option');
    opt.value = team;
    opt.textContent = team;
    incidentTeamEl.appendChild(opt);
  });

  const INCIDENT_DEFAULT_STATUSES = new Set(['In Progress', 'Postmortem']);
  incidentStatusListEl.innerHTML = '';
  statuses.forEach(status => {
    const id = `incident-status-${status.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    const checked = prevStatuses.size === 0 ? INCIDENT_DEFAULT_STATUSES.has(status) : prevStatuses.has(status);
    const row = document.createElement('label');
    row.className = 'filter-row';
    row.htmlFor = id;
    row.innerHTML = `
      <input id="${id}" type="checkbox" class="incident-status-cb" value="${escapeHtml(status)}" ${checked ? 'checked' : ''} />
      <span class="filter-label">${escapeHtml(status)}</span>
    `;
    incidentStatusListEl.appendChild(row);
  });

  if (prevTeam && [...teams, ''].includes(prevTeam)) incidentTeamEl.value = prevTeam;
}

function getSelectedIncidentStatuses() {
  if (!incidentStatusListEl) return [];
  return [...incidentStatusListEl.querySelectorAll('.incident-status-cb:checked')]
    .map(cb => String(cb.value || '').trim())
    .filter(Boolean);
}

// ── Fetch & render ────────────────────────────────────────────
async function fetchAndRender(forceRefresh = false) {
  const epicKey = epicKeyEl.value.trim().toUpperCase();
  const depth   = depthEl.value;

  if (!epicKey) {
    alert('Please enter an Epic key.');
    return;
  }

  showOverlay(loadingOv);
  fetchBtn.disabled = true;
  detailEl.style.display = 'none';
  toolbar.style.display = 'none';
  statsEl.style.display = 'none';

  try {
    const resp = await fetch(EPIC_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ epicKey, depth: Number(depth), forceRefresh }),
    });

    const json = await resp.json();

    if (!resp.ok) {
      throw new Error(json.error || `Server returned ${resp.status}`);
    }

    showOverlay(null);
    renderGraph(json, currentLayout);
  } catch (err) {
    errorMsg.textContent = err.message;
    showOverlay(errorOv);
  } finally {
    fetchBtn.disabled = false;
  }
}

async function fetchAndRenderIncidentMap(forceRefresh = false) {
  const depth = Number(incidentDepthEl.value || 2);
  const incidentKey = String((incidentKeyEl && incidentKeyEl.value) || '').trim().toUpperCase();
  const team = String(incidentTeamEl.value || '').trim();
  const statuses = getSelectedIncidentStatuses();

  showOverlay(loadingOv);
  incidentFetchBtn.disabled = true;
  detailEl.style.display = 'none';
  toolbar.style.display = 'none';
  statsEl.style.display = 'none';

  try {
    const resp = await fetch(INCIDENT_GRAPH_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incidentKey, team, statuses, depth, forceRefresh }),
    });

    const json = await resp.json();
    if (!resp.ok) throw new Error(json.error || `Server returned ${resp.status}`);

    showOverlay(null);
    renderGraph(json, currentLayout);
  } catch (err) {
    errorMsg.textContent = err.message;
    showOverlay(errorOv);
  } finally {
    incidentFetchBtn.disabled = false;
  }
}

// ── Button wiring ─────────────────────────────────────────────
fetchBtn.addEventListener('click', () => fetchAndRender(false));
if (incidentFetchBtn) {
  incidentFetchBtn.addEventListener('click', () => fetchAndRenderIncidentMap(false));
}

if (incidentKeyEl) {
  incidentKeyEl.addEventListener('keydown', e => {
    if (e.key === 'Enter') fetchAndRenderIncidentMap(false);
  });
  incidentKeyEl.addEventListener('blur', () => {
    incidentKeyEl.value = incidentKeyEl.value.trim().toUpperCase();
    loadIncidentFilters();
  });
}

if (tabEpicEl && tabIncidentEl) {
  tabEpicEl.addEventListener('click', () => setMode('epic'));
  tabIncidentEl.addEventListener('click', async () => {
    setMode('incident');
    await loadIncidentFilters();
  });
}

setMode('epic');

// Pre-populate Incident Map dropdowns immediately, then refresh in background.
populateIncidentFilters(INCIDENT_TEAM_PRESETS, INCIDENT_STATUS_PRESETS);
loadIncidentFilters();

epicKeyEl.addEventListener('keydown', e => {
  if (e.key === 'Enter') fetchAndRender(false);
});

const refreshBtn = $('refreshBtn');
if (refreshBtn) {
  refreshBtn.addEventListener('click', () => {
    if (currentMode === 'incident') {
      fetchAndRenderIncidentMap(true);
    } else {
      fetchAndRender(true);
    }
  });
}

$('fitBtn').addEventListener('click', () => network && network.fit({ animation: true }));

$('hierarchyBtn').addEventListener('click', () => {
  if (network) {
    currentLayout = 'hierarchy';
    network.setOptions(getOptions('hierarchy'));
  }
});

$('forceBtn').addEventListener('click', () => {
  if (network) {
    currentLayout = 'force';
    network.setOptions(getOptions('force'));
    network.startSimulation();
  }
});

// ============================================================
// Epic Browser & Favourites
// ============================================================
const FAV_KEY = 'jira-viz-favourites';

function loadFavs() {
  try { return JSON.parse(localStorage.getItem(FAV_KEY) || '[]'); } catch (_) { return []; }
}

function saveFavs(favs) {
  localStorage.setItem(FAV_KEY, JSON.stringify(favs));
}

function isFav(key) {
  return loadFavs().some(f => f.key === key);
}

function toggleFav(epic) {
  let favs = loadFavs();
  if (favs.some(f => f.key === epic.key)) {
    favs = favs.filter(f => f.key !== epic.key);
  } else {
    favs.unshift({ key: epic.key, summary: epic.summary, status: epic.status, project: epic.project });
  }
  saveFavs(favs);
}

function pickEpic(key) {
  epicKeyEl.value = key;
  fetchAndRender();
}

function renderEpicItem(epic, container) {
  const fav = isFav(epic.key);
  const item = document.createElement('div');
  item.className = 'epic-item';
  item.innerHTML = `
    <button class="fav-btn ${fav ? 'active' : ''}" title="${fav ? 'Remove from favourites' : 'Add to favourites'}">★</button>
    <span class="ep-key">${epic.key}</span>
    <span class="ep-summary" title="${epic.summary}">${epic.summary}</span>
  `;
  // Click on key or summary → pick
  const clickable = item.querySelector('.ep-summary');
  const keyEl2 = item.querySelector('.ep-key');
  [clickable, keyEl2].forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    pickEpic(epic.key);
  }));
  item.querySelector('.fav-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFav(epic);
    renderEpicLists(window._lastEpicList || []);
  });
  container.appendChild(item);
}

function renderEpicLists(epics) {
  window._lastEpicList = epics;
  const favList = $('favouritesList');
  const allList = $('allEpicsList');
  favList.innerHTML = '';
  allList.innerHTML = '';

  const favKeys = new Set(loadFavs().map(f => f.key));

  // Favourites section
  const favEpics = loadFavs();
  if (favEpics.length > 0) {
    const label = document.createElement('div');
    label.className = 'epics-section-label';
    label.textContent = '★ Favourites';
    favList.appendChild(label);
    favEpics.forEach(f => renderEpicItem(f, favList));
  }

  // All epics section
  if (epics.length > 0) {
    const label = document.createElement('div');
    label.className = 'epics-section-label';
    label.textContent = 'All Epics';
    allList.appendChild(label);
    epics.forEach(e => renderEpicItem(e, allList));
  } else if (favEpics.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:var(--text-muted);font-size:0.8rem;padding:8px 2px';
    empty.textContent = 'No epics found.';
    allList.appendChild(empty);
  }
}

async function loadEpics() {
  const projectKey = $('projectFilter').value.trim();

  if (!projectKey) {
    $('allEpicsList').innerHTML = '<div style="color:var(--danger);font-size:0.8rem;padding:6px 2px">Please enter a project key (e.g. CUST).</div>';
    return;
  }

  const loadingEl  = $('epicsLoading');
  const loadBtn    = $('loadEpicsBtn');
  loadingEl.style.display = 'block';
  loadBtn.disabled = true;
  $('allEpicsList').innerHTML = '';

  try {
    const resp = await fetch('/api/epics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectKey }),
    });
    const json = await resp.json();
    if (!resp.ok) throw new Error(json.error || `Server error ${resp.status}`);
    renderEpicLists(json);
  } catch (err) {
    $('allEpicsList').innerHTML = `<div style="color:var(--danger);font-size:0.8rem;padding:6px 2px">${err.message}</div>`;
  } finally {
    loadingEl.style.display = 'none';
    loadBtn.disabled = false;
  }
}

// ── Epic Browser toggle & wiring ──────────────────────────────
$('epicsBrowserToggle').addEventListener('click', () => {
  const body = $('epicsBrowserBody');
  const chevron = $('epicsChevron');
  const open = body.style.display === 'none' || body.style.display === '';
  body.style.display = open ? 'block' : 'none';
  chevron.classList.toggle('open', open);
  // Auto-render favourite list when opening even before loading
  if (open) renderEpicLists(window._lastEpicList || []);
});

$('loadEpicsBtn').addEventListener('click', loadEpics);

// Allow pressing Enter in the project filter box to load
$('projectFilter').addEventListener('keydown', e => {
  if (e.key === 'Enter') loadEpics();
});
