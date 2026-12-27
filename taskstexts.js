// taskstexts.js - AutoTasks texts through Twilio: the opt-in confirmation, account notices and marketing.
//
// WHO GETS WHAT (enforced here, not by whoever presses Send)
//   marketing  only people who checked "Offers and news" on the signup form (sms_marketing_at), at the number they typed.
//   account    people who checked "Account texts" (sms_consent_at), plus accounts made before the checkboxes existed
//              (CHECKBOXES_LIVE). Those older accounts gave a number but checked nothing: never marketing.
//   nobody     who replied STOP, already got this campaign, or has a number that isn't a US mobile-style number.
// WHEN: only while it is 9am-8pm everywhere in the lower 48 (noon-8pm Eastern); Alaska and Hawaii from 2pm Eastern.
// ONCE: a (campaign, phone) row is claimed before Twilio is called, so a crash or a second click can't text twice.
//
// OFF until TASKS_TEXTS_ON=1 in Railway. Also needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
//   TASKS_TWILIO_MESSAGING_SERVICE_SID (or TASKS_TWILIO_FROM, a single number).
// Twilio "A message comes in" webhook: POST {TASKS_HANDOFF_ORIGIN}/api/tasks/texts/inbound
//
// ROUTES (owner ones need the x-admin-secret header = ADMIN_SECRET)
//   GET  /tasks/texts                 the owner's page
//   POST /api/tasks/texts/status      counts, progress, replies
//   POST /api/tasks/texts/test        one text to one number
//   POST /api/tasks/texts/send        { kind, campaign, body, skipPaid, expect } expect must equal the count shown
//   POST /api/tasks/texts/stop        halt a send in progress
//   POST /api/tasks/texts/inbound     Twilio: replies, STOP, START (signature checked)

const express = require('express');
const crypto = require('crypto');
const nodeFetch = require('node-fetch');

const CHECKBOXES_LIVE = '2026-12-27T16:20:00Z';
const STOP_WORDS = ['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'OPT OUT'];
const START_WORDS = ['START', 'UNSTOP', 'YES'];
const CANADA = new Set(('204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 468 474 506 514 519 '
  + '548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905').split(' '));
const CONFIRM = "AutoTasks: You're signed up for texts from us. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

/** "(505) 555-0134" -> "+15055550134", or '' when it isn't a US number. */
function usPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d) || CANADA.has(d.slice(0, 3)) || /^(8(00|33|44|55|66|77|88)|900)/.test(d)) return '';
  return '+1' + d;
}
function okHour(phone, now = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now));
  return h >= (['907', '808'].includes(phone.slice(2, 5)) ? 14 : 12) && h < 20;
}
/** What every bulk text must have. Returns a reason, or ''. */
function badBody(body) {
  if (!/^AutoTasks\b/.test(body)) return 'Start the text with "AutoTasks" so people know who it is.';
  if (!/\bSTOP\b/.test(body)) return 'The text has to say "Reply STOP to opt out".';
  if (body.length > 480) return 'Too long. Keep it under 480 characters.';
  return '';
}

