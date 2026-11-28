import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

/**
 * 登录态判断。
 *
 * ── 为什么不能只看 orbit_at / orbit_rt ──
 *
 *   - `orbit_at`（access）maxAge 只有 15 分钟。**过期后浏览器会删掉它**，
 *     此时用户其实仍是合法的（refresh token 还有 30 天），
 *     但 middleware 会误判为未登录 → 踢回登录页。
 *     这就是「登录后无法自动续期」的直接原因。
 *
 *   - `orbit_rt`（refresh）的 path 被限定在 `/v1/auth`（安全设计），
 *     浏览器**不会**在 `/dashboard` 之类的请求上携带它 ——
 *     middleware 根本读不到。
 *
 * ── 所以用 orbit_tid 作为「曾登录」信号 ──
 *
 *   它是可读 cookie（httpOnly: false，前端切租户要用）、path='/'、
 *   maxAge 与 refresh token 一致（30 天）。
 *   有它就说明「这个浏览器登录过，且 refresh 可能仍有效」。
 *
 *   这只是**粗判断**，真正是否有效由后端 /auth/me 决定：
 *   SSR 拿不到用户时会渲染空态，客户端 api-client 会用 refresh 续期后重试。
 *   middleware 的职责只是「别把可能有救的用户直接踢走」。
 */
const SESSION_HINT_COOKIE = 'orbit_tid';
const ACCESS_COOKIE = 'orbit_at';
const REFRESH_COOKIE = 'orbit_rt';

/** 需要登录才能访问的路径前缀 */
const PROTECTED_PREFIXES = [
  '/dashboard',
  '/playground',
  '/projects',
  '/knowledge',
  '/agents',
  '/runs',
  '/usage',
  '/billing',
  '/audit',
  '/settings',
  '/admin',
] as const;

/** 已登录时不应再看到的路径（直接送回控制台） */
const AUTH_ONLY_PATHS = ['/login', '/register'] as const;

function readCookie(request: NextRequest, name: string): boolean {
  const value = request.cookies.get(name)?.value;
  return typeof value === 'string' && value.length > 0;
}

/**
 * 是否「可能已登录」。
 *
 * 任一存在即可：
 *   - orbit_at：当前会话有效（最常见）
 *   - orbit_tid：access 过期但 refresh 可能仍有效（需要客户端续期）
 *   - orbit_rt：仅当请求路径落在 /v1/auth 时浏览器才会带上
 */
function hasSessionCookie(request: NextRequest): boolean {
  return (
    readCookie(request, ACCESS_COOKIE) ||
    readCookie(request, SESSION_HINT_COOKIE) ||
    readCookie(request, REFRESH_COOKIE)
  );
}

export function middleware(request: NextRequest) {
  const { pathname, search, searchParams } = request.nextUrl;
  const authenticated = hasSessionCookie(request);

  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

  if (isProtected && !authenticated) {
    const loginUrl = new URL('/login', request.url);
    // 登录后跳回原页面
    loginUrl.searchParams.set('next', `${pathname}${search}`);
    return NextResponse.redirect(loginUrl);
  }

  /**
   * ⚠️ `?force=1`：强制清理无效会话（P1-11）。
   *
   *   死锁场景：`orbit_at` 存在但永久无效（token 被撤销、密钥轮换、
   *   refresh 也失效）。浏览器 JS 删不掉 httpOnly cookie，于是：
   *     访问 /login → middleware 见 orbit_at → 弹回 /dashboard
   *     → SSR 401 → SessionRefreshing → 刷新失败 → 跳 /login → 又被弹回 …
   *   用户被彻底锁死，既进不了控制台也进不了登录页。
   *
   *   SessionRefreshing 失败时会跳 `/login?force=1&next=...`，
   *   这里识别到 force 就清掉三个认证 cookie 并继续放行到登录页。
   *
   * 为什么用查询参数而不是直接让客户端删：
   *   httpOnly cookie 只能由服务端（Route Handler / middleware）改写。
   */
  if (searchParams.get('force') === '1' && AUTH_ONLY_PATHS.some((path) => pathname === path)) {
    const response = NextResponse.next();
    for (const name of [ACCESS_COOKIE, REFRESH_COOKIE, SESSION_HINT_COOKIE]) {
      response.cookies.delete(name);
    }
    return response;
  }

  // ⚠️ 已登录用户访问 /login 时跳回控制台 —— 但**判据必须是 orbit_at**
  //
  // 不能用 hasSessionCookie()：它把 `orbit_tid` 也算作"已登录"
  // （那是为了不让 access 过期的人被踢，见文件顶部说明）。
  //
  // 如果这里也用它，就会出现：用户退出后 `orbit_tid` 还残留 30 天，
  // 访问 /login 被判定"已登录"→ 弹回 /dashboard
  // → 而 SSR 拿不到用户 → 空态。
  // 用户表现为「**永远进不了登录页，也进不了控制台**」——彻底锁死。
  //
  // 所以这里只看 orbit_at（真正的访问凭证）。
  // 同时把残留 cookie 清掉，让用户能干净地重新登录。
  if (readCookie(request, ACCESS_COOKIE) && AUTH_ONLY_PATHS.some((path) => pathname === path)) {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  // 有残留的提示 cookie 但没有访问凭证：清掉它们，让登录页正常工作。
  // 这是「用户被锁在外面」的兜底修复 —— 宁可要求重新登录。
  if (!readCookie(request, ACCESS_COOKIE) && AUTH_ONLY_PATHS.some((path) => pathname === path)) {
    const response = NextResponse.next();
    if (readCookie(request, SESSION_HINT_COOKIE)) {
      response.cookies.delete(SESSION_HINT_COOKIE);
    }
    return response;
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // ⚠️ `:path*` 匹配「有子路径」的情况，**不匹配路径本身**。
    //    只写 '/dashboard/:path*' 会导致访问 '/dashboard'（无子路径）时
    //    中间件完全不执行 —— 实测无 cookie 也能拿到 200，等于没有保护。
    //
    //    所以每个前缀都要**同时列出**裸路径与通配形式。
    '/dashboard',
    '/dashboard/:path*',
    '/playground',
    '/playground/:path*',
    '/projects',
    '/projects/:path*',
    '/knowledge',
    '/knowledge/:path*',
    '/agents',
    '/agents/:path*',
    '/runs',
    '/runs/:path*',
    '/usage',
    '/usage/:path*',
    '/billing',
    '/billing/:path*',
    '/audit',
    '/audit/:path*',
    '/settings',
    '/settings/:path*',
    '/admin',
    '/admin/:path*',
    '/login',
    '/register',
  ],
};
