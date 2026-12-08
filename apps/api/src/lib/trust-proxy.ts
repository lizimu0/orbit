/** Fastify 从直连的 socket 开始编号（第 0 跳），N 层代理只占 [0, N)。 */
export function trustProxyHops(count: number): false | ((address: string, hop: number) => boolean) {
  return count === 0 ? false : (_address, hop) => hop < count;
}
