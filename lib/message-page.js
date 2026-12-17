'use strict';

const { messageChoicesSql } = require('./decision-workbench');

// Keep the expression identical in the index and ORDER BY. Old clients may
// have saved incomplete metadata, which sorts with other unnumbered rows.
const clientOrder = `CASE WHEN json_valid(client_metadata) THEN json_extract(client_metadata, '$.client_order') END`;
const messageOrderIndex = `CREATE INDEX IF NOT EXISTS idx_messages_client_order
    ON messages(session_id, ${clientOrder}, created_at, id)`;

function parseMessagePage({ limit, offset, revision }) {
    if (limit === undefined && offset === undefined && revision === undefined) return {};
    if (typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200) return null;
    for (const value of [offset, revision]) {
        if (value !== undefined && (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) return null;
    }
    return { limit: Number(limit), offset: Number(offset ?? 0), revision: revision === undefined ? undefined : Number(revision) };
}

async function loadMessagePage(all, sessionId, userId, { limit, offset }) {
    const params = [sessionId, userId];
    const direction = limit ? 'DESC' : 'ASC';
    if (limit) params.push(limit + 1, offset);
    const rows = await all(`SELECT id, session_id, role, content, request_id, reasoning_content, model, attachments,
            enable_search, thinking_mode, internet_mode, sources, process_trace, client_metadata, created_at, ${messageChoicesSql},
            CASE WHEN attachments IS NOT NULL AND attachments != '' AND attachments != '[]'
                 THEN 1 ELSE 0 END AS has_attachments
        FROM messages WHERE session_id = (SELECT id FROM sessions WHERE id = ? AND user_id = ?)
        ORDER BY ${clientOrder} ${direction}, created_at ${direction}, id ${direction}
        ${limit ? 'LIMIT ? OFFSET ?' : ''}`, params);
    const hasMore = Boolean(limit && rows.length > limit);
    if (hasMore) rows.pop();
    if (limit) rows.reverse();
    return { rows, hasMore };
}

module.exports = { messageOrderIndex, parseMessagePage, loadMessagePage };
