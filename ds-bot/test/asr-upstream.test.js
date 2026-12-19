import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installDeepseekServices } from '../src/host/deepseek-services.js'
import { preparationStep, selectedSpeechProvider, speechCatalog, transcribeWave } from '../src/client/speech.js'
import { fakeContext } from './fake-ctx.js'

const TEST_TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('deepseek-services adopts upstream DSH 0.3.0 deepseek-asr provider without collision', async () => {
  let registerCalls = 0
  let preparation = { phase: 'ready' }
  const speechToText = {
    register() { registerCalls += 1; throw new Error('Speech provider already registered: deepseek-asr') },
    snapshot: () => ({
      providers: [{ id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation }],
      selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    }),
  }
  const ctx = {
    get: name => ({
      credentials: { describe: async () => ({ configured: false, writable: true }) },
      settings: { describe: () => [] },
      launchEnvironment: { get: () => undefined },
      speechToText,
    })[name],
    llm: { listConfigurableProviders: () => [] },
    on: () => () => {},
    effect: fn => fn(),
    inject: (_deps, fn) => fn({ effect: run => run() }),
  }
  const rt = { ctx, state: { prefs: {} }, teamTools: [], warn: () => {}, load: async () => {}, save: async () => {} }
  installDeepseekServices(rt)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(registerCalls, 0, 'must not call register() when upstream deepseek-asr is already present')
  const readyStatus = await rt.servicesStatus()
  assert.equal(readyStatus.speech.registered, true)
  assert.equal(readyStatus.speech.source, 'upstream')
  assert.equal(readyStatus.speech.configured, true, 'upstream ready via DeepSeek account counts as configured')
  assert.equal(readyStatus.speech.ready, true)
  assert.equal(readyStatus.speech.reason, undefined)

  // Turning DeepSeek dictation off keeps ready=true (so Settings can re-enable it) while fail-closing transcription.
  rt.state.prefs.deepseekServices = { asr: false }
  const disabledStatus = await rt.servicesStatus()
  assert.equal(disabledStatus.speech.enabled, false)
  assert.equal(disabledStatus.speech.ready, true, 'ready stays true when upstream is ready so ServicesForm can re-enable')
  assert.equal(rt.isDeepseekAsrDisabled(), true, 'upstream deepseek-asr is blocked when prefs.asr === false')
  rt.state.prefs.deepseekServices = {}

  preparation = { phase: 'unavailable', reason: 'sign-in-required' }
  const unavailableStatus = await rt.servicesStatus()
  assert.equal(unavailableStatus.speech.registered, true)
  assert.equal(unavailableStatus.speech.ready, false)
  assert.match(unavailableStatus.speech.reason, /sign-in|API key/i)

  preparation = { phase: 'failed', message: 'endpoint invalid' }
  const failedStatus = await rt.servicesStatus()
  assert.equal(failedStatus.speech.ready, false)
  assert.equal(failedStatus.speech.reason, 'endpoint invalid')
})

