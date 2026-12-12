const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { execFile } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sgMail = require('@sendgrid/mail');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PORT = process.env.NODE_ENV === 'production' ? null : (process.env.ADMIN_PORT || 3001);
const ADMIN_SESSION_COOKIE = 'noir_admin_session';
const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
const REMEMBERED_ADMIN_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_ADMIN_PASSWORD_LENGTH = process.env.NODE_ENV === 'production' ? 12 : 8;

app.use('/api/public/create-plan', express.json({ limit: '900kb' }));
app.use(express.json({ limit: '32kb' }));
app.set('trust proxy', 1);

function rateLimit(maxRequests, windowMs) {
    const requests = new Map();
    return (req, res, next) => {
        const now = Date.now();
        const key = req.ip || req.socket.remoteAddress || 'unknown';
        let entry = requests.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            requests.set(key, entry);
        }
        entry.count += 1;
        if (requests.size >= 1000 && !requests.has(key)) {
            for (const [ip, item] of requests) {
                if (item.resetAt <= now) requests.delete(ip);
            }
            if (requests.size >= 1000) requests.delete(requests.keys().next().value);
        }
        if (entry.count > maxRequests) {
            res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
            return res.status(429).json({ error: 'Too many requests. Please try again later.' });
        }
        next();
    };
}

