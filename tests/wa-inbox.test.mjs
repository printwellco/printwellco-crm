// WhatsApp Web-style shared inbox (2027-01-02): presentation layer only.
// Run: node tests/wa-inbox.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const webhook = readFileSync(new URL('../api/webhook.js', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

// --- Pure helpers, extracted and exercised directly ---
const helpers = html.slice(html.indexOf('/*crm-helpers-start*/'), html.indexOf('/*crm-helpers-end*/'));
const pure = html.slice(html.indexOf('/*wa-inbox-pure-start*/'), html.indexOf('/*wa-inbox-pure-end*/'));
const W = new Function(helpers + pure +
  ';return {waListTime,waDayLabel,waMsgTime,waPreviewPrefix,waComposerState,waAvatarColor};')();
// Fixed clock: 2027-01-02 15:00 IST = 09:30 UTC.
const now = Date.parse('2027-01-02T09:30:00Z');
ok(W.waListTime('2027-01-02T04:00:00Z', now) === '9:30 am', 'today shows IST time');
ok(W.waListTime('2027-01-01T04:00:00Z', now) === 'Yesterday', 'yesterday label');
ok(W.waListTime('2026-12-20T04:00:00Z', now) === '20 Dec 2026', 'older shows date with year');
ok(W.waDayLabel('2027-01-02T04:00:00Z', now) === 'Today', 'date separator Today');
ok(W.waDayLabel('2027-01-01T04:00:00Z', now) === 'Yesterday', 'date separator Yesterday');
ok(W.waMsgTime('2027-01-02T04:00:00Z', 'x') === '9:30 am', 'bubble time IST');
ok(W.waMsgTime('', '02 Jan, 9:30 am') === '02 Jan, 9:30 am', 'bubble time falls back to stored label');
ok(W.waPreviewPrefix(['b', '', '', 'hi'], 'Mansi') === 'Kiara: ', 'preview prefix Kiara');
ok(W.waPreviewPrefix(['a', 'Mansi', '', 'hi'], 'Mansi') === 'You: ', 'preview prefix You for own reply');
ok(W.waPreviewPrefix(['a', 'Jasmeet', '', 'hi'], 'Mansi') === 'Jasmeet: ', 'preview prefix other agent named');
ok(W.waPreviewPrefix(['c', '', '', 'hi'], 'Mansi') === '', 'preview no prefix for customer');
ok(W.waAvatarColor('Asha') === W.waAvatarColor('Asha'), 'avatar colour deterministic');

// --- Composer state: disabled with reason, quiet-hours reply allowed ---
ok(W.waComposerState(null, 'Agent', 'Mansi', false).disabled, 'no chat selected disables composer');
const other = W.waComposerState({ agent: 'Jasmeet' }, 'Agent', 'Mansi', false);
ok(other.disabled && /assigned to Jasmeet/.test(other.reason), 'another agent chat disabled with reason');
ok(!W.waComposerState({ agent: '' }, 'Agent', 'Mansi', false).disabled, 'unassigned chat replyable (claims)');
ok(!W.waComposerState({ agent: 'Mansi' }, 'Agent', 'Mansi', false).disabled, 'own chat replyable');
ok(!W.waComposerState({ agent: 'Jasmeet' }, 'Admin', 'Tarun', false).disabled, 'admin can reply to any chat');
const quiet = W.waComposerState({ agent: 'Mansi' }, 'Agent', 'Mansi', true);
ok(!quiet.disabled && /Quiet hours/.test(quiet.note) && /still reply/.test(quiet.note),
  'quiet hours: proactive paused note, reply still allowed');

// --- Chat row + list rendering with stubbed DOM ---
const renderSrc = html.slice(html.indexOf('function waMe()'), html.indexOf('function waOpenFromList'));
const els = { chatSearch: { value: '' }, chatAgentFilter: { value: '' }, chatlist: { innerHTML: '' } };
const doc = { getElementById: id => els[id] || { value: '', innerHTML: '' } };
const store = { pwc_user: 'Mansi', pwc_role: 'Agent' };
const localStorage = { getItem: k => store[k] || null };
const chats = [
  { id: 1, name: '<img src=x onerror=alert(1)>', phone: '+919876543210', agent: 'Mansi',
    status: 'Needs Human', unread: 2, timeRaw: new Date().toISOString(),
    msgs: [['c', '', '', 'price please', '', new Date().toISOString()]] },
  { id: 2, name: 'FB Customer', phone: 'fb:123', agent: '', status: 'Open', unread: 0,
    msgs: [['b', '', '', 'Hello from Kiara', '', '']] },
];
const R = new Function('document', 'localStorage', 'chats', 'cur', 'chatFilter',
  helpers + pure + 'function initials(n){return String(n||"?").trim().split(/\\s+/).map(x=>x[0]||"").join("").slice(0,2)||"?";}' +
  renderSrc + ';return {waRenderList,waRowHtml};')(doc, localStorage, chats, 0, 'all');
R.waRenderList();
const list = els.chatlist.innerHTML;
ok(list.includes('wa-row wa-selected') && list.includes('aria-current="true"'), 'selected row highlighted');
ok(list.includes('tabindex="0"') && list.includes('role="button"') && list.includes('waRowKey'),
  'chat rows keyboard navigable');
