/**
 * JS-Eyes Client adapter.
 *
 * Keep this file as a thin ESM bridge to the current JS-Eyes SDK instead of
 * carrying a stale copied WebSocket client.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export function loadJsEyesSdk(modulePath = process.env.JS_EYES_MODULE_PATH) {
  try {
    const sdk = require(modulePath || '@js-eyes/client-sdk');
    if (typeof sdk.BrowserAutomation !== 'function') throw new Error('SDK 未导出 BrowserAutomation');
    return sdk;
  } catch (cause) {
    throw Object.assign(new Error('浏览器功能不可用：请安装 @js-eyes/client-sdk 或设置 JS_EYES_MODULE_PATH，并启动 JS-Eyes 服务。', { cause }), {
      code: 'BROWSER_UNAVAILABLE', retryable: false,
    });
  }
}

// Resolve the optional dependency only when a browser operation is requested.
export class JsEyesClient {
  constructor(serverUrl, options = {}) {
    const sdk = loadJsEyesSdk(options.modulePath);
    return new sdk.BrowserAutomation(serverUrl, options);
  }
}

export const BrowserAutomation = JsEyesClient;

// Preserve the historical named exports without loading the SDK at import time.
export class PolicyBlockError extends Error {
  constructor(...args) { return new (loadJsEyesSdk().PolicyBlockError)(...args); }
  static [Symbol.hasInstance](error) { return error?.name === 'PolicyBlockError'; }
}
export class ServerPolicyError extends Error {
  constructor(...args) { return new (loadJsEyesSdk().ServerPolicyError)(...args); }
  static [Symbol.hasInstance](error) { return error?.name === 'ServerPolicyError'; }
}

export default JsEyesClient;
