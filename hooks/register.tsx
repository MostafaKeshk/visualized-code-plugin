import type { EngineInterface, Register } from 'claude-code'
import type { VcStatus } from '../types'
import { DEV_ENGINE } from './dev'

// visualized-code for Claude Code: every plan, answer and edit becomes a journey on a live map
// of the project (a local website the engine serves). Claude plans first; the developer reviews
// the plan on the map (or approves it here), then follows the edits there.

const urlRef = { plugin: 'visualized-code', key: 'url' } as const
const approvedRef = { plugin: 'visualized-code', key: 'approved' } as const
const statusRef = { plugin: 'visualized-code', key: 'status' } as const

const PLAN_TOOL = 'mcp__visualized-code__plan'
const FLOW_TOOL = 'mcp__visualized-code__flow'
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
/** messages this plugin sends when a plan is approved start with this, so the approval holds for that turn */
const APPROVED = '[visualized-code] The developer approved the plan'

const RULES = `The developer follows your work on a live map of the project (visualized-code) so they understand every change. Follow these rules:
1. Before changing any file, plan. Read what you need, then call ${PLAN_TOOL} with every file you will add, change or delete. For each step give: what that part of the code is and what will change in it (explain), why this way (why), a sketch (signatures or the shape of the change, not the full code), the lines it touches if the file exists, and usedBy (files that use the code you will change). A small fix gets a one-step plan. Then end your turn with one short line saying the plan is ready. Do not edit files until a message says the plan was approved: edits are refused until then.
2. After approval, follow the plan in its order. If you must touch a file the plan did not list, do it, and say why in the sentence before that edit.
3. Right before each Edit or Write call, write ONE short sentence: what this edit does and why. It is shown under the edit.
4. When the developer asks how something works or what some code does and you will not change anything, read the code, call ${FLOW_TOOL} with the steps through the code in the order it runs (file, exact line numbers, what happens there, example values), then answer.`

const PLAN_SCHEMA = {
  type: 'object',
  required: ['title', 'summary', 'steps'],
  properties: {
    title: { type: 'string', description: 'Short name of the change, e.g. "Remove items from the cart".' },
    summary: { type: 'string', description: 'How you will solve it, in 2-4 plain sentences.' },
    steps: {
      type: 'array',
      description: 'One step per file, in the order you will do them.',
      items: {
        type: 'object',
        required: ['file', 'action', 'title', 'explain', 'why'],
        properties: {
          file: { type: 'string', description: 'Path relative to the project root.' },
          action: { type: 'string', enum: ['add', 'change', 'delete'] },
          title: { type: 'string', description: 'What this step does, in a few words.' },
          explain: { type: 'string', description: 'What this part of the code is and what will change in it. Markdown.' },
          why: { type: 'string', description: 'Why this way, and not another.' },
          sketch: { type: 'string', description: 'Signatures or the shape of the change: not the full code.' },
          startLine: { type: 'integer', description: 'First line the change touches, if the file exists.' },
          endLine: { type: 'integer' },
          usedBy: { type: 'array', items: { type: 'string' }, description: 'Files that use the code this step changes.' },
        },
      },
    },
  },
}

const FLOW_SCHEMA = {
  type: 'object',
  required: ['title', 'steps'],
  properties: {
    title: { type: 'string', description: 'The question, as a short title.' },
    example: { type: 'string', description: 'One concrete example the steps follow, e.g. "adding 2 apples to an empty cart".' },
    steps: {
      type: 'array',
      description: 'The code that answers it, in the order it runs.',
      items: {
        type: 'object',
        required: ['file', 'startLine', 'endLine', 'title', 'explain'],
        properties: {
          file: { type: 'string', description: 'Path relative to the project root.' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
          title: { type: 'string' },
          explain: { type: 'string', description: 'What happens here and why. Markdown.' },
          data: {
            type: 'array',
            description: 'Example values at this step, like a debugger watch list.',
            items: { type: 'object', required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } },
          },
        },
      },
    },
  },
}

// ---------------------------------------------------------------- state
// $.state keeps values across reloads and redraws the line above the prompt when they change.
// Older Claude Code builds have no $.state: there the values live in this module instead.

type Values = { url: string; approved: boolean; status: VcStatus | null }
const local: Partial<Values> = {}

async function getUrl($: EngineInterface): Promise<string> {
  try { return (await $.state.get(urlRef)).value ?? '' } catch { return local.url ?? '' }
}
async function setUrl($: EngineInterface, v: string): Promise<void> {
  local.url = v
  try { await $.state.set(urlRef, v) } catch { /* kept in the module */ }
}
async function getApproved($: EngineInterface): Promise<boolean> {
  try { return (await $.state.get(approvedRef)).value ?? false } catch { return local.approved ?? false }
}
async function setApproved($: EngineInterface, v: boolean): Promise<void> {
  local.approved = v
  try { await $.state.set(approvedRef, v) } catch { /* kept in the module */ }
}
async function getStatus($: EngineInterface): Promise<VcStatus | null> {
  try { return (await $.state.get(statusRef)).value ?? null } catch { return local.status ?? null }
}

