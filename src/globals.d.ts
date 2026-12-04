/**
 * Injected by vite.config.ts (`define`): the overrides stored in
 * `coast.defaults.json`, as a literal. app.ts only reads it when the dev
 * server's write bridge is missing - i.e. in a static build - so the saved
 * look ships with the bundle instead of being dropped.
 */
declare const __COAST_DEFAULTS__: Record<string, unknown>;