module.exports = function createTasksTexts({ pool, adminSecret, fetch = nodeFetch, now = () => new Date(), gapMs = 1000 }) {
  const router = express.Router();
  const env = (k) => String(process.env[k] || '').trim();
  const isOn = () => env('TASKS_TEXTS_ON') === '1';
  const hasTwilio = () => !!(env('TWILIO_ACCOUNT_SID') && env('TWILIO_AUTH_TOKEN') && (env('TASKS_TWILIO_MESSAGING_SERVICE_SID') || env('TASKS_TWILIO_FROM')));
  const inboundUrl = () => (env('TASKS_HANDOFF_ORIGIN') || 'https://autopost-server-production.up.railway.app').replace(/\/$/, '') + '/api/tasks/texts/inbound';

  let ready = null;
  function initSchema() {
    if (!pool) return Promise.reject(new Error('no database'));
    ready ||= pool.query(`
      CREATE TABLE IF NOT EXISTS autotasks_texts (
        campaign TEXT NOT NULL, phone TEXT NOT NULL, kind TEXT, status TEXT, sid TEXT, error TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (campaign, phone));
      CREATE TABLE IF NOT EXISTS autotasks_text_optouts (phone TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS autotasks_text_replies (id SERIAL PRIMARY KEY, phone TEXT, body TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
      ALTER TABLE IF EXISTS autotasks_users ADD COLUMN IF NOT EXISTS phone TEXT, ADD COLUMN IF NOT EXISTS sms_consent_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS sms_consent_phone TEXT, ADD COLUMN IF NOT EXISTS sms_marketing_at TIMESTAMPTZ;`)
      .catch((e) => { ready = null; throw e; });
    return ready;
  }
  const optedOut = async (phone) => (await pool.query('SELECT 1 FROM autotasks_text_optouts WHERE phone = $1', [phone])).rows.length > 0;
  const optOut = (phone) => pool.query('INSERT INTO autotasks_text_optouts (phone) VALUES ($1) ON CONFLICT DO NOTHING', [phone]);

  async function twilio(to, body) {
    const sid = env('TWILIO_ACCOUNT_SID');
    const service = env('TASKS_TWILIO_MESSAGING_SERVICE_SID');
    const form = new URLSearchParams({ To: to, Body: body });
    if (service) form.set('MessagingServiceSid', service); else form.set('From', env('TASKS_TWILIO_FROM'));
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, { method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + env('TWILIO_AUTH_TOKEN')).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.message || 'Twilio said ' + r.status), { code: j.code });
    return j.sid;
  }
  /** Claims the row, then sends. Returns 'sent' | 'failed' | 'skipped'. */
  async function sendOnce({ campaign, kind, phone, body }) {
    if (await optedOut(phone)) return 'skipped';
    const claim = await pool.query(`INSERT INTO autotasks_texts (campaign, phone, kind, status) VALUES ($1, $2, $3, 'sending')
      ON CONFLICT DO NOTHING RETURNING phone`, [campaign, phone, kind]);
    if (!claim.rows.length) return 'skipped';
    let status = 'sent', sid = null, error = null;
    try { sid = await twilio(phone, body); } catch (e) {
      status = 'failed'; error = String(e.message).slice(0, 300);
      if (e.code === 21610) await optOut(phone); // Twilio already has a STOP from them
    }
    await pool.query('UPDATE autotasks_texts SET status = $3, sid = $4, error = $5 WHERE campaign = $1 AND phone = $2', [campaign, phone, status, sid, error]);
    return status;
  }

  /** Called by the signup form's route right after someone checks a box. Each number gets one confirmation, ever. */
  async function confirmOptIn(rawPhone) {
    const phone = usPhone(rawPhone);
    if (!phone || !isOn() || !hasTwilio()) return 'off';
    await initSchema();
    return sendOnce({ campaign: 'opt-in-confirmation', kind: 'confirm', phone, body: CONFIRM });
  }

  async function audience(kind, campaign, skipPaid) {
    const r = await pool.query('SELECT phone, sms_consent_phone, sms_consent_at, sms_marketing_at, created_at, subscription_status FROM autotasks_users');
    const out = new Set((await pool.query('SELECT phone FROM autotasks_text_optouts')).rows.map((x) => x.phone));
    const done = new Set((await pool.query('SELECT phone FROM autotasks_texts WHERE campaign = $1', [campaign])).rows.map((x) => x.phone));
    const list = new Set(), paid = new Set(); const n = { checkedBox: 0, olderSignups: 0, badNumber: 0, optedOut: 0, alreadySent: 0, paid: 0 };
    const isPaid = (u) => ['active', 'trialing'].includes(String(u.subscription_status || '').toLowerCase());
    for (const u of r.rows) if (isPaid(u)) for (const p of [u.phone, u.sms_consent_phone]) if (usPhone(p)) paid.add(usPhone(p));
    for (const u of r.rows) {
      const checked = kind === 'marketing' ? u.sms_marketing_at : u.sms_consent_at;
      const older = kind === 'account' && !checked && !u.sms_marketing_at && u.phone && new Date(u.created_at) < new Date(CHECKBOXES_LIVE);
      if (!checked && !older) continue;
      const phone = usPhone(checked ? u.sms_consent_phone : u.phone);
      if (!phone) { n.badNumber++; continue; }
      if (list.has(phone)) continue;
      if (out.has(phone)) { n.optedOut++; continue; }
      if (done.has(phone)) { n.alreadySent++; continue; }
      if (skipPaid && paid.has(phone)) { n.paid++; continue; }
      list.add(phone); if (checked) n.checkedBox++; else n.olderSignups++;
    }
    return { phones: [...list], counts: { total: list.size, ...n } };
  }

  let job = null; // { campaign, total, sent, failed, skipped, state }
  async function runJob(j, phones, kind, body) {
    for (const phone of phones) {
      if (j.state === 'stopping') { j.state = 'stopped'; return; }
      if (!okHour(phone, now())) { j.waiting++; continue; }
      try { j[await sendOnce({ campaign: j.campaign, kind, phone, body })]++; } catch (e) { j.failed++; console.error('[taskstexts]', e.message); }
      // Stop early instead of burning the whole list when Twilio is refusing everything (not approved, no balance).
      if (j.failed >= 10 && j.sent === 0) { j.state = 'halted: the first 10 all failed'; return; }
      await new Promise((r) => setTimeout(r, gapMs));
    }
    j.state = 'done';
  }

  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const bad = new Map(); // ip -> wrong-secret times
  function admin(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    const ip = fwd[fwd.length - 1] || String(req.ip || '');
    const recent = (bad.get(ip) || []).filter((t) => Date.now() - t < 3600000);
    if (recent.length >= 10) return res.status(429).json({ error: 'Too many wrong tries. Wait an hour.' });
    if (!adminSecret || !same(req.get('x-admin-secret') || '', adminSecret)) {
      if (bad.size > 5000) bad.clear();
      bad.set(ip, recent.concat(Date.now()));
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    next();
  }
  const json = express.json({ limit: '8kb' });
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error('[taskstexts]', e.message); if (!res.headersSent) res.status(500).json({ error: 'Server error: ' + e.message }); });
  const read = (b) => ({ kind: b.kind === 'marketing' ? 'marketing' : 'account', body: String(b.body || '').trim(), skipPaid: b.skipPaid !== false,
    campaign: String(b.campaign || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) });

  router.post('/api/tasks/texts/status', json, admin, wrap(async (req, res) => {
    await initSchema();
    const q = read(req.body || {});
    const replies = (await pool.query('SELECT phone, body, created_at FROM autotasks_text_replies ORDER BY id DESC LIMIT 50')).rows;
    res.json({ on: isOn(), twilio: hasTwilio(), goodTime: okHour('+15055550100', now()), job, replies, inboundUrl: inboundUrl(),
      counts: q.campaign ? (await audience(q.kind, q.campaign, q.skipPaid)).counts : null });
  }));
  router.post('/api/tasks/texts/test', json, admin, wrap(async (req, res) => {
    await initSchema();
    const q = read(req.body || {}), phone = usPhone(req.body && req.body.to);
    if (!hasTwilio()) return res.status(400).json({ error: "Twilio isn't connected in Railway yet." });
    if (!phone) return res.status(400).json({ error: 'Add your own US mobile number for the test.' });
    if (badBody(q.body)) return res.status(400).json({ error: badBody(q.body) });
    try { res.json({ ok: true, sid: await twilio(phone, q.body) }); } catch (e) { res.status(400).json({ error: 'Twilio: ' + e.message }); }
  }));
  router.post('/api/tasks/texts/send', json, admin, wrap(async (req, res) => {
    await initSchema();
    const q = read(req.body || {});
    if (!isOn()) return res.status(400).json({ error: 'Texting is switched off (TASKS_TEXTS_ON in Railway).' });
    if (!hasTwilio()) return res.status(400).json({ error: "Twilio isn't connected in Railway yet." });
    if (!q.campaign || q.campaign === 'opt-in-confirmation') return res.status(400).json({ error: 'Give this send a name.' });
    if (badBody(q.body)) return res.status(400).json({ error: badBody(q.body) });
    if (!okHour('+15055550100', now())) return res.status(400).json({ error: 'Only noon to 8pm Eastern, so nobody is texted before 9am or after 8pm.' });
    if (job && ['running', 'stopping'].includes(job.state)) return res.status(409).json({ error: 'A send is already running.' });
    const mine = job = { campaign: q.campaign, total: 0, sent: 0, failed: 0, skipped: 0, waiting: 0, state: 'running' };
    let a;
    try { a = await audience(q.kind, q.campaign, q.skipPaid); } catch (e) { job = null; throw e; }
    if (!a.phones.length || Number(req.body.expect) !== a.phones.length) {
      job = null;
      return res.status(409).json({ error: a.phones.length ? `The list is now ${a.phones.length} people. Check the count and press send again.` : 'Nobody to text.', counts: a.counts });
    }
    mine.total = a.phones.length;
    runJob(mine, a.phones, q.kind, q.body).catch((e) => { mine.state = 'halted: ' + e.message; });
    res.json({ ok: true, job: mine });
  }));
  router.post('/api/tasks/texts/stop', json, admin, wrap(async (req, res) => {
    if (job && job.state === 'running') job.state = 'stopping';
    res.json({ ok: true, job });
  }));

  // Twilio sends STOP/HELP answers itself; this keeps our own list in step and shows the owner the replies.
  router.post('/api/tasks/texts/inbound', express.urlencoded({ extended: false, limit: '32kb' }), wrap(async (req, res) => {
    const p = req.body || {};
    const base = inboundUrl() + Object.keys(p).sort().map((k) => k + p[k]).join('');
    const want = crypto.createHmac('sha1', env('TWILIO_AUTH_TOKEN')).update(Buffer.from(base, 'utf8')).digest('base64');
    if (!env('TWILIO_AUTH_TOKEN') || !same(req.get('x-twilio-signature') || '', want)) return res.status(403).send('no');
    await initSchema();
    const phone = usPhone(p.From), word = String(p.Body || '').trim().toUpperCase().replace(/[.!]+$/, '');
    if (phone) {
      if (STOP_WORDS.includes(word) || p.OptOutType === 'STOP') await optOut(phone);
      else if (START_WORDS.includes(word) || p.OptOutType === 'START') await pool.query('DELETE FROM autotasks_text_optouts WHERE phone = $1', [phone]);
      await pool.query('INSERT INTO autotasks_text_replies (phone, body) VALUES ($1, $2)', [phone, String(p.Body || '').slice(0, 1000)]);
    }
    res.type('text/xml').send('<Response></Response>');
  }));

  router.get('/tasks/texts', (req, res) => {
    res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex'); res.set('X-Frame-Options', 'DENY');
    res.type('html').send(PAGE);
  });
  return { router, confirmOptIn };
};
Object.assign(module.exports, { usPhone, okHour, badBody });

