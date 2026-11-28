/** One-way, preview-first import of a frozen OpenClaw link-collector directory. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import sqlite3 from 'sqlite3';
import { JobStore, normalizeJobInput } from './job-store.js';
import { createRedactor } from './redact.js';

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_RECORDS = 100000;
const statuses = new Set(['pending', 'failed', 'processing', 'done', 'skipped', 'permanently_failed']);
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code, retryable: false });
const inside = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);

async function regularFile(file) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_BYTES) throw fail('LEGACY_INVALID_SOURCE', 'Legacy sources must be bounded regular files.');
        return await handle.readFile();
    } finally { await handle.close(); }
}

async function readSource(queueDir) {
    const root = await fs.realpath(queueDir);
    if (!(await fs.stat(root)).isDirectory()) throw fail('LEGACY_INVALID_SOURCE', 'queueDir must be an existing directory.');
    const names = await fs.readdir(root, { withFileTypes: true });
    const selected = names.filter(item => item.name === 'inbox.jsonl' || item.name === 'config.json' || /^batch-.*\.jsonl$/.test(item.name)).map(item => item.name);
    const archive = names.find(item => item.name === 'archive');
    if (archive) {
        if (!archive.isDirectory() || archive.isSymbolicLink()) throw fail('LEGACY_INVALID_SOURCE', 'Legacy archive must be a real directory.');
        for (const item of await fs.readdir(path.join(root, 'archive'), { withFileTypes: true })) {
            if (item.name.endsWith('.jsonl')) selected.push(`archive/${item.name}`);
        }
    }
    if (!selected.some(name => name.endsWith('.jsonl'))) throw fail('LEGACY_INVALID_SOURCE', 'No legacy inbox or batch JSONL files were found.');
    const files = [];
    let bytes = 0;
    for (const name of selected.sort()) {
        const content = await regularFile(path.join(root, name));
        bytes += content.length;
        if (bytes > MAX_BYTES) throw fail('LEGACY_INVALID_SOURCE', 'Legacy source exceeds the 100 MiB import limit.');
        files.push({ path: name, sha256: sha(content), bytes: content.length, content });
    }
    const manifest = files.map(({ path: name, sha256, bytes: length }) => ({ path: name, sha256, bytes: length }));
    return { root, files, manifest, digest: sha(JSON.stringify(manifest)) };
}

function parseSource(source, options) {
    let queueConfig = {};
    const cfg = source.files.find(file => file.path === 'config.json');
    if (cfg) {
        try { queueConfig = JSON.parse(cfg.content.toString('utf8')); }
        catch { throw fail('LEGACY_INVALID_SOURCE', 'Invalid legacy config.json.'); }
        if (!queueConfig || typeof queueConfig !== 'object' || Array.isArray(queueConfig)) throw fail('LEGACY_INVALID_SOURCE', 'Legacy config.json must contain an object.');
        if (queueConfig.defaultFlomo !== undefined && typeof queueConfig.defaultFlomo !== 'boolean') throw fail('LEGACY_INVALID_SOURCE', 'Legacy defaultFlomo must be boolean.');
    }
    const inheritedFlomo = queueConfig.defaultFlomo ?? options.defaultFlomo;
    const records = [];
    for (const file of source.files.filter(item => item.path.endsWith('.jsonl'))) {
        const lines = file.content.toString('utf8').split(/\r?\n/);
        for (let line = 0; line < lines.length; line++) {
            const raw = lines[line].trim();
            if (!raw) continue;
            if (records.length >= MAX_RECORDS) throw fail('LEGACY_INVALID_SOURCE', 'Legacy source exceeds the 100000 record limit.');
            const location = `${file.path}:${line + 1}`;
            let entry;
            try { entry = JSON.parse(raw); }
            catch { throw fail('LEGACY_INVALID_SOURCE', `Invalid JSON at ${location}; import refused without dropping the row.`); }
            if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.url !== 'string' || !statuses.has(entry.status)) throw fail('LEGACY_INVALID_SOURCE', `Invalid legacy record at ${location}.`);
            const retries = entry.retries ?? 0;
            if (!Number.isInteger(retries) || retries < 0 || retries > 100000) throw fail('LEGACY_INVALID_SOURCE', `Invalid retries at ${location}.`);
            for (const key of ['priority', 'auto_tags', 'noSummary', 'force', 'forceSummary', 'downloadMedia', 'useBrowser']) {
                if (entry[key] !== undefined && typeof entry[key] !== 'boolean') throw fail('LEGACY_INVALID_SOURCE', `Invalid ${key} at ${location}.`);
            }
            if (entry.flomo != null && typeof entry.flomo !== 'boolean') throw fail('LEGACY_INVALID_SOURCE', `Invalid flomo at ${location}.`);
            if (entry.tags !== undefined && (!Array.isArray(entry.tags) || entry.tags.some(tag => typeof tag !== 'string'))) throw fail('LEGACY_INVALID_SOURCE', `Invalid tags at ${location}.`);
            if (entry.note !== undefined && typeof entry.note !== 'string') throw fail('LEGACY_INVALID_SOURCE', `Invalid note at ${location}.`);
            let targetInput;
            if (/^https?:\/\//i.test(entry.url)) targetInput = { url: entry.url };
            else if (path.isAbsolute(entry.url) || entry.url.startsWith('file:')) targetInput = { path: entry.url };
            else throw fail('LEGACY_INVALID_SOURCE', `Relative or unsupported source at ${location}; its original absolute path must be resolved first.`);
            let normalized;
            try { normalized = normalizeJobInput(targetInput); }
            catch { throw fail('LEGACY_INVALID_SOURCE', `Invalid collection target at ${location}.`); }
            const createdAt = entry.added_at == null ? 0 : Date.parse(entry.added_at);
            if (!Number.isFinite(createdAt)) throw fail('LEGACY_INVALID_SOURCE', `Invalid added_at at ${location}.`);
            const effectiveFlomo = entry.flomo ?? inheritedFlomo;
            const input = { ...normalized.input, tags: entry.tags ?? [], autoTags: entry.auto_tags ?? true, note: entry.note ?? '',
                noSummary: entry.noSummary ?? false, force: entry.force ?? false, forceSummary: entry.forceSummary ?? false,
                downloadMedia: entry.downloadMedia ?? false, ...(entry.useBrowser === undefined ? {} : { useBrowser: entry.useBrowser }),
                ...(effectiveFlomo === undefined ? {} : { flomo: effectiveFlomo }) };
            records.push({ sourceId: sha(`${source.root}\0${location}\0${raw}`), location, file: file.path, line: line + 1,
                archived: file.path.startsWith('archive/'), entry, input, target: normalized.target, retries, createdAt,
                effectiveFlomo, logicalId: sha(`${source.root}\0${normalized.target}\0${entry.added_at ?? location}`) });
        }
    }
    return { records, inheritedFlomo };
}

function buildPlan(records) {
    const groups = new Map();
    for (const row of records) {
        const group = groups.get(row.logicalId) ?? [];
        group.push(row); groups.set(row.logicalId, group);
    }
    const plans = [];
    for (const [logicalId, rows] of groups) {
        const active = rows.filter(row => !row.archived);
        const ordered = [...rows].sort((a, b) => Number(b.file === 'inbox.jsonl') - Number(a.file === 'inbox.jsonl') || b.retries - a.retries);
        const representative = ordered[0];
        const retries = Math.max(...rows.map(row => row.retries));
        let disposition;
        if (!active.length) disposition = 'history';
        else if (rows.some(row => ['done', 'skipped'].includes(row.entry.status))) disposition = 'history';
        else if (active.some(row => row.entry.status === 'processing')) disposition = 'needs_review';
        else if (rows.some(row => row.entry.status === 'permanently_failed') || retries >= 3) disposition = 'failed';
        else disposition = 'pending';
        plans.push({ logicalId, rows, representative, disposition, retries,
            unresolvedFlomo: disposition === 'pending' && representative.effectiveFlomo === undefined });
    }
    // Interrupted work for the same URL dominates a separate pending copy. Do not
    // allow automatic re-execution while an earlier delivery is still uncertain.
    const held = new Set(plans.filter(plan => plan.disposition === 'needs_review').map(plan => plan.representative.target));
    for (const plan of plans) if (plan.disposition === 'pending' && held.has(plan.representative.target)) {
        plan.disposition = 'needs_review'; plan.unresolvedFlomo = false;
    }
    return plans;
}

async function openReadOnly(file, immutable = false) {
    if (!file || !await fs.stat(file).then(stat => stat.isFile(), error => {
        if (error.code === 'ENOENT') return false;
        throw error;
    })) return null;
    const original = await fs.stat(file);
    const hasWal = async () => (await fs.stat(`${file}-wal`).catch(error => {
        if (error.code === 'ENOENT') return { size: 0 };
        throw error;
    })).size > 0;
    // SQLite OPEN_READONLY can still create or write WAL/SHM sidecars. Preview
    // uses immutable snapshots and refuses uncheckpointed WAL, never silently
    // reading stale main-database contents or creating diagnostic side effects.
    if (immutable && await hasWal()) throw fail('LEGACY_DESTINATION_BUSY', 'Read-only reconciliation requires checkpointed destination databases; stop their writers and checkpoint them before previewing.');
    const uri = pathToFileURL(file); uri.searchParams.set('immutable', '1');
    const db = await new Promise((resolve, reject) => {
        const connection = new sqlite3.Database(immutable ? uri.href : file, sqlite3.OPEN_READONLY | (immutable ? sqlite3.OPEN_URI : 0), error => error ? reject(error) : resolve(connection));
    });
    return {
        all: (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows))),
        close: async () => {
            await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
            if (immutable) {
                const current = await fs.stat(file);
                if (await hasWal() || ['ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => current[key] !== original[key])) {
                    throw fail('LEGACY_DESTINATION_BUSY', 'Destination evidence changed during read-only reconciliation; preview again after writers stop.');
                }
            }
        },
    };
}

function comparableInput(input) {
    return { tags: [...(input.tags || [])].sort(), note: input.note || '', autoTags: input.autoTags ?? true,
        noSummary: input.noSummary ?? false, force: input.force ?? false, forceSummary: input.forceSummary ?? false,
        downloadMedia: input.downloadMedia ?? false, useBrowser: input.useBrowser ?? null };
}

// A URL match alone is not proof of this request being fulfilled. Only newer
// successful jobs with a saved record for the same target can supply checkpoints.
// Older jobs never absorb a later retry or explicit recollection request.
async function reconcilePlans(plans, config, store, immutable = false) {
    const jobs = store ? null : await openReadOnly(config.jobsDbPath, immutable);
    let articles;
    try {
        const all = store ? (sql, params) => store._all(sql, params) : jobs?.all;
        if (!all || !(await all("SELECT name FROM sqlite_master WHERE type='table' AND name='collection_jobs'")).length) return;
        articles = config.remote?.enabled ? null : await openReadOnly(config.dbPath, immutable);
        const hasArticles = articles && (await articles.all("SELECT name FROM sqlite_master WHERE type='table' AND name='jszhang_collected_articles'")).length;
        for (const plan of plans) {
            if (!['pending', 'needs_review'].includes(plan.disposition)) continue;
            const row = plan.representative;
            if (!row.createdAt) continue;
            const candidates = await all("SELECT * FROM collection_jobs WHERE target=? AND status='succeeded' AND created_at>=? AND updated_at>=created_at ORDER BY created_at DESC,id", [row.target, row.createdAt]);
            let selected;
            for (const candidate of candidates) {
                let input, result;
                try { input = JSON.parse(candidate.input); result = JSON.parse(candidate.result); } catch { continue; }
                const recordId = result?.record_id || result?.id;
                if (!result || result.ok === false || typeof recordId !== 'string' || !hasArticles) continue;
                const article = (await articles.all('SELECT id,source_url FROM jszhang_collected_articles WHERE id=?', [recordId]))[0];
                let articleTarget;
                try { articleTarget = normalizeJobInput(/^https?:\/\//i.test(article?.source_url) ? { url: article.source_url } : { path: article?.source_url }).target; }
                catch { continue; }
                if (articleTarget !== row.target) continue;
                const previous = comparableInput(input), requested = comparableInput(row.input);
                const differences = Object.keys(requested).filter(key => JSON.stringify(requested[key]) !== JSON.stringify(previous[key]));
                if (result.existed === true) differences.push('collection_preexisted');
                if (row.effectiveFlomo === undefined) differences.push('flomo_default_unknown');
                else if (row.effectiveFlomo && candidate.flomo_status !== 'sent') differences.push(`flomo_${candidate.flomo_status}`);
                const evidence = { completedJobId: candidate.id, recordId, articleVerified: true, differences,
                    outcome: differences.length ? 'needs_review' : 'completed' };
                if (!selected || differences.length === 0) selected = { evidence, result };
                if (!differences.length) break;
            }
            if (!selected) continue;
            plan.reconciliation = selected.evidence;
            plan.checkpoint = selected.result;
            plan.disposition = selected.evidence.outcome === 'completed' ? 'history' : 'needs_review';
            plan.unresolvedFlomo = false;
        }
    } finally {
        const closed = await Promise.allSettled([articles?.close(), jobs?.close()]);
        for (const result of closed) if (result.status === 'rejected') throw result.reason;
    }
}

function planCounts(plans, sourceRecords) {
    const counts = { sourceRecords, logicalRecords: plans.length, pending: 0, needsReview: 0, failed: 0, history: 0, unresolvedFlomo: 0 };
    for (const plan of plans) {
        counts[plan.disposition === 'needs_review' ? 'needsReview' : plan.disposition]++;
        if (plan.unresolvedFlomo) counts.unresolvedFlomo++;
    }
    return counts;
}

function reconciliationCounts(plans) {
    return { completed: plans.filter(plan => plan.reconciliation?.outcome === 'completed').length,
        needsReview: plans.filter(plan => plan.reconciliation?.outcome === 'needs_review').length };
}

async function saveSnapshot(source, directory) {
    const privateDirectory = async name => {
        await fs.mkdir(name, { recursive: true, mode: 0o700 });
        const stat = await fs.lstat(name);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw fail('LEGACY_SNAPSHOT_CONFLICT', 'Migration snapshot directories must be private real directories.');
    };
    await privateDirectory(directory);
    for (const file of source.files) {
        const destination = path.join(directory, file.path);
        await privateDirectory(path.dirname(destination));
        try { await fs.writeFile(destination, file.content, { flag: 'wx', mode: 0o600 }); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (sha(await regularFile(destination)) !== file.sha256) throw fail('LEGACY_SNAPSHOT_CONFLICT', 'An existing migration snapshot differs from the source.');
            if ((await fs.stat(destination)).mode & 0o077) throw fail('LEGACY_SNAPSHOT_CONFLICT', 'Existing migration snapshot files must be private.');
        }
    }
    const manifest = Buffer.from(`${JSON.stringify({ source: source.root, sourceDigest: source.digest, files: source.manifest }, null, 2)}\n`);
    try { await fs.writeFile(path.join(directory, 'manifest.json'), manifest, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (sha(await regularFile(path.join(directory, 'manifest.json'))) !== sha(manifest)) throw fail('LEGACY_SNAPSHOT_CONFLICT', 'Migration manifest differs from the frozen source.');
    }
}

async function ensureImportTables(store) {
    await store._run(`CREATE TABLE IF NOT EXISTS legacy_queue_imports (
        source_root TEXT PRIMARY KEY, source_digest TEXT NOT NULL, policy TEXT NOT NULL,
        snapshot_path TEXT NOT NULL, imported_at INTEGER NOT NULL, result TEXT NOT NULL
    )`);
    await store._run(`CREATE TABLE IF NOT EXISTS legacy_queue_records (
        source_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, logical_id TEXT NOT NULL,
        source_file TEXT NOT NULL, source_line INTEGER NOT NULL, disposition TEXT NOT NULL,
        job_id TEXT, original TEXT NOT NULL
    )`);
    await store._run(`CREATE TABLE IF NOT EXISTS legacy_queue_reconciliations (
        logical_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, completed_job_id TEXT NOT NULL,
        job_id TEXT, evidence TEXT NOT NULL
    )`);
}

/**
 * Preview only opens existing databases read-only; it never creates a database,
 * snapshot, migration lock or output directory.
 * Apply requires the old intake/cron to have been stopped; content is checked again
 * after snapshotting and immediately before transaction commit. No source is changed.
 */
