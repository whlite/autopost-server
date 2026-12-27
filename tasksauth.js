// tasksauth.js - AutoTasks sign-in. Its OWN Clerk application, separate from AutoPost.
//
// WHY A SECOND CLERK APP
//   AutoPost and AutoTasks are sold separately. Each has its own Clerk application, so each has its own
//   user list: an AutoPost account cannot sign in to AutoTasks and an AutoTasks account cannot sign in to
//   AutoPost. AutoPost keeps CLERK_SECRET_KEY / CLERK_PUBLISHABLE_KEY; AutoTasks reads only these:
//     TASKS_CLERK_SECRET_KEY        sk_... of the AutoTasks Clerk application
//     TASKS_CLERK_PUBLISHABLE_KEY   pk_... of the AutoTasks Clerk application
//   The two session tokens can't cross either: AutoTasks tokens are signed with their own secret
//   (TASKS_SESSION_SECRET, or one derived from SESSION_SECRET) and have a different shape ("att1.body.sig"),
//   so AutoPost's /verify-session rejects them and this file rejects AutoPost's.
//
// FLOW
//   1. The side panel opens  GET /tasks/login?extensionId=<extension id>  (public/tasks-login.html, AutoPost's
//      extension-login page in AutoTasks colors, same flow: Sign In / Create Account, then Connect).
//   2. That page loads Clerk with the AutoTasks publishable key; the rep signs in or creates an account.
//   3. The page posts its Clerk session JWT to  POST /api/tasks/auth/create-token  (Authorization: Bearer).
//   4. This file verifies it with the AutoTasks secret key, and returns an AutoTasks token (30 days).
//   5. The page hands the token to the extension (chrome.runtime.sendMessage, externally_connectable).
//   6. The extension sends that token as its "API key" to the AI relay (tasksai.js), which checks it here,
//      and re-checks it on every panel open with  POST /api/tasks/auth/verify.
//
// ACCESS (same rule as AutoPost: signing in proves WHO you are, not THAT you're allowed in)
//   Every AutoTasks sign-in gets a row in Neon table  autotasks_users  (subscription_status starts 'inactive')
//   and the owner gets a signup alert (notify.js, source 'autotasks'). Only 'active' or 'trialing' unlocks
//   AutoTasks. The owner turns someone on in Neon:
//     UPDATE autotasks_users SET subscription_status = 'active', updated_at = NOW() WHERE email = 'rep@x.com';
//   Owner comps without a row edit: TASKS_ACTIVE_EMAILS (comma-separated). Blocks: TASKS_BLOCKED_EMAILS.
//   Status is re-checked on every panel open and every AI call (cached 60s), so switching someone back to
//   'inactive' cuts them off within a minute. No database = nobody gets in.
//
// ROUTES
//   GET  /tasks/login                    the sign-in page
//   GET  /api/tasks/auth/config          { configured, publishableKey }
//   POST /api/tasks/auth/create-token    Clerk session JWT -> { token, expiresInSeconds, user }
//   POST /api/tasks/auth/verify          { token } -> { valid, user }
//   POST /api/tasks/auth/download        Clerk session JWT -> { success, storeUrl } for someone who ALREADY has an
//                                        AutoTasks account (the website's "Already have AutoTasks? Sign in to
//                                        download"). Never creates an account or mints a token.
//   POST /api/tasks/signup               the website's signup form: creates their AutoTasks login (Clerk,
//                                        no password: they sign in with an emailed code), saves name, phone,
//                                        dealership and CRM on their autotasks_users row (inactive until
//                                        Stripe says paid), alerts the owner, returns the Stripe checkout
//                                        link with their email filled in. TASKS_STRIPE_LINK overrides the link.

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { verifyToken, createClerkClient } = require('@clerk/backend');

