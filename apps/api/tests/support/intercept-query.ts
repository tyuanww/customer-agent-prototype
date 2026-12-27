import type { PoolClient, QueryConfig, QueryResult } from 'pg';

export type Statement = string | QueryConfig<unknown[]>;

export function queryText(statement: Statement) {
  return typeof statement === 'string' ? statement : statement.text;
}

type Result = QueryResult<Record<string, unknown>>;

export function interceptQuery(
  client: PoolClient,
  intercept: (sql: string, run: (replacement?: unknown[]) => Promise<Result>, values?: unknown[]) => Promise<Result>,
): PoolClient {
  return new Proxy(client, {
    get(target, key) {
      if (key === 'query') {
        return (...args: [Statement, unknown[]?]) => {
          const [query, values] = args;
          const run = (replacement?: unknown[]) => {
            if (replacement === undefined) return target.query(...args);
            return typeof query === 'string'
              ? target.query(query, replacement)
              : target.query({ ...query, values: replacement });
          };
          return intercept(queryText(query), run, values ?? (typeof query === 'string' ? undefined : query.values));
        };
      }
      const member: unknown = Reflect.get(target, key);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}
