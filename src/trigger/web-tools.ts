import { logger } from '@trigger.dev/sdk'
import { tool } from 'ai'
import { Firecrawl, SdkError } from 'firecrawl'
import { z } from 'zod'

const requestTimeout = 8_000
const maxContentLength = 12_000
const searchInput = z.object({
  query: z.string().trim().min(1).max(600),
})

async function withFirecrawl<T>(signal: AbortSignal | undefined, request: (client: Firecrawl) => Promise<T>) {
  signal?.throwIfAborted()
  const apiKey = process.env.FIRECRAWL_API_KEY?.trim()
  if (!apiKey) return { error: 'Web access is not configured.' }

  try {
    // The SDK counts the initial request in maxRetries.
    return await request(new Firecrawl({ apiKey, timeoutMs: 10_000, maxRetries: 1 }))
  } catch (error) {
    signal?.throwIfAborted()
    const status = error instanceof SdkError ? error.status : undefined
    logger.warn('Web tool request failed', { status })
    return { error: 'The web request failed. Try a different source.' }
  }
}

export const webTools = {
  search_web: tool({
    description: 'Find public web sources for current facts, research, or verification when you do not already have a URL.',
    inputSchema: searchInput,
    execute: ({ query }, { abortSignal }) => withFirecrawl(abortSignal, async (client) => {
      const result = await client.search(query, { sources: ['web'], limit: 5, timeout: requestTimeout })
      return {
        results: (result.web ?? []).flatMap((hit) => 'url' in hit ? [{
          url: hit.url,
          title: hit.title,
          description: hit.description,
        }] : []),
      }
    }),
  }),

  read_web_page: tool({
    description: 'Read the main content of a known public URL, including a link the user provided or a promising search result.',
    inputSchema: z.object({
      url: z.url({ protocol: /^https?$/ }).refine((value) => {
        const url = new URL(value)
        return !url.username && !url.password
      }, 'Use an HTTP or HTTPS URL without credentials.'),
    }),
    execute: ({ url }, { abortSignal }) => withFirecrawl(abortSignal, async (client) => {
      const page = await client.scrape(url, {
        formats: ['markdown'],
        onlyMainContent: true,
        timeout: requestTimeout,
        autoResume: false,
      })
      if (!page.markdown?.trim() || (page.metadata?.statusCode ?? 200) >= 400) {
        return { error: 'The page did not return readable content.' }
      }

      return {
        url: page.metadata?.url ?? page.metadata?.sourceURL ?? url,
        title: page.metadata?.title,
        content: page.markdown.slice(0, maxContentLength),
        truncated: page.markdown.length > maxContentLength,
      }
    }),
  }),

  find_data_source: tool({
    description: 'Find structured data providers for live records such as job listings, prices, and availability. Returns provider and capability names, input contracts, and credit costs.',
    inputSchema: searchInput,
    execute: ({ query }, { abortSignal }) => withFirecrawl(abortSignal, async (client) => {
      const result = await client.search(query, {
        sources: ['alexandria'],
        toolDetail: 'full',
        limit: 3,
        timeout: requestTimeout,
      })
      return {
        sources: (result.tools ?? []).slice(0, 3).map((source) => ({
          provider: source.provider,
          capability: source.capability,
          description: source.description,
          options: source.options,
          requiresOneOf: source.requiresOneOf,
          creditsCost: source.creditsCost,
          perRecord: source.perRecord,
        })),
      }
    }),
  }),

  query_data_source: tool({
    description: 'Retrieve records from a read-only provider capability returned by find_data_source. Use the exact provider, capability, and options from its contract.',
    inputSchema: z.object({
      provider: z.string().min(1),
      capability: z.string().min(1),
      options: z.object({}).catchall(z.json()),
    }),
    execute: (input, { abortSignal }) => withFirecrawl(abortSignal, async (client) => {
      const result = await client.scrape({ alexandria: input, timeout: requestTimeout })
      const item = result.alexandria[0]
      if (item?.error?.code === 'THIRD_PARTY_DATA_TERMS_REQUIRED') {
        return { error: 'This data provider requires account approval. Try another source.' }
      }
      if (!item || item.error || item.data == null) {
        return { error: 'The data provider did not return records. Try another source.' }
      }

      const serialized = JSON.stringify(item.data)
      return {
        provider: input.provider,
        capability: input.capability,
        data: serialized.length > maxContentLength ? serialized.slice(0, maxContentLength) : item.data,
        truncated: serialized.length > maxContentLength,
      }
    }),
  }),
}
