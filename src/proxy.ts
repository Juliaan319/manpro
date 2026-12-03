import { getToken } from "next-auth/jwt";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export async function proxy(request: NextRequest) {
  const token = await getToken({ req: request });
  const loginPage = request.nextUrl.pathname === "/admin";
  if (!token?.sub) {
    return loginPage
      ? NextResponse.next()
      : NextResponse.redirect(new URL("/admin", request.url));
  }
  const user = await db.user.findUnique({
    where: { id: token.sub },
    select: { role: true },
  });
  if (!user && loginPage) return NextResponse.next();
  if (user?.role !== "LAB_ADMIN" && user?.role !== "HEAD_LAB") {
    return NextResponse.redirect(new URL("/app/dashboard", request.url));
  }
  return NextResponse.next();
}

export const config = { matcher: "/admin/:path*" };