const SECRET_KEY = process.env.TASKS_CLERK_SECRET_KEY || '';
const PUBLISHABLE_KEY = process.env.TASKS_CLERK_PUBLISHABLE_KEY || '';
const TTL_MS = 30 * 24 * 3600 * 1000;
const PREFIX = 'att1';
const STATUS_CACHE_MS = 60 * 1000;
const NOT_ACTIVE = "AutoTasks is $100/month. You're signed in, we just don't have a payment for you yet. Taking you to checkout. After paying, come back here and click Connect.";
// Said by /verify to a panel that is signed in but unpaid. Old panels (2.3.7) show it and ask them to sign in
// again, and that sign-in page sends them to checkout.
// Someone who HAS a subscription whose card failed must fix that card, not buy a second subscription.
const CARD_FAILED = "Your last AutoTasks payment didn't go through. Sign in to update your card";
const hasFailedPlan = (st) => ['past_due', 'unpaid'].includes(String(st || '').toLowerCase());
const billingUrl = () => (String(process.env.TASKS_LOGIN_ORIGIN || '').trim().replace(/\/$/, '')
  || 'https://app.tryautopost.com') + '/tasks/billing';
const NOT_PAID = 'AutoTasks is $100/month now. Sign in to pay and keep using it';
const STRIPE_LINK = process.env.TASKS_STRIPE_LINK || 'https://buy.stripe.com/dRmbJ193c0tvb2e3Rr4gg05';
// The Stripe payment link with their email filled in; the webhook matches the payment back to them.
const payUrl = (email, sub) => {
  const q = new URLSearchParams({ prefilled_email: normEmail(email) });
  if (sub) q.set('client_reference_id', sub);
  return `${STRIPE_LINK}?${q}`;
};

function signingSecret(sessionSecret) {
  if (process.env.TASKS_SESSION_SECRET) return process.env.TASKS_SESSION_SECRET;
  // Derived, so it is never equal to AutoPost's SESSION_SECRET even when only that one is set.
  return crypto.createHmac('sha256', String(sessionSecret || 'autotasks')).update('autotasks-session-v1').digest('hex');
}

