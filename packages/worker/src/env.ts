import type { McpScope } from '../../shared/src/types.js';

export interface WorkerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  VECTORIZE?: VectorizeIndex;
  AI?: Ai;
  BACKUP_BUCKET?: R2Bucket;
  PME_ENCRYPTION_KEY?: string;
  PME_TOKEN_SECRET?: string;
  PME_BOOTSTRAP_SECRET?: string;
  PME_ALLOW_REGISTRATION?: string;
  PME_ALLOWED_ORIGINS?: string;
  PME_DEFAULT_DAILY_USD_LIMIT?: string;
  PME_PBKDF2_ITERATIONS?: string;
  /** Set only in the local development environment. */
  PME_LOCAL_DEV?: string;
}

export interface AuthContext {
  userId: string;
  email: string;
  actorType: 'user' | 'mcp_token';
  actorId: string;
  sessionId?: string;
  csrfToken?: string;
  scopes: Set<McpScope>;
  authMethod: 'cookie' | 'bearer_session' | 'bearer_pat';
}

export type AppEnv = {
  Bindings: WorkerEnv;
  Variables: { auth?: AuthContext; requestId: string };
};
