const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

async function createBackup() {
    const projectRoot = path.resolve(__dirname, '..');
    const sourcePath = path.resolve(projectRoot, process.env.DATABASE_PATH || 'database.sqlite');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destinationPath = path.resolve(
        process.argv[2] || path.join(projectRoot, 'backups', `database-${timestamp}.sqlite`)
    );

    if (sourcePath === destinationPath) {
        throw new Error('Backup destination must be different from the source database.');
    }
    const source = await fs.stat(sourcePath);
    if (!source.isFile()) {
        throw new Error('The configured database path is not a file.');
    }
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    try {
        await fs.access(destinationPath);
        throw new Error('Backup destination already exists; choose a new path.');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const database = new DatabaseSync(sourcePath);
    try {
        database.prepare('VACUUM INTO ?').run(destinationPath);
    } finally {
        database.close();
    }
    console.log(`Database backup created: ${destinationPath}`);
}

createBackup().catch(error => {
    console.error('Database backup failed:', error.message);
    process.exitCode = 1;
});