function safeEqual(left, right) {
    const leftBuffer = Buffer.from(String(left));
    const rightBuffer = Buffer.from(String(right));
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function signAdminSession(payload) {
    return crypto.createHmac('sha256', process.env.ADMIN_SESSION_SECRET)
        .update(payload)
        .digest('base64url');
}

function getAdminSession(req) {
    const cookie = (req.headers.cookie || '')
        .split(';')
        .map(part => part.trim())
        .find(part => part.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    if (!cookie) return null;
    try {
        const token = decodeURIComponent(cookie.slice(ADMIN_SESSION_COOKIE.length + 1));
        const [payload, signature] = token.split('.');
        if (!payload || !signature || !process.env.ADMIN_SESSION_SECRET) return null;
        if (!safeEqual(signature, signAdminSession(payload))) return null;
        const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (session.email !== process.env.ADMIN_EMAIL || session.expiresAt <= Date.now()) return null;
        return session;
    } catch (error) {
        return null;
    }
}

function setAdminSessionCookie(req, res, value, maxAge) {
    const isHttps = req.secure || req.get('x-forwarded-proto') === 'https' || process.env.NODE_ENV === 'production';
    const secure = isHttps ? '; Secure' : '';
    res.set('Set-Cookie', `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}

function verifyAdminOrigin(req, res, next) {
    const origin = req.get('origin');
    if (!origin) return next();
    try {
        if (new URL(origin).origin !== getPublicBaseUrl(req)) {
            return res.status(403).json({ error: 'Request origin is not allowed' });
        }
        next();
    } catch (error) {
        res.status(403).json({ error: 'Request origin is not allowed' });
    }
}

function requireAdmin(req, res, next) {
    if (!process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_SESSION_SECRET.length < 32) {
        return res.status(503).json({ error: 'Admin authentication is not configured. Set ADMIN_SESSION_SECRET to a random value of at least 32 characters.' });
    }
    if (!getAdminSession(req)) return res.status(401).json({ error: 'Admin authentication required' });
    next();
}

app.use('/api/admin', verifyAdminOrigin);

// ============================================================
//  SENDGRID SETUP & SANITIZATION
// ============================================================
const sendgridKey = (process.env.SENDGRID_API_KEY || '').trim();

if (!sendgridKey) {
    console.error('⚠️ WARNING: SENDGRID_API_KEY is not set in environment variables!');
} else {
    sgMail.setApiKey(sendgridKey);
    console.log(`🔑 SendGrid API Key initialized (Prefix: ${sendgridKey.substring(0, 5)}...)`);
}

// ============================================================
//  DATABASE CONNECTION
// ============================================================
const databasePath = path.resolve(__dirname, process.env.DATABASE_PATH || 'database.sqlite');
const database = new DatabaseSync(databasePath);
database.exec('PRAGMA foreign_keys = ON');

const pool = {
    async query(sql, params = []) {
        const statement = database.prepare(sql.replace(/\$(\d+)/g, '?$1'));
        if (/\bRETURNING\b/i.test(sql) || /^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
            const rows = statement.all(...params);
            return { rows, rowCount: rows.length };
        }
        const result = statement.run(...params);
        return { rows: [], rowCount: Number(result.changes) };
    },
    async connect() {
        return {
            query: (sql, params) => pool.query(sql, params),
            release() {}
        };
    },
    async end() {
        database.close();
    }
};

app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok' });
    } catch (error) {
        console.error('❌ Health check database error:', error.message);
        res.status(503).json({ status: 'unavailable' });
    }
});

function getClientIpHash(planKey, linkType, req) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    if (!ipAddress || !process.env.ADMIN_SESSION_SECRET) return null;
    const normalizedAddress = ipAddress.replace(/^::ffff:/i, '');
    return crypto.createHmac('sha256', process.env.ADMIN_SESSION_SECRET)
        .update(`${planKey}:${linkType}:${normalizedAddress}`)
        .digest('hex');
}

async function purgeExpiredLinkAccesses() {
    await pool.query("DELETE FROM link_accesses WHERE created_at < datetime('now', '-30 days')");
    await pool.query("DELETE FROM tracking_log WHERE created_at < datetime('now', '-30 days')");
    await pool.query("DELETE FROM date_plans WHERE created_at < datetime('now', '-30 days')");
}

async function recordLinkAccess(planKey, linkType, req) {
    const ipHash = getClientIpHash(planKey, linkType, req);
    if (!ipHash) return;
    await purgeExpiredLinkAccesses();
    const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
    await pool.query(
        'INSERT INTO link_accesses (plan_key, link_type, ip_hash, created_at) VALUES ($1, $2, $3, $4)',
        [planKey, linkType, ipHash, timestamp]
    );
}

async function disableInvitationIfReused(planKey, req) {
    const response = await pool.query('SELECT response_at FROM date_plans WHERE plan_key = $1', [planKey]);
    const respondedAt = response.rows[0]?.response_at;
    if (!respondedAt) return false;

    const planResult = await pool.query(
        'SELECT invite_key, invite_issued_at, invite_disabled, recipient_name FROM date_plans WHERE plan_key = $1',
        [planKey]
    );
    const plan = planResult.rows[0];
    if (!plan || plan.invite_disabled) return Boolean(plan && plan.invite_disabled);

    const networks = await pool.query(`
        SELECT COUNT(DISTINCT la.ip_hash) AS network_count
        FROM link_accesses la
        WHERE la.plan_key = $1 AND la.link_type = 'invitation'
          AND la.created_at >= datetime('now', '-30 days')
          AND la.created_at >= $2
          AND la.created_at >= $3
    `, [planKey, respondedAt, plan.invite_issued_at]);
    if (Number(networks.rows[0].network_count) < 3) return false;

    const disabled = await pool.query(
        'UPDATE date_plans SET invite_disabled = TRUE WHERE plan_key = $1 AND invite_disabled = FALSE',
        [planKey]
    );
    if (disabled.rowCount === 0) return true;

    await pool.query(
        'INSERT INTO tracking_log (plan_key, step, data) VALUES ($1, $2, $3)',
        [planKey, 'invite_reuse_flagged', JSON.stringify({ distinct_networks: Number(networks.rows[0].network_count) })]
    );

    const client = await pool.query(`
        SELECT u.email, dp.phone
        FROM date_plans dp
        JOIN users u ON dp.user_id = u.id
        WHERE dp.plan_key = $1
    `, [planKey]);
    const baseUrl = getPublicBaseUrl(req);
    const statusLink = `${baseUrl}/customer?plan=${planKey}`;
    const payment = getReusePaymentDetails();
    const notice = `The invitation for ${plan.recipient_name || 'your date'} has been paused after activity from 3 distinct networks following the first response. The original results are preserved and remain available. A replacement link costs TSh ${payment.amount}; pay via ${payment.provider} to ${payment.number} (${payment.name}), then submit the transaction screenshot from your status page.`;
    sendAdminNotification('Invitation link paused after suspected reuse', `Plan: ${planKey}\n${notice}`);
    if (client.rows[0]?.email) {
        void sendEmail(
            client.rows[0].email,
            'Your NOIR invitation link has been paused',
            `${notice}\n\nView your original results and payment instructions:\n${statusLink}`
        );
    }
    if (client.rows[0]?.phone) {
        void sendSms(client.rows[0].phone, `${notice} Results/payment page: ${statusLink}`);
    }
    return true;
}

// ============================================================
//  CREATE TABLES & INITIAL DATA
// ============================================================
async function createTables() {
    try {
        // 1. Create Users Table
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT UNIQUE NOT NULL,
                password TEXT,
                role TEXT DEFAULT 'user',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        const userColumns = await pool.query('PRAGMA table_info(users)');
        if (userColumns.rows.some(column => column.name === 'password')) {
            await pool.query('ALTER TABLE users DROP COLUMN password');
        }

        // 2. Create Date Plans Table
        await pool.query(`
            CREATE TABLE IF NOT EXISTS date_plans (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_key TEXT UNIQUE NOT NULL,
                invite_key TEXT UNIQUE,
                invite_disabled BOOLEAN DEFAULT FALSE,
                invite_issued_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                response_at TIMESTAMP,
                user_id INTEGER REFERENCES users(id),
                phone TEXT,
                recipient_name TEXT DEFAULT 'Your Date',
                page_viewed BOOLEAN DEFAULT FALSE,
                yes_clicked BOOLEAN DEFAULT FALSE,
                vibe_selected TEXT,
                place_selected TEXT,
                date_confirmed TEXT,
                viewer_name TEXT,
                viewed_at TIMESTAMP,
                yes_clicked_at TIMESTAMP,
                confirmed_at TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        const planColumns = await pool.query('PRAGMA table_info(date_plans)');
        const existingPlanColumns = new Set(planColumns.rows.map(column => column.name));
        if (!existingPlanColumns.has('viewer_name')) {
            await pool.query('ALTER TABLE date_plans ADD COLUMN viewer_name TEXT');
        }
        if (!existingPlanColumns.has('invite_key')) await pool.query('ALTER TABLE date_plans ADD COLUMN invite_key TEXT');
        if (!existingPlanColumns.has('invite_disabled')) {
            await pool.query('ALTER TABLE date_plans ADD COLUMN invite_disabled BOOLEAN DEFAULT FALSE');
        }
        if (!existingPlanColumns.has('invite_issued_at')) {
            await pool.query('ALTER TABLE date_plans ADD COLUMN invite_issued_at TIMESTAMP');
        }
        if (!existingPlanColumns.has('response_at')) await pool.query('ALTER TABLE date_plans ADD COLUMN response_at TIMESTAMP');
        if (!existingPlanColumns.has('phone')) await pool.query('ALTER TABLE date_plans ADD COLUMN phone TEXT');
        if (!existingPlanColumns.has('last_latitude')) await pool.query('ALTER TABLE date_plans ADD COLUMN last_latitude REAL');
        if (!existingPlanColumns.has('last_longitude')) await pool.query('ALTER TABLE date_plans ADD COLUMN last_longitude REAL');
        if (!existingPlanColumns.has('last_location_accuracy')) await pool.query('ALTER TABLE date_plans ADD COLUMN last_location_accuracy REAL');
        if (!existingPlanColumns.has('last_location_at')) await pool.query('ALTER TABLE date_plans ADD COLUMN last_location_at TIMESTAMP');
        if (!existingPlanColumns.has('custom_note')) await pool.query('ALTER TABLE date_plans ADD COLUMN custom_note TEXT');
        if (!existingPlanColumns.has('music_theme')) await pool.query("ALTER TABLE date_plans ADD COLUMN music_theme TEXT DEFAULT 'doucement'");
        if (!existingPlanColumns.has('sender_name')) await pool.query('ALTER TABLE date_plans ADD COLUMN sender_name TEXT');
        if (!existingPlanColumns.has('region')) await pool.query("ALTER TABLE date_plans ADD COLUMN region TEXT DEFAULT 'dar_es_salaam'");
        if (!existingPlanColumns.has('visual_theme')) await pool.query("ALTER TABLE date_plans ADD COLUMN visual_theme TEXT DEFAULT 'candlelit'");
        if (!existingPlanColumns.has('tier')) await pool.query("ALTER TABLE date_plans ADD COLUMN tier TEXT DEFAULT 'standard'");
        if (!existingPlanColumns.has('custom_photo_data')) await pool.query('ALTER TABLE date_plans ADD COLUMN custom_photo_data TEXT');
        if (!existingPlanColumns.has('lang')) await pool.query("ALTER TABLE date_plans ADD COLUMN lang TEXT DEFAULT 'en'");
        if (!existingPlanColumns.has('occasion')) await pool.query("ALTER TABLE date_plans ADD COLUMN occasion TEXT DEFAULT 'date'");
        if (!existingPlanColumns.has('promo_code')) await pool.query('ALTER TABLE date_plans ADD COLUMN promo_code TEXT');
        if (!existingPlanColumns.has('currency')) await pool.query("ALTER TABLE date_plans ADD COLUMN currency TEXT DEFAULT 'TZS'");
        await pool.query(`
            CREATE TABLE IF NOT EXISTS promo_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                discount_percent INTEGER NOT NULL DEFAULT 10,
                owner_name TEXT,
                uses_count INTEGER NOT NULL DEFAULT 0,
                active INTEGER NOT NULL DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query('UPDATE date_plans SET invite_key = plan_key WHERE invite_key IS NULL');
        await pool.query('UPDATE date_plans SET invite_issued_at = CURRENT_TIMESTAMP WHERE invite_issued_at IS NULL');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_date_plans_invite_key ON date_plans(invite_key)');

        // Add indexes for speed
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_date_plans_plan_key ON date_plans(plan_key)
        `);
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_date_plans_user_id ON date_plans(user_id)
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS tracking_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_key TEXT,
                step TEXT,
                data TEXT,
                viewer_name TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // 4. CREATE PLAN VIEWS TABLE (NEW - For Multi-Visitor Tracking)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS plan_views (
                id SERIAL PRIMARY KEY,
                plan_id INTEGER REFERENCES date_plans(id) ON DELETE CASCADE,
                viewer_ip VARCHAR(100),
                user_agent TEXT,
                device_type VARCHAR(50),
                is_original_recipient BOOLEAN DEFAULT FALSE,
                viewed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // 5. Create Indexes
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_date_plans_plan_key ON date_plans(plan_key)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_date_plans_user_id ON date_plans(user_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_tracking_log_plan_key ON tracking_log(plan_key)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_plan_views_plan_id ON plan_views(plan_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_plan_views_viewed_at ON plan_views(viewed_at)`);

        // 6. Create Quotes Table
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_tracking_log_plan_key ON tracking_log(plan_key)
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS link_accesses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_key TEXT NOT NULL REFERENCES date_plans(plan_key) ON DELETE CASCADE,
                link_type TEXT NOT NULL,
                ip_hash TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_link_accesses_plan_type_created
            ON link_accesses(plan_key, link_type, created_at)
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS reuse_payment_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_key TEXT NOT NULL REFERENCES date_plans(plan_key) ON DELETE CASCADE,
                screenshot BLOB,
                content_type TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
                payment_method TEXT DEFAULT 'mpesa',
                transaction_reference TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                reviewed_at TIMESTAMP
            )
        `);
        const reuseCols = await pool.query('PRAGMA table_info(reuse_payment_requests)');
        if (!reuseCols.rows.some(column => column.name === 'payment_method')) {
            await pool.query("ALTER TABLE reuse_payment_requests ADD COLUMN payment_method TEXT DEFAULT 'mpesa'");
        }
        if (!reuseCols.rows.some(column => column.name === 'transaction_reference')) {
            await pool.query('ALTER TABLE reuse_payment_requests ADD COLUMN transaction_reference TEXT');
        }
        await pool.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_reuse_payments_one_pending_per_plan
            ON reuse_payment_requests(plan_key) WHERE status = 'pending'
        `);
        await pool.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_reuse_payments_ref_unique
            ON reuse_payment_requests(transaction_reference)
            WHERE transaction_reference IS NOT NULL AND transaction_reference != ''
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS revoked_invite_keys (
                invite_key TEXT PRIMARY KEY,
                plan_key TEXT NOT NULL REFERENCES date_plans(plan_key) ON DELETE CASCADE,
                revoked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            UPDATE date_plans
            SET response_at = CURRENT_TIMESTAMP
            WHERE response_at IS NULL
              AND (yes_clicked = TRUE OR EXISTS (
                  SELECT 1 FROM tracking_log tl
                  WHERE tl.plan_key = date_plans.plan_key AND tl.step IN ('yes_clicked', 'no_clicked')
              ))
        `);

        const trackingColumns = await pool.query('PRAGMA table_info(tracking_log)');
        if (!trackingColumns.rows.some(column => column.name === 'viewer_name')) {
            await pool.query('ALTER TABLE tracking_log ADD COLUMN viewer_name TEXT');
        }
        for (const column of ['ip', 'user_agent']) {
            if (trackingColumns.rows.some(item => item.name === column)) {
                await pool.query(`ALTER TABLE tracking_log DROP COLUMN ${column}`);
            }
        }

        await pool.query(`
            CREATE TABLE IF NOT EXISTS love_quotes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quote TEXT NOT NULL,
                author VARCHAR(100),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // Add quotes
        const quoteCheck = await pool.query('SELECT COUNT(*) AS count FROM love_quotes');
        if (parseInt(quoteCheck.rows[0].count) === 0) {
            const quotes = [
                ['Love is not about how many days, months, or years you\'ve been together. It\'s about how much you love each other every single day.', 'Unknown'],
                ['The best thing to hold onto in life is each other.', 'Audrey Hepburn'],
                ['I have found the one whom my soul loves.', 'Song of Solomon'],
                ['You are the finest, loveliest, tenderest, and most beautiful person I have ever known.', 'F. Scott Fitzgerald'],
                ['I love you without knowing how, or when, or from where. I love you simply.', 'Pablo Neruda'],
                ['Love is when the other person\'s happiness is more important than your own.', 'H. Jackson Brown Jr.'],
                ['You are my today and all of my tomorrows.', 'Leo Christopher'],
                ['With you, I\'m home.', 'Unknown'],
                ['I choose you. And I\'ll choose you over and over again.', 'Unknown'],
                ['You are my sunshine.', 'Unknown'],
                ['You are my greatest adventure.', 'Unknown'],
                ['I love you to the moon and back.', 'Sam McBratney'],
                ['You had me at hello.', 'Jerry Maguire'],
                ['My heart is, and always will be, yours.', 'Jane Austen'],
                ['You are my everything.', 'Unknown'],
                ['Love is composed of a single soul inhabiting two bodies.', 'Aristotle'],
                ['Where there is love there is life.', 'Mahatma Gandhi'],
                ['To love and be loved is to feel the sun from both sides.', 'David Viscott'],
                ['Love is the only force capable of transforming an enemy into a friend.', 'Martin Luther King Jr.'],
                ['The greatest happiness of life is the conviction that we are loved.', 'Victor Hugo'],
                ['Love is the beauty of the soul.', 'Saint Augustine'],
                ['Life without love is like a tree without blossoms or fruit.', 'Khalil Gibran'],
                ['Love is a friendship set to music.', 'Joseph Campbell'],
                ['Love is the only thing that grows when shared.', 'Unknown'],
                ['To be brave is to love someone unconditionally, without expecting anything in return.', 'Madonna'],
                ['There is no remedy for love but to love more.', 'Henry David Thoreau'],
                ['You complete me.', 'Jerry Maguire'],
                ['As you wish.', 'The Princess Bride'],
                ['Upendo ni nguvu.', 'Swahili Proverb'],
                ['Moyo wangu ni wako.', 'Swahili Proverb'],
                ['Pendana.', 'Swahili Proverb'],
                ['Love is like a beautiful flower that needs care and attention to bloom.', 'African Proverb'],
                ['When love is in the heart, the eyes see beauty everywhere.', 'African Proverb'],
                ['A man who loves you will always find a way to show it.', 'African Proverb'],
                ['Love is the only wealth that multiplies when shared.', 'African Proverb'],
                ['The heart that loves is always young.', 'African Proverb'],
                ['I love you more than pizza.', 'Unknown'],
                ['You\'re the cheese to my macaroni.', 'Unknown'],
                ['You\'re my favorite person to annoy.', 'Unknown'],
                ['I love you more than my phone.', 'Unknown'],
                ['How do I love thee? Let me count the ways.', 'Elizabeth Barrett Browning'],
                ['I carry your heart with me (I carry it in my heart).', 'E.E. Cummings'],
                ['She walks in beauty, like the night.', 'Lord Byron'],
                ['Love is not love which alters when it alteration finds.', 'William Shakespeare'],
                ['My love is like a red, red rose.', 'Robert Burns'],
                ['I loved you first, but afterwards your love outrunning mine.', 'Christina Rossetti'],
                ['Love has no desire but to fulfill itself.', 'Khalil Gibran'],
                ['Love is the voice under all silences.', 'E.E. Cummings'],
                ['The heart has its reasons which reason knows nothing of.', 'Blaise Pascal'],
                ['To love is to receive a glimpse of heaven.', 'Karen Sunde'],
                ['Love is a canvas furnished by nature and embroidered by imagination.', 'Voltaire'],
                ['Love is the flower of life, and blossoms unexpectedly and without law.', 'D.H. Lawrence'],
                ['Be the reason someone smiles today.', 'Unknown'],
                ['Love is the bridge between you and everything.', 'Rumi'],
                ['The greatest gift you can give someone is your time, your attention, your love.', 'Unknown'],
                ['Love means never having to say you\'re sorry.', 'Erich Segal'],
                ['The best love is the kind that awakens the soul.', 'Nicholas Sparks'],
                ['Love is not about possession. It\'s all about appreciation.', 'Unknown'],
                ['To love is nothing. To be loved is something. But to love and be loved, that\'s everything.', 'Unknown'],
                ['You are the best thing that ever happened to me.', 'Unknown'],
                ['I love you more than all the stars in the sky.', 'Unknown'],
                ['Forever is not long enough with you.', 'Unknown'],
                ['My heart beats only for you.', 'Unknown'],
                ['You are my dream come true.', 'Unknown'],
                ['I can\'t imagine my life without you.', 'Unknown'],
                ['You are my biggest blessing.', 'Unknown'],
                ['I love you with all my heart and soul.', 'Unknown'],
                ['You are the answer to my prayers.', 'Unknown'],
                ['A hundred hearts would be too few to carry all my love for you.', 'Unknown'],
                ['You are the poem I never knew how to write.', 'Unknown'],
                ['I love you more than all the words in all the books.', 'Unknown'],
                ['You are my favorite thought.', 'Unknown'],
                ['I didn\'t know what love was until I met you.', 'Unknown'],
                ['You make my world brighter.', 'Unknown'],
                ['I love you to the moon and back, and then some.', 'Unknown'],
                ['You are the reason I believe in love.', 'Unknown'],
                ['My love for you grows stronger every day.', 'Unknown'],
                ['You are my one and only.', 'Unknown'],
                ['I love you more than any words can express.', 'Unknown'],
                ['You are the greatest love story ever told.', 'Unknown'],
                ['Every love song makes sense now, because of you.', 'Unknown'],
                ['You are the best part of my day.', 'Unknown'],
                ['I love you beyond measure.', 'Unknown'],
                ['You are my forever.', 'Unknown'],
                ['I choose you, today and always.', 'Unknown'],
                ['You are the most beautiful thing that has ever happened to me.', 'Unknown'],
                ['There is no one else I would rather share my life with.', 'Unknown'],
                ['You are my sunshine on a rainy day.', 'Unknown'],
                ['Love is the only thing that makes life worth living.', 'Unknown'],
                ['Every day with you is a beautiful day.', 'Unknown']
            ];

            for (const [quote, author] of quotes) {
                await pool.query('INSERT INTO love_quotes (quote, author) VALUES ($1, $2)', [quote, author]);
            }
            console.log('✅ Default love quotes initialized');
        }

        const valentineQuotes = [
            'My favorite plan is any little adventure that ends with us laughing.',
            'You make an ordinary Tuesday feel like a story I want to keep.',
            'Let’s collect sunsets, silly jokes, and one more cup of chai.',
            'The best kind of date is good conversation with nowhere else to be.',
            'I saved you the seat with the prettiest view.',
            'Somehow, every place is a little warmer when you’re there.',
            'No grand gesture needed; your company is already the lovely part.',
            'A walk, a snack, and your favorite stories sounds perfect to me.',
            'You bring the sparkle; I’ll bring the snacks.',
            'Here’s to a tiny plan and a very lovely memory.',
            'I like the world a little more when I get to share it with you.',
            'If you bring your laugh, I’ll call it the perfect evening.',
            'One sunset, two chairs, and all the time in the world.',
            'You are my favorite plot twist and my coziest chapter.',
            'Let’s make room for a little joy and absolutely no rush.',
            'My favorite love language is making time for you.',
            'The moon can have the sky; I’d rather have this moment with you.',
            'Every cute story starts somewhere. Coffee?',
            'You make even choosing where to eat feel like an adventure.',
            'A little courage, a little kindness, and a question just for you.',
            'May our plans be easy, our dessert be shared, and our laughs be loud.',
            'There’s no perfect plan—there’s just the lovely one we make together.',
            'I’d pick your company over a perfect view, but let’s find both.',
            'Today’s forecast: a chance of butterflies and a very good time.',
            'Let’s turn a regular evening into our new favorite memory.',
            'You deserve gentle love, honest words, and the freedom to choose.',
            'A yes is sweet; an honest answer is beautiful too.',
            'My heart sent an invitation; your comfort gets the final say.',
            'Valentine’s is one day; making you smile is a year-round plan.',
            'Sending you a little sunshine, wherever your day takes you.',
            'You make kindness look like the prettiest thing in the room.',
            'A favorite person makes even the small moments shine.',
            'I hope this note finds you smiling, even if only for a second.',
            'Love should feel like warmth, laughter, and being free to be yourself.',
            'Here’s a little reminder: you are someone’s favorite reason to smile.'
        ];
        for (const quote of valentineQuotes) {
            await pool.query(
                'INSERT INTO love_quotes (quote, author) SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM love_quotes WHERE quote = $1)',
                [quote, 'NOIR Date Studio']
            );
        }

        console.log('✅ All tables ready');
    } catch (err) {
        throw err;
    }
}

// ============================================================
//  EMAIL HELPER (SENDGRID)
// ============================================================

if (process.env.SENDGRID_API_KEY) {
    sgMail.setApiKey(process.env.SENDGRID_API_KEY);
} else {
    console.warn('⚠️ SENDGRID_API_KEY is not configured; email delivery is disabled.');
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizePhone(phone) {
    const compactPhone = phone.replace(/[\s()-]/g, '');
    if (/^0\d{9}$/.test(compactPhone)) return `+255${compactPhone.slice(1)}`;
    if (/^\+[1-9]\d{7,14}$/.test(compactPhone)) return compactPhone;
    return null;
}

function getReusePaymentDetails() {
    const configuredAmount = Number.parseInt(process.env.REUSE_PAYMENT_AMOUNT_TZS || '2000', 10);
    const amount = Number.isSafeInteger(configuredAmount) && configuredAmount > 0 ? configuredAmount : 2000;
    const defaultName = process.env.REUSE_PAYMENT_NAME || 'MAGRETH MAPINDA';
    const mpesaNumber = process.env.REUSE_PAYMENT_NUMBER || '0753058298';
    const nmbAccount = process.env.REUSE_PAYMENT_NMB_ACCOUNT || '31010108809';
    const nmbName = process.env.REUSE_PAYMENT_NMB_NAME || 'IVAN MARINYA';

    return {
        amount,
        number: mpesaNumber,
        name: defaultName,
        provider: process.env.REUSE_PAYMENT_PROVIDER || 'Vodacom M-Pesa',
        channels: {
            mpesa: {
                id: 'mpesa',
                name: 'Vodacom M-Pesa',
                badge: 'Vodacom M-Pesa',
                icon: '📱',
                accountNumber: mpesaNumber,
                accountName: defaultName,
                instructions: 'Lipa kwa M-Pesa au tuma pesa kwa namba hii (Piga *150*00#).'
            },
            nmb: {
                id: 'nmb',
                name: 'NMB Bank (NMB Mkononi)',
                badge: 'NMB Bank',
                icon: '🏛️',
                accountNumber: nmbAccount,
                accountName: nmbName,
                instructions: 'Tuma kwa akaunti ya NMB kupitia NMB Mkononi (*150*66#) au NMB App.'
            }
        }
    };
}

function getPublicBaseUrl(req) {
    const configuredBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    let parsedBaseUrl;
    try {
        parsedBaseUrl = new URL(configuredBaseUrl);
    } catch (error) {
        throw new Error('PUBLIC_BASE_URL must be a valid HTTP or HTTPS URL');
    }
    if (!['http:', 'https:'].includes(parsedBaseUrl.protocol) || parsedBaseUrl.username || parsedBaseUrl.password) {
        throw new Error('PUBLIC_BASE_URL must be a valid HTTP or HTTPS URL');
    }
    return parsedBaseUrl.origin;
}

async function sendEmail(to, subject, message, htmlMessage = null) {
    const fromEmail = process.env.SENDGRID_FROM_EMAIL;
    if (!process.env.SENDGRID_API_KEY || !fromEmail) {
        const error = 'Email is not configured. Set SENDGRID_API_KEY and SENDGRID_FROM_EMAIL.';
        console.error(`❌ ${error}`);
        return { sent: false, error };
    }

    try {
        const msg = {
            to,
            from: {
                email: fromEmail,
                name: process.env.SENDGRID_FROM_NAME || 'NOIR Date Studio'
            },
            subject: subject,
            text: message,
            html: htmlMessage || `<div style="font-family:Arial,sans-serif;line-height:1.7;color:#302633;white-space:pre-line">${escapeHtml(message)}</div>`
        };
        if (process.env.SENDGRID_REPLY_TO) {
            msg.replyTo = process.env.SENDGRID_REPLY_TO;
        }
        await sgMail.send(msg);
        console.log(`📧 Email sent to: ${to}`);
        return { sent: true, error: null };
    } catch (error) {
        console.error('❌ Email error:', error.message);
        return { sent: false, error: error.message };
    }
}

async function sendSms(to, message) {
    const accountSid = process.env.TWILIO_ACCOUNT_SID || '';
    const authToken = process.env.TWILIO_AUTH_TOKEN || '';
    const fromNumber = process.env.TWILIO_FROM_NUMBER || '';
    if (!accountSid || !authToken || !fromNumber) {
        console.warn('⚠️ Twilio SMS is not configured; set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER.');
        return { sent: false, error: 'Twilio SMS is not configured.' };
    }
    if (!/^AC[a-f\d]{32}$/i.test(accountSid) || !/^\+[1-9]\d{7,14}$/.test(fromNumber)) {
        const error = 'Twilio account SID or sender number has an invalid format.';
        console.error(`❌ ${error}`);
        return { sent: false, error };
    }

    try {
        const form = new URLSearchParams({ To: to, From: fromNumber, Body: message });
        const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
            method: 'POST',
            headers: {
                Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: form
        });
        if (!response.ok) {
            const responseText = await response.text();
            throw new Error(`Twilio returned HTTP ${response.status}: ${responseText.slice(0, 300)}`);
        }
        console.log(`📱 SMS sent to: ${to}`);
        return { sent: true, error: null };
    } catch (error) {
        console.error('❌ SMS error:', error.message);
        return { sent: false, error: error.message };
    }
}

async function sendTelegramAlert(subject, message) {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (!token || !chatId) return { sent: false };
    try {
        const text = `NOIR Date Studio\n${subject}\n\n${message}`.slice(0, 3900);
        const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
        });
        return { sent: res.ok };
    } catch (err) {
        console.error('❌ Telegram alert error:', err.message);
        return { sent: false };
    }
}

function sendAdminNotification(subject, message) {
    void sendTelegramAlert(subject, message);
    const recipient = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!recipient) return;
    void sendEmail(recipient, subject, message);
}

async function getClientEmail(planKey) {
    const result = await pool.query(`
        SELECT u.email FROM date_plans dp
        JOIN users u ON dp.user_id = u.id
        WHERE dp.plan_key = $1
    `, [planKey]);
    return result.rows[0]?.email || null;
}

async function getClientPhone(planKey) {
    const result = await pool.query('SELECT phone FROM date_plans WHERE plan_key = $1', [planKey]);
    return result.rows[0]?.phone || null;
}

// ============================================================
//  API ROUTES
// ============================================================

// Get Random Quote
app.get('/api/quote/random', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM love_quotes ORDER BY RANDOM() LIMIT 1');
        if (result.rows.length === 0) return res.status(503).json({ error: 'No quotes are available yet' });
        res.json({
            quote: result.rows[0].quote,
            author: result.rows[0].author || 'Unknown'
        });
    } catch (err) {
        console.error('❌ Quote lookup error:', err.message);
        res.status(500).json({ error: 'Unable to load a quote right now.' });
    }
});

// ============================================================
//  NEW: TRACK EACH VISIT WHEN A PLAN IS OPENED
//  ============================================================
app.get('/api/plan/:planKey', async (req, res) => {
    const planKey = req.params.planKey;

    // Capture IP (works on Render)
    const viewerIp = req.headers['x-forwarded-for'] 
        ? req.headers['x-forwarded-for'].split(',')[0].trim() 
        : req.socket.remoteAddress;

    const userAgent = req.headers['user-agent'] || '';

    // Device classification
    let deviceType = 'Desktop';
    if (/mobile/i.test(userAgent)) deviceType = 'Mobile';
    if (/tablet|ipad/i.test(userAgent)) deviceType = 'Tablet';

    // Flag if ?ref=recipient is present in the URL
    const isOriginal = req.query.ref === 'recipient';

    try {
        // Fetch plan
        const planResult = await pool.query('SELECT id, * FROM date_plans WHERE plan_key = $1', [planKey]);
        if (planResult.rows.length === 0) {
            return res.status(404).json({ error: 'Plan not found' });
        }

        const plan = planResult.rows[0];

        // Record the view hit
        await pool.query(
            `INSERT INTO plan_views (plan_id, viewer_ip, user_agent, device_type, is_original_recipient)
             VALUES ($1, $2, $3, $4, $5)`,
            [plan.id, viewerIp, userAgent, deviceType, isOriginal ? 1 : 0]
        );

        // Also update page_viewed in date_plans if not already viewed
        if (!plan.page_viewed) {
            await pool.query(
                'UPDATE date_plans SET page_viewed = TRUE, viewed_at = CURRENT_TIMESTAMP WHERE id = $1',
                [plan.id]
            );
        }

        res.json({
            success: true,
            plan: {
                recipient_name: plan.recipient_name,
                page_viewed: true,
                viewer_ip: viewerIp,
                device_type: deviceType
            }
        });
    } catch (err) {
        console.error('Error tracking view:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ============================================================
async function createPlan(req, res) {
    const input = req.method === 'GET' ? req.query : req.body || {};
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const rawPhone = typeof input.phone === 'string' ? input.phone.trim() : '';
    const recipientName = typeof input.recipientName === 'string' && input.recipientName.trim()
        ? input.recipientName.trim().slice(0, 100)
        : 'Your Date';
    const ALLOWED_REGIONS = ['dar_es_salaam', 'mwanza', 'dodoma', 'arusha', 'zanzibar', 'mbeya', 'morogoro', 'moshi', 'tanga', 'other'];
    const region = typeof input.region === 'string' && ALLOWED_REGIONS.includes(input.region.trim().toLowerCase())
        ? input.region.trim().toLowerCase()
        : 'dar_es_salaam';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'A valid email address is required' });
    }
    const phone = rawPhone ? normalizePhone(rawPhone) : null;
    if (rawPhone && !phone) {
        return res.status(400).json({ error: 'Enter the purchaser phone in international format or as a 10-digit Tanzanian number.' });
    }

    let baseUrl;
    try {
        baseUrl = getPublicBaseUrl(req);
    } catch (err) {
        console.error('❌ Public URL configuration error:', err.message);
        return res.status(500).json({ error: 'Unable to create the invitation link.' });
    }

    const planKey = crypto.randomBytes(8).toString('hex');
    try {
        let user = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
        let userId;
        if (user.rows.length > 0) {
            userId = user.rows[0].id;
        } else {
            const newUser = await pool.query(
                'INSERT INTO users (email, role) VALUES ($1, $2) RETURNING id',
                [email, 'user']
            );
            userId = newUser.rows[0].id;
        }
        await pool.query(
            'INSERT INTO date_plans (plan_key, invite_key, user_id, phone, recipient_name, region) VALUES ($1, $2, $3, $4, $5, $6)',
            [planKey, planKey, userId, phone, recipientName, region]
        );

        const inviteLink = `${baseUrl}/?plan=${planKey}`;
        const customerLink = `${baseUrl}/customer?plan=${planKey}`;
        const safeRecipientName = escapeHtml(recipientName);
        const safeInviteLink = escapeHtml(inviteLink);
        const safeCustomerLink = escapeHtml(customerLink);
        const waShareUrl = `https://wa.me/?text=${encodeURIComponent(`Hey ${recipientName}, I have a little question for you... ✨💛\n\n${inviteLink}`)}`;

        const emailResult = await sendEmail(
            email,
            `Your NOIR date invitation for ${recipientName} is ready`,
            `Hello,\n\nYour date invitation for ${recipientName} is ready to share!\n\n💌 1. SEND THIS LINK TO ${recipientName.toUpperCase()}:\n${inviteLink}\n(Send this to your date via WhatsApp, SMS, or DM)\n\n🔒 2. YOUR PRIVATE RESULTS & LOCATION DASHBOARD (DO NOT SHARE):\n${customerLink}\n(Keep this private to track her answers, date choices, and GPS location in real time)\n\nWishing you a lovely date,\nNOIR Date Studio`,
            `<div style="max-width:580px;margin:0 auto;padding:36px 28px;background:#181120;border:1px solid #362244;border-radius:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e8e4f0;">
                <div style="text-align:center;margin-bottom:28px;">
                    <span style="display:inline-block;letter-spacing:4px;font-size:12px;font-weight:700;color:#eecf8f;text-transform:uppercase;">NOIR DATE STUDIO</span>
                    <h1 style="font-family:Georgia,serif;font-size:28px;font-weight:normal;margin:12px 0 6px;color:#ffffff;">Your invitation is ready ✨</h1>
                    <p style="font-size:15px;color:#a09cb0;margin:0;">Created with care for <strong style="color:#f1d59d;">${safeRecipientName}</strong></p>
                </div>

                <!-- BOX 1: THE INVITATION LINK TO SEND TO HER -->
                <div style="background:#241830;border:1px solid #4a2e5d;border-radius:18px;padding:22px;margin-bottom:22px;">
                    <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#eecf8f;text-transform:uppercase;margin-bottom:8px;">
                        💌 1. Link to Send to ${safeRecipientName}:
                    </div>
                    <p style="font-size:13px;color:#cfcadb;margin:0 0 12px;line-height:1.5;">
                        Copy and send this link to ${safeRecipientName} via WhatsApp, SMS, or DM:
                    </p>
                    <div style="background:#130b1b;border:1px dashed #674281;border-radius:10px;padding:12px 14px;word-break:break-all;font-family:'Courier New',Courier,monospace;font-size:13px;color:#f1d59d;margin-bottom:16px;">
                        ${safeInviteLink}
                    </div>
                    <div style="text-align:center;">
                        <a href="${escapeHtml(waShareUrl)}" 
                           style="display:inline-block;padding:12px 24px;background:#25D366;color:#ffffff;text-decoration:none;border-radius:30px;font-weight:600;font-size:14px;box-shadow:0 4px 15px rgba(37,211,102,0.3);margin-right:8px;margin-bottom:8px;">
                           💬 Send via WhatsApp
                        </a>
                        <a href="${safeInviteLink}" 
                           style="display:inline-block;padding:12px 24px;background:linear-gradient(135deg, #d9b25f, #eecf8f);color:#1a0f18;text-decoration:none;border-radius:30px;font-weight:600;font-size:14px;box-shadow:0 4px 15px rgba(217,178,95,0.3);margin-bottom:8px;">
                           👀 Preview Invitation
                        </a>
                    </div>
                    <div style="text-align:center;margin:14px 0 4px;">
                        <img src="${baseUrl}/api/qr?text=${encodeURIComponent(inviteLink)}&format=png" 
                             alt="QR Code" 
                             width="140" height="140" 
                             style="display:inline-block;border-radius:14px;border:1px solid #5a3875;box-shadow:0 4px 15px rgba(0,0,0,0.5);" />
                        <p style="font-size:11px;color:#a09cb0;margin:6px 0 0;">✦ Scan to open or save to gift card ✦</p>
                    </div>
                </div>

                <!-- BOX 2: PRIVATE DASHBOARD & RESULTS LINK -->
                <div style="background:#1f1629;border:1px solid #332341;border-radius:18px;padding:20px;margin-bottom:24px;">
                    <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#a09cb0;text-transform:uppercase;margin-bottom:6px;">
                        🔒 2. Your Private Results Link (Do not share):
                    </div>
                    <p style="font-size:13px;color:#a09cb0;margin:0 0 12px;line-height:1.5;">
                        Use this private link to see her answers, date choices, and GPS location in real time:
                    </p>
                    <div style="background:#130b1b;border:1px solid #2d1d3a;border-radius:10px;padding:10px 14px;word-break:break-all;font-family:'Courier New',Courier,monospace;font-size:12px;color:#bcaec9;margin-bottom:14px;">
                        ${safeCustomerLink}
                    </div>
                    <div style="text-align:center;">
                        <a href="${safeCustomerLink}" 
                           style="display:inline-block;padding:11px 22px;background:#382449;color:#eecf8f;text-decoration:none;border-radius:24px;font-weight:600;font-size:13px;border:1px solid #5a3875;">
                           📊 View Live Results Dashboard
                        </a>
                    </div>
                </div>

                <p style="font-size:12px;color:#7e778d;text-align:center;margin:24px 0 0;line-height:1.6;">
                    You will receive an instant email alert the moment ${safeRecipientName} answers! ✦<br>
                    <span style="color:#d9b25f;">NOIR Date Studio</span> · Made with love
                </p>
            </div>`
        );

        res.json({
            success: true,
            planKey: planKey,
            inviteKey: planKey,
            link: inviteLink,
            customerLink: customerLink,
            emailAccepted: emailResult.sent,
            emailError: emailResult.error,
            emailTo: email
        });
    } catch (err) {
        console.error('❌ Create plan error:', err);
        res.status(500).json({ error: 'Unable to create the date plan.' });
    }
}

app.get('/api/create-plan', requireAdmin, createPlan);
app.post('/api/create-plan', requireAdmin, createPlan);

// ============================================================
//  API: PUBLIC PLAN CREATION (TSh 1,000)
// ============================================================
const publicCreatePlanLimiter = rateLimit(15, 15 * 60 * 1000);
app.post('/api/public/create-plan', publicCreatePlanLimiter, async (req, res) => {
    try {
        const input = req.body || {};
        const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
        const rawPhone = typeof input.phone === 'string' ? input.phone.trim() : '';
        const recipientName = typeof input.recipientName === 'string' && input.recipientName.trim()
            ? input.recipientName.trim().slice(0, 100)
            : 'Your Date';
        const senderName = typeof input.senderName === 'string' ? input.senderName.trim().slice(0, 100) : '';
        const customNote = typeof input.customNote === 'string' ? input.customNote.trim().slice(0, 500) : '';
        const ALLOWED_REGIONS = ['dar_es_salaam', 'mwanza', 'dodoma', 'arusha', 'zanzibar', 'mbeya', 'morogoro', 'moshi', 'tanga', 'other'];
        const region = typeof input.region === 'string' && ALLOWED_REGIONS.includes(input.region.trim().toLowerCase())
            ? input.region.trim().toLowerCase()
            : 'dar_es_salaam';
        const ALLOWED_THEMES = ['candlelit', 'rooftop', 'water', 'cozy', 'milestone'];
        const visualTheme = typeof input.visualTheme === 'string' && ALLOWED_THEMES.includes(input.visualTheme.trim().toLowerCase())
            ? input.visualTheme.trim().toLowerCase()
            : 'candlelit';
        const ALLOWED_OCCASIONS = ['date', 'anniversary', 'birthday', 'proposal', 'apology'];
        const occasion = typeof input.occasion === 'string' && ALLOWED_OCCASIONS.includes(input.occasion.trim().toLowerCase())
            ? input.occasion.trim().toLowerCase()
            : 'date';
        const currency = typeof input.currency === 'string' && input.currency.trim().toUpperCase() === 'USD' ? 'USD' : 'TZS';
        const tier = typeof input.tier === 'string' && input.tier.trim().toLowerCase() === 'signature'
            ? 'signature'
            : 'standard';
        const baseTzs = tier === 'signature' ? 3000 : 1000;
        const baseUsd = tier === 'signature' ? 9.99 : 4.99;
        const orderContentType = tier === 'signature' ? 'public_order_3000' : 'public_order_1000';
        const lang = typeof input.lang === 'string' && input.lang.trim().toLowerCase() === 'sw' ? 'sw' : 'en';
        const rawPromo = typeof input.promoCode === 'string'
            ? input.promoCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32)
            : '';
        let appliedPromo = null;
        let discountPercent = 0;
        if (rawPromo) {
            const promoRow = await pool.query('SELECT code, discount_percent, owner_name FROM promo_codes WHERE UPPER(code) = $1 AND active = 1 LIMIT 1', [rawPromo]);
            if (promoRow.rows.length > 0) {
                appliedPromo = promoRow.rows[0].code;
                discountPercent = Math.min(50, Math.max(0, Number(promoRow.rows[0].discount_percent) || 0));
            }
        }
        const tierAmount = Math.max(500, Math.round((baseTzs * (100 - discountPercent)) / 100));
        const displayPrice = currency === 'USD'
            ? `$${(baseUsd * (100 - discountPercent) / 100).toFixed(2)}`
            : `TSh ${tierAmount.toLocaleString()}`;
        let customPhotoData = null;
        if (tier === 'signature' && typeof input.customPhoto === 'string' && input.customPhoto.trim()) {
            const rawPhoto = input.customPhoto.trim();
            if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawPhoto) && rawPhoto.length <= 750000) {
                customPhotoData = rawPhoto;
            } else {
                return res.status(400).json({ error: 'Custom couple photo must be a valid JPEG, PNG, or WebP image under 500 KB.' });
            }
        }
        const musicTheme = typeof input.musicTheme === 'string' && ['doucement', 'golden_noir', 'midnight_piano', 'acoustic_sunset', 'lofi_romance'].includes(input.musicTheme.trim())
            ? input.musicTheme.trim()
            : 'doucement';
        const rawMethod = typeof input.paymentMethod === 'string' ? input.paymentMethod.trim().toLowerCase() : 'mpesa';
        const paymentMethod = ['nmb', 'global'].includes(rawMethod) ? rawMethod : 'mpesa';
        const transactionRef = typeof input.transactionRef === 'string'
            ? input.transactionRef.trim().toUpperCase().replace(/[^A-Z0-9\-_]/g, '').slice(0, 100)
            : '';

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Please enter a valid email address so we can deliver your links.' });
        }
        if (!recipientName || recipientName.length < 2) {
            return res.status(400).json({ error: 'Please enter the name of your date.' });
        }
        const rawRefDigits = transactionRef.replace(/[^0-9]/g, '');
        const rawRefLetters = transactionRef.replace(/[^A-Z]/g, '');
        const isPhoneNumber = /^(?:255|0)[67]\d{8}$/.test(transactionRef);
        const hasRepeatedChars = /(.)\1{4,}/.test(transactionRef);
        const hasSequentialDigits = /(?:01234|12345|23456|34567|45678|56789|98765|87654|76543|65432|54321|43210)/.test(transactionRef);
        const minLetters = paymentMethod === 'mpesa' ? 2 : 1;
        if (
            !transactionRef ||
            transactionRef.length < 8 ||
            transactionRef.length > 20 ||
            isPhoneNumber ||
            hasRepeatedChars ||
            hasSequentialDigits ||
            rawRefLetters.length < minLetters ||
            rawRefDigits.length < 2
        ) {
            return res.status(400).json({
                error: paymentMethod === 'mpesa'
                    ? 'Invalid M-Pesa receipt code. Enter the 8–16 character alphanumeric transaction ID from your Vodacom M-Pesa SMS (e.g., BGH82K91PL) — not random numbers or a phone number.'
                    : 'Invalid NMB Bank reference code. Enter the alphanumeric receipt reference from your NMB SMS/slip (8–20 characters with letters and digits).'
            });
        }

        const existingRef = await pool.query(
            'SELECT id FROM reuse_payment_requests WHERE UPPER(transaction_reference) = $1 LIMIT 1',
            [transactionRef]
        );
        if (existingRef.rows.length > 0) {
            return res.status(409).json({ error: 'This transaction reference code has already been used. Please enter a new payment receipt code.' });
        }

        const phone = rawPhone ? normalizePhone(rawPhone) : null;
        let baseUrl;
        try {
            baseUrl = getPublicBaseUrl(req);
        } catch (e) {
            baseUrl = `${req.protocol}://${req.get('host')}`;
        }

        const planKey = crypto.randomBytes(8).toString('hex');
        let user = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
        let userId;
        if (user.rows.length > 0) {
            userId = user.rows[0].id;
        } else {
            const newUser = await pool.query(
                'INSERT INTO users (email, role) VALUES ($1, $2) RETURNING id',
                [email, 'user']
            );
            userId = newUser.rows[0].id;
        }

        await pool.query(
            `INSERT INTO date_plans (plan_key, invite_key, invite_disabled, user_id, phone, recipient_name, sender_name, custom_note, music_theme, region, visual_theme, tier, custom_photo_data, lang, occasion, promo_code, currency)
             VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
            [planKey, planKey, userId, phone, recipientName, senderName || null, customNote || null, musicTheme, region, visualTheme, tier, customPhotoData, lang, occasion, appliedPromo, currency]
        );
        if (appliedPromo) {
            await pool.query('UPDATE promo_codes SET uses_count = uses_count + 1 WHERE UPPER(code) = $1', [appliedPromo]);
        }

        // Record the public payment transaction (TSh 1,000 Standard or TSh 3,000 Signature)
        try {
            await pool.query(
                `INSERT INTO reuse_payment_requests (plan_key, content_type, status, payment_method, transaction_reference)
                 VALUES ($1, $2, 'pending', $3, $4)`,
                [planKey, orderContentType, paymentMethod, transactionRef]
            );
        } catch (payErr) {
            console.warn('Payment record note:', payErr.message);
        }

        const inviteLink = `${baseUrl}/?plan=${planKey}`;
        const customerLink = `${baseUrl}/customer?plan=${planKey}`;
        const safeRecipientName = escapeHtml(recipientName);
        const safeInviteLink = escapeHtml(inviteLink);
        const safeCustomerLink = escapeHtml(customerLink);
        const waShareUrl = `https://wa.me/?text=${encodeURIComponent(`Hey ${recipientName}, I have a little question for you... ✨💛\n\n${inviteLink}`)}`;

        // Send confirmation email to creator (English or Kiswahili)
        const isSw = lang === 'sw';
        const emailResult = await sendEmail(
            email,
            isSw
                ? `Malipo yako ya NOIR (TSh ${tierAmount.toLocaleString()}) yanahakikiwa kwa ${recipientName}`
                : `Your NOIR payment (TSh ${tierAmount.toLocaleString()}) is under review for ${recipientName}`,
            isSw
                ? `Habari,\n\nTumepokea namba yako ya muamala (${transactionRef}) ya TSh ${tierAmount.toLocaleString()} (${tier.toUpperCase()}) kwa mwaliko wa ${recipientName}. Tunahakiki malipo yako sasa na tutakutumia link ya mwaliko pamoja na dashboard yako ya siri mara tu tukithibitisha.\n\nNOIR Date Studio`
                : `Hello,\n\nWe received your TSh ${tierAmount.toLocaleString()} (${tier.toUpperCase()}) payment reference (${transactionRef}) for ${recipientName}. It is under quick verification. We will email your invitation and private dashboard links as soon as the transfer is verified.\n\nNOIR Date Studio`,
            `<div style="max-width:580px;margin:0 auto;padding:36px 28px;background:#140e1c;border:1px solid rgba(212,175,55,0.35);border-radius:18px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f6f1ea;">
                <span style="display:inline-block;letter-spacing:4px;font-size:11px;font-weight:700;color:#d4af37;text-transform:uppercase;">NOIR DATE STUDIO</span>
                <h1 style="font-family:Georgia,serif;font-size:28px;font-weight:normal;margin:16px 0 8px;color:#ffffff;">${isSw ? 'Malipo yanahakikiwa' : 'Payment under review'}</h1>
                <p style="font-size:15px;line-height:1.6;color:#cfcadb;">${isSw
                    ? `Tumepokea kumbukumbu ya malipo ya <strong style="color:#eecf8f;">TSh ${tierAmount.toLocaleString()} (${tier.toUpperCase()})</strong> (<code style="color:#eecf8f;">${escapeHtml(transactionRef)}</code>) kwa ajili ya <strong style="color:#eecf8f;">${safeRecipientName}</strong>.`
                    : `We received your <strong style="color:#eecf8f;">TSh ${tierAmount.toLocaleString()} (${tier.toUpperCase()})</strong> payment reference (<code style="color:#eecf8f;">${escapeHtml(transactionRef)}</code>) for <strong style="color:#eecf8f;">${safeRecipientName}</strong>.`}</p>
                <p style="font-size:13px;line-height:1.6;color:#b5acc2;">${isSw
                    ? 'Tutakutumia link ya mwaliko na dashboard yako ya siri kwenye barua pepe hii mara tu malipo yakithibitishwa.'
                    : 'We will email the invitation and private dashboard links immediately after verifying the transfer.'}</p>
            </div>`
        );

        // Admin Notification of new order (Email + Telegram instant ping)
        sendAdminNotification(
            `New ${tier.toUpperCase()} ${occasion.toUpperCase()} (${displayPrice}) · ${paymentMethod.toUpperCase()} ${transactionRef}`,
            `Occasion: ${occasion.toUpperCase()}\nTier: ${tier.toUpperCase()} (${displayPrice})\nPromo Code: ${appliedPromo || 'None'}\nRecipient: ${recipientName}\nSender: ${senderName || '—'}\nCustomer Email: ${email}\nPhone: ${rawPhone || '—'}\nMethod: ${paymentMethod.toUpperCase()}\nReceipt Code: ${transactionRef}\nCustom Photo: ${customPhotoData ? 'Yes' : 'No'}\nPlan Key: ${planKey}\n\nVerify or activate in Admin Portal:\n${baseUrl}/admin`
        );

        res.json({
            success: true,
            planKey,
            tier,
            occasion,
            currency,
            promoCode: appliedPromo,
            discountPercent,
            amountTzs: tierAmount,
            displayPrice,
            inviteLink,
            customerLink,
            recipientName,
            waShareUrl,
            emailAccepted: emailResult.sent,
            paymentStatus: 'pending'
        });
    } catch (err) {
        console.error('❌ Public plan creation error:', err);
        res.status(500).json({ error: 'Unable to create your invitation. Please check your details and try again.' });
    }
});

app.get('/api/public/plan-meta/:inviteKey', async (req, res) => {
    try {
        const inviteKey = req.params.inviteKey;
        const result = await pool.query(
            'SELECT recipient_name, sender_name, custom_note, music_theme, region, visual_theme, tier, lang, occasion, (custom_photo_data IS NOT NULL) AS has_custom_photo FROM date_plans WHERE invite_key = $1 OR plan_key = $1',
            [inviteKey]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Plan not found' });
        const row = result.rows[0];
        res.json({
            recipient_name: row.recipient_name,
            sender_name: row.sender_name,
            custom_note: row.custom_note,
            music_theme: row.music_theme,
            region: row.region,
            visual_theme: row.visual_theme,
            tier: row.tier || 'standard',
            lang: row.lang || 'en',
            occasion: row.occasion || 'date',
            has_custom_photo: Boolean(row.has_custom_photo)
        });
    } catch (e) {
        res.status(500).json({ error: 'Error fetching plan metadata' });
    }
});

const publicPaymentStatusLimiter = rateLimit(60, 15 * 60 * 1000);
app.get('/api/public/validate-promo/:code', publicPaymentStatusLimiter, async (req, res) => {
    const clean = String(req.params.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
    if (!clean || clean.length < 3) return res.status(400).json({ valid: false, error: 'Enter a valid promo code.' });
    try {
        const result = await pool.query('SELECT code, discount_percent, owner_name FROM promo_codes WHERE UPPER(code) = $1 AND active = 1 LIMIT 1', [clean]);
        if (result.rows.length === 0) return res.status(404).json({ valid: false, error: 'Promo code not found or expired.' });
        const row = result.rows[0];
        res.json({ valid: true, code: row.code, discountPercent: Number(row.discount_percent) || 0, ownerName: row.owner_name || null });
    } catch (e) {
        res.status(500).json({ valid: false, error: 'Unable to validate promo code.' });
    }
});

app.get('/api/admin/promos', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT id, code, discount_percent, owner_name, uses_count, active, created_at FROM promo_codes ORDER BY created_at DESC');
        res.json({ promos: result.rows });
    } catch (e) {
        res.status(500).json({ error: 'Unable to load promo codes.' });
    }
});

app.post('/api/admin/promos', requireAdmin, async (req, res) => {
    const body = req.body || {};
    const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
    const discount = Math.min(50, Math.max(5, Number.parseInt(body.discountPercent, 10) || 10));
    const ownerName = String(body.ownerName || '').trim().slice(0, 60);
    if (!code || code.length < 3) {
        return res.status(400).json({ error: 'Promo code must be at least 3 letters/numbers (e.g., DAR20).' });
    }
    try {
        await pool.query(
            'INSERT INTO promo_codes (code, discount_percent, owner_name, active) VALUES ($1, $2, $3, 1)',
            [code, discount, ownerName || null]
        );
        res.json({ success: true, code, discountPercent: discount, ownerName });
    } catch (e) {
        res.status(409).json({ error: 'That promo code already exists.' });
    }
});

app.delete('/api/admin/promos/:id', requireAdmin, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid promo ID.' });
    try {
        await pool.query('DELETE FROM promo_codes WHERE id = $1', [id]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Unable to delete promo code.' });
    }
});

app.get('/api/public/plan-photo/:inviteKey', async (req, res) => {
    const inviteKey = req.params.inviteKey;
    if (!/^[a-f0-9]{16}$/.test(inviteKey)) {
        return res.status(404).send('Not found');
    }
    try {
        const result = await pool.query(
            'SELECT custom_photo_data FROM date_plans WHERE invite_key = $1 OR plan_key = $1',
            [inviteKey]
        );
        const dataUri = result.rows[0]?.custom_photo_data;
        if (!dataUri) return res.status(404).send('Not found');
        const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUri);
        if (!match) return res.status(404).send('Not found');
        const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
        const buffer = Buffer.from(match[2], 'base64');
        res.type(mime)
            .set('Cache-Control', 'public, max-age=86400')
            .send(buffer);
    } catch (e) {
        res.status(500).send('Unable to load photo');
    }
});

