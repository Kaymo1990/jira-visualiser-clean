require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// In-memory TTL cache
// ---------------------------------------------------------------------------
class TtlCache {
  constructor() { this._store = new Map(); }

  get(key) {
    const entry = this._store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expires) { this._store.delete(key); return undefined; }
    return entry.value;
  }

  set(key, value, ttlMs) {
    this._store.set(key, { value, expires: Date.now() + ttlMs, setAt: Date.now() });
  }

  ageSeconds(key) {
    const entry = this._store.get(key);
    if (!entry || Date.now() > entry.expires) return null;
    return Math.floor((Date.now() - entry.setAt) / 1000);
  }

  delete(key) { this._store.delete(key); }
  clear()     { this._store.clear(); }
}

const GRAPH_TTL = 5  * 60 * 1000; // 5 minutes
const ISSUE_TTL = 5  * 60 * 1000; // 5 minutes
const EPICS_TTL = 5  * 60 * 1000; // 5 minutes
const INCIDENT_TTL = 5 * 60 * 1000; // 5 minutes
const FIELD_TTL = 30 * 60 * 1000; // 30 minutes (field IDs rarely change)
const INCIDENT_SEED_LIMIT = 180;
const INCIDENT_NODE_LIMIT = 350;

const graphCache = new TtlCache();
const issueCache = new TtlCache();
const epicsCache = new TtlCache();
const incidentCache = new TtlCache();
const fieldCache = new TtlCache();