test('speech preparationStep terminates on unavailable and transcribeWave omits DSH 0.3.0 selection.mode', async () => {
  const unavailableCatalog = {
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'unavailable', reason: 'sign-in-required' } }],
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  }
  assert.deepEqual(preparationStep(unavailableCatalog), {
    state: 'done',
    failed: false,
    reason: 'sign-in-required',
  })

  let sent
  const speech = { transcribe: async req => { sent = req; return { ok: true, value: { text: 'ok' } } } }
  const readyAutoCatalog = {
    ...unavailableCatalog,
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
  }
  assert.equal(await transcribeWave(speech, readyAutoCatalog, new Uint8Array([1, 2, 3])), 'ok')
  assert.deepEqual(sent, { audioBase64: 'AQID', providerId: 'deepseek-asr', language: 'auto' })
  assert.equal('mode' in sent, false)

  // Null/empty providerId from auto mode with no provider is omitted rather than forwarded as null.
  await transcribeWave(speech, { ...readyAutoCatalog, selection: { mode: 'auto', providerId: null, language: '' } }, new Uint8Array([1, 2, 3]))
  assert.deepEqual(sent, { audioBase64: 'AQID' })

  // allowDeepseekAsr: false fails closed even when upstream deepseek-asr is selected.
  await assert.rejects(
    () => transcribeWave(speech, readyAutoCatalog, new Uint8Array([1, 2, 3]), undefined, { allowDeepseekAsr: false }),
    /DeepSeek speech recognition is off/,
  )

  // allowDeepseekAsr: false under DSH 0.3.0 `{ mode: 'auto', providerId: null }`:
  // selects an available non-deepseek-asr provider explicitly, or refuses when none is usable.
  let autoCalls = 0
  let lastAutoReq = null
  const autoSpeech = {
    transcribe: async (req) => {
      autoCalls += 1
      lastAutoReq = req
      return { ok: true, value: { text: 'local ok' } }
    },
  }
  const autoWithLocal = {
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'zh' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  }
  assert.equal(
    await transcribeWave(autoSpeech, autoWithLocal, new Uint8Array([1, 2, 3]), undefined, { allowDeepseekAsr: false }),
    'local ok',
  )
  assert.equal(autoCalls, 1)
  assert.deepEqual(lastAutoReq, { audioBase64: 'AQID', providerId: 'sensevoice', language: 'zh' })

  for (const [label, providers] of [
    ['only-deepseek', [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }]],
    ['unprepared-local', [{ id: 'deepseek-asr', preparation: { phase: 'unavailable' } }, { id: 'sensevoice', preparation: { phase: 'unprepared' } }]],
    ['empty-providers', []],
  ]) {
    await assert.rejects(
      () => transcribeWave(
        autoSpeech,
        { providers, selection: { mode: 'auto', providerId: null, language: 'auto' }, maxAudioBytes: 1000, maxDurationSeconds: 30 },
        new Uint8Array([1, 2, 3]),
        undefined,
        { allowDeepseekAsr: false },
      ),
      err => err?.kind === 'service' && /DeepSeek speech recognition is off/.test(err.message),
      `${label}: must fail closed when no usable non-deepseek-asr provider exists`,
    )
  }
  assert.equal(autoCalls, 1, 'refused auto transcriptions must never invoke speech.transcribe')
})