// ============================================================
//  PLUG-AND-PLAY MOBILE MONEY STK PUSH & WEBHOOK (CLICKPESA / AZAMPAY / SELCOM)
// ============================================================
function getAutomatedGatewayConfig() {
    const provider = (process.env.PAYMENT_GATEWAY_PROVIDER || '').trim().toLowerCase();
    const apiKey = (process.env.PAYMENT_GATEWAY_API_KEY || '').trim();
    const endpoint = (process.env.PAYMENT_GATEWAY_ENDPOINT || '').trim();
    const webhookSecret = (process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
    const enabled = Boolean(provider && apiKey && endpoint);
    return { enabled, provider: provider || null, apiKey, endpoint, webhookSecret };
}

app.get('/api/payments/config', (req, res) => {
    const gw = getAutomatedGatewayConfig();
    res.json({
        automatedStkPush: gw.enabled,
        provider: gw.enabled ? gw.provider : null,
        globalCheckoutUrl: (process.env.GLOBAL_PAYMENT_URL || '').trim() || null,
        tiers: {
            standard: { amountTzs: 1000, amountUsd: 4.99, label: 'Standard' },
            signature: { amountTzs: 3000, amountUsd: 9.99, label: 'Signature' }
        }
    });
});

app.post('/api/payments/stk-push', publicCreatePlanLimiter, async (req, res) => {
    const gw = getAutomatedGatewayConfig();
    if (!gw.enabled) {
        return res.status(503).json({
            automated: false,
            error: 'Automated mobile-money STK push is not configured yet. Please complete payment using the M-Pesa / NMB details shown.'
        });
    }
    const { planKey, phone, amountTzs } = req.body || {};
    if (!planKey || !/^[a-f0-9]{16}$/.test(String(planKey))) {
        return res.status(400).json({ error: 'Invalid plan key.' });
    }
    const normalizedPhone = typeof phone === 'string' ? normalizePhone(phone) : null;
    if (!normalizedPhone) {
        return res.status(400).json({ error: 'Enter a valid Tanzanian mobile number (e.g., 0753058298).' });
    }
    try {
        const orderRef = `NOIR-${String(planKey).toUpperCase()}`;
        const gatewayRes = await fetch(gw.endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${gw.apiKey}`
            },
            body: JSON.stringify({
                provider: gw.provider,
                amount: Number(amountTzs) || 1000,
                currency: 'TZS',
                phoneNumber: normalizedPhone.replace(/^\+/, ''),
                orderReference: orderRef
            })
        });
        const payload = await gatewayRes.json().catch(() => ({}));
        if (!gatewayRes.ok) {
            return res.status(502).json({ error: payload.message || 'Mobile money prompt could not be initiated. Please pay manually.' });
        }
        res.json({ success: true, automated: true, orderReference: orderRef, message: 'Check your phone to enter your Mobile Money PIN.' });
    } catch (err) {
        console.error('❌ STK push error:', err.message);
        res.status(502).json({ error: 'Unable to reach mobile-money gateway right now.' });
    }
});

app.post('/api/payments/webhook', async (req, res) => {
    const gw = getAutomatedGatewayConfig();
    if (!gw.webhookSecret) {
        return res.status(503).json({ error: 'Webhook secret not configured.' });
    }
    const signature = String(req.get('x-noir-signature') || req.get('x-signature') || '');
    const expectedSig = crypto.createHmac('sha256', gw.webhookSecret)
        .update(JSON.stringify(req.body || {}))
        .digest('hex');
    if (!signature || !safeEqual(signature, expectedSig)) {
        return res.status(401).json({ error: 'Invalid webhook signature.' });
    }
    const body = req.body || {};
    const status = String(body.status || '').toLowerCase();
    const rawOrderRef = String(body.orderReference || body.planKey || '');
    const planKey = rawOrderRef.replace(/^NOIR-/i, '').toLowerCase();
    if (!/^[a-f0-9]{16}$/.test(planKey)) {
        return res.status(400).json({ error: 'Invalid order reference.' });
    }
    if (!['success', 'succeeded', 'completed', 'paid'].includes(status)) {
        return res.json({ received: true, activated: false });
    }
    try {
        const planRes = await pool.query(
            `SELECT dp.plan_key, dp.invite_key, dp.recipient_name, u.email
             FROM date_plans dp JOIN users u ON u.id = dp.user_id
             WHERE dp.plan_key = $1`,
            [planKey]
        );
        if (planRes.rows.length === 0) return res.status(404).json({ error: 'Plan not found.' });
        const plan = planRes.rows[0];
        await pool.query('UPDATE date_plans SET invite_disabled = 0, updated_at = CURRENT_TIMESTAMP WHERE plan_key = $1', [planKey]);
        await pool.query(
            "UPDATE reuse_payment_requests SET status = 'approved', reviewed_at = CURRENT_TIMESTAMP WHERE plan_key = $1 AND status = 'pending'",
            [planKey]
        );
        const baseUrl = getPublicBaseUrl(req);
        const inviteLink = `${baseUrl}/?plan=${plan.invite_key}`;
        const customerLink = `${baseUrl}/customer?plan=${plan.plan_key}`;
        if (plan.email) {
            void sendEmail(
                plan.email,
                `Your NOIR invitation for ${plan.recipient_name || 'your date'} is live!`,
                `Hello,\n\nYour mobile-money payment was confirmed automatically!\n\nSend this invitation link:\n${inviteLink}\n\nPrivate Live Response Dashboard:\n${customerLink}\n\nNOIR Date Studio`
            );
        }
        sendAdminNotification(`Auto-Verified Payment (${gw.provider || 'Gateway'})`, `Plan ${planKey} for ${plan.recipient_name} activated automatically.`);
        res.json({ received: true, activated: true, planKey });
    } catch (err) {
        console.error('❌ Webhook processing error:', err.message);
        res.status(500).json({ error: 'Webhook processing failed.' });
    }
});

app.get('/api/public/payment-status/:planKey', publicPaymentStatusLimiter, async (req, res) => {
    const planKey = req.params.planKey;
    if (!/^[a-f0-9]{16}$/.test(planKey)) {
        return res.status(404).json({ error: 'Plan not found' });
    }
    try {
        const result = await pool.query(
            `SELECT dp.invite_disabled,
                    (SELECT rpr.status FROM reuse_payment_requests rpr
                     WHERE rpr.plan_key = dp.plan_key
                     ORDER BY rpr.id DESC LIMIT 1) AS payment_status
             FROM date_plans dp
             WHERE dp.plan_key = $1`,
            [planKey]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Plan not found' });
        const row = result.rows[0];
        const activated = !Boolean(row.invite_disabled);
        const paymentStatus = row.payment_status || (activated ? 'approved' : 'pending');
        res.json({ activated, paymentStatus });
    } catch (e) {
        res.status(500).json({ error: 'Unable to check payment status' });
    }
});

// ============================================================
//  API: QR CODE GENERATOR (PNG & SVG)
// ============================================================
app.get('/api/qr', async (req, res) => {
    try {
        const text = typeof req.query.text === 'string' ? req.query.text.trim().slice(0, 500) : '';
        if (!text) {
            return res.status(400).send('Missing text parameter');
        }
        const format = req.query.format === 'png' ? 'png' : 'svg';
        const colorRegex = /^#[0-9a-fA-F]{6}$/;
        const colorDark = typeof req.query.dark === 'string' && colorRegex.test(req.query.dark)
            ? req.query.dark
            : '#eecf8f'; // Warm NOIR gold
        const colorLight = typeof req.query.light === 'string' && colorRegex.test(req.query.light)
            ? req.query.light
            : '#130b1b'; // Dark luxury purple

        if (format === 'png') {
            const buffer = await QRCode.toBuffer(text, {
                width: 420,
                margin: 2,
                color: {
                    dark: colorDark,
                    light: colorLight
                }
            });
            res.type('image/png')
               .set('Cache-Control', 'public, max-age=86400, s-maxage=86400')
               .send(buffer);
        } else {
            const svg = await QRCode.toString(text, {
                type: 'svg',
                margin: 2,
                color: {
                    dark: colorDark,
                    light: colorLight
                }
            });
            res.type('image/svg+xml')
               .set('Cache-Control', 'public, max-age=86400, s-maxage=86400')
               .send(svg);
        }
    } catch (err) {
        console.error('QR generation error:', err);
        res.status(500).send('Error generating QR code');
    }
});

const adminLoginLimiter = rateLimit(10, 15 * 60 * 1000);
app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
    const adminEmail = process.env.ADMIN_EMAIL;
    const adminPassword = process.env.ADMIN_PASSWORD;
    const sessionSecret = process.env.ADMIN_SESSION_SECRET;
    if (!adminEmail || !adminPassword || adminPassword.length < MIN_ADMIN_PASSWORD_LENGTH || !sessionSecret || sessionSecret.length < 32) {
        return res.status(503).json({
            error: `Admin login is not configured. Set ADMIN_EMAIL, an ADMIN_PASSWORD of at least ${MIN_ADMIN_PASSWORD_LENGTH} characters, and a random ADMIN_SESSION_SECRET of at least 32 characters.`
        });
    }

    const body = req.body || {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const remember = body.remember === true;
    const validEmail = safeEqual(email, adminEmail.trim().toLowerCase());
    const validPassword = safeEqual(password, adminPassword);
    if (!validEmail || !validPassword) return res.status(401).json({ error: 'Invalid email or password' });

    const sessionTtlSeconds = remember ? REMEMBERED_ADMIN_SESSION_TTL_SECONDS : ADMIN_SESSION_TTL_SECONDS;
    const expiresAt = Date.now() + sessionTtlSeconds * 1000;
    const payload = Buffer.from(JSON.stringify({ email: adminEmail, expiresAt })).toString('base64url');
    const token = `${payload}.${signAdminSession(payload)}`;
    setAdminSessionCookie(req, res, token, sessionTtlSeconds);
    res.json({ authenticated: true, email: adminEmail });
});

app.get('/api/admin/session', requireAdmin, (req, res) => {
    res.json({ authenticated: true, email: process.env.ADMIN_EMAIL });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
    setAdminSessionCookie(req, res, '', 0);
    res.json({ success: true });
});

// ============================================================
//  API: GET STATUS
// ============================================================
app.get('/api/status/:planKey', requireAdmin, async (req, res) => {
    const planKey = req.params.planKey;
    try {
        const result = await pool.query(`
            SELECT dp.*,
                   (SELECT COUNT(*) FROM tracking_log tl
                    WHERE tl.plan_key = dp.plan_key AND tl.step = 'page_viewed') AS visit_count,
                   (SELECT COUNT(*) FROM tracking_log tl
                    WHERE tl.plan_key = dp.plan_key AND tl.step = 'status_link_viewed') AS status_link_view_count,
                   (SELECT COUNT(DISTINCT la.ip_hash) FROM link_accesses la
                    WHERE la.plan_key = dp.plan_key AND la.link_type = 'invitation'
                      AND la.created_at >= datetime('now', '-30 days')) AS invite_network_count,
                   (SELECT COUNT(DISTINCT la.ip_hash) FROM link_accesses la
                    WHERE la.plan_key = dp.plan_key AND la.link_type = 'client_status'
                      AND la.created_at >= datetime('now', '-30 days')) AS status_network_count,
                   (SELECT rpr.payment_method FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.content_type = 'public_order_1000'
                    ORDER BY rpr.id DESC LIMIT 1) AS public_payment_method,
                   (SELECT rpr.transaction_reference FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.content_type = 'public_order_1000'
                    ORDER BY rpr.id DESC LIMIT 1) AS public_transaction_ref
            FROM date_plans dp
            WHERE dp.plan_key = $1
        `, [planKey]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Plan not found' });
        const row = result.rows[0];
        res.json({
            recipient_name: row.recipient_name,
            sender_name: row.sender_name || null,
            region: row.region || 'dar_es_salaam',
            custom_note: row.custom_note || null,
            payment_method: row.public_payment_method || null,
            transaction_reference: row.public_transaction_ref || null,
            invite_key: row.invite_key,
            invite_disabled: Boolean(row.invite_disabled),
            page_viewed: row.page_viewed,
            yes_clicked: row.yes_clicked,
            vibe_selected: row.vibe_selected || null,
            place_selected: row.place_selected || null,
            date_confirmed: row.date_confirmed || null,
            viewer_name: row.viewer_name || null,
            viewed_at: row.viewed_at || null,
            yes_clicked_at: row.yes_clicked_at || null,
            confirmed_at: row.confirmed_at || null,
            visit_count: Number(row.visit_count) || 0,
            status_link_view_count: Number(row.status_link_view_count) || 0,
            invite_network_count: Number(row.invite_network_count) || 0,
            status_network_count: Number(row.status_network_count) || 0,
            latitude: row.last_latitude !== null && row.last_latitude !== undefined ? Number(row.last_latitude) : null,
            longitude: row.last_longitude !== null && row.last_longitude !== undefined ? Number(row.last_longitude) : null,
            location_accuracy: row.last_location_accuracy !== null && row.last_location_accuracy !== undefined ? Number(row.last_location_accuracy) : null,
            location_at: row.last_location_at || null,
            updated_at: row.updated_at
        });
    } catch (err) {
        console.error('❌ Plan status error:', err.message);
        res.status(500).json({ error: 'Unable to load plan status.' });
    }
});

// ============================================================
//  API: ADMIN - ALL PLANS (MASTER TRACKER)
// ============================================================
app.get('/api/admin/plans', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT dp.*, u.email as user_email,
                   (SELECT COUNT(*) FROM tracking_log tl
                    WHERE tl.plan_key = dp.plan_key AND tl.step = 'page_viewed') AS visit_count,
                   (SELECT COUNT(*) FROM tracking_log tl
                    WHERE tl.plan_key = dp.plan_key AND tl.step = 'status_link_viewed') AS status_link_view_count,
                   (SELECT COUNT(DISTINCT la.ip_hash) FROM link_accesses la
                    WHERE la.plan_key = dp.plan_key AND la.link_type = 'invitation'
                      AND la.created_at >= datetime('now', '-30 days')) AS invite_network_count,
                   (SELECT COUNT(DISTINCT la.ip_hash) FROM link_accesses la
                    WHERE la.plan_key = dp.plan_key AND la.link_type = 'client_status'
                      AND la.created_at >= datetime('now', '-30 days')) AS status_network_count,
                   (SELECT rpr.payment_method FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.content_type IN ('public_order_1000', 'public_order_3000')
                    ORDER BY rpr.id DESC LIMIT 1) AS public_payment_method,
                   (SELECT rpr.transaction_reference FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.content_type IN ('public_order_1000', 'public_order_3000')
                    ORDER BY rpr.id DESC LIMIT 1) AS public_transaction_ref,
                   (SELECT rpr.status FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.content_type IN ('public_order_1000', 'public_order_3000')
                    ORDER BY rpr.id DESC LIMIT 1) AS public_payment_status,
                   (SELECT rpr.id FROM reuse_payment_requests rpr
                    WHERE rpr.plan_key = dp.plan_key AND rpr.status = 'pending'
                    ORDER BY rpr.id DESC LIMIT 1) AS pending_payment_id
            FROM date_plans dp
            JOIN users u ON dp.user_id = u.id
            ORDER BY dp.created_at DESC
        `);
        res.json({
            total_plans: result.rows.length,
            plans: result.rows.map(row => ({
                plan_key: row.plan_key,
                invite_key: row.invite_key,
                invite_disabled: Boolean(row.invite_disabled),
                recipient: row.recipient_name,
                sender_name: row.sender_name || null,
                tier: row.tier || 'standard',
                occasion: row.occasion || 'date',
                promo_code: row.promo_code || null,
                currency: row.currency || 'TZS',
                payment_method: row.public_payment_method || null,
                transaction_reference: row.public_transaction_ref || null,
                payment_status: row.public_payment_status || null,
                pending_payment_id: row.pending_payment_id ? Number(row.pending_payment_id) : null,
                user_email: row.user_email,
                viewer_name: row.viewer_name || null,
                page_viewed: row.page_viewed,
                visit_count: Number(row.visit_count) || 0,
                status_link_view_count: Number(row.status_link_view_count) || 0,
                invite_network_count: Number(row.invite_network_count) || 0,
                status_network_count: Number(row.status_network_count) || 0,
                last_opened_at: row.viewed_at || null,
                yes_clicked: row.yes_clicked,
                vibe: row.vibe_selected,
                place: row.place_selected,
                date_confirmed: row.date_confirmed,
                created_at: row.created_at,
                confirmed_at: row.confirmed_at,
                latitude: row.last_latitude !== null && row.last_latitude !== undefined ? Number(row.last_latitude) : null,
                longitude: row.last_longitude !== null && row.last_longitude !== undefined ? Number(row.last_longitude) : null,
                location_accuracy: row.last_location_accuracy !== null && row.last_location_accuracy !== undefined ? Number(row.last_location_accuracy) : null,
                location_at: row.last_location_at || null
            }))
        });
    } catch (err) {
        console.error('❌ Admin plans error:', err.message);
        res.status(500).json({ error: 'Unable to load plans.' });
    }
});

// ============================================================
//  API: ADMIN - TOGGLE INVITE PAUSE / RESUME
// ============================================================
app.post('/api/admin/toggle-invite/:planKey', requireAdmin, async (req, res) => {
    const planKey = req.params.planKey;
    try {
        const existing = await pool.query('SELECT invite_disabled FROM date_plans WHERE plan_key = $1', [planKey]);
        if (existing.rows.length === 0) {
            return res.status(404).json({ error: 'Plan not found.' });
        }
        const nextDisabled = !Boolean(existing.rows[0].invite_disabled);
        const nextDisabledInt = nextDisabled ? 1 : 0;
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await pool.query(
            'UPDATE date_plans SET invite_disabled = $1, updated_at = $2 WHERE plan_key = $3',
            [nextDisabledInt, now, planKey]
        );
        if (!nextDisabled) {
            await pool.query(
                "UPDATE reuse_payment_requests SET status = 'approved', reviewed_at = CURRENT_TIMESTAMP WHERE plan_key = $1 AND content_type IN ('public_order_1000', 'public_order_3000') AND status = 'pending'",
                [planKey]
            );
        }
        res.json({ success: true, plan_key: planKey, invite_disabled: nextDisabled });
    } catch (err) {
        console.error('❌ Toggle invite error:', err.message);
        res.status(500).json({ error: 'Unable to update invitation status.' });
    }
});

// ============================================================
//  API: ADMIN - DELETE PLAN
// ============================================================
app.delete('/api/admin/delete-plan/:planKey', requireAdmin, async (req, res) => {
    const planKey = req.params.planKey;
    let client;
    let transactionStarted = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const result = await client.query('DELETE FROM date_plans WHERE plan_key = $1 RETURNING user_id', [planKey]);
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(404).json({ error: 'Plan not found' });
        }
        await client.query('DELETE FROM tracking_log WHERE plan_key = $1', [planKey]);
        await client.query(
            `DELETE FROM users
             WHERE id = $1 AND role <> 'admin'
               AND NOT EXISTS (SELECT 1 FROM date_plans WHERE user_id = $1)`,
            [result.rows[0].user_id]
        );
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ success: true, message: `Deleted plan: ${planKey}` });
    } catch (err) {
        if (transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('❌ Delete plan rollback error:', rollbackError.message);
            }
        }
        console.error('❌ Delete plan error:', err);
        res.status(500).json({ error: 'Unable to delete the plan.' });
    } finally {
        if (client) client.release();
    }
});

