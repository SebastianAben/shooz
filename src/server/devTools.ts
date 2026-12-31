/** The animation lab, ?debug=1 and the test wallet: always in development, on a public server only when asked for. */
export function devToolsAllowed(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.SHOOZ_DEV_TOOLS === "1";
}
