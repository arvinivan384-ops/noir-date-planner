const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

test('tracks GPS location captured on invitation open', async (t) => {
    const testDbPath = path.join(__dirname, 'test-location.sqlite');
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

    const testPort = 3987;
    const serverProcess = spawn(process.execPath, ['server.js'], {
        env: {
            ...process.env,
            NODE_ENV: 'test',
            PORT: String(testPort),
            ADMIN_PORT: String(testPort + 1),
            DATABASE_PATH: testDbPath,
            ADMIN_EMAIL: 'admin@noir.test',
            ADMIN_PASSWORD: 'admin_test_password_123',
            ADMIN_SESSION_SECRET: 'test_session_secret_at_least_32_characters_long_123',
            PUBLIC_BASE_URL: `http://127.0.0.1:${testPort}`
        },
        stdio: 'pipe'
    });

    t.after(() => {
        serverProcess.kill();
        if (fs.existsSync(testDbPath)) {
            try { fs.unlinkSync(testDbPath); } catch {}
        }
    });

    // Wait for server to be ready
    const baseUrl = `http://127.0.0.1:${testPort}`;
    let ready = false;
    for (let i = 0; i < 30; i++) {
        try {
            const res = await fetch(`${baseUrl}/health`);
            if (res.ok) { ready = true; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 200));
    }
    assert.equal(ready, true, 'Server must start within 6 seconds');

    // Create a plan by inserting into SQLite
    const db = new DatabaseSync(testDbPath);
    const planKey = 'a1b2c3d4e5f60718';
    db.exec(`
        INSERT INTO users (id, email, role) VALUES (1, 'client@noir.test', 'user');
        INSERT INTO date_plans (id, plan_key, invite_key, user_id, recipient_name)
        VALUES (1, '${planKey}', '${planKey}', 1, 'Radhia Test');
    `);
    db.close();

    // Send location tracking event
    const trackRes = await fetch(`${baseUrl}/api/track/${planKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            step: 'location_captured',
            data: {
                lat: -6.7924,
                lng: 39.2083,
                accuracy: 15.5
            }
        })
    });
    assert.equal(trackRes.status, 200);
    const trackData = await trackRes.json();
    assert.equal(trackData.success, true);

    // Verify customer status endpoint returns the location
    const statusRes = await fetch(`${baseUrl}/api/customer/status/${planKey}`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.latitude, -6.7924);
    assert.equal(status.longitude, 39.2083);
    assert.equal(status.location_accuracy, 15.5);
});