const normEmail = (e) => String(e || '').trim().toLowerCase();
// The owner. Permanent access, always: no payment row needed, can't be blocked, not removable by any env var.
const OWNER_EMAILS = ['oldfnew@gmail.com'];
const isOwner = (email) => OWNER_EMAILS.includes(normEmail(email));
const blockedList = () => String(process.env.TASKS_BLOCKED_EMAILS || '').split(',').map(normEmail).filter(Boolean);
const isBlocked = (email) => !!email && !isOwner(email) && blockedList().includes(normEmail(email));
const compList = () => OWNER_EMAILS.concat(String(process.env.TASKS_ACTIVE_EMAILS || '').split(',').map(normEmail).filter(Boolean));
const isAllowedStatus = (st) => ['active', 'trialing'].includes(String(st || '').toLowerCase());
// FREE BETA: while this is on, anyone who signs in with AutoTasks' Clerk (email, phone, ...) is let in with no
// payment and no Stripe. Their row is still saved (status stays 'inactive') and the owner still gets the signup
// alert, so nothing is lost when paying starts. Set TASKS_BETA_FREE=0 in Railway to go back to paid-only; the
// blocked list and the owner rules are unchanged either way.
// LAUNCH: the free beta ends on its own at TASKS_PAID_FROM (default midnight Jan 1 2027, Mountain time). From
// then on everyone pays ($100/mo), whatever TASKS_BETA_FREE says. To move launch, set TASKS_PAID_FROM to an ISO time.
const DEFAULT_PAID_FROM = Date.parse('2027-01-01T07:00:00Z');
const paidFrom = () => {
  const t = Date.parse(String(process.env.TASKS_PAID_FROM || '').trim());
  return Number.isFinite(t) ? t : DEFAULT_PAID_FROM;
};
// TASKS_PAID_TEST_EMAILS (comma list): these people are treated as if launch already happened, so the lock screen,
// checkout and unlock can be tried for real before launch without touching anyone else. Never list the owner.
const testList = () => String(process.env.TASKS_PAID_TEST_EMAILS || '').split(',').map(normEmail).filter(Boolean);
const betaFree = (email) => !testList().includes(normEmail(email)) && Date.now() < paidFrom()
  && String(process.env.TASKS_BETA_FREE == null ? '1' : process.env.TASKS_BETA_FREE).trim() !== '0';

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = function createTasksAuth({ sessionSecret, pool, notify, stripe, onTextOptIn }) {
  const SECRET = signingSecret(sessionSecret);
  const clerk = SECRET_KEY ? createClerkClient({ secretKey: SECRET_KEY }) : null;
  const router = express.Router();

  const sign = (session) => {
    const body = Buffer.from(JSON.stringify(session)).toString('base64url');
    const sig = crypto.createHmac('sha256', SECRET).update(`${PREFIX}.${body}`).digest('base64url');
    return `${PREFIX}.${body}.${sig}`;
  };

  // ---- Neon: who is allowed in
  let schemaReady = null;
  function initSchema() {
    if (!pool) return Promise.resolve();
    schemaReady ||= pool.query(`
      CREATE TABLE IF NOT EXISTS autotasks_users (
        id SERIAL PRIMARY KEY,
        clerk_user_id TEXT UNIQUE,
        email TEXT UNIQUE,
        name TEXT,
        subscription_status TEXT DEFAULT 'inactive',
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ
      );`)
      .then(() => pool.query(`ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS phone TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS dealership TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS dealer_website TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS crm TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS sms_consent_at TIMESTAMPTZ;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS sms_consent_phone TEXT;
        ALTER TABLE autotasks_users ADD COLUMN IF NOT EXISTS sms_marketing_at TIMESTAMPTZ;`))
      .catch((e) => { schemaReady = null; throw e; });
    return schemaReady;
  }

  // ---- Stripe: an AutoTasks payment turns the buyer on (and a cancel or failed payment turns them off).
  // Called by server.js's Stripe webhook only for AutoTasks products, so AutoPost payments never land here
  // and AutoTasks payments never switch on AutoPost. Matched by subscription id first, then by email, so it
  // works whether they pay before or after creating their AutoTasks login.
  async function applyStripe({ email, status, customerId, subscriptionId, periodEnd, clerkUserId }) {
    if (!pool) return null;
    await initSchema();
    const em = normEmail(email);
    const st = String(status || 'inactive').toLowerCase();
    let r = { rows: [] };
    if (subscriptionId) {
      r = await pool.query(
        `UPDATE autotasks_users SET subscription_status = $2, stripe_customer_id = COALESCE($3, stripe_customer_id),
           current_period_end = COALESCE($4, current_period_end), updated_at = NOW()
         WHERE stripe_subscription_id = $1 RETURNING email`, [subscriptionId, st, customerId || null, periodEnd || null]);
    }
    // Paid with a different email than they signed up with: the signup page's Clerk id still finds them.
    if (!r.rows.length && /^user_[A-Za-z0-9]+$/.test(String(clerkUserId || ''))) {
      r = await pool.query(
        `UPDATE autotasks_users SET subscription_status = $2, stripe_customer_id = COALESCE($3, stripe_customer_id),
           stripe_subscription_id = COALESCE($4, stripe_subscription_id), current_period_end = COALESCE($5, current_period_end),
           updated_at = NOW()
         WHERE clerk_user_id = $1 RETURNING email`, [clerkUserId, st, customerId || null, subscriptionId || null, periodEnd || null]);
    }
    if (!r.rows.length && em) {
      r = await pool.query(
        `INSERT INTO autotasks_users (email, subscription_status, stripe_customer_id, stripe_subscription_id, current_period_end)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET subscription_status = EXCLUDED.subscription_status,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, autotasks_users.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, autotasks_users.stripe_subscription_id),
           current_period_end = COALESCE(EXCLUDED.current_period_end, autotasks_users.current_period_end),
           updated_at = NOW()
         RETURNING email`, [em, st, customerId || null, subscriptionId || null, periodEnd || null]);
    }
    statusCache.clear(); // the change applies on their next panel open or AI call, not a minute later
    console.log('[tasksauth] Stripe', st, 'for', (r.rows[0] && r.rows[0].email) || em || subscriptionId);
    return r.rows[0] || null;
  }

  // First sign-in creates the row (inactive) and alerts the owner. Returns { status, created }.
  async function upsertUser({ sub, email, name }) {
    await initSchema();
    const found = await pool.query(
      `UPDATE autotasks_users SET clerk_user_id = COALESCE(clerk_user_id, $1), name = COALESCE(NULLIF($3, ''), name),
         last_seen_at = NOW() WHERE clerk_user_id = $1 OR LOWER(email) = $2 RETURNING subscription_status`,
      [sub, email, name]);
    if (found.rows.length) return { status: found.rows[0].subscription_status, created: false };
    const made = await pool.query(
      `INSERT INTO autotasks_users (clerk_user_id, email, name, last_seen_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT DO NOTHING RETURNING subscription_status`, [sub, email, name]);
    return { status: made.rows[0] ? made.rows[0].subscription_status : 'inactive', created: !!made.rows[0] };
  }

  const statusCache = new Map(); // sub -> { ok, at }
  /** Is this signed-in person allowed in right now? */
  async function allowed(session) {
    if (compList().includes(normEmail(session.email))) return true;
    if (betaFree(session.email)) return true; // free beta: signing in is enough (the blocked list was already checked in verify)
    if (!pool) return false;
    const hit = statusCache.get(session.sub);
    if (hit && Date.now() - hit.at < STATUS_CACHE_MS) return hit.ok;
    await initSchema();
    const r = await pool.query('SELECT subscription_status FROM autotasks_users WHERE clerk_user_id = $1 OR LOWER(email) = $2 LIMIT 1',
      [session.sub, normEmail(session.email)]);
    const ok = !!r.rows[0] && isAllowedStatus(r.rows[0].subscription_status);
    if (statusCache.size > 5000) statusCache.clear(); // a 60s cache: dropping it costs one query each, never a leak
    statusCache.set(session.sub, { ok, at: Date.now() });
    return ok;
  }

  /** Token AND an active account: { valid, session } or { valid: false, error, inactive? }. */
  async function check(token) {
    const v = verify(token);
    if (!v.valid) return v;
    try {
      if (!(await allowed(v.session))) return { valid: false, inactive: true, error: NOT_PAID, session: v.session };
    } catch (e) {
      console.error('[tasksauth] status check failed:', e.message);
      return { valid: false, transient: true, error: 'Could not check your account. Try again in a minute' };
    }
    return v;
  }

  /** An AutoTasks token -> { valid, session } or { valid: false, error }. Signature and expiry only. */
  function verify(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) return { valid: false, error: 'Not an AutoTasks sign-in' };
    const [, body, sig] = parts;
    const want = crypto.createHmac('sha256', SECRET).update(`${PREFIX}.${body}`).digest('base64url');
    if (!safeEqual(sig, want)) return { valid: false, error: 'Sign-in not recognized' };
    let session;
    try { session = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return { valid: false, error: 'Sign-in not recognized' }; }
    if (session.app !== 'autotasks' || !session.sub) return { valid: false, error: 'Not an AutoTasks sign-in' };
    if (!session.exp || Date.now() > session.exp) return { valid: false, error: 'Sign-in expired' };
    if (isBlocked(session.email)) return { valid: false, error: 'This AutoTasks account is turned off' };
    return { valid: true, session };
  }

  router.use(['/api/tasks/auth', '/api/tasks/signup', '/tasks/login'], (req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.get('/api/tasks/auth/config', (req, res) => {
    // TASKS_LOGIN_ORIGIN: where sign-in runs (must be on the Clerk production domain, e.g.
    //   https://app.tryautopost.com). Unset = sign in right here, as before.
    // TASKS_HANDOFF_ORIGIN: the address the published extension trusts; the login page bounces back
    //   there to hand the token over. Defaults to the Railway address.
    const loginOrigin = String(process.env.TASKS_LOGIN_ORIGIN || '').trim().replace(/\/$/, '');
    const handoffOrigin = String(process.env.TASKS_HANDOFF_ORIGIN || 'https://autopost-server-production.up.railway.app').trim().replace(/\/$/, '');
    res.set('Cache-Control', 'no-store');
    res.json({ configured: !!(SECRET_KEY && PUBLISHABLE_KEY), publishableKey: PUBLISHABLE_KEY,
      loginOrigin, handoffOrigin: loginOrigin ? handoffOrigin : '' });
  });

  router.post('/api/tasks/auth/create-token', express.json({ limit: '16kb' }), async (req, res) => {
    if (!clerk || !PUBLISHABLE_KEY) return res.status(503).json({ success: false, error: 'AutoTasks sign-in is not set up on the server yet.' });
    const jwt = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!jwt) return res.status(401).json({ success: false, error: 'Please sign in first.' });
    let claims;
    try {
      claims = await verifyToken(jwt, { secretKey: SECRET_KEY });
    } catch (e) {
      // An AutoPost Clerk session lands here too: it is signed by the other Clerk app.
      console.log('[tasksauth] create-token: Clerk token rejected:', e.message);
      return res.status(401).json({ success: false, error: 'Your sign-in expired. Sign in again.' });
    }
    try {
      const u = await clerk.users.getUser(claims.sub);
      const list = (u && u.emailAddresses) || [];
      const primary = list.find((e) => e.id === u.primaryEmailAddressId) || list[0];
      const email = normEmail(primary && primary.emailAddress);
      if (!email) return res.status(400).json({ success: false, error: 'Could not read your email. Sign in again.' });
      if (isBlocked(email)) return res.status(403).json({ success: false, error: 'This AutoTasks account is turned off.' });
      const name = [u.firstName, u.lastName].filter(Boolean).join(' ');
      if (!pool && !compList().includes(email) && !betaFree(email)) {
        return res.status(503).json({ success: false, error: 'AutoTasks accounts are unavailable. Try again in a minute.' });
      }
      if (pool) {
        const row = await upsertUser({ sub: claims.sub, email, name });
        statusCache.delete(claims.sub);
        if (row.created) {
          console.log('[tasksauth] NEW signup (inactive):', email);
          if (notify && notify.captureLead) {
            notify.captureLead({ email, name, source: 'autotasks',
              notes: betaFree(email) ? 'AutoTasks FREE BETA signup (signed in with Clerk, no payment).' : `AutoTasks signup waiting. Turn on: UPDATE autotasks_users SET subscription_status='active' WHERE email='${email}';` })
              .catch((e) => console.error('[tasksauth] signup alert failed:', e.message));
          }
        }
        if (!betaFree(email) && !isAllowedStatus(row.status) && !compList().includes(email)) {
          console.log('[tasksauth] DENIED (status ' + row.status + ') for', email);
          const failed = hasFailedPlan(row.status);
          return res.status(402).json({ success: false, inactive: true, error: failed ? CARD_FAILED + '.' : NOT_ACTIVE,
            checkoutUrl: failed ? billingUrl() : payUrl(email, claims.sub) });
        }
      }
      const session = { app: 'autotasks', sub: claims.sub, email, name, iat: Date.now(), exp: Date.now() + TTL_MS };
      console.log('[tasksauth] signed in', email);
      return res.json({ success: true, token: sign(session), expiresInSeconds: TTL_MS / 1000, user: { email, name } });
    } catch (e) {
      console.error('[tasksauth] create-token error:', e.message);
      return res.status(500).json({ success: false, error: 'Server error. Try again.' });
    }
  });

  // ---- 2.2: returning users get the download again by signing in (no second signup form)
  const STORE_URL = process.env.TASKS_STORE_URL || 'https://chromewebstore.google.com/detail/autotasks/jlpjphljkephhfjlijhkjncankhkhlaa';
  router.post('/api/tasks/auth/download', express.json({ limit: '4kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!clerk || !PUBLISHABLE_KEY) return res.status(503).json({ success: false, error: 'Sign in is down for a minute. Try again shortly.' });
    const jwt = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!jwt) return res.status(401).json({ success: false, error: 'Please sign in first.' });
    let claims;
    try { claims = await verifyToken(jwt, { secretKey: SECRET_KEY }); } catch (e) {
      return res.status(401).json({ success: false, error: 'Your sign-in expired. Sign in again.' });
    }
    try {
      const u = await clerk.users.getUser(claims.sub);
      const list = (u && u.emailAddresses) || [];
      const primary = list.find((e) => e.id === u.primaryEmailAddressId) || list[0];
      const email = normEmail(primary && primary.emailAddress);
      if (!email) return res.status(400).json({ success: false, error: 'Could not read your email. Sign in again.' });
      if (isBlocked(email)) return res.status(403).json({ success: false, error: 'This AutoTasks account is turned off. Email tryautopost@gmail.com.' });
      let row = null;
      if (pool) {
        await initSchema();
        const r = await pool.query('SELECT subscription_status FROM autotasks_users WHERE clerk_user_id = $1 OR LOWER(email) = $2 LIMIT 1', [claims.sub, email]);
        row = r.rows[0] || null;
      }
      const comped = compList().includes(email);
      if (!row && !comped) {
        // Signed in to Clerk but never signed up for AutoTasks: the signup form collects their info first.
        return res.status(404).json({ success: false, needsSignup: true, error: "We couldn't find an AutoTasks account for " + email + '. Sign up first, it takes a minute.' });
      }
      if (!comped && !betaFree(email) && !isAllowedStatus(row.status || row.subscription_status)) {
        return res.status(402).json({ success: false, inactive: true, error: NOT_ACTIVE });
      }
      return res.json({ success: true, storeUrl: STORE_URL, user: { email, first: String(u.firstName || '') } });
    } catch (e) {
      console.error('[tasksauth] download check error:', e.message);
      return res.status(500).json({ success: false, error: 'Server error. Try again.' });
    }
  });

  // ---- website signup: create the login + save their info, then send them to Stripe
  const signupHits = new Map(); // ip -> [times], a light brake on bots
  const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
  router.post('/api/tasks/signup', express.json({ limit: '16kb' }), async (req, res) => {
    const b = req.body || {};
    if (b.company_site) return res.json({ success: true, checkoutUrl: STRIPE_LINK }); // honeypot: bots get the plain link
    // The LAST x-forwarded-for entry is the one Railway's edge added; earlier entries are whatever the caller sent,
    // so keying on the first one let a bot skip the brake by making up a new address on every request.
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    const ip = fwd[fwd.length - 1] || String(req.ip || '');
    const now = Date.now();
    const hits = (signupHits.get(ip) || []).filter((t) => now - t < 3600000);
    if (hits.length >= 12) return res.status(429).json({ success: false, error: 'Too many tries. Wait a few minutes and try again.' });
    signupHits.set(ip, hits.concat(now));
    // Forget old addresses so this map can't grow for as long as the server runs.
    if (signupHits.size > 5000) for (const [k, v] of signupHits) if (!v.some((t) => now - t < 3600000)) signupHits.delete(k);

    const first = clean(b.first_name, 60), last = clean(b.last_name, 60);
    const email = normEmail(clean(b.email, 200));
    const phone = clean(b.phone, 40), dealership = clean(b.dealership, 160), website = clean(b.dealer_website, 300);
    const crm = clean(b.crm, 80) || 'VinSolutions';
    if (!first || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Add your name and a valid email.' });
    }
    if (isBlocked(email)) return res.status(403).json({ success: false, error: 'This email can\'t sign up. Contact tryautopost@gmail.com.' });
    if (!clerk) return res.status(503).json({ success: false, error: 'Sign up is down for a minute. Try again shortly.' });

    try {
      // Their AutoTasks login: reuse it if this email already has one, otherwise create it (no password;
      // AutoTasks sign-in emails them a code).
      let user = null;
      const found = await clerk.users.getUserList({ emailAddress: [email], limit: 1 });
      user = (found && (found.data || found))[0] || null;
      if (!user) {
        user = await clerk.users.createUser({
          emailAddress: [email], firstName: first, lastName: last || undefined,
          skipPasswordRequirement: true, skipPasswordChecks: true,
        });
        console.log('[tasksauth] signup: created login for', email);
      }
      const name = [first, last].filter(Boolean).join(' ');
      let active = false;
      if (pool) {
        await initSchema();
        const saved = await pool.query(
          `INSERT INTO autotasks_users (clerk_user_id, email, name, phone, dealership, dealer_website, crm, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT (email) DO UPDATE SET clerk_user_id = COALESCE(autotasks_users.clerk_user_id, EXCLUDED.clerk_user_id),
             -- 2.2: this form needs no sign-in, so anyone can type someone else's email. Only FILL blanks on an
             -- existing account, never overwrite what the owner already gave us.
             name = COALESCE(NULLIF(autotasks_users.name, ''), EXCLUDED.name),
             phone = COALESCE(NULLIF(autotasks_users.phone, ''), NULLIF(EXCLUDED.phone, '')),
             dealership = COALESCE(NULLIF(autotasks_users.dealership, ''), NULLIF(EXCLUDED.dealership, '')),
             dealer_website = COALESCE(NULLIF(autotasks_users.dealer_website, ''), NULLIF(EXCLUDED.dealer_website, '')),
             crm = COALESCE(NULLIF(autotasks_users.crm, ''), EXCLUDED.crm), updated_at = NOW()
           RETURNING subscription_status`,
          [user.id, email, name, phone, dealership, website, crm]);
        // Texting opt-ins, one per checkbox: sms_consent_at = account texts, sms_marketing_at = offers and news.
        // Only the checkboxes set them, and they are tied to the exact number typed on that form.
        const acct = b.sms_account === true, mkt = b.sms_marketing === true;
        if ((acct || mkt) && phone) {
          await pool.query(`UPDATE autotasks_users SET sms_consent_phone = $2,
            sms_consent_at = CASE WHEN $3::boolean THEN NOW() ELSE sms_consent_at END,
            sms_marketing_at = CASE WHEN $4::boolean THEN NOW() ELSE sms_marketing_at END WHERE LOWER(email) = $1`, [email, phone, acct, mkt]);
          if (onTextOptIn) Promise.resolve(onTextOptIn(phone)).catch((e) => console.error('[tasksauth] opt-in text failed:', e.message));
        }
        active = !!saved.rows[0] && isAllowedStatus(saved.rows[0].subscription_status);
      }
      if (notify && notify.captureLead) {
        notify.captureLead({ email, name, phone, dealership, dealer_website: website, source: 'autotasks',
          notes: `AutoTasks signup (CRM: ${crm}). Sent to Stripe checkout; turns on automatically when paid.` })
          .catch((e) => console.error('[tasksauth] signup alert failed:', e.message));
      }
      const q = new URLSearchParams({ prefilled_email: email, client_reference_id: user.id });
      return res.json({ success: true, active, checkoutUrl: `${STRIPE_LINK}?${q}` });
    } catch (e) {
      const msg = (e && e.errors && e.errors[0] && (e.errors[0].longMessage || e.errors[0].message)) || e.message;
      console.error('[tasksauth] signup error:', msg);
      return res.status(500).json({ success: false, error: 'We couldn\'t create your login. Try again, or email tryautopost@gmail.com.' });
    }
  });

  // ---- Manage or cancel: Stripe's own billing page (update card, invoices, cancel at the end of the paid month).
  // The settings are created once through the API and found again by their metadata, so nothing has to be switched
  // on in the Stripe dashboard and AutoPost's own portal settings are never touched.
  let portalConfig = null;
  async function portalConfigId() {
    if (portalConfig) return portalConfig;
    const list = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
    const mine = (list.data || []).find((c) => c.metadata && c.metadata.app === 'autotasks');
    portalConfig = mine ? mine.id : (await stripe.billingPortal.configurations.create({
      metadata: { app: 'autotasks' },
      business_profile: { headline: 'AutoTasks', privacy_policy_url: 'https://tryautopost.com/tasks-privacy',
        terms_of_service_url: 'https://tryautopost.com/tasks-terms' },
      features: { subscription_cancel: { enabled: true, mode: 'at_period_end' },
        payment_method_update: { enabled: true }, invoice_history: { enabled: true } },
    })).id;
    return portalConfig;
  }
  router.post('/api/tasks/auth/billing', express.json({ limit: '4kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!clerk || !pool || !stripe) return res.status(503).json({ success: false, error: 'Billing is down for a minute. Try again shortly.' });
    const jwt = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!jwt) return res.status(401).json({ success: false, error: 'Please sign in first.' });
    let claims;
    try { claims = await verifyToken(jwt, { secretKey: SECRET_KEY }); } catch (e) {
      return res.status(401).json({ success: false, error: 'Your sign-in expired. Sign in again.' });
    }
    try {
      const u = await clerk.users.getUser(claims.sub);
      const list = (u && u.emailAddresses) || [];
      const primary = list.find((e) => e.id === u.primaryEmailAddressId) || list[0];
      const email = normEmail(primary && primary.emailAddress);
      await initSchema();
      const r = await pool.query(`SELECT stripe_customer_id FROM autotasks_users
        WHERE (clerk_user_id = $1 OR LOWER(email) = $2) AND stripe_customer_id IS NOT NULL LIMIT 1`, [claims.sub, email]);
      if (!r.rows[0]) {
        return res.status(404).json({ success: false, noPlan: true, error: `We don't see a paid plan for ${email}. Paid with a different email? Sign in with that one.` });
      }
      const s = await stripe.billingPortal.sessions.create({ customer: r.rows[0].stripe_customer_id,
        configuration: await portalConfigId(), return_url: billingUrl() });
      return res.json({ success: true, url: s.url });
    } catch (e) {
      console.error('[tasksauth] billing error:', e.message);
      return res.status(500).json({ success: false, error: "Couldn't open billing. Email tryautopost@gmail.com and we'll sort it out." });
    }
  });
  router.get('/tasks/billing', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.set('X-Frame-Options', 'DENY');
    res.sendFile(path.join(__dirname, 'public', 'tasks-billing.html'));
  });

  router.post('/api/tasks/auth/verify', express.json({ limit: '16kb' }), async (req, res) => {
    const token = (req.body && req.body.token) || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const v = await check(token);
    if (!v.valid && v.transient) return res.status(503).json({ valid: false, transient: true, error: v.error });
    if (v.inactive) {
      // Signed in, not paid: the panel keeps them signed in and shows "pay to keep using it" with this link.
      let failed = false;
      try {
        const r = await pool.query('SELECT subscription_status FROM autotasks_users WHERE clerk_user_id = $1 OR LOWER(email) = $2 LIMIT 1',
          [v.session.sub, normEmail(v.session.email)]);
        failed = !!r.rows[0] && hasFailedPlan(r.rows[0].subscription_status);
      } catch (e) { /* fall through to the normal pay link */ }
      if (failed) return res.status(402).json({ valid: false, inactive: true, error: CARD_FAILED, checkoutUrl: billingUrl() });
      return res.status(402).json({ valid: false, inactive: true, error: v.error, price: '$100/month',
        checkoutUrl: payUrl(v.session.email, v.session.sub), user: { email: v.session.email, name: v.session.name || '' } });
    }
    if (!v.valid) return res.status(401).json({ valid: false, error: v.error });
    return res.json({ valid: true, user: { email: v.session.email, name: v.session.name || '' }, expiresAt: v.session.exp });
  });

  // The page is AutoPost's extension-login page in AutoTasks colors (public/tasks-login.html). It reads
  // ?extensionId= from its own URL, like AutoPost's.
  router.get('/tasks/login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.sendFile(path.join(__dirname, 'public', 'tasks-login.html'));
  });

  // 2.2: "Already have AutoTasks? Sign in to download" (tryautopost.com/tasks-download forwards here). It lives on
  // this server because the AutoTasks Clerk app only runs on app.tryautopost.com and its subdomains.
  router.get(['/tasks/download', '/tasks/download.html'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.set('X-Frame-Options', 'DENY');
    res.sendFile(path.join(__dirname, 'public', 'tasks-download.html'));
  });

  // AutoTasks privacy policy (the Chrome Web Store listing links here).
  router.get(['/tasks/privacy', '/tasks/privacy.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'tasks-privacy.html'));
  });

  initSchema().catch((e) => console.error('[tasksauth] could not create autotasks_users:', e.message));
  return { router, verify, check, applyStripe };
};
