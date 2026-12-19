'use strict';

const { TELEGRAM_TEXT } = require('./config');

const TELEGRAM_DIAGNOSTIC_CODES = new Set([
  'http_unauthorized',
  'http_bad_request',
  'http_forbidden',
  'http_error',
  'timeout',
  'network_error',
  'invalid_response',
]);

class TelegramDeliveryError extends Error {
  constructor(diagnosticCode, httpStatus) {
    super('TELEGRAM_DELIVERY_ERROR');
    this.name = 'TelegramDeliveryError';
    this.diagnosticCode = diagnosticCode;
    if (Number.isInteger(httpStatus)) this.httpStatus = httpStatus;
  }
}

function httpDiagnosticCode(status) {
  if (status === 401) return 'http_unauthorized';
  if (status === 400) return 'http_bad_request';
  if (status === 403) return 'http_forbidden';
  return 'http_error';
}

function getTelegramDiagnostic(error) {
  if (!(error instanceof TelegramDeliveryError)
      || !TELEGRAM_DIAGNOSTIC_CODES.has(error.diagnosticCode)) {
    return { reason: 'unknown_error' };
  }

  const diagnostic = { reason: error.diagnosticCode };
  if (Number.isInteger(error.httpStatus)) diagnostic.httpStatus = error.httpStatus;
  return diagnostic;
}

function buildTelegramText(requestId) {
  const safeRequestId = typeof requestId === 'string' ? requestId.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 100) : '';
  return safeRequestId ? `${TELEGRAM_TEXT}\nRequest ID: ${safeRequestId}` : TELEGRAM_TEXT;
}

async function sendTelegram({ config, requestId, fetchImpl = globalThis.fetch }) {
  if (!config.telegram.botToken || !config.telegram.chatId) {
    return false;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.telegram.timeoutMs);

  try {
    let response;
    try {
      response = await fetchImpl(
        `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: config.telegram.chatId,
            text: buildTelegramText(requestId),
            disable_web_page_preview: true,
          }),
          signal: controller.signal,
        },
      );
    } catch {
      throw new TelegramDeliveryError(controller.signal.aborted ? 'timeout' : 'network_error');
    }

    if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') {
      throw new TelegramDeliveryError('invalid_response');
    }
    if (!response.ok) {
      const status = Number.isInteger(response.status) ? response.status : undefined;
      throw new TelegramDeliveryError(httpDiagnosticCode(status), status);
    }

    let responseText;
    try {
      responseText = await response.text();
    } catch {
      throw new TelegramDeliveryError('network_error');
    }
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new TelegramDeliveryError('invalid_response');
    }
    if (result === null || typeof result !== 'object' || Array.isArray(result) || result.ok !== true) {
      throw new TelegramDeliveryError('invalid_response');
    }
    return true;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { buildTelegramText, getTelegramDiagnostic, sendTelegram, TelegramDeliveryError };
