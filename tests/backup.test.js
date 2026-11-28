const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const backupScript = path.join(__dirname, '..', 'scripts', 'backup-database.js');

test('creates a consistent SQLite snapshot and refuses to overwrite an existing backup', async t => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noir-backup-test-'));
    const sourcePath = path.join(tempDir, 'source.sqlite');
    const backupPath = path.join(tempDir, 'backups', 'snapshot.sqlite');
    const source = new DatabaseSync(sourcePath);
    source.exec('CREATE TABLE sample (value TEXT NOT NULL); INSERT INTO sample VALUES (\'kept\')');
    source.close();

    t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

    const options = {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_PATH: sourcePath }
    };
    const result = spawnSync(process.execPath, [backupScript, backupPath], options);
    assert.equal(result.status, 0, result.stderr);

    const backup = new DatabaseSync(backupPath, { readOnly: true });
    assert.equal(backup.prepare('SELECT value FROM sample').get().value, 'kept');
    backup.close();

    const duplicate = spawnSync(process.execPath, [backupScript, backupPath], options);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /already exists/);
});
