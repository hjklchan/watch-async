export function serverOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error("请输入完整的 HTTPS 服务地址"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("服务地址必须是 HTTPS origin，不包含账号、路径、查询或片段");
  }
  return url.origin;
}

export function websocketUrl(origin: string): string {
  const url = new URL("/v1/ws", serverOrigin(origin));
  url.protocol = "wss:";
  return url.href;
}

export async function probeServer(origin: string): Promise<void> {
  const response = await fetch(new URL("/healthz", serverOrigin(origin)), {
    signal: AbortSignal.timeout(5000), credentials: "omit", cache: "no-store", redirect: "error",
  });
  if (!response.ok) throw new Error(`健康检查失败：HTTP ${response.status}`);
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(websocketUrl(origin));
    const finish = (error?: Error): void => {
      clearTimeout(timeout);
      socket.onopen = socket.onerror = socket.onclose = null;
      socket.close();
      if (error) reject(error); else resolve();
    };
    const timeout = setTimeout(() => finish(new Error("WSS 握手超时")), 5000);
    socket.onopen = () => finish();
    socket.onerror = () => finish(new Error("WSS 连接失败，请检查证书、Origin 和代理配置"));
    socket.onclose = () => finish(new Error("WSS 在握手完成前关闭"));
  });
}