export async function importLegacyQueue(options = {}, { Store = JobStore } = {}) {
    const { config, queueDir, apply = false, expectedDigest, defaultFlomo } = options;
    if (!config?.jobsDbPath || !queueDir || typeof queueDir !== 'string' || typeof apply !== 'boolean') throw fail('INVALID_INPUT', 'Import requires config.jobsDbPath, queueDir and a boolean apply.');
    if (defaultFlomo !== undefined && typeof defaultFlomo !== 'boolean') throw fail('INVALID_INPUT', 'defaultFlomo must be boolean when supplied.');
    const sanitize = createRedactor(config);
    const source = await readSource(queueDir);
    if (expectedDigest !== undefined && expectedDigest !== source.digest) throw fail('LEGACY_SOURCE_CHANGED', 'Legacy source differs from the reviewed preview; create a new preview.');
    const parsed = parseSource(source, options);
    let plans = buildPlan(parsed.records);
    await reconcilePlans(plans, config, null, !apply);
    let counts = planCounts(plans, parsed.records.length);
    const preview = { applied: false, sourceRoot: source.root, sourceDigest: source.digest, counts,
        reconciliation: reconciliationCounts(plans),
        inheritedFlomo: parsed.inheritedFlomo ?? null, files: source.manifest,
        items: plans.map(plan => ({ sourceId: plan.logicalId, target: plan.representative.target,
            disposition: plan.disposition, attempts: plan.retries, maxAttempts: 3, priority: !!plan.representative.entry.priority,
            createdAt: plan.representative.createdAt, input: plan.representative.input,
            ...(plan.reconciliation ? { reconciliation: plan.reconciliation } : {}),
            sources: plan.rows.map(row => row.location) })) };
    if (!apply) return sanitize(preview);
    if (counts.unresolvedFlomo) throw fail('LEGACY_CONFIG_REQUIRED', 'Some pending records inherit an unknown Flomo setting. Supply the old effective defaultFlomo or its queue config before applying.');
    const destination = path.resolve(config.jobsDbPath);
    if (inside(source.root, destination)) throw fail('INVALID_INPUT', 'The destination jobs database must be outside the frozen legacy directory.');
    const snapshotPath = path.resolve(options.snapshotDir || path.join(config.dataDir || path.dirname(destination), 'migrations', sha(source.root).slice(0, 16), source.digest));
    if (inside(source.root, snapshotPath)) throw fail('INVALID_INPUT', 'The snapshot directory must be outside the frozen legacy directory.');
    await saveSnapshot(source, snapshotPath);
    if ((await readSource(source.root)).digest !== source.digest) throw fail('LEGACY_SOURCE_CHANGED', 'Legacy source changed while preparing its snapshot; no jobs were imported.');
    const policy = JSON.stringify({ inheritedFlomo: parsed.inheritedFlomo ?? null, version: 2 });
    const store = new Store(destination);
    try {
        await store.connect();
        return await store._exclusive(() => store._transaction(async () => {
            await ensureImportTables(store);
            const previous = await store._get('SELECT * FROM legacy_queue_imports WHERE source_root=?', [source.root]);
            if (previous) {
                if (previous.source_digest !== source.digest || previous.policy !== policy) throw fail('LEGACY_IMPORT_CONFLICT', 'This legacy directory was already imported with different content or settings. Preserve both states and reconcile explicitly.');
                return sanitize({ ...JSON.parse(previous.result), replayed: true });
            }
            const now = Date.now();
            const workers = await store._get('SELECT COUNT(*) AS count FROM collection_workers WHERE lease_until>?', [now]);
            const running = await store._get("SELECT COUNT(*) AS count FROM collection_jobs WHERE status='running'", []);
            const batchTable = await store._get("SELECT name FROM sqlite_master WHERE type='table' AND name='collection_batches'");
            const batches = batchTable ? await store._get("SELECT COUNT(*) AS count FROM collection_batches WHERE status IN ('running','active')") : { count: 0 };
            if (workers.count || running.count || batches.count) throw fail('LEGACY_DESTINATION_BUSY', 'Stop destination workers and settle or recover active batches before importing.');
            // Re-read destination evidence under the write transaction: the preview
            // is informative, and cannot authorize stale completion assumptions.
            plans = buildPlan(parsed.records);
            await reconcilePlans(plans, config, store);
            counts = planCounts(plans, parsed.records.length);
            if (counts.unresolvedFlomo) throw fail('LEGACY_CONFIG_REQUIRED', 'Flomo defaults remain unresolved after destination reconciliation.');
            let inserted = 0;
            let linked = 0;
            const jobs = [];
            for (const plan of plans) {
                const row = plan.representative;
                let jobId = plan.reconciliation?.outcome === 'completed' ? plan.reconciliation.completedJobId : null;
                if (jobId) linked++;
                if (plan.disposition !== 'history') {
                    const existing = plan.disposition === 'failed' ? null : await store._get("SELECT id,status,input,attempts,max_attempts FROM collection_jobs WHERE target=? AND status IN ('pending','retry_wait','needs_review') ORDER BY created_at,id LIMIT 1", [row.target]);
                    if (existing) {
                        // An existing task's options are not silently replaced by legacy settings.
                        const currentInput = JSON.parse(existing.input);
                        const differentFlomo = Boolean(currentInput.flomo) !== Boolean(row.input.flomo);
                        if (plan.disposition === 'needs_review' || differentFlomo) {
                            await store._run("UPDATE collection_jobs SET status='needs_review',stage='legacy_review',error=?,updated_at=? WHERE id=?", [JSON.stringify({ code: 'LEGACY_REVIEW_REQUIRED', message: 'Legacy interrupted work or conflicting send settings require review.', retryable: false }), now, existing.id]);
                            if (plan.checkpoint) await store._run('UPDATE collection_jobs SET result=COALESCE(result,?) WHERE id=?', [JSON.stringify(sanitize(plan.checkpoint)), existing.id]);
                        }
                        const attempts = Math.max(existing.attempts, plan.retries);
                        const maxAttempts = Math.min(existing.max_attempts, 3);
                        await store._run('UPDATE collection_jobs SET attempts=?,max_attempts=?,updated_at=? WHERE id=?', [attempts, maxAttempts, now, existing.id]);
                        if (attempts >= maxAttempts) await store._run("UPDATE collection_jobs SET status='failed',stage='failed' WHERE id=? AND status IN ('pending','retry_wait')", [existing.id]);
                        jobId = existing.id; linked++;
                    } else {
                        jobId = `legacy-${plan.logicalId}`;
                        const status = plan.disposition;
                        const input = { ...row.input, legacy: { sourceRoot: source.root, logicalId: plan.logicalId, sourceLocations: plan.rows.map(item => item.location),
                            ...(plan.reconciliation ? { reconciliation: plan.reconciliation } : {}) } };
                        const error = status === 'needs_review' ? { code: 'LEGACY_REVIEW_REQUIRED', message: plan.reconciliation ? 'Collection is already saved; legacy request options or Flomo delivery need review. The existing successful job is unchanged.' : 'Interrupted legacy collection may already have saved an article or sent Flomo. Verify before any retry.', retryable: false }
                            : row.entry.last_error ? { code: 'LEGACY_COLLECTION_FAILED', message: String(row.entry.last_error), retryable: status === 'pending' } : null;
                        const flomoStatus = status === 'needs_review' && row.effectiveFlomo !== false ? 'uncertain' : input.flomo ? 'pending' : 'skipped';
                        await store._run(`INSERT INTO collection_jobs
                            (id,target,dedup_key,input,status,stage,attempts,max_attempts,created_at,updated_at,available_at,flomo_status,priority,error,result)
                            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [jobId, row.target, input.force ? `${row.target}#force:${jobId}` : row.target, JSON.stringify(input),
                            status, status === 'needs_review' ? 'legacy_review' : status === 'failed' ? 'failed' : 'queued', plan.retries, 3,
                            row.createdAt, now, now, flomoStatus, row.entry.priority ? 1 : 0, error ? JSON.stringify(sanitize(error)) : null,
                            plan.checkpoint ? JSON.stringify(sanitize(plan.checkpoint)) : null]);
                        inserted++;
                    }
                    jobs.push({ logicalId: plan.logicalId, id: jobId, disposition: plan.disposition });
                }
                for (const record of plan.rows) await store._run(`INSERT INTO legacy_queue_records
                    (source_id,source_root,logical_id,source_file,source_line,disposition,job_id,original) VALUES (?,?,?,?,?,?,?,?)`,
                [record.sourceId, source.root, plan.logicalId, record.file, record.line, plan.disposition, jobId, JSON.stringify(record.entry)]);
                if (plan.reconciliation) await store._run('INSERT INTO legacy_queue_reconciliations(logical_id,source_root,completed_job_id,job_id,evidence) VALUES(?,?,?,?,?)',
                    [plan.logicalId, source.root, plan.reconciliation.completedJobId, jobId, JSON.stringify(plan.reconciliation)]);
            }
            if ((await readSource(source.root)).digest !== source.digest) throw fail('LEGACY_SOURCE_CHANGED', 'Legacy source changed before import committed; imported rows were rolled back.');
            const result = sanitize({ applied: true, replayed: false, sourceRoot: source.root, sourceDigest: source.digest,
                snapshotPath, counts, reconciliation: reconciliationCounts(plans), inserted, linked, jobs });
            await store._run('INSERT INTO legacy_queue_imports (source_root,source_digest,policy,snapshot_path,imported_at,result) VALUES (?,?,?,?,?,?)',
                [source.root, source.digest, policy, snapshotPath, now, JSON.stringify(result)]);
            return result;
        }));
    } finally { await store.close(); }
}
