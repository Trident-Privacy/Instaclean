const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function escapeCsvCell(value) {
  let str = value == null ? '' : String(value);
  if (/^[\s\u0000-\u001F]*[=+\-@|]/.test(str) || /^[\t\r\n]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function formatIgMessageRecord(item, userMap = {}) {
  const safe = item && typeof item === 'object' ? item : {};
  const uid = safe.user_id != null ? String(safe.user_id) : '';
  const tsMicros = Number(safe.timestamp);
  let iso = '';
  if (Number.isFinite(tsMicros) && tsMicros > 0) {
    const d = new Date(Math.floor(tsMicros / 1000));
    if (!Number.isNaN(d.getTime())) iso = d.toISOString();
  }
  let text = safe.text || '';
  if (!text && safe.item_type && safe.item_type !== 'text') {
    text = `[${safe.item_type}]`;
  }
  return {
    id: safe.item_id ? String(safe.item_id) : '',
    timestamp: iso,
    sender_id: uid,
    sender: userMap[uid] || uid || 'unknown',
    type: safe.item_type || 'text',
    content: text
  };
}

function buildExportContent(items, format, meta = {}) {
  const userMap = meta.userMap || {};
  const ordered = [...(Array.isArray(items) ? items : [])]
    .reverse()
    .map((it) => formatIgMessageRecord(it, userMap));

  if (format === 'json') {
    const payload = {
      exported_at: new Date().toISOString(),
      source: meta.label || 'Instagram DM Thread',
      thread_id: meta.threadId || '',
      message_count: ordered.length,
      messages: ordered
    };
    return {
      content: JSON.stringify(payload, null, 2),
      mime: 'application/json;charset=utf-8',
      ext: 'json'
    };
  }

  if (format === 'csv') {
    const header = ['ID', 'Timestamp', 'Sender ID', 'Sender', 'Type', 'Content'];
    const lines = [header.map(escapeCsvCell).join(',')];
    for (const m of ordered) {
      lines.push(
        [
          escapeCsvCell(m.id),
          escapeCsvCell(m.timestamp),
          escapeCsvCell(m.sender_id),
          escapeCsvCell(m.sender),
          escapeCsvCell(m.type),
          escapeCsvCell(m.content)
        ].join(',')
      );
    }
    return {
      content: '\uFEFF' + lines.join('\r\n'),
      mime: 'text/csv;charset=utf-8',
      ext: 'csv'
    };
  }

  const safeLabel = String(meta.label || 'Instagram DM Thread').replace(/[\r\n]+/g, ' ');
  const lines = [
    `# Export: ${safeLabel}`,
    `# Thread ID: ${meta.threadId || 'unknown'}`,
    `# Exported: ${new Date().toISOString()}`,
    `# Messages: ${ordered.length}`,
    ''
  ];
  for (const m of ordered) {
    const ts = m.timestamp ? m.timestamp.replace('T', ' ').slice(0, 19) : '';
    const safeContent = String(m.content || '').replace(/\r?\n/g, '\n  ');
    lines.push(`[${ts}] ${m.sender}: ${safeContent}`);
  }
  return {
    content: lines.join('\n'),
    mime: 'text/plain;charset=utf-8',
    ext: 'txt'
  };
}

function sanitizeFilename(name) {
  let clean = String(name || 'export')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 64);
  if (!clean || WINDOWS_RESERVED_RE.test(clean)) {
    clean = 'export';
  }
  return clean;
}

function triggerLocalDownload(content, mime, filename) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    escapeCsvCell,
    formatIgMessageRecord,
    buildExportContent,
    sanitizeFilename,
    triggerLocalDownload
  };
}
