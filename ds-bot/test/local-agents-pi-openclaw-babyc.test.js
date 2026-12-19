import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ENGINES, signInFor } from '../src/host/local-agents/engines.js'
import { AGENT_BADGES, agentAvatar, badgeOf } from '../src/shared/agent-routes.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const makeEngine = (spec) => new AcpEngine('local-test', { ...spec, command: process.execPath }, { findExecutable: path => path })

test('Pi, OpenClaw and BabyC are built-in ACP engines with badges and sign-in hints', () => {
  const expected = {
    'local-pi': { name: 'Pi', command: 'pi-acp', args: [] },
    'local-openclaw': { name: 'OpenClaw', command: 'openclaw', args: ['acp'] },
    'local-babyc': { name: 'BabyC', command: 'babyc', args: ['acp'] },
  }
  for (const [route, want] of Object.entries(expected)) {
    const spec = ENGINES[route]
    assert.ok(spec, `${route} is registered`)
    assert.equal(spec.kind, 'acp')
    assert.equal(spec.name, want.name)
    assert.equal(spec.command, want.command)
    assert.deepEqual(spec.args, want.args)
    assert.ok(typeof spec.signIn === 'string' && spec.signIn.length > 0, `${route} signIn`)
    assert.equal(signInFor(spec, `/usr/local/bin/${spec.command}`), spec.signIn)
    const cli = route.replace(/^local-/, '')
    assert.ok(Array.isArray(AGENT_BADGES[cli]), `${route} badge`)
    assert.deepEqual(badgeOf(route), AGENT_BADGES[cli])
    assert.ok(agentAvatar(route)?.image?.startsWith('data:image/'), `${route} avatar`)
  }
  assert.equal(ENGINES['local-pi'].signIn, 'pi-acp --terminal-login')
  assert.equal(ENGINES['local-openclaw'].signIn, 'openclaw onboard')
  assert.equal(ENGINES['local-babyc'].signIn, 'babyc auth login')
  assert.equal(ENGINES['local-babyc'].canonicalCwd, true)
  assert.equal(ENGINES['local-pi'].canonicalCwd, undefined)
})

test('canonicalCwd engines open ACP sessions with the real working directory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-pi-openclaw-babyc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = join(dir, 'link')
  symlinkSync(dir, link, 'dir')
  const record = join(dir, 'requests.jsonl')
  writeFileSync(record, '')
  const spec = { ...ENGINES['local-babyc'], command: process.execPath, args: [FIXTURE, '--record', record] }
  const engine = makeEngine(spec)
  t.after(() => engine.close())
  const session = await engine.open('s-babyc', { cwd: link })
  assert.equal(session.acpSessionId.startsWith('acp-'), true)
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const opened = calls.find(call => call.method === 'session/new')
  assert.equal(opened.params.cwd, realpathSync(dir))
  assert.notEqual(opened.params.cwd, link)
})

test('engines without canonicalCwd still pass the resolved working directory unchanged', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-pi-openclaw-plain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = join(dir, 'link')
  symlinkSync(dir, link, 'dir')
  const record = join(dir, 'requests.jsonl')
  writeFileSync(record, '')
  const engine = makeEngine({ ...ENGINES['local-pi'], command: process.execPath, args: [FIXTURE, '--record', record] })
  t.after(() => engine.close())
  await engine.open('s-pi', { cwd: link })
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.find(call => call.method === 'session/new').params.cwd, link)
})
