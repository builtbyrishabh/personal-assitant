import { setTimeout as delay } from 'node:timers/promises'
import { Daytona, type Sandbox } from '@daytona/sdk'
import { logger } from '@trigger.dev/sdk'
import { tool } from 'ai'
import { z } from 'zod'

const coordinate = z.number().int().nonnegative()
const position = { x: coordinate, y: coordinate }
const inputSchema = z.object({
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('screenshot') }),
    z.object({
      type: z.literal('open_url'),
      url: z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
        const url = new URL(value)
        return !url.username && !url.password
      }, 'Use an HTTP or HTTPS URL without credentials.'),
    }),
    z.object({ type: z.literal('click'), ...position, button: z.enum(['left', 'right', 'double']) }),
    z.object({ type: z.literal('drag'), ...position, toX: coordinate, toY: coordinate }),
    z.object({ type: z.literal('type_text'), text: z.string().min(1).max(4000) }),
    z.object({ type: z.literal('press'), keys: z.string().min(1).max(50).describe('A key or shortcut such as enter or ctrl+l.') }),
    z.object({
      type: z.literal('scroll'),
      ...position,
      direction: z.enum(['up', 'down']),
      ticks: z.number().int().min(1).max(20),
    }),
  ]),
})

export const computerUseTool = tool({
  description: 'See and control an isolated graphical desktop. Use when the task needs browser or desktop interaction. The first call starts the desktop. Each call performs one action and returns a screenshot. Start with open_url for a known web address or screenshot for the desktop. Use coordinates from the latest screenshot.',
  inputSchema,
})

async function performAction(sandbox: Sandbox, action: z.infer<typeof inputSchema>['action']) {
  const { mouse, keyboard } = sandbox.computerUse

  switch (action.type) {
    case 'screenshot':
      return
    case 'open_url': {
      // The default snapshot needs Chromium's inner sandbox disabled. The browser stays inside Daytona.
      const result = await sandbox.process.executeCommand(
        'DISPLAY=:0 chromium --no-sandbox --no-first-run --disable-dev-shm-usage --disable-quic --start-maximized "$PERSONAL_AGENT_URL" >/tmp/personal-agent-chromium.log 2>&1 </dev/null &',
        undefined,
        { PERSONAL_AGENT_URL: new URL(action.url).href },
        5,
      )
      if (result.exitCode !== 0) throw new Error('Could not open Chromium')
      return
    }
    case 'click':
      await mouse.click(action.x, action.y, action.button === 'right' ? 'right' : 'left', action.button === 'double')
      return
    case 'drag':
      await mouse.drag(action.x, action.y, action.toX, action.toY)
      return
    case 'type_text':
      await keyboard.type(action.text)
      return
    case 'press':
      await keyboard.hotkey(action.keys)
      return
    case 'scroll':
      await mouse.scroll(action.x, action.y, action.direction, action.ticks)
      return
  }
}

export function createComputerSession() {
  let sandbox: Sandbox | undefined
  let startup: Promise<Sandbox> | undefined
  let cleanup: Promise<void> | undefined
  // Only the action status enters the transcript. Images are available to the model for this turn.
  const screenshots = new Map<string, string>()

  async function startDesktop(apiKey: string) {
    const client = new Daytona({
      apiKey,
      apiUrl: process.env.DAYTONA_APP_URL?.trim() || undefined,
      requestTimeoutMs: 8_000,
    })
    sandbox = await client.create({ ephemeral: true, autoStopInterval: 3 }, { timeout: 25 })
    await sandbox.computerUse.start()
    return sandbox
  }

  function getDesktop() {
    const apiKey = process.env.DAYTONA_API_KEY?.trim()
    if (!apiKey) throw new Error('Computer use is unavailable in this environment.')
    return startup ??= startDesktop(apiKey)
  }

  return {
    getDesktop,
    hasStarted: () => startup !== undefined,
    close() {
      if (!startup) return
      return cleanup ??= startup.catch(() => undefined).then(async () => {
        if (sandbox) await sandbox.delete(6)
      }).catch(() => {
        logger.warn('Computer sandbox cleanup failed')
      })
    },
    tool: tool({
      ...computerUseTool,
      async execute({ action }, { abortSignal, toolCallId }) {
        abortSignal?.throwIfAborted()
        let desktopReady = false
        let actionCompleted = false
        try {
          const desktop = await getDesktop()
          desktopReady = true
          abortSignal?.throwIfAborted()
          await performAction(desktop, action)
          actionCompleted = true
          if (action.type !== 'screenshot') {
            await delay(action.type === 'open_url' ? 1500 : 350, undefined, { signal: abortSignal })
          }
          abortSignal?.throwIfAborted()
          const { screenshot } = await desktop.computerUse.screenshot.takeCompressed({
            format: 'jpeg', quality: 82, showCursor: true,
          })
          if (!screenshot) throw new Error('Empty screenshot')
          screenshots.set(toolCallId, screenshot)
          return 'Desktop screenshot captured.'
        } catch {
          abortSignal?.throwIfAborted()
          if (!startup) return 'Computer use is unavailable in this environment.'
          logger.warn('Computer use failed', { action: action.type, desktopReady, actionCompleted })
          if (!desktopReady) return 'The desktop could not start for this turn.'
          if (actionCompleted && action.type !== 'screenshot') {
            return 'The action was sent, but the screenshot failed. Inspect the desktop before repeating the action.'
          }
          return 'Could not complete this computer action. Take a screenshot before trying again.'
        }
      },
      toModelOutput({ output, toolCallId }) {
        const screenshot = screenshots.get(toolCallId)
        if (!screenshot) return { type: 'text', value: output }
        return {
          type: 'content',
          value: [{ type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: screenshot } }],
        }
      },
    }),
  }
}
