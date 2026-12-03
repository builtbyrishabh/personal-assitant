import { openai } from '@ai-sdk/openai'
import { task } from '@trigger.dev/sdk'
import { generateText } from 'ai'

export const testAiReply = task({
  id: 'test-ai-reply',
  retry: { maxAttempts: 1 },
  run: async ({ message }: { message: string }, { signal }) => {
    const { text } = await generateText({
      model: openai('gpt-6-luna'),
      instructions: 'Reply to the message in concise plain text.',
      prompt: message,
      reasoning: 'none',
      maxOutputTokens: 256,
      maxRetries: 0,
      timeout: 8_000,
      abortSignal: signal,
      providerOptions: { openai: { store: false } },
    })
    const reply = text.trim()
    if (!reply) throw new Error('The model returned an empty reply')
    return { reply }
  },
})
