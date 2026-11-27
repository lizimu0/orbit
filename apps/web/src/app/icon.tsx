import { ImageResponse } from 'next/og';

/**
 * 站点图标（构建时生成，无需二进制文件）。
 *
 * 为什么用 `icon.tsx` 而不是放一个 favicon.ico：
 *   1. 不需要提交二进制文件（diff 可读、无版权顾虑）
 *   2. Next 构建时生成 PNG 并自动注入 <link rel="icon">
 *   3. 颜色跟着设计 token 走
 *
 * 此前项目**完全没有图标**，浏览器自动请求 /favicon.ico 得到 404，
 * 导致每个页面的控制台都有一条错误 —— 这类噪音会淹没真正的问题。
 * （浏览器 E2E 抓到了这条。）
 */
export const size = { width: 32, height: 32 };
export const contentType = 'image/png';

export default function Icon() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#4f46e5',
        borderRadius: 8,
      }}
    >
      {/* 简单的「轨道」图形：外环 + 中心点 */}
      <div
        style={{
          width: 20,
          height: 20,
          borderRadius: '50%',
          border: '3px solid #ffffff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: '#ffffff',
          }}
        />
      </div>
    </div>,
    { ...size },
  );
}
