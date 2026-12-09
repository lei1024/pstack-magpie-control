import { startControlService } from "./lib/server.mjs";

// 页面宿主可能在打开页面时才调用 server()；先把服务拉起来，启动页才能直接跳过来。
const started = startControlService().catch((error) => {
  console.error("[pstack-control] 启动失败:", error.message);
  return null;
});

export default {
  id: "pstack-magpie-control",
  // 服务独立于宿主启动；不要把页面预热卡在端口等待上。
  async server() {
    return {};
  }
};