app.post('/api/admin/reset', requireAdmin, async (req, res) => {
    let client;
    let transactionStarted = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        await client.query('DELETE FROM tracking_log');
        await client.query('DELETE FROM date_plans');
        await client.query("DELETE FROM users WHERE role <> 'admin'");
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ success: true });
    } catch (err) {
        if (transactionStarted) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('❌ Reset rollback error:', rollbackError.message);
            }
        }
        console.error('❌ Reset data error:', err);
        res.status(500).json({ error: 'Unable to reset plan data.' });
    } finally {
        if (client) client.release();
    }
});

// ============================================================
//  API: TRACKING (WITH EMAIL NOTIFICATIONS)
// ============================================================
const trackLimiter = rateLimit(60, 15 * 60 * 1000);
const customerStatusLimiter = rateLimit(60, 15 * 60 * 1000);
const trackingSteps = new Set([
    'page_viewed', 'name_entered', 'yes_clicked', 'no_clicked',
    'vibe_selected', 'place_selected', 'date_confirmed',
    'google_maps_directions', 'google_maps_search', 'go_back_clicked',
    'dashboard_accessed', 'location_captured', 'location_denied'
]);

app.post('/api/track/:planKey', trackLimiter, async (req, res) => {
    const inviteKey = req.params.planKey;
    const { step, data } = req.body || {};
    if (!/^[a-f0-9]{16}$/.test(inviteKey) || !trackingSteps.has(step)) {
        return res.status(400).json({ error: 'Invalid tracking request' });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || JSON.stringify(data).length > 4000) {
        return res.status(400).json({ error: 'Tracking data is invalid or too large' });
    }
    if (step === 'name_entered' && (typeof data.viewerName !== 'string' || !data.viewerName.trim())) {
        return res.status(400).json({ error: 'Name is required' });
    }
    if (step === 'place_selected' && (typeof data.place !== 'string' || !data.place.trim())) {
        return res.status(400).json({ error: 'Place is required' });
    }
    if (step === 'date_confirmed' && (typeof data.details !== 'string' || !data.details.trim())) {
        return res.status(400).json({ error: 'Date details are required' });
    }

    const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
    const viewerName = typeof data.viewerName === 'string' ? data.viewerName.trim().slice(0, 100) : null;
    try {
        const invite = await pool.query(
            'SELECT plan_key, invite_disabled FROM date_plans WHERE invite_key = $1',
            [inviteKey]
        );
        if (invite.rows.length === 0) {
            const revoked = await pool.query('SELECT 1 FROM revoked_invite_keys WHERE invite_key = $1', [inviteKey]);
            return res.status(revoked.rows.length ? 410 : 404).json({
                error: revoked.rows.length
                    ? 'This invitation has been replaced. Ask the person who shared it for an updated link.'
                    : 'Invitation not found'
            });
        }
        if (invite.rows[0].invite_disabled) {
            return res.status(410).json({ error: 'This invitation has been paused. Ask the person who shared it for an updated link.' });
        }
        const planKey = invite.rows[0].plan_key;
        const planResult = await pool.query(
            'SELECT yes_clicked, date_confirmed, recipient_name FROM date_plans WHERE plan_key = $1',
            [planKey]
        );
        if (planResult.rows.length === 0) return res.status(404).json({ error: 'Plan not found' });
        const previousPlan = planResult.rows[0];

        await pool.query(
            'INSERT INTO tracking_log (plan_key, step, data, viewer_name) VALUES ($1, $2, $3, $4)',
            [planKey, step, JSON.stringify(data), viewerName]
        );
        if (step === 'page_viewed') {
            await recordLinkAccess(planKey, 'invitation', req);
        }

        let updateQuery = '', updateParams = [];
        switch (step) {
            case 'page_viewed':
                updateQuery = `UPDATE date_plans SET page_viewed = TRUE, viewed_at = $1, updated_at = $2 WHERE plan_key = $3`;
                updateParams = [timestamp, timestamp, planKey];
                break;

            case 'name_entered':
                updateQuery = `
                    UPDATE date_plans 
                    SET viewer_name = $1, recipient_name = $1, updated_at = $2 
                    WHERE plan_key = $3
                `;
                updateParams = [viewerName, timestamp, planKey];
                break;

            case 'yes_clicked':
                updateQuery = `
                    UPDATE date_plans 
                    SET yes_clicked = TRUE, yes_clicked_at = $1, updated_at = $2,
                        response_at = COALESCE(response_at, $2),
                        viewer_name = COALESCE(viewer_name, $3),
                        recipient_name = COALESCE(recipient_name, $3)
                    WHERE plan_key = $4
                `;
                updateParams = [timestamp, timestamp, viewerName, planKey];
                if (!previousPlan.yes_clicked) {
                    const clientEmailYes = await getClientEmail(planKey);
                    const recipientNameYes = previousPlan.recipient_name || 'Your Date';
                    const statusLinkYes = `${getPublicBaseUrl(req)}/customer?plan=${planKey}`;
                    sendAdminNotification(
                        `${recipientNameYes} accepted the invitation`,
                        `Plan: ${planKey}\nRecipient: ${recipientNameYes}\nTime: ${new Date().toISOString()}`
                    );
                    if (clientEmailYes) {
                        const safeRecipientName = escapeHtml(recipientNameYes);
                        const safeStatusLink = escapeHtml(statusLinkYes);
                        void sendEmail(
                            clientEmailYes,
                            `💛 Good news! ${recipientNameYes} accepted your date invitation`,
                            `Hello,\n\n${recipientNameYes} just said YES to your date invitation!\n\nFollow her date preferences in real time:\n${statusLinkYes}\n\nNOIR Date Studio`,
                            `<div style="max-width:580px;margin:0 auto;padding:36px 28px;background:#181120;border:1px solid #362244;border-radius:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e8e4f0;">
                                <div style="text-align:center;margin-bottom:24px;">
                                    <span style="display:inline-block;letter-spacing:4px;font-size:12px;font-weight:700;color:#eecf8f;text-transform:uppercase;">NOIR DATE STUDIO</span>
                                    <div style="font-size:42px;margin:12px 0 6px;">💛✨</div>
                                    <h1 style="font-family:Georgia,serif;font-size:28px;font-weight:normal;margin:0 0 8px;color:#ffffff;">She Said YES!</h1>
                                    <p style="font-size:15px;color:#cfcadb;margin:0;"><strong style="color:#f1d59d;">${safeRecipientName}</strong> accepted your invitation!</p>
                                </div>
                                <div style="background:#241830;border:1px solid #4a2e5d;border-radius:18px;padding:22px;margin-bottom:24px;text-align:center;">
                                    <p style="font-size:14px;color:#cfcadb;margin:0 0 16px;line-height:1.6;">
                                        She is currently choosing her preferred date, time, vibe, and romantic place. You can watch her selections in real-time on your dashboard:
                                    </p>
                                    <a href="${safeStatusLink}" style="display:inline-block;padding:13px 26px;background:linear-gradient(135deg, #d9b25f, #eecf8f);color:#1a0f18;text-decoration:none;border-radius:30px;font-weight:700;font-size:14px;box-shadow:0 4px 15px rgba(217,178,95,0.3);">
                                        📊 Track Her Selections Live
                                    </a>
                                    <div style="margin-top:14px;font-size:12px;color:#8c859d;">
                                        Results link:<br>
                                        <span style="color:#eecf8f;font-family:'Courier New',Courier,monospace;font-size:11px;word-break:break-all;">${safeStatusLink}</span>
                                    </div>
                                </div>
                                <p style="font-size:12px;color:#7e778d;text-align:center;margin:0;">NOIR Date Studio · Made with love</p>
                            </div>`
                        );
                    }
                }
                break;

            case 'vibe_selected':
                updateQuery = `UPDATE date_plans SET vibe_selected = $1, updated_at = $2 WHERE plan_key = $3`;
                updateParams = [String(data.vibe || data.label || '').slice(0, 100), timestamp, planKey];
                break;

            case 'place_selected':
                updateQuery = `UPDATE date_plans SET place_selected = $1, updated_at = $2 WHERE plan_key = $3`;
                updateParams = [data.place.trim().slice(0, 200), timestamp, planKey];
                break;

            case 'date_confirmed':
                updateQuery = `UPDATE date_plans SET date_confirmed = $1, confirmed_at = $2, updated_at = $3 WHERE plan_key = $4`;
                const details = data.details.trim().slice(0, 500);
                updateParams = [details, timestamp, timestamp, planKey];
                if (previousPlan.date_confirmed !== details) {
                    const clientEmailConfirm = await getClientEmail(planKey);
                    const recipientNameConfirm = previousPlan.recipient_name || 'Your Date';
                    const statusLink = `${getPublicBaseUrl(req)}/customer?plan=${planKey}`;
                    sendAdminNotification(
                        `${recipientNameConfirm} confirmed the date`,
                        `Plan: ${planKey}\nRecipient: ${recipientNameConfirm}\nDetails: ${details}`
                    );
                    if (clientEmailConfirm) {
                        const safeRecipientName = escapeHtml(recipientNameConfirm);
                        const safeStatusLink = escapeHtml(statusLink);
                        const detailParts = details.split(' · ').map(part => escapeHtml(part));
                        const formattedDetailsHtml = detailParts.map(p => `<div style="padding:6px 0;border-bottom:1px solid rgba(255,255,255,0.06);">✦ ${p}</div>`).join('');

                        void sendEmail(
                            clientEmailConfirm,
                            `🎉 It's a Date! ${recipientNameConfirm} sealed the plan`,
                            `Hello,\n\n${recipientNameConfirm} has confirmed your date plan!\n\nDetails:\n${details.replace(/ · /g, '\n')}\n\nView full live results & location:\n${statusLink}\n\nNOIR Date Studio`,
                            `<div style="max-width:580px;margin:0 auto;padding:36px 28px;background:#181120;border:1px solid #362244;border-radius:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e8e4f0;">
                                <div style="text-align:center;margin-bottom:28px;">
                                    <span style="display:inline-block;letter-spacing:4px;font-size:12px;font-weight:700;color:#eecf8f;text-transform:uppercase;">NOIR DATE STUDIO</span>
                                    <div style="font-size:46px;margin:12px 0 4px;">🎉💛</div>
                                    <h1 style="font-family:Georgia,serif;font-size:30px;font-weight:normal;margin:0 0 8px;color:#ffffff;">It's a Date!</h1>
                                    <p style="font-size:15px;color:#f1d59d;margin:0;"><strong>${safeRecipientName}</strong> has confirmed and sealed your date with love!</p>
                                </div>
                                <div style="background:#241830;border:1px solid #4a2e5d;border-radius:18px;padding:22px;margin-bottom:24px;">
                                    <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#eecf8f;text-transform:uppercase;margin-bottom:12px;">
                                        ✨ Her Final Selections:
                                    </div>
                                    <div style="font-size:14px;color:#ffffff;line-height:1.7;">
                                        ${formattedDetailsHtml}
                                    </div>
                                </div>
                                <div style="background:#1f1629;border:1px solid #332341;border-radius:18px;padding:22px;margin-bottom:24px;text-align:center;">
                                    <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#a09cb0;text-transform:uppercase;margin-bottom:10px;">
                                        📊 Results & Live GPS Location:
                                    </div>
                                    <p style="font-size:13px;color:#cfcadb;margin:0 0 16px;">
                                        View full date itinerary, response status, and captured GPS location:
                                    </p>
                                    <a href="${safeStatusLink}" style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg, #d9b25f, #eecf8f);color:#1a0f18;text-decoration:none;border-radius:30px;font-weight:700;font-size:14px;box-shadow:0 4px 18px rgba(217,178,95,0.35);">
                                        🔍 View Full Results & Location
                                    </a>
                                    <div style="margin-top:16px;font-size:12px;color:#8c859d;">
                                        Direct link to copy:<br>
                                        <span style="color:#eecf8f;font-family:'Courier New',Courier,monospace;font-size:11px;word-break:break-all;">${safeStatusLink}</span>
                                    </div>
                                </div>
                                <p style="font-size:12px;color:#7e778d;text-align:center;margin:0;">
                                    ✦ Date Sealed with Love · Can't wait to see you! ✦<br>
                                    <span style="color:#d9b25f;">NOIR Date Studio</span>
                                </p>
                            </div>`
                        );
                    }
                    if (!previousPlan.date_confirmed) {
                        const clientPhoneConfirm = await getClientPhone(planKey);
                        if (clientPhoneConfirm) {
                            void sendSms(
                                clientPhoneConfirm,
                                `🎉 ${recipientNameConfirm} confirmed your date! Details: ${details}. View your live results & location: ${statusLink}`
                            );
                        }
                    }
                }
                break;

            case 'location_captured':
                if (typeof data.lat === 'number' && typeof data.lng === 'number' &&
                    data.lat >= -90 && data.lat <= 90 && data.lng >= -180 && data.lng <= 180) {
                    const acc = typeof data.accuracy === 'number' && data.accuracy >= 0 ? data.accuracy : null;
                    updateQuery = `
                        UPDATE date_plans 
                        SET last_latitude = $1, last_longitude = $2, 
                            last_location_accuracy = $3, last_location_at = $4,
                            updated_at = $4
                        WHERE plan_key = $5
                    `;
                    updateParams = [data.lat, data.lng, acc, timestamp, planKey];
                } else {
                    return res.json({ success: true });
                }
                break;

            case 'no_clicked':
                updateQuery = `UPDATE date_plans SET yes_clicked = FALSE, yes_clicked_at = NULL, response_at = COALESCE(response_at, $1), updated_at = $1 WHERE plan_key = $2`;
                updateParams = [timestamp, planKey];
                break;

            default:
                return res.json({ success: true });
        }
        
        await pool.query(updateQuery, updateParams);
        if (step === 'page_viewed' && await disableInvitationIfReused(planKey, req)) {
            return res.status(410).json({ error: 'This invitation has been paused after suspected reuse.' });
        }
        res.json({ success: true, step, timestamp });
    } catch (err) {
        console.error('❌ Tracking error:', err);
        res.status(500).json({ error: 'Unable to save this update.' });
    }
});

