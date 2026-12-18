/** @jest-environment node */

import crypto from 'crypto';
import { verifyTwilioSignature } from '../../../shared/twilio';

const AUTH_TOKEN = 'local-test-token';

// Mirrors Twilio's own documented algorithm (https://www.twilio.com/docs/usage/security):
// sort POST parameters by key, append name+value to the URL with no delimiter, then HMAC-SHA1
// the result with the auth token and base64-encode it.
const signFor = (url, parameters = {}) => {
  let signed = url;
  for (const key of Object.keys(parameters).sort()) {
    signed += key + parameters[key];
  }
  return crypto.createHmac('sha1', AUTH_TOKEN).update(signed).digest('base64');
};

const makeRequest = (url, { signatureUrl = url, parameters = {}, upgrade } = {}) => {
  const headers = { 'X-Twilio-Signature': signFor(signatureUrl, parameters) };
  if (upgrade) headers.Upgrade = upgrade;
  return new Request(url, { method: 'POST', headers });
};

describe('verifyTwilioSignature', () => {
  const parameters = { CallSid: 'CA00000000000000000000000000000001', CallStatus: 'completed' };

  test('accepts a request that already arrives as https (e.g. production, TLS terminated in front of the Function)', async () => {
    const url = 'https://example.pages.dev/api/twilio-call-status?sessionId=abc';
    const request = makeRequest(url, { parameters });
    expect(await verifyTwilioSignature(request, parameters, AUTH_TOKEN)).toBe(true);
  });

  test('accepts an http-forwarded request whose signature was computed against the https URL (tunnel/proxy TLS termination)', async () => {
    const httpUrl = 'http://knowing-pdas-articles-holding.trycloudflare.com/api/twilio-call-status?sessionId=abc';
    const httpsUrl = 'https://knowing-pdas-articles-holding.trycloudflare.com/api/twilio-call-status?sessionId=abc';
    // Twilio signed the https URL it actually called; this Function sees the http-forwarded request.
    const request = makeRequest(httpUrl, { signatureUrl: httpsUrl, parameters });
    expect(await verifyTwilioSignature(request, parameters, AUTH_TOKEN)).toBe(true);
  });

  test('accepts a WebSocket upgrade request signed against the wss URL, even when forwarded over ws', async () => {
    const wsUrl = 'ws://knowing-pdas-articles-holding.trycloudflare.com/api/twilio-voice-stream';
    const wssUrl = 'wss://knowing-pdas-articles-holding.trycloudflare.com/api/twilio-voice-stream';
    const request = makeRequest(wsUrl, { signatureUrl: wssUrl, parameters: {}, upgrade: 'websocket' });
    expect(await verifyTwilioSignature(request, {}, AUTH_TOKEN)).toBe(true);
  });

  test('rejects a WebSocket upgrade request signed against a different path', async () => {
    const wsUrl = 'ws://knowing-pdas-articles-holding.trycloudflare.com/api/twilio-voice-stream';
    const wrongWssUrl = 'wss://knowing-pdas-articles-holding.trycloudflare.com/api/some-other-path';
    const request = makeRequest(wsUrl, { signatureUrl: wrongWssUrl, parameters: {}, upgrade: 'websocket' });
    expect(await verifyTwilioSignature(request, {}, AUTH_TOKEN)).toBe(false);
  });

  test('rejects a request with no signature header or a garbage signature', async () => {
    const url = 'https://example.pages.dev/api/twilio-call-status?sessionId=abc';
    const request = new Request(url, { method: 'POST' });
    expect(await verifyTwilioSignature(request, parameters, AUTH_TOKEN)).toBe(false);

    const badRequest = new Request(url, {
      method: 'POST',
      headers: { 'X-Twilio-Signature': 'not-a-real-signature' },
    });
    expect(await verifyTwilioSignature(badRequest, parameters, AUTH_TOKEN)).toBe(false);
  });

  test('rejects a request whose parameters were tampered with after signing', async () => {
    const url = 'https://example.pages.dev/api/twilio-call-status?sessionId=abc';
    const request = makeRequest(url, { parameters });
    const tampered = { ...parameters, CallStatus: 'in-progress' };
    expect(await verifyTwilioSignature(request, tampered, AUTH_TOKEN)).toBe(false);
  });

  test('never falls back to a bare HTTP/WS candidate for an already-correct https/wss signature', async () => {
    // Guards against a regression that re-adds the raw, un-normalized request.url as a candidate.
    const httpsUrl = 'https://example.pages.dev/api/twilio-call-status?sessionId=abc';
    const httpUrl = 'http://example.pages.dev/api/twilio-call-status?sessionId=abc';
    const request = new Request(httpsUrl, {
      method: 'POST',
      headers: { 'X-Twilio-Signature': signFor(httpUrl, parameters) },
    });
    expect(await verifyTwilioSignature(request, parameters, AUTH_TOKEN)).toBe(false);
  });
});
