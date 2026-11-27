import { ImageResponse } from 'next/og';

/**
 * 站点图标（构建时生成，无需二进制文件）。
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
        background: '#1c1a17',
        borderRadius: 8,
        position: 'relative',
      }}
    >
      <div
        style={{
          width: 19,
          height: 19,
          borderRadius: '50%',
          border: '2px solid #faf9f5',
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
            background: '#c96442',
          }}
        />
      </div>
    </div>,
    { ...size },
  );
}
