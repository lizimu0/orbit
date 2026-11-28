import { findSseBoundary, flushSseRemainder } from '@orbit/llm';
import { describe, expect, it } from 'vitest';
import { checkIpBlocked as blockReasonForIp } from './ssrf-guard';

/**
 * 第五轮审查 P0-5 / P1-9 的回归测试。
 */

describe('SSRF: IPv6 特殊用途段（含 Teredo）', () => {
  it('⚠️ 拦截 Teredo 的压缩形式 2001:0:...', () => {
    /**
     * Teredo 地址后 32 位是混淆过的 IPv4，可指向内网/元数据服务。
     * 早期正则只写 `^2001:(?:db8:|:)`，漏掉了压缩后中间的 `0`：
     *   2001:0:4136:e378:8000:63bf:3fff:fdd2  →  实测被放行
     */
    expect(blockReasonForIp('2001:0:4136:e378:8000:63bf:3fff:fdd2')).not.toBeNull();
    expect(blockReasonForIp('2001:0:0:0:0:0:0:1')).not.toBeNull();
  });

  it('拦截文档段与基准测试段', () => {
    expect(blockReasonForIp('2001:db8::1')).not.toBeNull();
    expect(blockReasonForIp('2001:2::1')).not.toBeNull();
    expect(blockReasonForIp('2001:10::1')).not.toBeNull();
    expect(blockReasonForIp('2001:20::1')).not.toBeNull();
    expect(blockReasonForIp('2001::1')).not.toBeNull();
  });

  it('拦截 6to4（2002::/16）', () => {
    expect(blockReasonForIp('2002:c0a8:0101::1')).not.toBeNull();
  });

  it('真正的公网 IPv6 仍放行', () => {
    // Google 公共 DNS
    expect(blockReasonForIp('2001:4860:4860::8888')).toBeNull();
    expect(blockReasonForIp('2606:4700:4700::1111')).toBeNull();
  });

  it('既有拦截规则未回归', () => {
    expect(blockReasonForIp('127.0.0.1')).not.toBeNull();
    expect(blockReasonForIp('169.254.169.254')).not.toBeNull();
    expect(blockReasonForIp('10.0.0.1')).not.toBeNull();
    expect(blockReasonForIp('192.168.1.1')).not.toBeNull();
    expect(blockReasonForIp('::1')).not.toBeNull();
    expect(blockReasonForIp('fc00::1')).not.toBeNull();
    expect(blockReasonForIp('fe80::1')).not.toBeNull();
  });
});

describe('SSE 帧边界：兼容 CRLF', () => {
  it('识别 LF 分隔', () => {
    const b = findSseBoundary('data: a\n\ndata: b');
    expect(b).toEqual({ index: 7, length: 2 });
  });

  it('⚠️ 识别 CRLF 分隔（Azure/ALB/Cloudflare 常见）', () => {
    /**
     * 只找 `\n\n` 会让 CRLF 流一直缓冲到 EOF，然后静默丢弃全部内容 ——
     * 客户端看到空回答，却没有任何错误。
     */
    const b = findSseBoundary('data: a\r\n\r\ndata: b');
    expect(b).toEqual({ index: 7, length: 4 });
  });

  it('两者都有时取更早出现的', () => {
    const b = findSseBoundary('x\n\ny\r\n\r\nz');
    expect(b).toEqual({ index: 1, length: 2 });
  });

  it('没有完整帧时返回 null', () => {
    expect(findSseBoundary('data: a')).toBeNull();
    expect(findSseBoundary('')).toBeNull();
    expect(findSseBoundary('data: a\n')).toBeNull();
  });

  it('EOF 残留内容不为空时返回它', () => {
    expect(flushSseRemainder('data: last')).toBe('data: last');
    expect(flushSseRemainder('  \n ')).toBeNull();
    expect(flushSseRemainder('')).toBeNull();
  });
});
