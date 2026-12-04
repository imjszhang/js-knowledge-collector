/** Remove configured credentials from diagnostics before returning or persisting them. */
const REDACTED = '[REDACTED]';
const SENSITIVE_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|authorization|proxy[_-]?authorization|webhook(?:url)?)$/i;

export function createRedactor(config = {}, env = process.env) {
    const secrets = new Set();
    const add = (value) => {
        if (typeof value !== 'string' || !value) return;
        secrets.add(value);
        // Providers may quote a URL-encoded credential instead of the original.
        secrets.add(encodeURIComponent(value));
    };
    for (const value of [config.llm?.apiKey, config.vision?.apiKey, config.apiKey, config.remote?.token,
        config.flomo?.apiUrl, config.flomoApiUrl, env.LLM_API_KEY, env.REMOTE_DB_TOKEN,
        env.FLOMO_API_URL, env.FLOMO_WEBHOOK_URL]) add(value);
    const urls = [config.llm?.baseURL, config.vision?.baseURL, config.vision?.proxy, config.baseURL, config.remote?.baseUrl,
        config.llm?.proxy, config.proxy, config.remote?.proxy, config.flomo?.apiUrl, config.flomoApiUrl,
        env.LLM_API_BASE_URL, env.REMOTE_DB_BASE_URL, env.LLM_PROXY, env.LLM_HTTP_PROXY,
        env.REMOTE_DB_PROXY, env.REMOTE_DB_HTTP_PROXY, env.FLOMO_API_URL, env.FLOMO_WEBHOOK_URL];
    for (const value of urls) {
        if (typeof value !== 'string' || !value) continue;
        try {
            const url = new URL(value);
            if (url.username || url.password) {
                add(value);
                add(`${url.username}:${url.password}`);
                if (url.password) add(decodeURIComponent(url.password));
            }
            for (const [key, secret] of url.searchParams) if (SENSITIVE_KEY.test(key) || /^(sig|signature|auth|key)$/i.test(key)) add(secret);
        } catch { /* A malformed address is still safe to diagnose after generic redaction. */ }
    }
    const values = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
    const knownSecrets = values.length ? new RegExp(values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
    const text = (value) => {
        let output = String(value);
        if (knownSecrets) output = output.replace(knownSecrets, REDACTED);
        return output
            .replace(/\b((?:https?|socks5h?|wss?):\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, `$1${REDACTED}@`)
            .replace(/([?&](?:access[_-]?token|api[_-]?key|token|key|secret|signature|sig|password|pwd|auth|authorization)=)[^&#\s"']*/gi, `$1${REDACTED}`)
            .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, `$1${REDACTED}`)
            .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED);
    };
    return (value) => {
        const seen = new WeakSet();
        let visited = 0;
        const visit = (item, depth = 0) => {
            if (++visited > 10000 || depth > 12) return '[TRUNCATED]';
            if (typeof item === 'string') return text(item);
            if (item === null || typeof item !== 'object') return item;
            if (seen.has(item)) return '[CIRCULAR]';
            seen.add(item);
            if (Array.isArray(item)) {
                const output = [];
                for (const entry of item) {
                    if (visited >= 10000) { output.push('[TRUNCATED]'); break; }
                    output.push(visit(entry, depth + 1));
                }
                return output;
            }
            const output = {};
            if (item instanceof Error) {
                output.name = text(item.name);
                output.message = text(item.message);
                if (item.stack) output.stack = text(item.stack);
                if (item.cause !== undefined) output.cause = visit(item.cause, depth + 1);
            }
            for (const key in item) {
                if (!Object.hasOwn(item, key)) continue;
                if (visited >= 10000) { output.truncated = true; break; }
                const entry = item[key];
                Object.defineProperty(output, key, {
                    value: SENSITIVE_KEY.test(key) && entry != null ? REDACTED : visit(entry, depth + 1),
                    enumerable: true, configurable: true, writable: true,
                });
            }
            return output;
        };
        return visit(value);
    };
}

export function redact(value, config = {}, env = process.env) {
    return createRedactor(config, env)(value);
}

/** Keep status/code/retryable and sanitized provider details, without retaining a secret-bearing cause. */
export function redactError(error, config = {}, env = process.env) {
    const safe = redact(error instanceof Error ? error : new Error(String(error)), config, env);
    const result = new Error(safe.message || 'Operation failed');
    for (const [key, value] of Object.entries(safe)) Object.defineProperty(result, key, { value, writable: true, enumerable: true, configurable: true });
    return result;
}
