import { withAuth } from "next-auth/middleware";
import { NextResponse } from "next/server";

export default withAuth(function middleware(req) {
  if (req.nextauth.token?.role === "student" && req.nextUrl.pathname === "/") {
    return NextResponse.redirect(new URL("/student", req.url));
  }
}, {
  pages: {
    signIn: "/login",
  },
});

export const config = {
  matcher: [
    "/",
    "/new",
    "/dashboard/:path*",
    "/review/:path*",
    "/questions/:path*",
    "/compare/:path*",
    "/team/:path*",
    "/templates/:path*",
    "/student/:path*",
  ],
};