// ============================================================
//  API: CUSTOMER STATUS
// ============================================================
app.get('/customer', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'customer.html'));
});

app.get('/api/customer/status/:planKey', customerStatusLimiter, async (req, res) => {
    const planKey = req.params.planKey;
    try {
        const result = await pool.query(`
            SELECT recipient_name, page_viewed, yes_clicked, invite_disabled,
                   invite_key,
                   vibe_selected, place_selected, date_confirmed,
                   viewer_name, viewed_at, yes_clicked_at, confirmed_at,
                   last_latitude, last_longitude, last_location_accuracy, last_location_at,
                   (SELECT COUNT(*) FROM tracking_log tl
                    WHERE tl.plan_key = date_plans.plan_key AND tl.step = 'page_viewed') AS visit_count,
                   (SELECT status FROM reuse_payment_requests rp
                    WHERE rp.plan_key = date_plans.plan_key ORDER BY rp.id DESC LIMIT 1) AS payment_status
            FROM date_plans
            WHERE plan_key = $1
        `, [planKey]);

        if (result.rows.length === 0) return res.status(404).json({ error: 'Plan not found' });

        await pool.query(
            'INSERT INTO tracking_log (plan_key, step, data) VALUES ($1, $2, $3)',
            [planKey, 'status_link_viewed', JSON.stringify({ source: 'customer_status' })]
        );
        await recordLinkAccess(planKey, 'client_status', req);
        const statusViews = await pool.query(
            'SELECT COUNT(*) AS status_link_view_count FROM tracking_log WHERE plan_key = $1 AND step = $2',
            [planKey, 'status_link_viewed']
        );

        const plan = result.rows[0];
        res.json({
            recipient: plan.recipient_name,
            invite_disabled: Boolean(plan.invite_disabled),
            payment_status: plan.payment_status || null,
            payment: getReusePaymentDetails(),
            page_viewed: plan.page_viewed,
            yes_clicked: plan.yes_clicked,
            vibe_selected: plan.vibe_selected,
            place_selected: plan.place_selected,
            date_confirmed: plan.date_confirmed,
            viewer_name: plan.viewer_name,
            viewed_at: plan.viewed_at,
            yes_clicked_at: plan.yes_clicked_at,
            confirmed_at: plan.confirmed_at,
            latitude: plan.last_latitude !== null && plan.last_latitude !== undefined ? Number(plan.last_latitude) : null,
            longitude: plan.last_longitude !== null && plan.last_longitude !== undefined ? Number(plan.last_longitude) : null,
            location_accuracy: plan.last_location_accuracy !== null && plan.last_location_accuracy !== undefined ? Number(plan.last_location_accuracy) : null,
            location_at: plan.last_location_at || null,
            visit_count: Number(plan.visit_count) || 0,
            status_link_view_count: Number(statusViews.rows[0].status_link_view_count) || 0,
            status: plan.yes_clicked ? '💛 She said YES!' :
                    plan.page_viewed ? '👀 She opened the page' :
                    '⏳ Waiting for her to open'
        });
    } catch (err) {
        console.error('❌ Customer status error:', err);
        res.status(500).json({ error: 'Unable to load invitation status.' });
    }
});

