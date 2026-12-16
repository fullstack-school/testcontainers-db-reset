// A test process with one idle pooled connection and no pool.on('error') listener.
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await pool.query('SELECT 1');
console.log('ready');
setInterval(() => {}, 1000);
