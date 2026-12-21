# Built-in connector engine

The source here comes from [Mike's PlugBear](https://github.com/mikecann/plugbear/tree/094deeedfa7e135137dda9f5f6053bece02f9b15), MIT. Threadbear ships it with the runner. There is no CLI install, separate updater, or change to a provider's settings files.

The runner owns startup, opted-in services, short-lived local callers and tool approval cards. See the hooks in server.ts, http.ts and gateway.ts. The Google helper runs from source. Use the runner's Node-compatible Undici for both requests and dispatch. Do not import the standalone app's configuration or secrets. The search across services (`connectors__search` and `connectors__open`, `src/search.ts`) was added here. An owner can explicitly upgrade an existing host in place using [these steps](../../../docs/shared-connectors.md#upgrade-an-existing-plugbear-host).