// ---------------------------------------------------------------- talking to the engine

async function engineUrl($: EngineInterface): Promise<string> {
  return getUrl($)
}

async function call($: EngineInterface, route: string, body?: unknown): Promise<Record<string, unknown> | null> {
  const url = await engineUrl($)
  if (!url) return null
  try {
    const r = await $.http.fetch(url + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: 8000,
    })
    const parsed = JSON.parse(r.text || '{}') as Record<string, unknown>
    return r.ok ? parsed : { error: String(parsed.error ?? r.status) }
  } catch {
    return null
  }
}

/** Start this project's map in the background (or find the one already running). */
async function startEngine($: EngineInterface): Promise<string> {
  const root = await $.session.root()
  let env: Record<string, string> = {}
  try { env = await $.process.hookEnv() } catch { /* older Claude Code: no plugin root, use the dev engine */ }
  const pluginRoot = env.CLAUDE_PLUGIN_ROOT ?? ''
  const candidates = [pluginRoot ? pluginRoot + '/engine/cli.js' : '', DEV_ENGINE].filter(Boolean)
  for (const cli of candidates) {
    if (!(await $.fs.exists(cli))) continue
    const r = await $.process.run(['node', cli, root, '--background'], { timeoutMs: 20000 })
    const url = r.stdout.trim().split(/\r?\n/).pop() ?? ''
    if (r.exitCode === 0 && url.startsWith('http')) {
      await setUrl($, url)
      return url
    }
  }
  return ''
}

async function readOrNull($: EngineInterface, file: string): Promise<string | null> {
  try {
    return await $.fs.read(file)
  } catch {
    return null
  }
}

function detailOf(input: Record<string, unknown>): string {
  const v = input.file_path ?? input.notebook_path ?? input.path ?? input.pattern ?? input.command ?? input.url ?? input.description ?? input.title ?? ''
  return String(v).replace(/\s+/g, ' ').slice(0, 200)
}

/** Send the answer so far (text and tool calls since the last prompt) to the website's chat. */
async function syncParts($: EngineInterface): Promise<void> {
  const rows = await $.session.messages()
  let start = rows.length
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!
    if (r.role === 'user' && r.text.trim() && !(r.toolResults && r.toolResults.length)) { start = i + 1; break }
  }
  const parts: ({ kind: 'text'; text: string } | { kind: 'tool'; name: string; detail: string })[] = []
  for (const r of rows.slice(start)) {
    if (r.role !== 'assistant') continue
    if (r.text.trim()) parts.push({ kind: 'text', text: r.text.trim() })
    for (const t of r.toolUses) parts.push({ kind: 'tool', name: t.tool, detail: detailOf(t.input) })
  }
  await call($, '/api/cc/parts', { parts })
}

/** The sentence Claude wrote right before the edit: shown under it on the map. */
async function lastSentence($: EngineInterface): Promise<string> {
  const rows = await $.session.messages()
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!
    if (r.role === 'user' && r.text.trim() && !(r.toolResults && r.toolResults.length)) break
    if (r.role === 'assistant' && r.text.trim()) return r.text.trim().split(/\n+/).filter(Boolean).pop() ?? ''
  }
  return ''
}

async function setStatus($: EngineInterface, st: VcStatus | null): Promise<void> {
  const was = await getStatus($)
  if (JSON.stringify(was) === JSON.stringify(st)) return
  local.status = st
  try { await $.state.set(statusRef, st) } catch {
    try { await $.ui.invalidate('ui.render') } catch { /* nothing to redraw */ }
  }
}

/** Pick up what the website asked for: a prompt typed there, or a plan decision. */
async function poll($: EngineInterface): Promise<void> {
  const r = await call($, '/api/cc/poll')
  if (!r) { await setStatus($, null); return }
  await setStatus($, (r.status as VcStatus) ?? null)
  const messages = (r.messages as { kind: string; text?: string; title?: string; feedback?: string }[]) ?? []
  for (const m of messages) {
    if (m.kind === 'prompt' && m.text) {
      await $.prompt.submit({ text: m.text })
    } else if (m.kind === 'approved') {
      await setApproved($, true)
      await $.prompt.submit({ text: `${APPROVED} "${m.title}" on the map. Start coding it now, following its steps in order.` })
    } else if (m.kind === 'changes') {
      await $.prompt.submit({ text: `[visualized-code] The developer asked for changes to the plan "${m.title}":\n\n${m.feedback || '(no details)'}\n\nRevise the plan and call ${PLAN_TOOL} again.` })
    }
  }
}

async function approveHere($: EngineInterface, id: string, title: string): Promise<void> {
  await call($, '/api/cc/decide', { id, decision: 'approve' })
  await setApproved($, true)
  await $.prompt.submit({ text: `${APPROVED} "${title}" in Claude Code. Start coding it now, following its steps in order.`, consent: 'Pressed Approve on the plan' })
  await poll($)
}

