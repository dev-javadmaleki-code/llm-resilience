# Examples

Runnable, fully offline examples against the built package. Build first,
then run:

```bash
npm run build
node examples/quick-start.mjs
```

- **quick-start.mjs** — a reliable client over two OpenAI-compatible
  deployments with a scripted transport: the primary deployment returns a
  500 on the first call, the retry engine fails over to the backup, and the
  result reports which deployment answered and how many attempts it took.

No network access or API key is required: the example injects its own
transport. Swap it for the default `fetchTransport` in production.