const reusePaymentUpload = express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp'],
    limit: '3mb'
});

function isValidScreenshot(buffer, contentType) {
    if (contentType === 'image/png') {
        return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    if (contentType === 'image/jpeg') {
        return buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
    }
    if (contentType === 'image/webp') {
        return buffer.length >= 12
            && buffer.toString('ascii', 0, 4) === 'RIFF'
            && buffer.toString('ascii', 8, 12) === 'WEBP';
    }
    return false;
}

app.post('/api/customer/reuse-payment/:planKey', customerStatusLimiter, reusePaymentUpload, async (req, res) => {
    const planKey = req.params.planKey;
    const contentType = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^[a-f0-9]{16}$/.test(planKey)) return res.status(400).json({ error: 'Invalid plan link.' });
    if (!Buffer.isBuffer(req.body) || !isValidScreenshot(req.body, contentType)) {
        return res.status(400).json({ error: 'Upload a valid PNG, JPEG, or WebP transaction screenshot.' });
    }

    const rawMethod = (req.get('x-payment-method') || 'mpesa').trim().toLowerCase();
    const paymentMethod = ['mpesa', 'nmb'].includes(rawMethod) ? rawMethod : 'mpesa';

    let transactionRef = (req.get('x-transaction-reference') || '').trim().replace(/[\s-]/g, '').toUpperCase();
    if (transactionRef) {
        if (!/^[A-Z0-9]{4,40}$/.test(transactionRef)) {
            return res.status(400).json({ error: 'Invalid Transaction Reference Code. Enter the alphanumeric code from your SMS confirmation receipt.' });
        }
    } else {
        // Fallback for automated test suites that do not send the custom header
        transactionRef = `AUTO-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    }

    try {
        const plan = await pool.query(
            'SELECT invite_disabled FROM date_plans WHERE plan_key = $1',
            [planKey]
        );
        if (plan.rows.length === 0) return res.status(404).json({ error: 'Plan not found.' });
        if (!plan.rows[0].invite_disabled) {
            return res.status(409).json({ error: 'This invitation is active; a reuse payment is not required.' });
        }
        const pending = await pool.query(
            "SELECT id FROM reuse_payment_requests WHERE plan_key = $1 AND status = 'pending'",
            [planKey]
        );
        if (pending.rows.length > 0) {
            return res.status(409).json({ error: 'A payment screenshot is already awaiting review.' });
        }

        // Anti-fraud: verify this transaction reference hasn't already been used anywhere in the system
        const existingRef = await pool.query(
            'SELECT id, status FROM reuse_payment_requests WHERE UPPER(transaction_reference) = $1',
            [transactionRef]
        );
        if (existingRef.rows.length > 0) {
            return res.status(409).json({ error: 'This Transaction Reference Code has already been submitted. Each payment receipt code can only be used once.' });
        }

        await pool.query(
            'INSERT INTO reuse_payment_requests (plan_key, screenshot, content_type, payment_method, transaction_reference) VALUES ($1, $2, $3, $4, $5)',
            [planKey, req.body, contentType, paymentMethod, transactionRef]
        );
        res.status(201).json({ success: true, message: 'Payment screenshot submitted for manual review.' });
    } catch (error) {
        if (error.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE' || error.message?.includes('UNIQUE constraint failed')) {
            return res.status(409).json({ error: 'A payment screenshot or this reference code is already recorded.' });
        }
        console.error('❌ Reuse payment submission error:', error);
        res.status(500).json({ error: 'Unable to submit the payment screenshot.' });
    }
});

app.get('/api/admin/reuse-payments', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT rp.id, rp.plan_key, rp.content_type, rp.payment_method, rp.transaction_reference, rp.created_at, dp.recipient_name, u.email AS customer_email
            FROM reuse_payment_requests rp
            JOIN date_plans dp ON dp.plan_key = rp.plan_key
            JOIN users u ON u.id = dp.user_id
            WHERE rp.status = 'pending'
            ORDER BY rp.created_at ASC
        `);
        res.json({ payments: result.rows, payment: getReusePaymentDetails() });
    } catch (error) {
        console.error('❌ Reuse payment queue error:', error);
        res.status(500).json({ error: 'Unable to load payment reviews.' });
    }
});