ok(list.includes('&lt;img') && !list.includes('<img src=x'), 'row escapes customer name');
ok(list.includes('wa-unread-badge') && list.includes('>2</span>'), 'unread count badge');
ok(list.includes('WhatsApp') && list.includes('Facebook'), 'channel labels WhatsApp + Facebook');
ok(list.includes('⚠ Needs Human') && list.includes('Unassigned') && list.includes('With Kiara'),
  'labelled status mini-labels (not colour-only)');
ok(list.includes('price please') && list.includes('Kiara: Hello from Kiara'), 'last-message previews');
els.chatSearch.value = 'no-such-customer';
R.waRenderList();
ok(els.chatlist.innerHTML.includes('No chats match your search'), 'empty state: no search match');
els.chatSearch.value = '';
chats.length = 0;
R.waRenderList();
ok(els.chatlist.innerHTML.includes('No chats yet'), 'empty state: no chats yet');

// --- Layout: desktop two-pane, mobile list -> full-screen chat + back ---
ok(html.includes('#inboxGrid.wa-grid{display:grid!important;grid-template-columns:360px minmax(0,1fr)'),
  'desktop two-pane grid (list + conversation)');
ok(html.includes('#inboxGrid.wa-chat-open .wa-list-pane{display:none}') &&
   html.includes('#inboxGrid.wa-chat-open .wa-chat-pane{display:flex}'),
  'mobile: tapping a chat opens conversation full-screen');
ok(html.includes('function waBackToList()') && html.includes('aria-label="Back to chat list"'),
  'mobile back button returns to list');
ok(html.includes('.wa-back{display:none}') && html.includes('.wa-back{display:grid}'),
  'back button mobile-only');
ok(html.includes('background:#efeae2') && html.includes('background:#d9fdd3') &&
   html.includes('.wa-msg.wa-in{align-self:flex-start;background:#fff'),
  'WhatsApp chat background, white incoming, green outgoing bubbles');
ok(html.includes('wa-date-sep') && html.includes('wa-sys'), 'date separators + system/handoff pills');
ok(html.includes('Kiara is paused on this chat'), 'Needs Human handoff notice pill');

// --- Composer markup + behaviour wiring ---
ok(html.includes('<textarea id="reply" class="wa-reply"'), 'composer is a rounded textarea');
ok(html.includes('onkeydown="waReplyKey(event)"') &&
   html.includes("if(ev.key==='Enter'&&!ev.shiftKey)"), 'Enter sends, Shift+Enter newline');
ok(html.includes('id="waSendBtn" class="wa-send" aria-label="Send message"'), 'send button labelled');
ok(html.includes('id="composerNote"'), 'composer reason/quiet-hours note area');
ok(html.includes('waComposerRefresh') && html.includes('setInterval(waComposerRefresh,60000)'),
  'composer state refreshes (quiet-hours boundary)');
ok(html.includes('sendReply()') && html.includes('/api/send-message'),
  'send still uses existing API path');

// --- Honest ticks, Kiara naming, no forbidden numbers in the new layer ---
const waBlock = html.slice(html.indexOf('WhatsApp Web-style shared inbox (2027-01-02) — presentation'));
ok(waBlock.includes('Sent — accepted by Meta') && !waBlock.includes('✓✓'),
  'single honest Sent tick, no faked delivered/read');
ok(waBlock.includes('Kiara') && !/Priya/.test(waBlock), 'bot named Kiara in new layer');
ok(!/01169652892|69652892|9891773857/.test(waBlock), 'no shared/personal number in new layer');
ok(!html.includes('01169652892') && !html.includes('9891773857'),
  'no shared/personal number anywhere in CRM UI');
ok(!html.includes('● Online'), 'fake Online presence removed');

// --- Existing functionality preserved ---
for (const s of ['data-chatfilter="all"', 'data-chatfilter="kiara"', 'data-chatfilter="agent"',
                 'data-chatfilter="pending"', 'data-chatfilter="unassigned"',
                 'WhatsApp Integrate / Status', 'Test Kiara (Preview Chat)',
                 'id="chatSearch"', 'id="chatAgentFilter"', 'claimChat', 'resumeKiara',
                 'aria-pressed'])
  ok(html.includes(s), 'preserved: ' + s);
ok(html.includes('<button type="button" class="wa-chip" data-chatfilter="all"'),
  'filter chips are real buttons');

// --- Webhook ON wiring (local): rewrite, fail-closed, fields, dedupe ---
ok(vercel.rewrites.some(r => r.source === '/webhook' && r.destination === '/api/webhook'),
  'vercel.json /webhook -> /api/webhook rewrite present');
ok(webhook.includes("res.status(401).json({error:'bad signature'})") &&
   webhook.includes('timingSafeEqual'), 'webhook signature fail-closed 401');
ok(webhook.includes("mode==='subscribe'") && webhook.includes('hub.challenge'),
  'verify-token GET handshake');
ok(webhook.includes("change.field==='leadgen'") && webhook.includes('value.message_echoes') &&
   webhook.includes('value.messages'), 'leadgen + smb echoes + messages handled');
ok(webhook.includes('on_conflict=wa_message_id') && webhook.includes('ensureLead'),
  'message dedupe + deduped lead creation');
ok(webhook.includes("reply.handoff==='optout'?'Closed'"), 'STOP opt-out parks chat Closed');
const fns = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
ok(fns.length <= 12, 'Vercel Hobby 12-function cap respected (' + fns.length + ' functions)');

console.log('ALL WA-INBOX TESTS PASSED (' + n + ' checks)');
