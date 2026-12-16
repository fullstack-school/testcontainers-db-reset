import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type pg from 'pg';

export type Db = Pick<pg.Pool, 'query' | 'connect'>;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type OrderBody = { customerId?: unknown; items?: unknown };
type OrderLine = { productId: number; quantity: number };

function parseOrder(body: OrderBody | null): { customerId: number; items: OrderLine[] } {
  if (typeof body !== 'object' || body === null) throw new HttpError(400, 'body must be an object');
  const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
  if (!isId(body.customerId)) throw new HttpError(400, 'customerId must be a positive integer');
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new HttpError(400, 'items must be a non-empty array');
  }
  // Merge repeated products so each gets one stock check and one order_items row.
  const merged = new Map<number, number>();
  for (const item of body.items as { productId?: unknown; quantity?: unknown }[]) {
    if (!item || !isId(item.productId) || !isId(item.quantity)) {
      throw new HttpError(400, 'each item needs a positive integer productId and quantity');
    }
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + item.quantity);
  }
  // Sorted by product id so concurrent orders lock rows in the same order (no deadlocks).
  const items = [...merged]
    .sort(([a], [b]) => a - b)
    .map(([productId, quantity]) => ({ productId, quantity }));
  return { customerId: body.customerId, items };
}

// #region createOrder
async function createOrder(db: Db, body: OrderBody | null) {
  const { customerId, items } = parseOrder(body);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const customer = await client.query('SELECT 1 FROM customers WHERE id = $1', [customerId]);
    if (customer.rowCount === 0) throw new HttpError(404, `customer ${customerId} not found`);

    const priced: (OrderLine & { priceCents: number })[] = [];
    for (const { productId, quantity } of items) {
      // The conditional UPDATE checks and decrements stock atomically under a row lock.
      const updated = await client.query<{ price_cents: number }>(
        'UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING price_cents',
        [productId, quantity],
      );
      if (updated.rowCount === 0) {
        const exists = await client.query('SELECT 1 FROM products WHERE id = $1', [productId]);
        if (exists.rowCount === 0) throw new HttpError(404, `product ${productId} not found`);
        throw new HttpError(409, `not enough stock for product ${productId}`);
      }
      priced.push({ productId, quantity, priceCents: updated.rows[0].price_cents });
    }

    const totalCents = priced.reduce((sum, i) => sum + i.priceCents * i.quantity, 0);
    const order = await client.query<{ id: number }>(
      'INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2) RETURNING id',
      [customerId, totalCents],
    );
    const orderId = order.rows[0].id;
    await client.query(
      `INSERT INTO order_items (order_id, product_id, quantity, price_cents)
       SELECT $1::int, * FROM unnest($2::int[], $3::int[], $4::int[])`,
      [
        orderId,
        priced.map((i) => i.productId),
        priced.map((i) => i.quantity),
        priced.map((i) => i.priceCents),
      ],
    );
    await client.query('COMMIT');
    return { id: orderId, customerId, totalCents, items: priced };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
// #endregion createOrder

export function createApp(db: Db): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'POST' && url.pathname === '/customers') {
        const { email } = (await readJson(req)) as { email?: string };
        if (!email) return send(res, 400, { error: 'email is required' });
        const { rows } = await db.query(
          'INSERT INTO customers (email) VALUES ($1) RETURNING id, email',
          [email],
        );
        return send(res, 201, rows[0]);
      }

      const product = url.pathname.match(/^\/products\/(\d+)$/);
      if (req.method === 'GET' && product) {
        const { rows } = await db.query(
          'SELECT id, sku, name, price_cents, stock FROM products WHERE id = $1',
          [Number(product[1])],
        );
        return rows[0] ? send(res, 200, rows[0]) : send(res, 404, { error: 'not found' });
      }

      if (req.method === 'POST' && url.pathname === '/orders') {
        return send(res, 201, await createOrder(db, (await readJson(req)) as OrderBody));
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof SyntaxError) return send(res, 400, { error: 'invalid JSON' });
      console.error(err);
      return send(res, 500, { error: 'internal error' });
    }
  });
}
