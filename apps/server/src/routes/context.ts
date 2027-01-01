import type { Hono, Context } from 'hono';
import type { Database } from 'bun:sqlite';
import type { AppConfig } from '../config';
import type { Principal } from '../auth';

export interface RouteContext {
  app: Hono;
  db: Database;
  config: AppConfig;
  principalOf: (c: Context) => Principal;
}