test('host channel speech-transcribe fails closed on empty/whitespace/null/auto/catalog-error when deepseek-asr is disabled', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-channel-asr-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEST_TEAM, prefs: { deepseekServices: { asr: false } } }))
  const ctx = fakeContext()
  let catalogResult = () => ({
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  })
  const transcribed = []
  const speechToText = {
    register() { throw new Error('already registered') },
    snapshot: () => ({
      providers: [{ id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } }],
      selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    }),
  }
  const speechController = {
    catalog: async () => catalogResult(),
    transcribe: async (req) => {
      transcribed.push(req)
      return { text: 'transcribed' }
    },
  }
  const baseGet = ctx.get
  ctx.get = key => {
    if (key === 'speechController') return speechController
    if (key === 'speechToText') return speechToText
    return baseGet?.(key)
  }
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return origRegister(options) }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rt.isDeepseekAsrDisabled(), true, 'precondition: upstream deepseek-asr is disabled by prefs.asr === false')

  const postTranscribe = async (payload) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'speech-transcribe', payload }),
    }))
    return res.json()
  }

  // Empty, whitespace, null, non-string, omitted, and padded deepseek-asr must all fail closed.
  for (const providerId of ['', '   ', null, 123, undefined, 'deepseek-asr', ' deepseek-asr ']) {
    const res = await postTranscribe({ audioBase64: 'AQID', ...(providerId === undefined ? {} : { providerId }) })
    assert.equal(res.ok, false, `providerId=${JSON.stringify(providerId)} must be refused`)
    assert.equal(res.error?.code, 'bot/refused')
  }

  // DSH 0.3.0 auto mode with providerId: null and no usable non-deepseek-asr alternative fails closed.
  catalogResult = () => ({
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'unprepared' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'auto' },
  })
  for (const payload of [
    { audioBase64: 'AQID' },
    { audioBase64: 'AQID', providerId: '' },
    { audioBase64: 'AQID', providerId: '   ' },
    { audioBase64: 'AQID', providerId: null },
  ]) {
    const res = await postTranscribe(payload)
    assert.equal(res.ok, false, `auto/null without usable fallback must be refused for ${JSON.stringify(payload)}`)
    assert.equal(res.error?.code, 'bot/refused')
  }

  // Catalog failure (thrown rejection or `{ ok: false }`) must also fail closed.
  catalogResult = () => { throw new Error('catalog boom') }
  let res = await postTranscribe({ audioBase64: 'AQID' })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')

  catalogResult = () => ({ ok: false, error: { message: 'unavailable' } })
  res = await postTranscribe({ audioBase64: 'AQID', providerId: '' })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')

  assert.equal(transcribed.length, 0, 'none of the refused requests may reach speechController.transcribe')

  // When auto/null has a concrete usable non-deepseek-asr provider, write it back onto req.providerId.
  catalogResult = () => ({
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'unavailable' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'auto' },
  })
  res = await postTranscribe({ audioBase64: 'AQID', providerId: '   ', language: ' zh ' })
  assert.equal(res.ok, true)
  assert.deepEqual(transcribed.at(-1), { audioBase64: 'AQID', providerId: 'sensevoice', language: 'zh' })

  // Explicit non-deepseek-asr providerId (with surrounding spaces) passes through trimmed.
  res = await postTranscribe({ audioBase64: 'AQID', providerId: ' sensevoice ' })
  assert.equal(res.ok, true)
  assert.deepEqual(transcribed.at(-1), { audioBase64: 'AQID', providerId: 'sensevoice' })
})

test('speechCatalog and selectedSpeechProvider support DSH 0.3.0 auto selection and honor allowDeepseekAsr=false', async () => {
  const autoCatalog = {
    selection: { mode: 'auto', providerId: null, language: null },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
  }
  const speech = { catalog: async () => ({ ok: true, value: autoCatalog }) }
  assert.equal(selectedSpeechProvider(autoCatalog)?.id, 'deepseek-asr')
  assert.equal(selectedSpeechProvider(autoCatalog, { allowDeepseekAsr: false })?.id, 'sensevoice')
  assert.equal((await speechCatalog(speech)).usable, true)
  assert.equal((await speechCatalog(speech, { allowDeepseekAsr: false })).usable, true)

  const deepseekOnly = {
    selection: { mode: 'auto', providerId: null },
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
  }
  const onlySpeech = { catalog: async () => ({ ok: true, value: deepseekOnly }) }
  assert.equal((await speechCatalog(onlySpeech, { allowDeepseekAsr: false })).usable, false)
})

test('speech auto mode falls back from deepseek-asr to local ready recognizer when allowDeepseekAsr is false', async () => {
  const catalog = {
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
      { id: 'sensevoice', preparation: { phase: 'downloading', completedBytes: 1, totalBytes: 2 } },
    ],
  }
  assert.equal(selectedSpeechProvider(catalog)?.id, 'deepseek-asr')
  assert.equal(selectedSpeechProvider(catalog, { allowDeepseekAsr: false })?.id, 'sensevoice')
  assert.equal(preparationStep(catalog).state, 'done')
  assert.equal(preparationStep(catalog).reason, 'sign-in-required')
  assert.equal(preparationStep(catalog, { allowDeepseekAsr: false }).state, 'waiting')
  assert.equal(preparationStep(catalog, { allowDeepseekAsr: false }).pct, 50)
})