const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AutoTasks texts</title>
<style>*{box-sizing:border-box}body{margin:0;background:#000;color:#f4efe2;font:15px/1.55 Inter,system-ui,sans-serif;padding:32px 16px}main{max-width:640px;margin:0 auto}
h1{font-size:28px;letter-spacing:-.03em;margin:0 0 18px}h2{font-size:16px;margin:28px 0 8px}label{display:block;margin:14px 0 6px;color:#b9b4a6}
input,select,textarea{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #37352f;background:#121212;color:#f4efe2;font:inherit}textarea{min-height:120px}
.row{display:flex;gap:8px;align-items:center;margin:14px 0;color:#b9b4a6}.row input{width:18px;height:18px}
button{padding:11px 18px;border-radius:999px;border:1px solid #57534a;background:#1b1b1b;color:#f4efe2;font:600 14px/1 inherit;cursor:pointer;margin:12px 8px 0 0}button.go{background:#f4efe2;color:#000}
button:disabled{opacity:.45;cursor:default}#msg{min-height:22px;margin-top:14px}#msg.bad{color:#ff8a8e}.box{border:1px solid #2a2824;border-radius:12px;padding:14px;margin-top:14px}.r{border-top:1px solid #22201c;padding:8px 0;overflow-wrap:anywhere}small{color:#8f8a7d}</style></head>
<body><main><h1>AutoTasks texts</h1>
<label for="s">Admin password (ADMIN_SECRET in Railway)</label><input id="s" type="password" autocomplete="off">
<label for="k">Who</label><select id="k"><option value="account">Account notice: checked "Account texts", plus older signups</option><option value="marketing">Offer: only people who checked "Offers and news"</option></select>
<label for="c">Name of this send (nobody gets the same one twice)</label><input id="c" value="free-access-ending">
<label for="b">Text</label><textarea id="b" maxlength="480">AutoTasks: Your free access ends Dec 31. Starting Jan 1, a paid plan is required to keep using your account. Details: https://tryautopost.com Reply STOP to opt out, HELP for help.</textarea>
<div class="row"><input type="checkbox" id="p" checked><span>Skip people who already pay</span></div>
<button id="count">1. Count people</button><label for="t">Your mobile number, for the test</label><input id="t" type="tel"><button id="test">2. Text me a test</button><button id="send" class="go" disabled>3. Send</button><button id="halt">Stop sending</button>
<div id="msg" role="status"></div><div class="box" id="info">Enter the admin password, then press Count people.</div><h2>Replies</h2><div id="rep"><small>None yet.</small></div></main>
<script>(function(){var $=function(i){return document.getElementById(i)},total=0,timer=null;
function say(t,b){$('msg').textContent=t;$('msg').className=b?'bad':''}
async function api(p,x){var r=await fetch('/api/tasks/texts/'+p,{method:'POST',headers:{'Content-Type':'application/json','x-admin-secret':$('s').value.trim()},body:JSON.stringify(Object.assign({kind:$('k').value,campaign:$('c').value,body:$('b').value,skipPaid:$('p').checked},x||{}))});var j=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(j.error||'Something went wrong.');return j}
function reset(){total=0;$('send').disabled=true;$('send').textContent='3. Send'}
async function refresh(){var j=await api('status'),n=j.counts||{};total=n.total||0;var L=['Texting: '+(j.on?'on':'OFF')+'. Twilio: '+(j.twilio?'connected':'not connected')+'. '+(j.goodTime?'OK to send now.':'Too early or late to send (noon to 8pm Eastern only).'),
'Will get it: '+total+' ('+(n.checkedBox||0)+' checked a box, '+(n.olderSignups||0)+' older signups)','Left out: '+(n.optedOut||0)+' opted out, '+(n.paid||0)+' already pay, '+(n.alreadySent||0)+' already got it, '+(n.badNumber||0)+' bad numbers'];
if(j.job)L.push('Last send "'+j.job.campaign+'": '+j.job.state+'. '+j.job.sent+' sent, '+j.job.failed+' failed, '+j.job.skipped+' skipped, '+j.job.waiting+' held for their time zone, of '+j.job.total);
$('info').textContent='';L.forEach(function(t){var d=document.createElement('div');d.textContent=t;$('info').appendChild(d)});
var busy=j.job&&/^(running|stopping)$/.test(j.job.state);$('send').disabled=!total||!j.on||!j.twilio||!j.goodTime||busy;$('send').textContent='3. Send to '+total+' people';
$('rep').textContent=j.replies.length?'':'None yet.';j.replies.forEach(function(r){var d=document.createElement('div');d.className='r';d.textContent=r.phone+': '+r.body;$('rep').appendChild(d)});
clearTimeout(timer);if(busy)timer=setTimeout(function(){refresh().catch(function(e){say(e.message,1)})},4000)}
function on(i,f){$(i).onclick=async function(){say('Working...');try{await f()}catch(e){say(e.message,1)}}}
['k','c','p'].forEach(function(i){$(i).addEventListener('input',reset)});
on('count',async function(){await refresh();say('Counted.')});on('test',async function(){await api('test',{to:$('t').value});say('Test sent to your phone.')});
on('send',async function(){if(!confirm('Text '+total+' people now?\\n\\n'+$('b').value))return say('Not sent.');await api('send',{expect:total});say('Sending.');await refresh()});
on('halt',async function(){await api('stop');await refresh();say('Stopping.')})})();</script></body></html>`;
