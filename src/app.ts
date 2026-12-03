import { Hono } from 'hono'

const app = new Hono()

// Railway uses this path for its deployment health check.
app.get('/', (c) => {
  return c.text('OK')
})

export default app
