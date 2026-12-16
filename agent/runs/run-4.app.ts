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

interface OrderInput {
  customerId: number;
  items: { productId: number; quantity: number }[];
}

interface Order {
  id: number;
  customerId: number;
  totalCents: number;
  items: { productId: number; quantity: number; priceCents: number }[];
}

type OrderError = { status: number; error: string };

const isPositiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

function parseOrder(body: unknown): OrderInput | string {
  const { customerId, items } = (body ?? {}) as { customerId?: unknown; items?: unknown };
  if (!isPositiveInt(customerId)) return 'customerId must be a positive integer';
  if (!Array.isArray(items) || items.length === 0) return 'items must be a non-empty array';
  // Merge repeated products into one line each, sorted by id so concurrent orders lock rows in the same order.
  const quantities = new Map<number, number>();
  for (const item of items) {
    const { productId, quantity } = (item ?? {}) as { productId?: unknown; quantity?: unknown };
    if (!isPositiveInt(productId)) return 'each item needs a positive integer productId';
    if (!isPositiveInt(quantity)) return 'each item needs a positive integer quantity';
    quantities.set(productId, (quantities.get(productId) ?? 0) + quantity);
  }
  const merged = [...quantities].sort(([a], [b]) => a - b).map(([productId, quantity]) => ({ productId, quantity }));
  return { customerId, items: merged };
}

async function createOrder(db: Db, input: OrderInput): Promise<Order | OrderError> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const fail = async (status: number, error: string): Promise<OrderError> => {
      await client.query('ROLLBACK');
      return { status, error };
    };

    const customer = await client.query('SELECT 1 FROM customers WHERE id = $1', [input.customerId]);
    if (customer.rowCount === 0) return await fail(404, `customer ${input.customerId} not found`);

    const items: Order['items'] = [];
    for (const { productId, quantity } of input.items) {
      // Decrement only if enough stock remains; the row lock makes this safe against concurrent orders.
      const { rows } = await client.query<{ price_cents: number }>(
        'UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING price_cents',
        [productId, quantity],
      );
      if (rows[0]) {
        items.push({ productId, quantity, priceCents: rows[0].price_cents });
        continue;
      }
      const exists = await client.query('SELECT 1 FROM products WHERE id = $1', [productId]);
      return exists.rowCount === 0
        ? await fail(404, `product ${productId} not found`)
        : await fail(409, `not enough stock for product ${productId}`);
    }

    const totalCents = items.reduce((sum, i) => sum + i.priceCents * i.quantity, 0);
    const { rows } = await client.query<{ id: number }>(
      'INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2) RETURNING id',
      [input.customerId, totalCents],
    );
    const orderId = rows[0].id;
    await client.query(
      `INSERT INTO order_items (order_id, product_id, quantity, price_cents)
       SELECT $1, * FROM unnest($2::int[], $3::int[], $4::int[])`,
      [orderId, items.map((i) => i.productId), items.map((i) => i.quantity), items.map((i) => i.priceCents)],
    );
    await client.query('COMMIT');
    return { id: orderId, customerId: input.customerId, totalCents, items };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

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

      if (req.method === 'POST' && url.pathname === '/orders') {
        const parsed = parseOrder(await readJson(req));
        if (typeof parsed === 'string') return send(res, 400, { error: parsed });
        const result = await createOrder(db, parsed);
        return 'error' in result ? send(res, result.status, { error: result.error }) : send(res, 201, result);
      }

      const product = url.pathname.match(/^\/products\/(\d+)$/);
      if (req.method === 'GET' && product) {
        const { rows } = await db.query(
          'SELECT id, sku, name, price_cents, stock FROM products WHERE id = $1',
          [Number(product[1])],
        );
        return rows[0] ? send(res, 200, rows[0]) : send(res, 404, { error: 'not found' });
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      console.error(err);
      return send(res, 500, { error: 'internal error' });
    }
  });
}
