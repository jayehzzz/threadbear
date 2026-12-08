/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    lib: {
      addRow: FunctionReference<
        "mutation",
        "internal",
        {
          blind?: boolean;
          data: any;
          id?: string;
          slug: string;
          source?: string;
          sourceMax?: number;
          table: string;
        },
        | {
            deduplicated: boolean;
            ok: true;
            row: {
              createdAt: number;
              data: any;
              id: string;
              updatedAt: number;
            };
          }
        | {
            code: "missing" | "invalid" | "full" | "share";
            error: string;
            ok: false;
          },
        Name
      >;
      checkLimits: FunctionReference<
        "query",
        "internal",
        {
          limits: Array<{
            key: string;
            max: number;
            slug?: string;
            windowMs: number;
          }>;
        },
        { ok: true } | { ok: false; retryAfterMs: number },
        Name
      >;
      checkWrite: FunctionReference<
        "mutation",
        "internal",
        {
          limits: Array<{
            key: string;
            max: number;
            slug?: string;
            windowMs: number;
          }>;
        },
        { ok: true } | { ok: false; retryAfterMs: number },
        Name
      >;
      countWrite: FunctionReference<
        "mutation",
        "internal",
        {
          by?: number;
          limits: Array<{
            key: string;
            max: number;
            slug?: string;
            windowMs: number;
          }>;
        },
        null,
        Name
      >;
      listRows: FunctionReference<
        "query",
        "internal",
        {
          cursor?: string | null;
          limit?: number;
          order?: "asc" | "desc";
          slug: string;
          table: string;
        },
        | {
            cursor?: string;
            ok: true;
            rows: Array<{
              createdAt: number;
              data: any;
              id: string;
              updatedAt: number;
            }>;
          }
        | { code: "missing" | "invalid"; error: string; ok: false },
        Name
      >;
      listTables: FunctionReference<
        "query",
        "internal",
        { slug: string },
        Array<{
          access:
            "owner" | "public-read" | "public-write" | "public-read-write";
          fields?: Array<{
            name: string;
            required?: boolean;
            type: "string" | "number" | "boolean" | "any";
          }>;
          maxRows: number;
          name: string;
        }>,
        Name
      >;
      pruneWriteLimits: FunctionReference<
        "mutation",
        "internal",
        {},
        boolean,
        Name
      >;
      purgeArtifact: FunctionReference<
        "mutation",
        "internal",
        { slug: string },
        null,
        Name
      >;
      removeRow: FunctionReference<
        "mutation",
        "internal",
        {
          createdAt?: number;
          id: string;
          slug: string;
          table: string;
          tableId?: string;
        },
        | { ok: true; removed: boolean }
        | { code: "missing" | "invalid"; error: string; ok: false },
        Name
      >;
      syncTables: FunctionReference<
        "mutation",
        "internal",
        {
          slug: string;
          tables: Array<{
            access:
              "owner" | "public-read" | "public-write" | "public-read-write";
            fields?: Array<{
              name: string;
              required?: boolean;
              type: "string" | "number" | "boolean" | "any";
            }>;
            maxRows: number;
            name: string;
          }>;
        },
        { count: number; ok: true } | { error: string; ok: false },
        Name
      >;
      tableCounts: FunctionReference<
        "query",
        "internal",
        { slug: string },
        Array<{ id: string; name: string; rows: number }>,
        Name
      >;
      updateRow: FunctionReference<
        "mutation",
        "internal",
        { id: string; patch: any; slug: string; table: string },
        | {
            ok: true;
            row: {
              createdAt: number;
              data: any;
              id: string;
              updatedAt: number;
            };
          }
        | { code: "missing" | "invalid"; error: string; ok: false },
        Name
      >;
      watchTables: FunctionReference<
        "query",
        "internal",
        { slug: string },
        Array<{ id: string; rows: number; specAt: number; version: number }>,
        Name
      >;
    };
  };