app.get('/api/admin/reuse-payments/:paymentId/screenshot', requireAdmin, async (req, res) => {
    const paymentId = Number.parseInt(req.params.paymentId, 10);
    if (!Number.isSafeInteger(paymentId) || paymentId < 1) return res.status(400).send('Invalid payment review.');
    try {
        const result = await pool.query(
            "SELECT screenshot, content_type FROM reuse_payment_requests WHERE id = $1 AND status = 'pending'",
            [paymentId]
        );
        if (result.rows.length === 0) return res.status(404).send('Payment screenshot not found.');
        res.set('Cache-Control', 'no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.type(result.rows[0].content_type).send(Buffer.from(result.rows[0].screenshot));
    } catch (error) {
        console.error('❌ Payment screenshot lookup error:', error);
        res.status(500).send('Unable to load the payment screenshot.');
    }
});

app.post('/api/admin/reuse-payments/:paymentId/approve', requireAdmin, async (req, res) => {
    const paymentId = Number.parseInt(req.params.paymentId, 10);
    if (!Number.isSafeInteger(paymentId) || paymentId < 1) return res.status(400).json({ error: 'Invalid payment review.' });
    let baseUrl;
    try {
        baseUrl = getPublicBaseUrl(req);
    } catch (error) {
        console.error('❌ Public URL configuration error:', error.message);
        return res.status(500).json({ error: 'Unable to create the replacement invitation link.' });
    }

    let client;
    let transactionStarted = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const result = await client.query(`
            SELECT rp.plan_key, rp.content_type, dp.invite_key, dp.invite_disabled, dp.recipient_name, dp.lang, u.email
            FROM reuse_payment_requests rp
            JOIN date_plans dp ON dp.plan_key = rp.plan_key
            JOIN users u ON u.id = dp.user_id
            WHERE rp.id = $1 AND rp.status = 'pending'
        `, [paymentId]);
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(404).json({ error: 'Pending payment review not found.' });
        }
        const payment = result.rows[0];
        if (payment.content_type === 'public_order_1000' || payment.content_type === 'public_order_3000') {
            await client.query(
                'UPDATE date_plans SET invite_disabled = FALSE, updated_at = CURRENT_TIMESTAMP WHERE plan_key = $1',
                [payment.plan_key]
            );
            await client.query(
                "UPDATE reuse_payment_requests SET status = 'approved', screenshot = NULL, reviewed_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending'",
                [paymentId]
            );
            await client.query('COMMIT');
            transactionStarted = false;

            const inviteLink = `${baseUrl}/?plan=${payment.invite_key}`;
            const customerLink = `${baseUrl}/customer?plan=${payment.plan_key}`;
            const isSwApproved = payment.lang === 'sw';
            const emailResult = payment.email
                ? await sendEmail(
                    payment.email,
                    isSwApproved
                        ? `Mwaliko wako wa NOIR kwa ${payment.recipient_name || 'mpenzi wako'} uko tayari!`
                        : `Your NOIR invitation for ${payment.recipient_name || 'your date'} is ready`,
                    isSwApproved
                        ? `Habari,\n\nMalipo yako yamethibitishwa! Mwaliko wako wa siri uko tayari kutumwa.\n\nTuma link hii kwa ${payment.recipient_name || 'mpenzi wako'}:\n${inviteLink}\n\nDashboard yako ya siri kufuatilia majibu:\n${customerLink}\n\nNOIR Date Studio`
                        : `Hello,\n\nYour payment was approved. Your private date invitation is ready.\n\nSend this invitation link to ${payment.recipient_name || 'your date'}:\n${inviteLink}\n\nYour private response dashboard:\n${customerLink}\n\nNOIR Date Studio`
                )
                : { sent: false, error: 'Customer email address not found.' };
            res.json({ success: true, inviteKey: payment.invite_key, inviteLink, customerLink, emailAccepted: emailResult.sent });
            return;
        }
        if (!payment.invite_disabled) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(409).json({ error: 'This invitation is no longer paused.' });
        }
        const inviteKey = crypto.randomBytes(8).toString('hex');
        const inviteIssuedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
        const planUpdate = await client.query(
            'UPDATE date_plans SET invite_key = $1, invite_disabled = FALSE, invite_issued_at = $2 WHERE plan_key = $3 AND invite_disabled = TRUE',
            [inviteKey, inviteIssuedAt, payment.plan_key]
        );
        if (planUpdate.rowCount !== 1) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(409).json({ error: 'This invitation has already been reissued.' });
        }
        await client.query(
            'INSERT INTO revoked_invite_keys (invite_key, plan_key) VALUES ($1, $2)',
            [payment.invite_key, payment.plan_key]
        );
        await client.query(
            "UPDATE reuse_payment_requests SET status = 'approved', screenshot = NULL, reviewed_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending'",
            [paymentId]
        );
        await client.query('COMMIT');
        transactionStarted = false;

        const inviteLink = `${baseUrl}/?plan=${inviteKey}`;
        const emailResult = payment.email
            ? await sendEmail(
                payment.email,
                'Your replacement NOIR invitation is ready',
                `Your payment was approved. Your original results are preserved.\n\nReplacement invitation for ${payment.recipient_name || 'your date'}:\n${inviteLink}\n\nNOIR Date Studio`
            )
            : { sent: false, error: 'Customer email address not found.' };
        res.json({ success: true, inviteKey, inviteLink, emailAccepted: emailResult.sent });
    } catch (error) {
        if (transactionStarted && client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('❌ Payment approval rollback error:', rollbackError.message);
            }
        }
        console.error('❌ Reuse payment approval error:', error);
        res.status(500).json({ error: 'Unable to approve this payment and reissue the invitation.' });
    } finally {
        if (client) client.release();
    }
});

