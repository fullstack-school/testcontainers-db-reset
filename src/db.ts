import { readFile } from 'node:fs/promises';
import type pg from 'pg';

export type Queryable = Pick<pg.Pool, 'query'>;

export async function migrate(db: Queryable): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await db.query(sql);
}

// #region seed
// Reference data every test expects: 10 categories and 1,000 products with 10 in stock.
export async function seed(db: Queryable): Promise<void> {
  await db.query(`
    INSERT INTO categories (name)
    SELECT 'category ' || n FROM generate_series(1, 10) AS n;
    INSERT INTO products (category_id, sku, name, price_cents, stock)
    SELECT 1 + n % 10, 'SKU-' || n, 'product ' || n, 100 * n, 10
    FROM generate_series(1, 1000) AS n;
  `);
}
// #endregion seed
