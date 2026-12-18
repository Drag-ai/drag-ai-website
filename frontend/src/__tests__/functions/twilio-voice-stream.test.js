/** @jest-environment node */

import {
  log,
  summarizeSessionConfig,
  classifyBridgeError,
  recordDroppedAudioFrame,
  recordResponseCreated,
  recordFirstAudioDelta,
  recordResponseDone,
  outputTokensFrom,
  OPENING_DISCLOSURE_INSTRUCTION,
  onRequestGet,
} from '../../../functions/api/twilio-voice-stream';

describe('twilio-voice-stream observability helpers', () => {
  afterEach(() => jest.restoreAllMocks());

  test('log emits one structured JSON line with the event name and timestamp', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    log('test_event', { sessionId: 'abc', callSid: 'CA123' });

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(consoleSpy.mock.calls[0][0]);
    expect(payload).toMatchObject({ event: 'test_event', sessionId: 'abc', callSid: 'CA123' });
    expect(typeof payload.ts).toBe('number');
  });

  test('log never throws, even when fields cannot be serialized', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const circular = {};
    circular.self = circular;

    expect(() => log('bad_event', { circular })).not.toThrow();
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  test('summarizeSessionConfig exposes only non-sensitive session fields', () => {
    const turnDetection = {
      type: 'semantic_vad', eagerness: 'high', create_response: true, interrupt_response: true,
    };
    const summary = summarizeSessionConfig('gpt-realtime-2.1', 'marin', 240, turnDetection, 'gpt-live-transcribe');

    expect(summary).toEqual({
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      maxOutputTokens: 240,
      transcriptionModel: 'gpt-live-transcribe',
      turnDetectionType: 'semantic_vad',
      eagerness: 'high',
      createResponse: true,
      interruptResponse: true,
    });
    const serialized = JSON.stringify(summary).toLowerCase();
    expect(serialized).not.toContain('instruction');
    expect(serialized).not.toContain('business');
  });

  test('recordDroppedAudioFrame reports only the first drop and keeps counting', () => {
    const state = {};
    expect(recordDroppedAudioFrame(state)).toBe(true);
    expect(state.droppedAudioFrames).toBe(1);
    expect(recordDroppedAudioFrame(state)).toBe(false);
    expect(recordDroppedAudioFrame(state)).toBe(false);
    expect(state.droppedAudioFrames).toBe(3);
  });

  test('classifyBridgeError maps known bridge errors to stable codes and never echoes text', () => {
    expect(classifyBridgeError('OpenAI voice connection timed out.')).toBe('openai_connect_timeout');
    expect(classifyBridgeError('The demonstration setup was not found.')).toBe('session_not_found');
  });

  test('classifyBridgeError falls back to unknown_error for any unrecognized message', () => {
    expect(classifyBridgeError('some unexpected runtime exception with details: +14155550123')).toBe('unknown_error');
    expect(classifyBridgeError(undefined)).toBe('unknown_error');
  });

  test('outputTokensFrom reads the numeric output-token count when OpenAI includes usage', () => {
    expect(outputTokensFrom({ usage: { output_tokens: 128 } })).toBe(128);
  });

  test('outputTokensFrom is undefined, not null or 0, when usage is missing or non-numeric', () => {
    expect(outputTokensFrom({})).toBeUndefined();
    expect(outputTokensFrom(undefined)).toBeUndefined();
    expect(outputTokensFrom({ usage: { output_tokens: 'unknown' } })).toBeUndefined();
  });

  test('OPENING_DISCLOSURE_INSTRUCTION skips a second disclosure when the opening line already has one', () => {
    expect(OPENING_DISCLOSURE_INSTRUCTION).toMatch(/already says you are an AI assistant.*do not add a separate disclosure/);
  });

  test('OPENING_DISCLOSURE_INSTRUCTION adds the disclosure only when the opening line omits it', () => {
    expect(OPENING_DISCLOSURE_INSTRUCTION).toMatch(/does not already say that, weave it in naturally/);
  });

  test('OPENING_DISCLOSURE_INSTRUCTION recovers the disclosure on the next turn if interrupted, and never repeats it unprompted', () => {
    expect(OPENING_DISCLOSURE_INSTRUCTION).toMatch(/talks over you before you finish.*complete the disclosure at the start of your next turn/);
    expect(OPENING_DISCLOSURE_INSTRUCTION).toMatch(/do not repeat it again unless the person directly asks/);
  });
});