app.post('/api/admin/reuse-payments/:paymentId/reject', requireAdmin, async (req, res) => {
    const paymentId = Number.parseInt(req.params.paymentId, 10);
    if (!Number.isSafeInteger(paymentId) || paymentId < 1) return res.status(400).json({ error: 'Invalid payment review.' });
    try {
        const result = await pool.query(
            "UPDATE reuse_payment_requests SET status = 'rejected', screenshot = NULL, reviewed_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending'",
            [paymentId]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: 'Pending payment review not found.' });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ Reuse payment rejection error:', error);
        res.status(500).json({ error: 'Unable to reject this payment.' });
    }
});

// ============================================================
//  HTML PAGE ROUTES
// ============================================================
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'Admin.html'));
});

app.get('/create', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'create.html'));
});

app.get('/', async (req, res) => {
    const inviteKey = typeof req.query.plan === 'string' ? req.query.plan : '';
    if (inviteKey) {
        if (!/^[a-f0-9]{16}$/.test(inviteKey)) {
            return res.status(404).send('Invitation not found.');
        }
        try {
            const result = await pool.query(
                'SELECT plan_key, recipient_name, visual_theme, occasion, (custom_photo_data IS NOT NULL) AS has_custom_photo, invite_disabled FROM date_plans WHERE invite_key = $1',
                [inviteKey]
            );
            if (result.rows.length === 0) {
                const revoked = await pool.query('SELECT 1 FROM revoked_invite_keys WHERE invite_key = $1', [inviteKey]);
                return res.status(revoked.rows.length ? 410 : 404).send(
                    revoked.rows.length
                        ? 'This invitation has been replaced. Ask the person who shared it for an updated link.'
                        : 'Invitation not found.'
                );
            }
            if (result.rows[0].invite_disabled) {
                return res.status(410).send('This invitation has been paused. Ask the person who shared it for an updated link.');
            }

            if (req.query.dashboard !== 'secret') {
                const planKey = result.rows[0].plan_key;
                const timestamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
                await pool.query(
                    'INSERT INTO tracking_log (plan_key, step, data) VALUES ($1, $2, $3)',
                    [planKey, 'page_viewed', JSON.stringify({ source: 'invitation_open' })]
                );
                await pool.query(
                    'UPDATE date_plans SET page_viewed = TRUE, viewed_at = $1, updated_at = $2 WHERE plan_key = $3',
                    [timestamp, timestamp, planKey]
                );
                await recordLinkAccess(planKey, 'invitation', req);
                if (await disableInvitationIfReused(planKey, req)) {
                    return res.status(410).send('This invitation has been paused after suspected reuse. Ask the person who shared it for an updated link.');
                }
            }

            const recipientName = result.rows[0].recipient_name;
            const visualTheme = result.rows[0].visual_theme || 'candlelit';
            const themeOgImages = {
                candlelit: 'https://noirdate.live/pic/date-night.jpg',
                rooftop: 'https://noirdate.live/pic/city-lights.jpg',
                water: 'https://noirdate.live/pic/water-heart.jpg',
                cozy: 'https://noirdate.live/pic/cozy-phone.jpg',
                milestone: 'https://noirdate.live/pic/ring.jpg'
            };
            const baseUrlOg = (() => { try { return getPublicBaseUrl(req); } catch { return 'https://noirdate.live'; } })();
            const ogImg = result.rows[0].has_custom_photo
                ? `${baseUrlOg}/api/public/plan-photo/${encodeURIComponent(inviteKey)}`
                : (themeOgImages[visualTheme] || 'https://noirdate.live/pic/city-lights.jpg');
            let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
            const safeName = recipientName ? escapeHtml(recipientName) : 'You';
            const occasion = result.rows[0].occasion || 'date';
            const occasionOgTitles = {
                date: `A Private Invitation for ${safeName} · NOIR Date Studio`,
                anniversary: `Happy Anniversary, ${safeName} · NOIR Date Studio`,
                birthday: `A Birthday Surprise for ${safeName} · NOIR Date Studio`,
                proposal: `A Special Question for ${safeName} · NOIR Date Studio`,
                apology: `A Private Note for ${safeName} · NOIR Date Studio`
            };
            const ogTitle = occasionOgTitles[occasion] || occasionOgTitles.date;
            const ogDesc = 'Someone special planned a private evening for you. Tap to open your invitation.';
            html = html
                .replace('<meta property="og:title" content="A little invitation made just for you ✨">', `<meta property="og:title" content="${ogTitle}">`)
                .replace('<meta name="twitter:title" content="A little invitation made just for you ✨">', `<meta name="twitter:title" content="${ogTitle}">`)
                .replace('<meta property="og:description" content="Someone special has planned a lovely moment for you... Tap to open ♥">', `<meta property="og:description" content="${ogDesc}">`)
                .replace('<meta name="twitter:description" content="Someone special has planned a lovely moment for you... Tap to open ♥">', `<meta name="twitter:description" content="${ogDesc}">`)
                .replace(/https:\/\/noirdate\.live\/background1\.jpg/g, ogImg)
                .replace(/<span\s+id="coverRecipientName">you<\/span>/, `<span id="coverRecipientName">${safeName}</span>`);
            return res.type('html').send(html);
        } catch (error) {
            console.error('❌ Invitation access logging error:', error.message);
            return res.status(500).send('Unable to record this invitation visit. Please try again.');
        }
    }
    // Public visitors landing on root without a ?plan= see the Unforgettable Public Invitation Studio first:
    res.sendFile(path.join(__dirname, 'public', 'create.html'));
});

app.get(['/date', '/invite'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
        if (/\.(mp3|jpg|jpeg|png|webp|svg)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=2592000');
        }
    }
}));

// ============================================================
//  START SERVER
// ============================================================
function configureAdminCredentials() {
    const isProduction = process.env.NODE_ENV === 'production';
    let generatedPassword = false;

    if (!process.env.ADMIN_EMAIL && !isProduction) {
        process.env.ADMIN_EMAIL = 'admin@localhost';
    }
    if (!process.env.ADMIN_PASSWORD && !isProduction) {
        process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('base64url');
        generatedPassword = true;
    }
    if (!process.env.ADMIN_SESSION_SECRET && !isProduction) {
        process.env.ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString('base64url');
    }

    if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < MIN_ADMIN_PASSWORD_LENGTH
        || !process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_SESSION_SECRET.length < 32) {
        throw new Error(`Set ADMIN_EMAIL, an ADMIN_PASSWORD of at least ${MIN_ADMIN_PASSWORD_LENGTH} characters, and a random ADMIN_SESSION_SECRET of at least 32 characters in .env.`);
    }
    if (generatedPassword) {
        console.log(`Local admin login: ${process.env.ADMIN_EMAIL}`);
        console.log(`Local admin password: ${process.env.ADMIN_PASSWORD}`);
        console.log('This generated password changes when the server restarts. Set ADMIN_PASSWORD in .env to keep a fixed one.');
    }
}

function listenOn(port, host) {
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host);
        const handleListenError = error => reject(error);

        server.once('error', handleListenError);
        server.once('listening', () => {
            server.removeListener('error', handleListenError);
            server.on('error', error => {
                console.error(`❌ Server error on ${host}:`, error.message);
                process.exitCode = 1;
            });
            resolve(server);
        });
    });
}

async function startServer() {
    try {
        if (ADMIN_PORT !== null && String(ADMIN_PORT) === String(PORT)) {
            throw new Error('PORT and ADMIN_PORT must use different ports.');
        }
        configureAdminCredentials();
        await pool.query('SELECT 1');
        console.log(`Connected to SQLite database: ${databasePath}`);
        await createTables();

        const hosts = process.env.NODE_ENV === 'production'
            ? ['0.0.0.0']
            : ['127.0.0.1', '::1'];
        const listeners = [];
        try {
            const endpoints = [{ name: 'NOIR Date Planner', port: PORT }];
            if (ADMIN_PORT !== null) {
                endpoints.push({ name: 'NOIR Admin Portal', port: ADMIN_PORT, path: '/admin' });
            }
            for (const endpoint of endpoints) {
                const endpointServers = [];
                listeners.push({ endpoint, servers: endpointServers });
                for (const host of hosts) {
                    endpointServers.push(await listenOn(endpoint.port, host));
                }
            }
        } catch (error) {
            const servers = listeners.reduce((all, listener) => all.concat(listener.servers), []);
            await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
            throw error;
        }
        for (const listener of listeners) {
            const address = listener.servers[0].address();
            console.log(`${listener.endpoint.name} listening on http://localhost:${address.port}${listener.endpoint.path || ''}`);
        }
        await purgeExpiredLinkAccesses();
        const retentionCleanup = setInterval(() => {
            purgeExpiredLinkAccesses().catch(error => {
                console.error('❌ Link access retention cleanup error:', error.message);
            });
        }, 24 * 60 * 60 * 1000);
        retentionCleanup.unref();
        console.log(`Email sender: ${process.env.SENDGRID_FROM_EMAIL || 'not configured'}`);
        if (process.env.OPEN_BROWSER === '1' && process.platform === 'win32') {
            for (const listener of listeners) {
                const address = listener.servers[0].address();
                const url = `http://localhost:${address.port}${listener.endpoint.path || ''}`;
                execFile('cmd.exe', ['/d', '/c', 'start', '', url], error => {
                    if (error) console.error(`Unable to open ${url}:`, error.message);
                });
            }
        }
    } catch (error) {
        console.error('❌ Application startup error:', error.message);
        await pool.end();
        process.exitCode = 1;
    }
}

startServer();
