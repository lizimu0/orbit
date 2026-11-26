import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // 工作区内的 TS 源码包需要由 Next 转译（不预先 build）
  transpilePackages: ['@orbit/ui', '@orbit/contracts'],
  experimental: {
    // 路由字面量参与类型检查，避免手写错链
    typedRoutes: true,
  },
};

export default nextConfig;
