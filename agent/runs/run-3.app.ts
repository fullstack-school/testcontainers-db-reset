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

type OrderItemInput = { productId: number; quantity: number };

function parseOrder(body: unknown): { customerId: number; items: OrderItemInput[] } | string {
  const { customerId, items } = (body ?? {}) as { customerId?: unknown; items?: unknown };
  if (!Number.isInteger(customerId) || (customerId as number) <= 0) {
    return 'customerId must be a positive integer';
  }
  if (!Array.isArray(items) || items.length === 0) return 'items must be a non-empty array';
  const parsed: OrderItemInput[] = [];
  for (const item of items) {
    const { productId, quantity } = (item ?? {}) as { productId?: unknown; quantity?: unknown };
    if (!Number.isInteger(productId) || (productId as number) <= 0) {
      return 'each item needs a positive integer productId';
    }
    if (!Number.isInteger(quantity) || (quantity as number) <= 0) {
      return 'each item needs a positive integer quantity';
    }
    parsed.push({ productId: productId as number, quantity: quantity as number });
  }
  return { customerId: customerId as number, items: parsed };
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function createOrder(db: Db, customerId: number, items: OrderItemInput[]) {
  // Merge repeated products and lock rows in id order so concurrent orders can't deadlock.
  const wanted = new Map<number, number>();
  for (const { productId, quantity } of items) {
    wanted.set(productId, (wanted.get(productId) ?? 0) + quantity);
  }
  const productIds = [...wanted.keys()].sort((a, b) => a - b);

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const customer = await client.query('SELECT 1 FROM customers WHERE id = $1', [customerId]);
    if (customer.rowCount === 0) throw new HttpError(404, 'customer not found');

    const { rows: products } = await client.query<{ id: number; price_cents: number; stock: number }>(
      'SELECT id, price_cents, stock FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [productIds],
    );
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const id of productIds) {
      const p = byId.get(id);
      if (!p) throw new HttpError(404, `product ${id} not found`);
      if (p.stock < (wanted.get(id) as number)) {
        throw new HttpError(409, `not enough stock for product ${id}`);
      }
    }

    for (const id of productIds) {
      await client.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [id, wanted.get(id)]);
    }

    const totalCents = items.reduce(
      (sum, { productId, quantity }) => sum + (byId.get(productId)?.price_cents ?? 0) * quantity,
      0,
    );
    const { rows: orderRows } = await client.query<{ id: number }>(
      'INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2) RETURNING id',
      [customerId, totalCents],
    );
    const orderId = orderRows[0].id;

    const { rows: itemRows } = await client.query<{
      id: number;
      product_id: number;
      quantity: number;
      price_cents: number;
    }>(
      `INSERT INTO order_items (order_id, product_id, quantity, price_cents)
       SELECT $1, i.product_id, i.quantity, p.price_cents
       FROM unnest($2::int[], $3::int[]) WITH ORDINALITY AS i (product_id, quantity, ord)
       JOIN products p ON p.id = i.product_id
       ORDER BY i.ord
       RETURNING id, product_id, quantity, price_cents`,
      [orderId, items.map((i) => i.productId), items.map((i) => i.quantity)],
    );

    await client.query('COMMIT');
    return {
      id: orderId,
      customerId,
      totalCents,
      items: itemRows.map((r) => ({
        id: r.id,
        productId: r.product_id,
        quantity: r.quantity,
        priceCents: r.price_cents,
      })),
    };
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
        const input = parseOrder(await readJson(req));
        if (typeof input === 'string') return send(res, 400, { error: input });
        try {
          return send(res, 201, await createOrder(db, input.customerId, input.items));
        } catch (err) {
          if (err instanceof HttpError) return send(res, err.status, { error: err.message });
          throw err;
        }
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
