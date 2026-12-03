import { runs, tasks } from '@trigger.dev/sdk'
import { Hono } from 'hono'
import type { testAiReply } from './trigger/test-ai-reply.js'

const app = new Hono()
const unavailableReply = 'I couldn’t generate a reply. Please try again.'

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

app.get('/test/ai', async (c) => {
  c.header('Cache-Control', 'no-store')
  if (c.req.method === 'HEAD') {
    c.header('Allow', 'GET')
    return c.body(null, 405)
  }

  const message = c.req.query('message')?.trim()
  if (!message || message.length > 1_000) {
    return c.json({ error: 'Provide a message between 1 and 1,000 characters.' }, 400)
  }

  const timeout = AbortSignal.timeout(25_000)
  const signal = AbortSignal.any([timeout, c.req.raw.signal])
  try {
    const handle = await tasks.trigger<typeof testAiReply>('test-ai-reply', { message }, { ttl: '20s' })
    for await (const run of runs.subscribeToRun(handle, { signal, skipColumns: ['payload'] })) {
      if (!run.isCompleted) continue
      if (run.isSuccess && run.output) return c.json(run.output)

      console.error('AI test task failed', { runId: run.id, status: run.status })
      return c.json({ error: unavailableReply }, 502)
    }
  } catch (error) {
    console.error('AI test request failed', {
      error: error instanceof Error ? error.name : 'UnknownError',
    })
  }

  if (timeout.aborted) return c.json({ error: 'AI reply timed out.' }, 504)
  return c.json({ error: unavailableReply }, 502)
})

export default app
