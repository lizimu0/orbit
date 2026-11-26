import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

/** 登录态 cookie（后端 httpOnly 下发，middleware 只能判断「有没有」，不能读内容） */
const AUTH_COOKIES = ['orbit_at', 'orbit_rt'] as const;

/** 需要登录才能访问的路径前缀 */
const PROTECTED_PREFIXES = [
  '/dashboard',
  '/projects',
  '/knowledge',
  '/agents',
  '/runs',
  '/usage',
  '/settings',
] as const;

/** 已登录时不应再看到的路径（直接送回控制台） */
const AUTH_ONLY_PATHS = ['/login', '/register'] as const;

function hasSessionCookie(request: NextRequest): boolean {
  return AUTH_COOKIES.some((name) => {
    const cookie = request.cookies.get(name);
    return typeof cookie?.value === 'string' && cookie.value.length > 0;
  });
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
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

  if (authenticated && AUTH_ONLY_PATHS.some((path) => pathname === path)) {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/dashboard/:path*',
    '/projects/:path*',
    '/knowledge/:path*',
    '/agents/:path*',
    '/runs/:path*',
    '/usage/:path*',
    '/settings/:path*',
    '/login',
    '/register',
  ],
};
