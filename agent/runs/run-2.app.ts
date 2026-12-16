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

function isPositiveInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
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
        const body = (await readJson(req)) as {
          customerId?: unknown;
          items?: { productId?: unknown; quantity?: unknown }[];
        };
        const { customerId, items } = body;
        if (!isPositiveInt(customerId)) return send(res, 400, { error: 'customerId is required' });
        if (!Array.isArray(items) || items.length === 0) {
          return send(res, 400, { error: 'items must be a non-empty array' });
        }
        // Merge duplicate products and sort by id so concurrent orders lock rows in the same order.
        const wanted = new Map<number, number>();
        for (const item of items) {
          if (!isPositiveInt(item?.productId) || !isPositiveInt(item?.quantity)) {
            return send(res, 400, { error: 'each item needs a positive integer productId and quantity' });
          }
          wanted.set(item.productId, (wanted.get(item.productId) ?? 0) + item.quantity);
        }
        const lines = [...wanted].sort(([a], [b]) => a - b);

        const client = await db.connect();
        try {
          await client.query('BEGIN');
          const customer = await client.query('SELECT 1 FROM customers WHERE id = $1', [customerId]);
          if (customer.rowCount === 0) {
            await client.query('ROLLBACK');
            return send(res, 404, { error: 'customer not found' });
          }

          const priced: { productId: number; quantity: number; priceCents: number }[] = [];
          for (const [productId, quantity] of lines) {
            const { rows } = await client.query<{ price_cents: number; stock: number }>(
              'SELECT price_cents, stock FROM products WHERE id = $1 FOR UPDATE',
              [productId],
            );
            if (!rows[0]) {
              await client.query('ROLLBACK');
              return send(res, 404, { error: `product ${productId} not found` });
            }
            if (rows[0].stock < quantity) {
              await client.query('ROLLBACK');
              return send(res, 409, {
                error: `not enough stock for product ${productId}`,
                productId,
                requested: quantity,
                available: rows[0].stock,
              });
            }
            await client.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [productId, quantity]);
            priced.push({ productId, quantity, priceCents: rows[0].price_cents });
          }

          const totalCents = priced.reduce((sum, l) => sum + l.priceCents * l.quantity, 0);
          const order = await client.query<{ id: number }>(
            'INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2) RETURNING id',
            [customerId, totalCents],
          );
          const orderId = order.rows[0].id;
          const orderItems = [];
          for (const l of priced) {
            const { rows } = await client.query<{ id: number }>(
              'INSERT INTO order_items (order_id, product_id, quantity, price_cents) VALUES ($1, $2, $3, $4) RETURNING id',
              [orderId, l.productId, l.quantity, l.priceCents],
            );
            orderItems.push({ id: rows[0].id, ...l });
          }
          await client.query('COMMIT');
          return send(res, 201, { id: orderId, customerId, totalCents, items: orderItems });
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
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
