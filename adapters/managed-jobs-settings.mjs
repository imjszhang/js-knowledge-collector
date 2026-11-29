/** Host-side configuration only; Collector's queue never imports this module. */
export const BACKGROUND_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_PREVIEW_TTL_MS = 30 * 60 * 1000;

function limitsObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid managed job limits');
    return value;
}
function duration(value, name) {
    if (!Number.isSafeInteger(value) || value < 10 || value > 3600000) throw new Error(`Invalid ${name}`);
    return value;
}

/** New setup must not silently overwrite an existing pre-migration budget. */
export function intakeJobLimits(existing = {}) {
    limitsObject(existing);
    if (Object.hasOwn(existing, 'maxDurationMs')) throw new Error('Managed jobs require an explicit stopped-service budget migration before setup');
    return { maxJobs: 10, maxActive: 1, backgroundTimeoutMs: BACKGROUND_TIMEOUT_MS,
        maxPreviewTtlMs: MAX_PREVIEW_TTL_MS, ...structuredClone(existing) };
}

/** Prepare an exact public configureJobs update without opening or changing runtime state. */
export function prepareManagedJobsMigration(snapshot) {
    if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
        !snapshot.settings || typeof snapshot.settings !== 'object' || Array.isArray(snapshot.settings)) {
        throw new Error('An existing managed jobs settings snapshot with its revision is required');
    }
    const settings = structuredClone(snapshot.settings);
    const before = limitsObject(settings.limits ?? {});
    const legacy = Object.hasOwn(before, 'maxDurationMs');
    if (legacy && (Object.hasOwn(before, 'backgroundTimeoutMs') || Object.hasOwn(before, 'maxPreviewTtlMs'))) {
        throw new Error('Mixed old and phased budget fields require inspection; no automatic migration');
    }
    if (legacy) duration(before.maxDurationMs, 'maxDurationMs');
    const { maxDurationMs, ...remaining } = before;
    settings.limits = { ...remaining,
        backgroundTimeoutMs: duration(remaining.backgroundTimeoutMs ?? BACKGROUND_TIMEOUT_MS, 'backgroundTimeoutMs'),
        // The old shared window also capped preview leases. Preserve that cap independently.
        maxPreviewTtlMs: duration(remaining.maxPreviewTtlMs ?? maxDurationMs ?? MAX_PREVIEW_TTL_MS, 'maxPreviewTtlMs'),
    };
    const changes = [...new Set([...Object.keys(before), ...Object.keys(settings.limits)])]
        .filter(key => before[key] !== settings.limits[key])
        .map(key => ({ field: `limits.${key}`, before: before[key] ?? null, after: settings.limits[key] ?? null }));
    return { revision: snapshot.revision, changed: changes.length > 0, changes, settings };
}

/** Called only after the operator has stopped the service; the SDK enforces ownership and revision. */
export function applyManagedJobsMigration(agent, { expectedRevision }) {
    const before = agent.getJobsSettings();
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== before.revision) throw new Error('Managed jobs revision conflict');
    const prepared = prepareManagedJobsMigration(before);
    if (!prepared.changed) return { status: 'unchanged', revision: before.revision, changes: [] };
    const after = agent.configureJobs(prepared.settings, { expectedRevision });
    return { status: 'migrated', revision: after.revision, changes: prepared.changes };
}
