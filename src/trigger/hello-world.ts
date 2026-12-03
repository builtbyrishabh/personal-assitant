import { task } from '@trigger.dev/sdk'

export const helloWorld = task({
  id: 'hello-world',
  run: async () => ({ message: 'Hello from Trigger.dev!' })
})
