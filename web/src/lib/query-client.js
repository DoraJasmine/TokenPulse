import { QueryClient } from "@tanstack/react-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 25_000,
      gcTime: 10 * 60_000,
      retry: 1,
      // 切回标签页时不再重拉全部查询：已访问的页面都保持挂载，一次窗口聚焦会
      // 同时重渲染每一页的大载荷。数据变化由 SSE（usage-updated 等）推送，
      // 断线重连时再由 hello 的 revision 比对触发一次失效。
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
    },
  },
});