// ---------------------------------------------------------------- hooks

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'plan',
      description: 'Show your plan on the developer\'s project map before changing any file. Required before every change: file edits are refused until the developer approves a plan.',
      inputSchema: PLAN_SCHEMA,
    })
    await $.tool.register({
      name: 'flow',
      description: 'Show the answer to a question about the code as a step-by-step journey on the developer\'s project map: the code involved, in the order it runs, with example values.',
      inputSchema: FLOW_SCHEMA,
      isReadOnly: true,
    })
    await $.command.register({ name: 'map', description: 'Show the link to this project\'s visualized-code map' })
    const url = await startEngine($)
    if (url) {
      await call($, '/api/cc/hello', {})
      await poll($)
      $.clock.every(1500, () => { void poll($) })
    } else {
      $.ui.toast('visualized-code: the map could not start, so Claude works as usual.')
    }
    return next(e)
  })

  on('command.run', { command: 'map' }, async ($, e) => {
    const url = (await engineUrl($)) || (await startEngine($))
    return { text: url ? `The map for this project: ${url}` : 'The map is not running.' }
  })

  // a new request needs its own plan (the approval message itself keeps it); the rules ride along with each prompt
  on('prompt.submit', async ($, e, next) => {
    if (!(await engineUrl($))) return next(e)
    await setApproved($, e.text.startsWith(APPROVED))
    await call($, '/api/cc/prompt', { text: e.text })
    return next({ ...e, context: [...(e.context ?? []), RULES] })
  })

  on('tool.call', { tool: PLAN_TOOL }, async ($, e) => {
    const { tool, tool_use_id, agentId, requestMeta, ...input } = e
    const r = await call($, '/api/cc/plan', input)
    if (!r || r.error) return { result: `The plan could not be shown: ${r?.error ?? 'the map is not running'}. Fix it and call ${PLAN_TOOL} again.` }
    await setApproved($, false)
    await poll($)
    void syncParts($)
    return { result: `The plan is on the map (${String(r.url)}). The developer reviews it there or approves it in Claude Code. Stop now: end your turn with one short line saying the plan is ready for review. Do not edit any file until a message says the plan was approved.` }
  })

  on('tool.call', { tool: FLOW_TOOL }, async ($, e) => {
    const { tool, tool_use_id, agentId, requestMeta, ...input } = e
    const r = await call($, '/api/cc/flow', input)
    if (!r || r.error) return { result: `The flow could not be shown: ${r?.error ?? 'the map is not running'}. Answer in text.` }
    void syncParts($)
    return { result: `The flow is on the map (${String(r.url)}). Now answer the question in text.` }
  })

  // every edit: refused until a plan is approved; recorded before → after for the replay
  on('tool.call', async ($, e, next) => {
    if (!EDIT_TOOLS.includes(e.tool) || !(await engineUrl($))) return next(e)
    if (!(await getApproved($))) {
      return { deny: `visualized-code: this project reviews a plan before any change. Call ${PLAN_TOOL} with your plan, then end your turn and wait for approval.` }
    }
    const input = e as unknown as Record<string, unknown>
    const file = String(input.file_path ?? input.notebook_path ?? '')
    const before = file ? await readOrNull($, file) : null
    const why = await lastSentence($)
    const ran = await next(e)
    if (file && !('deny' in ran && ran.deny)) {
      const after = await readOrNull($, file)
      if (after !== null && after !== before) {
        await call($, '/api/cc/edit', { id: e.tool_use_id, file, tool: e.tool, before, after, why })
      }
    }
    void syncParts($)
    return ran
  })

  on('turn.complete', async ($, e, next) => {
    if (await engineUrl($)) {
      await syncParts($)
      await call($, '/api/cc/end', { status: 'done' })
      await poll($)
    }
    return next(e)
  })

  // one line above the prompt: a plan waiting for approval, or edits waiting to be followed
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const st = await getStatus($)
    if (!st) return next(e)
    if (st.pendingPlan) {
      const plan = st.pendingPlan
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="warning">●</Text>
          <Text>Plan ready: {plan.title} · {plan.steps} step{plan.steps === 1 ? '' : 's'}</Text>
          <Link href={st.url} label="Review on the map" />
          <Button key="approve" label="Approve" variant="primary" onPress={() => approveHere($, plan.id, plan.title)} />
        </Box>
      )
    }
    if (st.toReview) {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="warning">●</Text>
          <Text>Answer {st.toReview.turn + 1}: {st.toReview.count} edit{st.toReview.count === 1 ? '' : 's'} to follow</Text>
          <Link href={st.url} label="Open the map" />
        </Box>
      )
    }
    return (
      <Box flexDirection="row" gap={1}>
        <Text dimColor>Map</Text>
        <Link href={st.url} label={st.url} />
      </Box>
    )
  })
}