describe('twilio-voice-stream response timing correlation', () => {
  test('pins the VAD-stop timestamp to the response at creation time', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: 1_000 };

    const vadToResponseMs = recordResponseCreated(state, 'resp_1');
    expect(vadToResponseMs).toBeGreaterThanOrEqual(0);
    expect(state.responseTimings.resp_1.vadStoppedAt).toBe(1_000);

    // A later turn's speech_stopped must not retroactively change resp_1's pinned timestamp.
    state.lastSpeechStoppedAt = 9_999;
    const firstDelta = recordFirstAudioDelta(state, 'resp_1');
    expect(firstDelta.speechStopToAudioMs).toBeGreaterThanOrEqual(0);
    expect(state.responseTimings.resp_1.vadStoppedAt).toBe(1_000);
  });

  test('recordFirstAudioDelta returns metrics once, then null for duplicate deltas', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: null };
    recordResponseCreated(state, 'resp_1');

    const first = recordFirstAudioDelta(state, 'resp_1');
    expect(first).not.toBeNull();
    expect(typeof first.modelLatencyMs).toBe('number');
    expect(first.speechStopToAudioMs).toBeNull();

    expect(recordFirstAudioDelta(state, 'resp_1')).toBeNull();
  });

  test('recordFirstAudioDelta returns null for an untracked response id', () => {
    const state = { responseTimings: {} };
    expect(recordFirstAudioDelta(state, 'unknown_response')).toBeNull();
  });

  test('recordResponseDone clears the timing entry and reports null on a duplicate response.done', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: null };
    recordResponseCreated(state, 'resp_1');

    expect(typeof recordResponseDone(state, 'resp_1')).toBe('number');
    expect(state.responseTimings.resp_1).toBeUndefined();

    // A second response.done for the same id (duplicate/late event) must not throw or
    // resurrect a duration from stale data.
    expect(recordResponseDone(state, 'resp_1')).toBeNull();
  });

  test('recordResponseDone and recordFirstAudioDelta tolerate concurrent responses independently', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: 500 };
    recordResponseCreated(state, 'resp_a');
    recordResponseCreated(state, 'resp_b');

    recordFirstAudioDelta(state, 'resp_a');
    expect(recordResponseDone(state, 'resp_a')).not.toBeNull();
    // resp_b is untouched by resp_a's completion.
    expect(state.responseTimings.resp_b).toBeDefined();
    expect(recordFirstAudioDelta(state, 'resp_b')).not.toBeNull();
  });

  test('the opening response (spoken before the caller ever talks) omits VAD-based latencies', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: null };

    expect(recordResponseCreated(state, 'resp_opening')).toBeNull();
    const firstDelta = recordFirstAudioDelta(state, 'resp_opening');
    expect(firstDelta.speechStopToAudioMs).toBeNull();
    expect(typeof firstDelta.modelLatencyMs).toBe('number');
  });

  test('two overlapping in-flight responses each keep their own pinned VAD timestamp', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: 100 };
    recordResponseCreated(state, 'resp_a'); // pinned to vad=100

    // The caller's next utterance ends while resp_a's audio is still playing.
    state.lastSpeechStoppedAt = 900;
    recordResponseCreated(state, 'resp_b'); // pinned to vad=900

    const deltaA = recordFirstAudioDelta(state, 'resp_a');
    const deltaB = recordFirstAudioDelta(state, 'resp_b');
    expect(state.responseTimings.resp_a.vadStoppedAt).toBe(100);
    expect(state.responseTimings.resp_b.vadStoppedAt).toBe(900);
    expect(deltaA.speechStopToAudioMs).toBeGreaterThanOrEqual(deltaB.speechStopToAudioMs);
  });

  test('omits the latency rather than logging a negative value when events arrive out of order', () => {
    const state = { responseTimings: {}, lastSpeechStoppedAt: Date.now() + 60_000 };
    // A speech_stopped timestamp that is (erroneously) after "now" must not produce a negative ms.
    expect(recordResponseCreated(state, 'resp_1')).toBeNull();
  });
});

describe('twilio-voice-stream onRequestGet guard clauses', () => {
  const makeRequest = (headers = {}) => new Request('https://example.com/api/twilio-voice-stream', { headers });

  test('rejects a non-WebSocket request before touching any provider', async () => {
    const response = await onRequestGet({ request: makeRequest(), env: {} });
    expect(response.status).toBe(426);
  });

  test('rejects a WebSocket upgrade with a missing or invalid Twilio signature', async () => {
    const response = await onRequestGet({
      request: makeRequest({ Upgrade: 'websocket' }),
      env: { TWILIO_AUTH_TOKEN: 'local-test-token' },
    });
    expect(response.status).toBe(403);
  });
});
