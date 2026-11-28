/**
 * Flomo — 发送内容到 Flomo API
 *
 * 精简自 agent-js/scripts/sendToFlomo.js，使用 Node 内置 fetch。
 */

import fs from 'node:fs/promises';

/**
 * 发送文本到 Flomo
 * @param {string} content 要发送的内容
 * @returns {Promise<Object>} API 响应
 */
export async function sendToFlomo(content, options = {}) {
    const apiUrl = options.apiUrl || process.env.FLOMO_API_URL || process.env.FLOMO_WEBHOOK_URL;
    if (!apiUrl) throw new Error('FLOMO_API_URL / FLOMO_WEBHOOK_URL 环境变量均未设置');
    if (!content?.trim()) throw new Error('内容不能为空');

    const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: content.trim() }),
        signal: AbortSignal.timeout(30000),
    });

    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { /* A successful HTTP response is not a delivery receipt. */ }

    if (!response.ok) throw Object.assign(new Error(`Flomo API 请求失败: HTTP ${response.status}`), { code: 'FLOMO_HTTP_ERROR' });
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.code !== 0) {
        const explicitCode = typeof data?.code === 'number' || typeof data?.code === 'string';
        throw Object.assign(new Error(explicitCode
            ? `Flomo 未确认记录成功，返回 code=${String(data.code).slice(0, 40)}`
            : 'Flomo 返回了无法确认送达的响应；请核对后再决定是否重发。'), {
            code: explicitCode ? 'FLOMO_REJECTED' : 'FLOMO_RESPONSE_UNCERTAIN',
        });
    }
    const memoId = data.data?.memo_id ?? data.data?.id ?? data.data?.memo?.id;
    const receipt = {
        httpStatus: response.status, code: data.code, receivedAt: new Date().toISOString(),
        ...(typeof data.message === 'string' ? { message: data.message.slice(0, 500) } : {}),
        ...(['string', 'number'].includes(typeof memoId) ? { memoId: String(memoId).slice(0, 256) } : {}),
    };
    return { success: true, status: response.status, data, receipt };
}

/**
 * 发送文件内容到 Flomo
 * @param {string} filePath 文件路径
 * @param {Object} [options]
 * @param {string} [options.prepend] 前置文本
 * @param {string} [options.append]  后置文本
 * @returns {Promise<Object>}
 */
export async function sendFileToFlomo(filePath, options = {}) {
    let content = await fs.readFile(filePath, 'utf-8');
    if (options.prepend) content = options.prepend + content;
    if (options.append) content = content + options.append;
    return sendToFlomo(content, options);
}
