// Kept apart from server.ts so playwright.config.ts and the tests can read
// these without importing the module that starts the server.
export const PORT = 8010
export const DASHBOARD_PORT = 8011
// The dashboard's API answers nothing until a password is set. It only
// listens on this machine.
export const DASHBOARD_PASSWORD = 'todomvc-e2e-dashboard'
