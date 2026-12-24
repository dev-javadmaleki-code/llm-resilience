/**
 * LangChain adapter tests. `@langchain/core` is installed as a dev
 * dependency (and an optional peer dependency for consumers), so these tests
 * exercise the REAL LangChain interfaces against a scripted transport — no
 * network, fully deterministic.
 */
import { describe, expect, it } from 'vitest'
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages'
import { StringOutputParser } from '@langchain/core/output_parsers'

import { ReliableChatModel } from '../../src/langchain/index.js'
import { openAiText, sequence, scriptedTransport } from '../fixtures/transports.js'
import { deployment } from '../fixtures/transports.js'
import { createReliableClient } from '../../src/index.js'
import { AllDeploymentsFailedError } from '../../src/index.js'

function modelFor(transport: Parameters<typeof createReliableClient>[0]['transport']) {
  return new ReliableChatModel({
    client: createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.openaiBackup],
      policies: { routing: { mode: 'fixed', pinDeploymentId: 'openai-primary' } },
      transport,
    }),
  })
}

describe('ReliableChatModel (LangChain adapter)', () => {
  it('serves invoke() through the reliable client', async () => {
    const model = modelFor(
      scriptedTransport({
        match: 'api.openai.com',
        respond: () => openAiText('the sky scatters blue light'),
      })
    )
    // LangChain 1.x invoke returns an AIMessage
    const answer = await model.invoke('Why is the sky blue?')
    expect(answer.content).toBe('the sky scatters blue light')
    expect(model.lastResult?.text).toBe('the sky scatters blue light')
  })

  it('converts the LangChain message roles to the client request', async () => {
    const seen: string[] = []
    const model = modelFor(
      scriptedTransport({
        match: 'api.openai.com',
        respond: (request) => {
          const body = JSON.parse(request.body as string) as { messages: Array<{ role: string }> }
          seen.push(...body.messages.map((m) => m.role))
          return openAiText('mapped')
        },
      })
    )
    await model.invoke([
      new SystemMessage('be terse'),
      new HumanMessage('hi'),
      new AIMessage('hello'),
      new HumanMessage('what is 2+2?'),
    ])
    expect(seen).toEqual(['system', 'user', 'assistant', 'user'])
  })

  it('flattens complex content blocks to text', async () => {
    const model = modelFor(
      scriptedTransport({ match: 'api.openai.com', respond: () => openAiText('ok') })
    )
    const answer = await model.invoke([
      new HumanMessage({
        content: [
          { type: 'text', text: 'part one ' },
          { type: 'text', text: 'part two' },
        ],
      }),
    ])
    expect(answer.content).toBe('ok')
  })

  it('rejects unsupported message kinds fast (tool messages)', async () => {
    const model = modelFor(
      scriptedTransport({ match: 'api.openai.com', respond: () => openAiText('unreachable') })
    )
    await expect(
      model.invoke([
        new HumanMessage('hi'),
        new ToolMessage({ content: 'tool output', tool_call_id: 'c1' }),
      ])
    ).rejects.toThrow(/ToolMessage/)
  })

  it('fails over mid-conversation exactly like the raw client', async () => {
    // primary answers once, then fails twice with 500 — backup takes over.
    // Retries after a sent request require a replay-safety declaration.
    const model = new ReliableChatModel({
      requestDefaults: { idempotency: 'replayable' },
      client: createReliableClient({
        deployments: [deployment.openaiPrimary, deployment.openaiBackup],
        policies: { routing: { mode: 'fixed', pinDeploymentId: 'openai-primary' } },
        transport: scriptedTransport(
          {
            match: 'api.openai.com',
            respond: sequence(openAiText('primary answer'), {
              status: 500,
              body: JSON.stringify({ error: { message: 'boom' } }),
            }),
          },
          { match: 'backup.example.com', respond: () => openAiText('backup answer') }
        ),
      }),
    })
    const first = await model.invoke('first question')
    expect(first.content).toBe('primary answer')
    const second = await model.invoke('second question')
    expect(second.content).toBe('backup answer')
    expect(model.lastResult?.deploymentId).toBe('openai-backup')
  })

  it('surfaces AllDeploymentsFailedError when everything is down', async () => {
    const model = modelFor(
      scriptedTransport({
        match: '',
        respond: () => ({ status: 500, body: JSON.stringify({ error: { message: 'down' } }) }),
      })
    )
    await expect(model.invoke('hello?')).rejects.toBeInstanceOf(AllDeploymentsFailedError)
  })

  it('propagates the caller’s AbortSignal into the client', async () => {
    const model = modelFor(
      scriptedTransport({ match: 'api.openai.com', respond: () => openAiText('late') })
    )
    const controller = new AbortController()
    controller.abort()
    await expect(model.invoke('hello', { signal: controller.signal })).rejects.toThrow()
  })

  it('requires either a client or a config', () => {
    expect(() => new ReliableChatModel({} as never)).toThrow(TypeError)
  })

  it('works inside LangChain runnable composition (pipe + batch)', async () => {
    const model = modelFor(
      scriptedTransport({ match: 'api.openai.com', respond: () => openAiText('piped') })
    )
    // canonical composition: model |> StringOutputParser |> lambda
    const chain = model
      .pipe(new StringOutputParser())
      .pipe((output: string) => output.toUpperCase())
    expect(await chain.invoke('hello')).toBe('PIPED')
    const answers = await model.batch(['one', 'two'])
    expect(answers.map((a) => a.content)).toEqual(['piped', 'piped'])
  })
})
