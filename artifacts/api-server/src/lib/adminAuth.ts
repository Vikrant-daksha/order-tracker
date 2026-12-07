import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { ObjectId } from "mongodb";
import { env, getRefreshSecret } from "./env";
import { getAdminsCollection } from "./mongo";

// Cookie settings shared across all auth helpers.
// httpOnly  → JS on the page cannot read the cookie (XSS protection).
// sameSite  → "lax" works for same-site navigation; switch to "none"+secure
//             if the frontend is on a different domain.
function getCookieBase() {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
  };
}

// =========================================================================
// signAdminTokens
// Creates a short-lived access token (15 min) and a long-lived refresh token
// (7 days) for an admin.
// =========================================================================
export function signAdminTokens(admin: {
  id: string;
  email: string;
  role: string;
  shopName: string;
}) {
  const payload = {
    adminId: admin.id,
    email: admin.email,
    role: admin.role,
    shopName: admin.shopName,
  };

  const accessToken = jwt.sign(payload, env.JWT_SECRET, { expiresIn: "15m" });

  const refreshToken = jwt.sign(payload, getRefreshSecret(), {
    expiresIn: "7d",
  });

  return { accessToken, refreshToken, payload };
}

// =========================================================================
// setAuthCookies
// Writes both tokens into HttpOnly cookies so the frontend never has to
// manually store them — the browser handles it automatically.
//   admin_access  → 15 minutes (matches the JWT expiry)
//   admin_refresh → 7 days     (matches the JWT expiry)
// =========================================================================
export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
) {
  const cookieBase = getCookieBase();
  res.cookie("admin_access", tokens.accessToken, {
    ...cookieBase,
    maxAge: 15 * 60 * 1000, // 15 minutes in ms
  });

  res.cookie("admin_refresh", tokens.refreshToken, {
    ...cookieBase,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days in ms
  });
}

// =========================================================================
// clearAuthCookies
// Clears both auth cookies (used on logout).
// =========================================================================
export function clearAuthCookies(res: Response) {
  const cookieBase = getCookieBase();
  res.clearCookie("admin_access", { ...cookieBase });
  res.clearCookie("admin_refresh", { ...cookieBase });
}

// =========================================================================
// requireAdmin middleware
// Token resolution order:
//   1. Authorization: Bearer <token> header  (for API clients / Postman)
//   2. admin_access cookie                   (for browser-based frontend)
//
// Silent refresh:
//   If the access token is specifically EXPIRED (not tampered/invalid),
//   we transparently try the admin_refresh cookie. If valid, we issue a
//   fresh token pair, overwrite the cookies, and continue the request —
//   the frontend never sees a 401 for a simple expiry.
// =========================================================================
export async function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  // 1 — Header
  const authHeader = req.headers.authorization;
  let token: string | undefined;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  }

  // 2 — Cookie fallback
  if (!token && req.cookies?.admin_access) {
    token = req.cookies.admin_access as string;
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Not authenticated. Please log in.",
    });
  }

  try {
    // Happy path — access token is still valid
    const decoded = jwt.verify(token, env.JWT_SECRET) as any;

    // RBAC: Ensure token has admin role
    if (decoded.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Forbidden: Admin privileges required.",
      });
    }

    // Verify against DB to ensure role hasn't been changed/revoked in database
    const adminsCol = await getAdminsCollection();
    const adminOid = ObjectId.isValid(decoded.adminId)
      ? new ObjectId(decoded.adminId)
      : undefined;
    const dbAdmin = await adminsCol.findOne({
      $or: [
        ...(adminOid ? [{ _id: adminOid }] : []),
        { id: decoded.adminId },
        { email: decoded.email },
      ],
    });

    if (!dbAdmin || dbAdmin.role !== "admin") {
      clearAuthCookies(res);
      return res.status(403).json({
        success: false,
        message: "Forbidden: Admin privileges required.",
      });
    }

    (req as any).admin = {
      ...decoded,
      role: dbAdmin.role,
    };
    return next();
  } catch (err: any) {
    // Only attempt silent refresh for a cleanly expired token.
    // Any other error (bad signature, malformed) is a hard 401.
    if (err?.name !== "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Access token is invalid. Please log in again.",
      });
    }

    // --- Silent refresh path ---
    const refreshToken: string | undefined = req.cookies?.admin_refresh;

    if (!refreshToken) {
      return res.status(401).json({
        success: false,
        message: "Session expired. Please log in again.",
      });
    }

    const decoded = verifyRefreshToken(refreshToken);
    if (!decoded) {
      clearAuthCookies(res);
      return res.status(401).json({
        success: false,
        message: "Session fully expired. Please log in again.",
      });
    }

    // RBAC: Check DB for current role
    const adminsCol = await getAdminsCollection();
    const adminOid = ObjectId.isValid(decoded.adminId)
      ? new ObjectId(decoded.adminId)
      : undefined;
    const dbAdmin = await adminsCol.findOne({
      $or: [
        ...(adminOid ? [{ _id: adminOid }] : []),
        { id: decoded.adminId },
        { email: decoded.email },
      ],
    });

    if (!dbAdmin || dbAdmin.role !== "admin") {
      clearAuthCookies(res);
      return res.status(403).json({
        success: false,
        message: "Forbidden: Admin privileges required.",
      });
    }

    // Issue a fresh token pair and write it back to cookies
    const fresh = signAdminTokens({
      id: (dbAdmin._id || dbAdmin.id).toString(),
      email: dbAdmin.email,
      role: dbAdmin.role,
      shopName: dbAdmin.shopName,
    });

    setAuthCookies(res, fresh);

    // Attach the refreshed identity to the request and carry on
    (req as any).admin = {
      adminId: (dbAdmin._id || dbAdmin.id).toString(),
      email: dbAdmin.email,
      role: dbAdmin.role,
      shopName: dbAdmin.shopName,
    };

    return next();
  }
}

// =========================================================================
// verifyRefreshToken
// Verifies a refresh token and returns its decoded payload, or null on failure.
// =========================================================================
export function verifyRefreshToken(token: string) {
  try {
    return jwt.verify(token, getRefreshSecret()) as {
      adminId: string;
      email: string;
      role: string;
      shopName: string;
    };
  } catch {
    return null;
  }
}

