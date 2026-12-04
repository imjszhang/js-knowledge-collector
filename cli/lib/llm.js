/**
 * LLM — 精简版 LLM 客户端
 *
 * 基于环境变量配置，通过 OpenAI SDK 调用兼容 API。
 * 支持 OpenAI / Anthropic / DeepSeek 等所有 OpenAI-API 兼容接口。
 */

import OpenAI from 'openai';
import { createProxiedFetch, resolveLlmProxyUrl } from './http-proxy-fetch.js';
import { redactError } from './redact.js';

function getClient(options = {}) {
    const baseURL = options.baseURL ?? process.env.LLM_API_BASE_URL;
    const apiKey = options.apiKey ?? process.env.LLM_API_KEY;
    if (!baseURL || !apiKey) {
        throw Object.assign(new Error('请配置 LLM baseURL 和 apiKey，或设置 LLM_API_BASE_URL / LLM_API_KEY'), {
            code: 'LLM_NOT_CONFIGURED', retryable: false,
        });
    }
    const fetchImpl = createProxiedFetch(options.proxy ?? resolveLlmProxyUrl());
    // Per-call configuration must never reuse another caller's credentials.
    return new OpenAI({ apiKey, baseURL, timeout: options.timeoutMs ?? 120000, maxRetries: options.maxRetries ?? 2, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

function getModel() {
    return process.env.LLM_API_MODEL || 'gpt-4.1-mini';
}

/**
 * 单轮文本对话
 * @param {string} systemPrompt
 * @param {string} userMessage
 * @param {Object} [options]
 * @param {string} [options.model]
 * @param {number} [options.maxTokens]
 * @param {number} [options.temperature]
 * @returns {Promise<string>} 助理回复文本
 */
export async function chat(systemPrompt, userMessage, options = {}) {
    try {
        const client = getClient(options);
        const model = options.model || getModel();

        const completion = await client.chat.completions.create({
            model,
            ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userMessage },
            ],
            max_tokens: options.maxTokens || 4096,
            temperature: options.temperature ?? 0.7,
        });

        if (completion.choices[0]?.finish_reason === 'length') throw Object.assign(new Error('模型输出被 token 上限截断，未作为完整结果保存。'), { code: 'LLM_OUTPUT_TRUNCATED', retryable: false });
        return completion.choices[0]?.message?.content?.trim() || '';
    } catch (error) {
        throw redactError(error, { llm: options });
    }
}

/**
 * 多轮对话
 * @param {Array<{role: string, content: string}>} messages
 * @param {Object} [options]
 * @returns {Promise<string>}
 */
export async function chatMessages(messages, options = {}) {
    try {
        const client = getClient(options);
        const model = options.model || getModel();

        const completion = await client.chat.completions.create({
            model,
            ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
            messages,
            max_tokens: options.maxTokens || 4096,
            temperature: options.temperature ?? 0.7,
        });

        if (completion.choices[0]?.finish_reason === 'length') throw Object.assign(new Error('模型输出被 token 上限截断，未作为完整结果保存。'), { code: 'LLM_OUTPUT_TRUNCATED', retryable: false });
        return completion.choices[0]?.message?.content?.trim() || '';
    } catch (error) {
        throw redactError(error, { llm: options });
    }
}
