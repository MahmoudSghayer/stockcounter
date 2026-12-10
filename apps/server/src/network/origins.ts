/** `https://extramarket.local:8443` → `wss://extramarket.local:8443`; `http://x` → `ws://x`. */
export function webSocketOrigins(origin: string): string {
  return origin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
}
