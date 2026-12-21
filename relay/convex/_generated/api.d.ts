/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as apns from "../apns.js";
import type * as apnsMessage from "../apnsMessage.js";
import type * as crons from "../crons.js";
import type * as fcm from "../fcm.js";
import type * as fcmMessage from "../fcmMessage.js";
import type * as http from "../http.js";
import type * as reasons from "../reasons.js";
import type * as relay from "../relay.js";
import type * as verify from "../verify.js";
import type * as versions from "../versions.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  apns: typeof apns;
  apnsMessage: typeof apnsMessage;
  crons: typeof crons;
  fcm: typeof fcm;
  fcmMessage: typeof fcmMessage;
  http: typeof http;
  reasons: typeof reasons;
  relay: typeof relay;
  verify: typeof verify;
  versions: typeof versions;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
