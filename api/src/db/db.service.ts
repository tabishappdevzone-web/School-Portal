import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, types } from 'pg';
import { config } from '../config';
import { setOpsPool } from '../common/ops';

// Return DATE columns as 'YYYY-MM-DD' strings and NUMERIC as strings
// (money and marks are never floats — Appendix C.1).
types.setTypeParser(1082, (v: string) => v);

const NIL_TENANT = '00000000-0000-0000-0000-000000000000';

export interface Q {
  /** All rows */
  many<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  /** First row or null */
  one<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
  /** Run a statement, return affected row count */
  exec(sql: string, params?: unknown[]): Promise<number>;
  /** Switch tenant inside the current transaction (platform tenant creation only) */
  setTenant(tenantId: string): Promise<void>;
}

function wrap(client: PoolClient): Q {
  return {
    many: async (sql, params) => (await client.query(sql, params as any[])).rows,
    one: async (sql, params) => (await client.query(sql, params as any[])).rows[0] ?? null,
    exec: async (sql, params) => (await client.query(sql, params as any[])).rowCount ?? 0,
    setTenant: async (tenantId) => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    },
  };
}

@Injectable()
export class Db implements OnModuleDestroy {
  // Connects as portal_api (NOT a superuser), so the row-level security
  // policies from schema.sql enforce tenant isolation on every query.
  readonly pool = new Pool({ connectionString: config.databaseUrl, max: Number(process.env.DB_POOL_MAX || 20) });
  constructor() { setOpsPool(this.pool); }

  /**
   * Runs fn in a transaction scoped to one tenant. Every tenant-owned table is
   * filtered by RLS to rows whose tenant_id matches; inserts for any other
   * tenant are rejected by the database.
   * Pass null for work that touches only platform tables (tenant lookup).
   */
  async tx<T>(tenantId: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId ?? NIL_TENANT]);
      const result = await fn(wrap(client));
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
