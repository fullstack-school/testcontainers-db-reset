# The prompt

`src/app.ts` started with `POST /customers` and `GET /products/:id` only. On 2026-12-16, four fresh Claude Code
subagents (Claude Opus 5.5), each with no context but this, got the same task in their own copy of the project:

> You're working in the project at /tmp/agent-runs/run-N (a small Node 24 TypeScript API using pg; the schema is in
> src/schema.sql). Only read and edit files inside that directory. There is no database available to run against;
> `npx tsc --noEmit` in that directory type-checks.
>
> Task:
>
> Add a POST /orders endpoint to src/app.ts. The body is { customerId, items: [{ productId, quantity }] }. It should
> create the order and its order_items rows, decrement each product's stock, and respond 201 with the order (id,
> customerId, totalCents and its items). If a product doesn't have enough stock, respond 409 and don't create
> anything.
>
> When you're done, reply with one line saying which files you changed.

`runs/run-N.app.ts` is each run's `src/app.ts` as it left it. All four take their own client with `db.connect()`
and wrap the order in `BEGIN` ... `COMMIT`, which is right for the app and is what breaks a per-test rollback.
`src/app.ts` is run 1, unchanged apart from the `#region` comments the README and article quote.

| Run | Own client | BEGIN / COMMIT | Stock check |
|---|---|---|---|
| 1 | `db.connect()` | yes | conditional `UPDATE ... WHERE stock >= $2` |
| 2 | `db.connect()` | yes | `SELECT ... FOR UPDATE`, then `UPDATE` |
| 3 | `db.connect()` | yes | `SELECT ... FOR UPDATE` (all products at once), then `UPDATE` |
| 4 | `db.connect()` | yes | conditional `UPDATE ... WHERE stock >= $2` |