// ---------------------------------------------------------------------------
// Jira helper — credentials come from either .env or the request body/headers
// ---------------------------------------------------------------------------
function buildJiraClient(baseUrl, email, token) {
  const encoded = Buffer.from(`${email}:${token}`).toString('base64');
  return axios.create({
    baseURL: baseUrl.replace(/\/$/, ''),
    headers: {
      Authorization: `Basic ${encoded}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  });
}

// Sanitise a string so it is safe to embed in JQL
function escapeJql(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfToText).join('');

  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';

  const content = Array.isArray(node.content) ? node.content.map(adfToText).join('') : '';
  if (node.type === 'paragraph') return `${content}\n`;
  if (node.type === 'listItem') return `- ${content}`;

  return content;
}

function normalizeJiraText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(normalizeJiraText).filter(Boolean).join('\n').trim();
  if (value.type === 'doc') return adfToText(value).replace(/\n{3,}/g, '\n\n').trim();
  return String(value).trim();
}

async function detectAcceptanceCriteriaFieldId(client) {
  const hit = fieldCache.get('acFieldId');
  if (hit !== undefined) return hit;
  try {
    const { data } = await client.get('/rest/api/3/field');
    const match = (data || []).find(f => /acceptance\s*criteria/i.test((f && f.name) || ''));
    const id = match ? match.id : null;
    fieldCache.set('acFieldId', id, FIELD_TTL);
    return id;
  } catch (_) {
    return null;
  }
}

function toJqlCustomFieldRef(fieldId) {
  const m = String(fieldId || '').match(/^customfield_(\d+)$/i);
  return m ? `cf[${m[1]}]` : null;
}

function normalizeTeamValue(raw) {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) return raw.map(normalizeTeamValue).filter(Boolean).join(', ');
  if (typeof raw === 'object') {
    if (typeof raw.teamName === 'string') return raw.teamName.trim();
    if (typeof raw.name === 'string') return raw.name.trim();
    if (typeof raw.value === 'string') return raw.value.trim();
    if (typeof raw.displayName === 'string') return raw.displayName.trim();
  }
  return String(raw).trim();
}

function teamMatchesSelection(rawTeamValue, selectedTeam) {
  const normalized = normalizeTeamValue(rawTeamValue);
  const wanted = String(selectedTeam || '').trim().toLowerCase();
  if (!normalized || !wanted) return false;

  const wantedCompact = wanted.replace(/[^a-z0-9]/g, '');

  return normalized
    .split(',')
    .map(x => x.trim().toLowerCase())
    .filter(Boolean)
    .some(x => {
      if (x === wanted) return true;
      if (x.includes(wanted) || wanted.includes(x)) return true;
      const xCompact = x.replace(/[^a-z0-9]/g, '');
      return xCompact === wantedCompact || xCompact.includes(wantedCompact);
    });
}

const INCIDENT_ISSUE_TYPES = ['Platform Inicident', 'Platform Incident', 'Incident'];
const INCIDENT_ISSUETYPE_JQL = `issuetype IN (${INCIDENT_ISSUE_TYPES.map(t => `"${escapeJql(t)}"`).join(', ')})`;

async function detectTeamFieldCandidates(client) {
  const hit = fieldCache.get('teamFieldCandidates');
  if (hit !== undefined) return hit;

  try {
    const { data } = await client.get('/rest/api/3/field');
    const fields = (data || []).filter(f => /^customfield_/i.test((f && f.id) || ''));
    const candidates = fields
      .filter(f => /team|squad/i.test((f && f.name) || ''))
      .sort((a, b) => {
        const aName = String((a && a.name) || '').trim();
        const bName = String((b && b.name) || '').trim();
        const aExact = /^team$/i.test(aName);
        const bExact = /^team$/i.test(bName);
        if (aExact && !bExact) return -1;
        if (!aExact && bExact) return 1;
        return aName.localeCompare(bName);
      });
    const ids = candidates.map(f => f.id).filter(Boolean);
    fieldCache.set('teamFieldCandidates', ids, FIELD_TTL);
    return ids;
  } catch (_) {
    return [];
  }
}

function getIssueTeamValue(fields, teamFieldCandidates = [], preferredTeamFieldId = null) {
  const f = fields || {};
  const orderedIds = [...new Set([
    ...teamFieldCandidates,
    preferredTeamFieldId,
  ].filter(Boolean))];

  for (const id of orderedIds) {
    const value = normalizeTeamValue(f[id]);
    if (value) return value;
  }

  return '';
}

async function detectTeamFieldId(client) {
  const hit = fieldCache.get('teamFieldId');
  if (hit !== undefined) return hit;
  try {
    const { data } = await client.get('/rest/api/3/field');
    const fields = (data || []).filter(f => /^customfield_/i.test((f && f.id) || ''));
    const candidates = fields.filter(f => /team|squad/i.test((f && f.name) || ''));
    if (candidates.length === 0) {
      fieldCache.set('teamFieldId', null, FIELD_TTL);
      return null;
    }

    // Sample incident issues and pick the team-like field with the most non-empty values.
    const sampleIssues = await searchIssuesEnhanced(client, {
      jql: `${INCIDENT_ISSUETYPE_JQL} ORDER BY updated DESC`,
      fields: candidates.map(c => c.id),
      maxResults: 100,
    });

    let best = null;
    let bestCount = -1;
    for (const c of candidates) {
      let count = 0;
      for (const issue of sampleIssues) {
        const v = normalizeTeamValue(issue && issue.fields ? issue.fields[c.id] : null);
        if (v) count += 1;
      }
      const isExact = /^team$/i.test((c.name || '').trim());
      const effectiveCount = count + (isExact ? 0.5 : 0);
      if (effectiveCount > bestCount) {
        bestCount = effectiveCount;
        best = c;
      }
    }

    const id = best ? best.id : null;
    fieldCache.set('teamFieldId', id, FIELD_TTL);
    return id;
  } catch (_) {
    return null;
  }
}

function buildIssueFields(acceptanceFieldId) {
  const baseFields = [
    'summary',
    'description',
    'status',
    'issuetype',
    'priority',
    'assignee',
    'issuelinks',
    'subtasks',
    'parent',
    'customfield_10021',
  ];

  if (acceptanceFieldId) baseFields.push(acceptanceFieldId);
  return baseFields.join(',');
}

function extractAcceptanceCriteria(fields, acceptanceFieldId) {
  if (!acceptanceFieldId || !fields) return '';
  return normalizeJiraText(fields[acceptanceFieldId]);
}

async function searchIssuesEnhanced(client, { jql, fields = [], maxResults = 100 }) {
  const issues = [];
  let nextPageToken = null;

  while (true) {
    const params = new URLSearchParams();
    params.set('jql', jql);
    params.set('maxResults', String(maxResults));
    fields.forEach(f => params.append('fields', f));
    if (nextPageToken) params.set('nextPageToken', nextPageToken);

    const { data } = await client.get(`/rest/api/3/search/jql?${params.toString()}`);
    issues.push(...(data.issues || []));

    if (data.isLast || !data.nextPageToken) break;
    nextPageToken = data.nextPageToken;
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Fetch a single issue (fields we need) — cached per issue key
// ---------------------------------------------------------------------------
async function fetchIssue(client, issueKey, fields) {
  const cacheKey = `issue:${issueKey}`;
  const hit = issueCache.get(cacheKey);
  if (hit) return hit;
  const { data } = await client.get(`/rest/api/3/issue/${issueKey}?fields=${fields}`);
  issueCache.set(cacheKey, data, ISSUE_TTL);
  return data;
}

// ---------------------------------------------------------------------------
// Fetch all issues belonging to an epic (handles pagination)
// Uses the POST /rest/api/3/search/jql API (replaces deprecated GET search
// and the removed /rest/agile/1.0/epic endpoint).
// ---------------------------------------------------------------------------
async function fetchEpicIssues(client, epicKey, fields) {
  const issues = [];

  // Strategy 1 – Jira Software Agile API
  try {
    let startAt = 0;
    const maxResults = 100;
    while (true) {
      const { data } = await client.get(
        `/rest/agile/1.0/epic/${epicKey}/issue?startAt=${startAt}&maxResults=${maxResults}&fields=${fields}`
      );
      issues.push(...data.issues);
      if (startAt + data.issues.length >= data.total) break;
      startAt += maxResults;
    }
    if (issues.length > 0) return issues;
  } catch (_) {
    // fall through to JQL
  }

  // Strategy 2 – enhanced JQL search API
  const jql = `issueType != Epic AND ("Epic Link" = "${escapeJql(epicKey)}" OR parent = "${escapeJql(epicKey)}")`;
  return await searchIssuesEnhanced(client, {
    jql,
    fields: fields.split(',').map(f => f.trim()).filter(Boolean),
    maxResults: 100,
  });
}

// ---------------------------------------------------------------------------
// Build full graph: epic → children → linked (recursively, cycle-safe)
// ---------------------------------------------------------------------------
async function buildGraph(client, epicKey, maxDepth = 2) {
  const acceptanceFieldId = await detectAcceptanceCriteriaFieldId(client);
  const teamFieldId = await detectTeamFieldId(client);
  const teamFieldCandidates = await detectTeamFieldCandidates(client);
  const fieldList = buildIssueFields(acceptanceFieldId)
    .split(',')
    .map(f => f.trim())
    .filter(Boolean);
  if (teamFieldId) fieldList.push(teamFieldId);
  teamFieldCandidates.forEach(id => fieldList.push(id));
  const fields = [...new Set(fieldList)].join(',');
  const nodes = new Map();  // key → node data
  const edges = [];
  const visited = new Set();

  async function processIssue(issue, depth) {
    const key = issue.key;
    if (visited.has(key)) return;
    visited.add(key);

    const f = issue.fields;
    const flagged = Array.isArray(f.customfield_10021) && f.customfield_10021.length > 0;
    const blocked = (f.issuelinks || []).some(l =>
      l.inwardIssue && l.type && /block/i.test(l.type.inward || '')
    );
    const description = normalizeJiraText(f.description);
    const acceptanceCriteria = extractAcceptanceCriteria(f, acceptanceFieldId);
    const avatarUrl = f.assignee && f.assignee.avatarUrls && f.assignee.avatarUrls['48x48']
      ? f.assignee.avatarUrls['48x48']
      : null;
    const teamValue = getIssueTeamValue(f, teamFieldCandidates, teamFieldId);
    nodes.set(key, {
      id: key,
      label: key,
      title: f.summary || key,
      description,
      acceptanceCriteria,
      type: (f.issuetype && f.issuetype.name) || 'Issue',
      status: (f.status && f.status.name) || 'Unknown',
      priority: (f.priority && f.priority.name) || 'None',
      assignee: (f.assignee && f.assignee.displayName) || 'Unassigned',
      avatarUrl,
      iconUrl: (f.issuetype && f.issuetype.iconUrl) || null,
      team: teamValue,
      flagged,
      blocked,
    });

    if (depth >= maxDepth) return;

    // Follow issue links
    const links = (f.issuelinks || []);
    for (const link of links) {
      const linked = link.outwardIssue || link.inwardIssue;
      if (!linked) continue;
      const linkedKey = linked.key;
      const relationship = link.type
        ? (link.outwardIssue ? link.type.outward : link.type.inward)
        : 'related to';

      edges.push({
        from: key,
        to: linkedKey,
        label: relationship,
        dashes: true,
      });

      if (!visited.has(linkedKey)) {
        try {
          const full = await fetchIssue(client, linkedKey, fields);
          await processIssue(full, depth + 1);
        } catch (_) {
          // Issue may be inaccessible — add a stub node
          if (!nodes.has(linkedKey)) {
            nodes.set(linkedKey, {
              id: linkedKey,
              label: linkedKey,
              title: linked.fields && linked.fields.summary ? linked.fields.summary : linkedKey,
              description: '',
              acceptanceCriteria: '',
              type: 'Unknown',
              status: 'Unknown',
              priority: 'None',
              assignee: 'Unknown',
              avatarUrl: null,
              iconUrl: null,
              team: '',
            });
          }
        }
      }
    }
  }

  // Fetch the epic itself
  const epicIssue = await fetchIssue(client, epicKey, fields);
  const ef = epicIssue.fields;
  const epicFlagged = Array.isArray(ef.customfield_10021) && ef.customfield_10021.length > 0;
  const epicBlocked = (ef.issuelinks || []).some(l =>
    l.inwardIssue && l.type && /block/i.test(l.type.inward || '')
  );
  const epicAvatarUrl = ef.assignee && ef.assignee.avatarUrls && ef.assignee.avatarUrls['48x48']
    ? ef.assignee.avatarUrls['48x48']
    : null;
  const epicTeamValue = getIssueTeamValue(ef, teamFieldCandidates, teamFieldId);
  nodes.set(epicKey, {
    id: epicKey,
    label: epicKey,
    title: ef.summary || epicKey,
    description: normalizeJiraText(ef.description),
    acceptanceCriteria: extractAcceptanceCriteria(ef, acceptanceFieldId),
    type: 'Epic',
    status: (ef.status && ef.status.name) || 'Unknown',
    priority: (ef.priority && ef.priority.name) || 'None',
    assignee: (ef.assignee && ef.assignee.displayName) || 'Unassigned',
    avatarUrl: epicAvatarUrl,
    iconUrl: (ef.issuetype && ef.issuetype.iconUrl) || null,
    team: epicTeamValue,
    isEpic: true,
    flagged: epicFlagged,
    blocked: epicBlocked,
  });

  // Fetch all child issues
  const children = await fetchEpicIssues(client, epicKey, fields);
  for (const child of children) {
    edges.push({ from: epicKey, to: child.key, label: 'contains', dashes: false });
    await processIssue(child, 1);
  }

  // Also follow epic's own issue links
  await processIssue(epicIssue, 0);

  return {
    nodes: Array.from(nodes.values()),
    edges,
    meta: {
      epicKey,
      totalNodes: nodes.size,
      totalEdges: edges.length,
      fromCache: false,
      cachedAt: new Date().toISOString(),
    },
  };
}

async function buildIncidentGraph(client, { incidentKey = '', team = '', statuses = [], maxDepth = 2 }) {
  const acceptanceFieldId = await detectAcceptanceCriteriaFieldId(client);
  const teamFieldId = await detectTeamFieldId(client);
  const teamFieldCandidates = await detectTeamFieldCandidates(client);
  const fields = buildIssueFields(acceptanceFieldId);
  const fieldList = fields.split(',').map(f => f.trim()).filter(Boolean);
  if (teamFieldId) fieldList.push(teamFieldId);
  teamFieldCandidates.forEach(id => fieldList.push(id));
  const incidentFields = [...new Set(fieldList)].join(',');

  const nodes = new Map();
  const edges = [];
  const visited = new Set();

  let seeds = [];
  if (incidentKey) {
    const issue = await fetchIssue(client, incidentKey, incidentFields);
    seeds = [issue];
  } else {
    // Note: Atlassian Team custom fields store objects (not plain strings) so JQL
    // name-matching (cf[XXXXX] = "Singularity") is unreliable. We omit the team
    // clause from JQL and filter in-memory using normalizeTeamValue instead.
    const clauses = [INCIDENT_ISSUETYPE_JQL];
    if (statuses.length === 1) {
      clauses.push(`status = "${escapeJql(statuses[0])}"`);
    } else if (statuses.length > 1) {
      const statusClause = statuses.map(s => `"${escapeJql(s)}"`).join(', ');
      clauses.push(`status IN (${statusClause})`);
    }

    const seedJql = `${clauses.join(' AND ')} ORDER BY updated DESC`;
    seeds = await searchIssuesEnhanced(client, {
      jql: seedJql,
      fields: [...new Set(fieldList)],
      maxResults: INCIDENT_SEED_LIMIT,
    });

    // Filter by team in-memory (case-insensitive)
    if (team) {
      const teamFieldIds = teamFieldCandidates.length
        ? teamFieldCandidates
        : (teamFieldId ? [teamFieldId] : []);
      seeds = seeds.filter(issue => {
        const f = issue && issue.fields ? issue.fields : {};
        return teamFieldIds.some(id => teamMatchesSelection(f[id], team));
      });
    }
  }

  async function processIssue(issue, depth) {
    const key = issue.key;
    if (visited.has(key)) return;
    if (visited.size >= INCIDENT_NODE_LIMIT) return;
    visited.add(key);

    const f = issue.fields || {};
    const flagged = Array.isArray(f.customfield_10021) && f.customfield_10021.length > 0;
    const blocked = (f.issuelinks || []).some(l =>
      l.inwardIssue && l.type && /block/i.test(l.type.inward || '')
    );
    const description = normalizeJiraText(f.description);
    const acceptanceCriteria = extractAcceptanceCriteria(f, acceptanceFieldId);
    const avatarUrl = f.assignee && f.assignee.avatarUrls && f.assignee.avatarUrls['48x48']
      ? f.assignee.avatarUrls['48x48']
      : null;
    const teamValue = getIssueTeamValue(f, teamFieldCandidates, teamFieldId);

    nodes.set(key, {
      id: key,
      label: key,
      title: f.summary || key,
      description,
      acceptanceCriteria,
      type: (f.issuetype && f.issuetype.name) || 'Issue',
      status: (f.status && f.status.name) || 'Unknown',
      priority: (f.priority && f.priority.name) || 'None',
      assignee: (f.assignee && f.assignee.displayName) || 'Unassigned',
      avatarUrl,
      iconUrl: (f.issuetype && f.issuetype.iconUrl) || null,
      team: teamValue,
      flagged,
      blocked,
    });

    if (depth >= maxDepth) return;

    const links = f.issuelinks || [];
    for (const link of links) {
      const linked = link.outwardIssue || link.inwardIssue;
      if (!linked) continue;
      const linkedKey = linked.key;
      const relationship = link.type
        ? (link.outwardIssue ? link.type.outward : link.type.inward)
        : 'related to';

      edges.push({
        from: key,
        to: linkedKey,
        label: relationship,
        dashes: true,
      });

      if (!visited.has(linkedKey)) {
        try {
          const full = await fetchIssue(client, linkedKey, incidentFields);
          await processIssue(full, depth + 1);
        } catch (_) {
          if (!nodes.has(linkedKey)) {
            nodes.set(linkedKey, {
              id: linkedKey,
              label: linkedKey,
              title: linked.fields && linked.fields.summary ? linked.fields.summary : linkedKey,
              description: '',
              acceptanceCriteria: '',
              type: 'Unknown',
              status: 'Unknown',
              priority: 'None',
              assignee: 'Unknown',
              avatarUrl: null,
              iconUrl: null,
              team: '',
              flagged: false,
              blocked: false,
            });
          }
        }
      }
    }
  }

  for (const incident of seeds) {
    await processIssue(incident, 0);
  }

  return {
    nodes: Array.from(nodes.values()),
    edges,
    meta: {
      totalNodes: nodes.size,
      totalEdges: edges.length,
      fromCache: false,
      query: {
        mode: 'incident-map',
        incidentKey: incidentKey || null,
        team: team || null,
        statuses: statuses.length ? statuses : null,
        depth: maxDepth,
      },
    },
  };
}

async function fetchIncidentFilterData(client, incidentKey = '') {
  const teamFieldId = await detectTeamFieldId(client);
  const teamFieldCandidates = await detectTeamFieldCandidates(client);
  const baseFields = ['status'];
  if (teamFieldId) baseFields.push(teamFieldId);
  teamFieldCandidates.forEach(id => baseFields.push(id));

  const incidents = await searchIssuesEnhanced(client, {
    jql: `${INCIDENT_ISSUETYPE_JQL} ORDER BY updated DESC`,
    fields: baseFields,
    maxResults: 200,
  });

  const teams = new Set();
  const statuses = new Set();

  incidents.forEach(issue => {
    const f = issue.fields || {};
    const st = (f.status && f.status.name) || '';
    if (st) statuses.add(st);
    const tv = getIssueTeamValue(f, teamFieldCandidates, teamFieldId);
    if (tv) teams.add(tv);
  });

  // Include teams from broader project data so the dropdown has all known teams,
  // even if a team has no recently updated incident.
  const teamRefs = [...new Set([
    ...teamFieldCandidates.map(toJqlCustomFieldRef),
    toJqlCustomFieldRef(teamFieldId),
  ].filter(Boolean))];
  if (teamRefs.length) {
    const teamNotEmpty = teamRefs.length === 1
      ? `${teamRefs[0]} is not EMPTY`
      : `(${teamRefs.map(ref => `${ref} is not EMPTY`).join(' OR ')})`;
    if (teamNotEmpty) {
      const teamIssues = await searchIssuesEnhanced(client, {
        jql: `${teamNotEmpty} ORDER BY updated DESC`,
        fields: [...new Set([teamFieldId, ...teamFieldCandidates].filter(Boolean))],
        maxResults: 200,
      });
      teamIssues.forEach(issue => {
        const tv = getIssueTeamValue(issue && issue.fields ? issue.fields : {}, teamFieldCandidates, teamFieldId);
        if (tv) teams.add(tv);
      });
    }
  }

  if (incidentKey) {
    try {
      const fields = [...new Set([
        ...buildIssueFields(null).split(',').map(f => f.trim()).filter(Boolean),
        teamFieldId,
        ...teamFieldCandidates,
      ].filter(Boolean))].join(',');
      const issue = await fetchIssue(client, incidentKey, fields);
      const v = getIssueTeamValue(issue && issue.fields ? issue.fields : {}, teamFieldCandidates, teamFieldId);
      if (v) teams.add(v);
    } catch (_) {
      // Ignore invalid/inaccessible issue key for dropdown warmup.
    }
  }

  return {
    teamFieldId,
    teams: Array.from(teams).sort((a, b) => a.localeCompare(b)),
    statuses: Array.from(statuses).sort((a, b) => a.localeCompare(b)),
  };
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

/**
 * GET /api/config
 * Returns non-sensitive config the frontend needs (base URL for link building).
 */
app.get('/api/config', (_req, res) => {
  res.json({ baseUrl: (process.env.JIRA_BASE_URL || '').replace(/\/$/, '') });
});

/**
 * DELETE /api/cache
 * Clears graph and issue caches (the field-ID cache is left intact).
 */
app.delete('/api/cache', (_req, res) => {
  graphCache.clear();
  issueCache.clear();
  epicsCache.clear();
  res.json({ ok: true });
});

/**
 * POST /api/graph
 * Body: { epicKey, depth? }  — credentials always come from server env vars.
 */
app.post('/api/graph', async (req, res) => {
  try {
    const {
      epicKey,
      depth = 2,
      forceRefresh = false,
    } = req.body;

    const baseUrl = process.env.JIRA_BASE_URL;
    const email   = process.env.JIRA_EMAIL;
    const token   = process.env.JIRA_API_TOKEN;

    if (!baseUrl || !email || !token) {
      return res.status(500).json({ error: 'Server is missing JIRA_BASE_URL, JIRA_EMAIL or JIRA_API_TOKEN in its environment. Check your .env file.' });
    }
    if (!epicKey) {
      return res.status(400).json({ error: 'epicKey is required.' });
    }

    const normKey  = epicKey.trim().toUpperCase();
    const normDepth = Math.min(Number(depth), 3);
    const cacheKey = `graph:${normKey}:${normDepth}`;

    if (!forceRefresh) {
      const hit = graphCache.get(cacheKey);
      if (hit) {
        return res.json({
          ...hit,
          meta: { ...hit.meta, fromCache: true, cacheAgeSeconds: graphCache.ageSeconds(cacheKey) },
        });
      }
    } else {
      // Evict stale entries for this epic so fresh data is fetched
      graphCache.delete(cacheKey);
      // Also evict individual issue entries for this epic key so they re-fetch
      issueCache.delete(`issue:${normKey}`);
    }

    const client = buildJiraClient(baseUrl, email, token);
    const graph = await buildGraph(client, normKey, normDepth);
    graphCache.set(cacheKey, graph, GRAPH_TTL);
    res.json(graph);
  } catch (err) {
    const status = err.response ? err.response.status : 500;
    const message = err.response
      ? `Jira API error ${status}: ${JSON.stringify(err.response.data)}`
      : err.message;
    res.status(status >= 400 ? status : 500).json({ error: message });
  }
});

/**
 * GET /api/incidents/filters
 * Returns available teams and statuses for Incident Map dropdowns.
 */
app.get('/api/incidents/filters', async (_req, res) => {
  try {
    const baseUrl = process.env.JIRA_BASE_URL;
    const email   = process.env.JIRA_EMAIL;
    const token   = process.env.JIRA_API_TOKEN;

    if (!baseUrl || !email || !token) {
      return res.status(500).json({ error: 'Server is missing Jira credentials in its environment.' });
    }

    const incidentKey = (_req.query && _req.query.incidentKey)
      ? String(_req.query.incidentKey).trim().toUpperCase()
      : '';

    const cacheKey = 'incident:filters';
    const hit = incidentCache.get(cacheKey);
    if (hit && !incidentKey) return res.json(hit);

    const client = buildJiraClient(baseUrl, email, token);
    const payload = await fetchIncidentFilterData(client, incidentKey);
    if (!incidentKey) incidentCache.set(cacheKey, payload, INCIDENT_TTL);
    res.json(payload);
  } catch (err) {
    const status = err.response ? err.response.status : 500;
    const message = err.response
      ? `Jira API error ${status}: ${JSON.stringify(err.response.data)}`
      : err.message;
    res.status(status >= 400 ? status : 500).json({ error: message });
  }
});

/**
 * POST /api/incidents/graph
 * Body: { team?, status?, depth? }
 */
app.post('/api/incidents/graph', async (req, res) => {
  try {
    const {
      incidentKey = '',
      team = '',
      statuses = [],
      status = '',
      depth = 2,
      forceRefresh = false,
    } = req.body;

    const baseUrl = process.env.JIRA_BASE_URL;
    const email   = process.env.JIRA_EMAIL;
    const token   = process.env.JIRA_API_TOKEN;

    if (!baseUrl || !email || !token) {
      return res.status(500).json({ error: 'Server is missing Jira credentials in its environment.' });
    }

    const normDepth = Math.min(Number(depth) || 2, 3);
    const normIncidentKey = String(incidentKey || '').trim().toUpperCase();
    const normTeam = String(team || '').trim();
    const normalizedStatuses = Array.isArray(statuses)
      ? statuses.map(s => String(s || '').trim()).filter(Boolean)
      : [];
    if (normalizedStatuses.length === 0 && status) {
      normalizedStatuses.push(String(status).trim());
    }
    const normStatuses = [...new Set(normalizedStatuses)].sort();
    const cacheKey = `incident:${normIncidentKey}:${normTeam}:${normStatuses.join('|')}:${normDepth}`;

    if (!forceRefresh) {
      const hit = incidentCache.get(cacheKey);
      if (hit) {
        return res.json({
          ...hit,
          meta: { ...hit.meta, fromCache: true, cacheAgeSeconds: incidentCache.ageSeconds(cacheKey) },
        });
      }
    } else {
      incidentCache.delete(cacheKey);
    }

    const client = buildJiraClient(baseUrl, email, token);
    const graph = await buildIncidentGraph(client, {
      incidentKey: normIncidentKey,
      team: normTeam,
      statuses: normStatuses,
      maxDepth: normDepth,
    });

    incidentCache.set(cacheKey, graph, INCIDENT_TTL);
    res.json(graph);
  } catch (err) {
    const status = err.response ? err.response.status : 500;
    const message = err.response
      ? `Jira API error ${status}: ${JSON.stringify(err.response.data)}`
      : err.message;
    res.status(status >= 400 ? status : 500).json({ error: message });
  }
});

/**
 * POST /api/epics
 * Body: { baseUrl, email, token, projectKey? }
 * Returns a flat list of all accessible epics, optionally scoped to a project.
 */
app.post('/api/epics', async (req, res) => {
  try {
    const { projectKey } = req.body;

    const baseUrl = process.env.JIRA_BASE_URL;
    const email   = process.env.JIRA_EMAIL;
    const token   = process.env.JIRA_API_TOKEN;

    if (!baseUrl || !email || !token) {
      return res.status(500).json({ error: 'Server is missing Jira credentials in its environment.' });
    }

    const cacheKey = `epics:${projectKey || ''}`;
    const hit = epicsCache.get(cacheKey);
    if (hit) return res.json(hit);

    const client = buildJiraClient(baseUrl, email, token);
    const jqlBase = projectKey
      ? `issuetype = Epic AND project = "${escapeJql(projectKey)}" ORDER BY updated DESC`
      : `issuetype = Epic ORDER BY updated DESC`;

    const epics = await searchIssuesEnhanced(client, {
      jql: jqlBase,
      fields: ['summary', 'status', 'project'],
      maxResults: 100,
    });

    const result = epics.map(e => ({
      key:     e.key,
      summary: e.fields.summary || e.key,
      status:  (e.fields.status && e.fields.status.name) || 'Unknown',
      project: (e.fields.project && e.fields.project.name) || '',
    }));
    epicsCache.set(cacheKey, result, EPICS_TTL);
    res.json(result);
  } catch (err) {
    const status = err.response ? err.response.status : 500;
    const message = err.response
      ? `Jira API error ${status}: ${JSON.stringify(err.response.data)}`
      : err.message;
    res.status(status >= 400 ? status : 500).json({ error: message });
  }
});

// Serve frontend for all other routes
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Jira Epic Visualizer running at http://localhost:${PORT}`);
});
