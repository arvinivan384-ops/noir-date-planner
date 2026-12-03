const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const serverPath = path.join(__dirname, '..', 'server.js');
const planKey = '0123456789abcdef';
const reusePlanKey = 'fedcba9876543210';

async function findPort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

test('records link opens and scoped network hashes without tracking invalid plans', { timeout: 30000 }, async t => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noir-tracking-test-'));
    const databasePath = path.join(tempDir, 'tracking.sqlite');
    const database = new DatabaseSync(databasePath);
    database.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE NOT NULL,
            password TEXT,
            role TEXT DEFAULT 'user',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE date_plans (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_key TEXT UNIQUE NOT NULL,
            user_id INTEGER REFERENCES users(id),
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
        );
        INSERT INTO users (email) VALUES ('tracking-test@example.com');
        INSERT INTO date_plans (plan_key, user_id, recipient_name)
        VALUES ('${planKey}', 1, 'Test recipient'), ('${reusePlanKey}', 1, 'Reuse recipient');
    `);

    const port = await findPort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [serverPath], {
        cwd: path.dirname(serverPath),
        env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: String(port),
            DATABASE_PATH: databasePath,
            ADMIN_EMAIL: 'admin@example.com',
            ADMIN_PASSWORD: 'test-password-123',
            ADMIN_SESSION_SECRET: 'test-session-secret-with-more-than-32-characters',
            PUBLIC_BASE_URL: baseUrl
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    t.after(async () => {
        if (child.exitCode === null) {
            child.kill();
            await new Promise(resolve => child.once('exit', resolve));
        }
        database.close();
        await fs.rm(tempDir, { recursive: true, force: true });
    });

    const startupDeadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < startupDeadline && child.exitCode === null) {
        try {
            const response = await fetch(`${baseUrl}/`);
            if (response.ok) {
                ready = true;
                break;
            }
        } catch {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
    assert.equal(ready, true, `Server did not start. Output: ${output}`);

    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
    assert.deepEqual(await healthResponse.json(), { status: 'ok' });

    const homeResponse = await fetch(`${baseUrl}/`);
    assert.equal(homeResponse.status, 200);
    assert.match(await homeResponse.text(), /name="robots" content="noindex, nofollow, noarchive"/);
    const faviconResponse = await fetch(`${baseUrl}/favicon.svg`);
    assert.equal(faviconResponse.status, 200);
    assert.match(faviconResponse.headers.get('content-type'), /image\/svg\+xml/);

    database.prepare(`
        INSERT INTO link_accesses (plan_key, link_type, ip_hash, created_at)
        VALUES (?, 'invitation', ?, datetime('now', '-31 days'))
    `).run(planKey, 'expired-network-hash');

    const visit = (url, ip) => fetch(url, { headers: { 'x-forwarded-for': ip } });
    assert.equal((await visit(`${baseUrl}/?plan=${planKey}`, '198.51.100.10')).status, 200);
    assert.equal((await visit(`${baseUrl}/?plan=${planKey}`, '198.51.100.10')).status, 200);
    const firstStatus = await visit(`${baseUrl}/api/customer/status/${planKey}`, '198.51.100.10');
    assert.equal(firstStatus.status, 200);
    assert.equal((await firstStatus.json()).status_link_view_count, 1);
    const secondStatus = await visit(`${baseUrl}/api/customer/status/${planKey}`, '198.51.100.20');
    assert.equal(secondStatus.status, 200);
    assert.equal((await secondStatus.json()).status_link_view_count, 2);
    const customerPage = await fetch(`${baseUrl}/customer.html`);
    assert.equal(customerPage.status, 200);
    assert.match(await customerPage.text(), /name="robots" content="noindex, nofollow, noarchive"/);

    const invalidPlanKey = 'deadbeefdeadbeef';
    const beforeInvalidRequests = database.prepare('SELECT COUNT(*) AS count FROM tracking_log').get().count;
    assert.equal((await fetch(`${baseUrl}/?plan=${invalidPlanKey}`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/customer/status/${invalidPlanKey}`)).status, 404);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM tracking_log').get().count, beforeInvalidRequests);

    const accesses = database.prepare(`
        SELECT link_type, COUNT(*) AS total, COUNT(DISTINCT ip_hash) AS networks
        FROM link_accesses
        WHERE plan_key = ?
        GROUP BY link_type
    `).all(planKey);
    assert.deepEqual(accesses.map(row => ({ ...row })), [
        { link_type: 'client_status', total: 2, networks: 2 },
        { link_type: 'invitation', total: 2, networks: 1 }
    ]);
    assert.equal(database.prepare(`
        SELECT COUNT(*) AS count FROM link_accesses
        WHERE plan_key = ? AND ip_hash = 'expired-network-hash'
    `).get(planKey).count, 0);

    const hashes = database.prepare('SELECT ip_hash FROM link_accesses WHERE plan_key = ?').all(planKey);
    assert.ok(hashes.every(({ ip_hash }) => /^[a-f0-9]{64}$/.test(ip_hash)));
    assert.equal(database.prepare('SELECT page_viewed FROM date_plans WHERE plan_key = ?').get(planKey).page_viewed, 1);

    assert.equal((await visit(`${baseUrl}/?plan=${reusePlanKey}`, '198.51.100.30')).status, 200);
    const answerResponse = await fetch(`${baseUrl}/api/track/${reusePlanKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: 'yes_clicked', data: { viewerName: 'Recipient' } })
    });
    assert.equal(answerResponse.status, 200);
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal((await visit(`${baseUrl}/?plan=${reusePlanKey}`, '198.51.100.31')).status, 200);
    assert.equal((await visit(`${baseUrl}/?plan=${reusePlanKey}`, '198.51.100.32')).status, 200);
    assert.equal((await visit(`${baseUrl}/?plan=${reusePlanKey}`, '198.51.100.33')).status, 410);
    assert.equal((await fetch(`${baseUrl}/?plan=${reusePlanKey}&dashboard=secret`)).status, 410);
    const pausedTrack = await fetch(`${baseUrl}/api/track/${reusePlanKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: 'yes_clicked', data: { viewerName: 'Recipient' } })
    });
    assert.equal(pausedTrack.status, 410);

    const pausedStatusResponse = await fetch(`${baseUrl}/api/customer/status/${reusePlanKey}`);
    assert.equal(pausedStatusResponse.status, 200);
    const pausedStatus = await pausedStatusResponse.json();
    assert.equal(pausedStatus.invite_disabled, true);
    assert.equal(pausedStatus.yes_clicked, 1);
    assert.equal(pausedStatus.payment.amount, 2000);
    assert.equal(pausedStatus.payment.number, '0753058298');

    const screenshot = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XaEAAAAASUVORK5CYII=',
        'base64'
    );
    const paymentSubmission = await fetch(`${baseUrl}/api/customer/reuse-payment/${reusePlanKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: screenshot
    });
    assert.equal(paymentSubmission.status, 201);
    const duplicateSubmission = await fetch(`${baseUrl}/api/customer/reuse-payment/${reusePlanKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: screenshot
    });
    assert.equal(duplicateSubmission.status, 409);

    const loginResponse = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.com', password: 'test-password-123', remember: true })
    });
    assert.equal(loginResponse.status, 200);
    const loginSetCookie = loginResponse.headers.get('set-cookie');
    assert.match(loginSetCookie, /Max-Age=2592000/);
    const adminCookie = loginSetCookie.split(';')[0];
    const adminHeaders = { cookie: adminCookie };
    const createPlanResponse = await fetch(`${baseUrl}/api/create-plan`, {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            email: 'new-customer@example.com',
            phone: '0753058298',
            recipientName: 'New recipient'
        })
    });
    assert.equal(createPlanResponse.status, 200);
    const createdPlan = await createPlanResponse.json();
    assert.equal(database.prepare('SELECT phone FROM date_plans WHERE plan_key = ?').get(createdPlan.planKey).phone, '+255753058298');

    const paymentQueueResponse = await fetch(`${baseUrl}/api/admin/reuse-payments`, { headers: adminHeaders });
    assert.equal(paymentQueueResponse.status, 200);
    const paymentQueue = await paymentQueueResponse.json();
    assert.equal(paymentQueue.payments.length, 1);
    const paymentId = paymentQueue.payments[0].id;
    const screenshotResponse = await fetch(`${baseUrl}/api/admin/reuse-payments/${paymentId}/screenshot`, {
        headers: adminHeaders
    });
    assert.equal(screenshotResponse.status, 200);
    assert.equal(screenshotResponse.headers.get('content-type'), 'image/png');

    const approvalResponse = await fetch(`${baseUrl}/api/admin/reuse-payments/${paymentId}/approve`, {
        method: 'POST',
        headers: adminHeaders
    });
    assert.equal(approvalResponse.status, 200);
    const approval = await approvalResponse.json();
    assert.equal(approval.success, true);
    assert.match(approval.inviteLink, new RegExp(`\\?plan=${approval.inviteKey}$`));
    assert.notEqual(approval.inviteKey, reusePlanKey);
    assert.equal((await fetch(`${baseUrl}/?plan=${reusePlanKey}`)).status, 410);
    assert.equal((await fetch(`${baseUrl}/?plan=${approval.inviteKey}`)).status, 200);
    const finalStatus = await (await fetch(`${baseUrl}/api/customer/status/${reusePlanKey}`)).json();
    assert.equal(finalStatus.invite_disabled, false);
    assert.equal(finalStatus.yes_clicked, 1);
    assert.equal(database.prepare('SELECT screenshot FROM reuse_payment_requests WHERE id = ?').get(paymentId).screenshot, null);

    const publicOrderResponse = await fetch(`${baseUrl}/api/public/create-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            email: 'public-order@example.com',
            phone: '0753058298',
            recipientName: 'Public recipient',
            senderName: 'Public sender',
            paymentMethod: 'mpesa',
            transactionRef: 'PUBLIC123'
        })
    });
    assert.equal(publicOrderResponse.status, 200);
    const publicOrder = await publicOrderResponse.json();
    assert.equal(publicOrder.paymentStatus, 'pending');
    assert.equal(database.prepare('SELECT invite_disabled FROM date_plans WHERE plan_key = ?').get(publicOrder.planKey).invite_disabled, 1);
    assert.equal(database.prepare('SELECT status FROM reuse_payment_requests WHERE plan_key = ?').get(publicOrder.planKey).status, 'pending');
    assert.equal((await fetch(`${baseUrl}/?plan=${publicOrder.planKey}`)).status, 410);

    const publicQueueResponse = await fetch(`${baseUrl}/api/admin/reuse-payments`, { headers: adminHeaders });
    const publicQueue = await publicQueueResponse.json();
    const publicPayment = publicQueue.payments.find(payment => payment.content_type === 'public_order_1000');
    assert.ok(publicPayment);

    const publicApprovalResponse = await fetch(`${baseUrl}/api/admin/reuse-payments/${publicPayment.id}/approve`, {
        method: 'POST',
        headers: adminHeaders
    });
    assert.equal(publicApprovalResponse.status, 200);
    assert.equal(database.prepare('SELECT invite_disabled FROM date_plans WHERE plan_key = ?').get(publicOrder.planKey).invite_disabled, 0);
    assert.equal(database.prepare('SELECT status FROM reuse_payment_requests WHERE plan_key = ?').get(publicOrder.planKey).status, 'approved');
    assert.equal((await fetch(`${baseUrl}/?plan=${publicOrder.planKey}`)).status, 200);
});
