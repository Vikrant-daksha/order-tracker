import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { ObjectId } from "mongodb";
import { getAdminsCollection, getServicesCollection } from "../lib/mongo";

/** Safely convert a string to ObjectId. Returns undefined if the string isn't a
 *  valid 24-char hex ObjectId — callers spread the result so undefined is safe. */
function toObjectId(id: string): ObjectId | undefined {
  return ObjectId.isValid(id) ? new ObjectId(id) : undefined;
}
import {
  signAdminTokens,
  setAuthCookies,
  clearAuthCookies,
  requireAdmin,
  verifyRefreshToken,
} from "../lib/adminAuth";
import { authRateLimiter } from "../middlewares/rateLimitMiddleware";
import {
  upload,
  uploadShopImages,
  uploadServiceImages,
} from "../lib/cloudinary";
import { env } from "../lib/env";

const adminRouter: Router = Router();

/** Safely parse stringified JSON from multipart/form-data */
function parseIfJson(val: any) {
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

// Lazy collection helpers (no top-level await so Cloudflare Workers isolates boot cleanly)

// =========================================================================
// INTERFACES
// =========================================================================

type DaySchedule = string; // e.g. "10am – 6pm" | "Closed"

export interface OpeningTimings {
  monday?: DaySchedule;
  tuesday?: DaySchedule;
  wednesday?: DaySchedule;
  thursday?: DaySchedule;
  friday?: DaySchedule;
  saturday?: DaySchedule;
  sunday?: DaySchedule;
}

export interface Admin {
  _id?: string;
  id?: string;
  email: string;
  password: string; // always stored as bcrypt hash
  role: "user" | "admin";
  shopName: string;
  openingTimings: OpeningTimings;
  location: string;
  phone: string;
  shopImages: string[]; // Cloudinary URLs
  createdAt?: string;
}

export interface ServiceFeature {
  name: string;
  price: string; // e.g. "₹500" | "Free"
  additive: boolean; // true = adds to base price; false = replaces it
  required: boolean; // customer must pick from this group
  oneOrMany: number; // 1 = pick exactly one; >1 = pick up to N
}

export interface ServiceOptions {
  // Each key is a feature-group label; value is an array of choices.
  // e.g. { "Colour": [ {name:"Balayage",...}, {name:"Highlights",...} ] }
  [featureGroupName: string]: ServiceFeature[];
}

export interface Service {
  _id?: string;
  id?: string;
  serviceName: string;
  serviceImages: string[]; // Cloudinary URLs
  serviceType: string; // e.g. "Hair" | "Nails" | "Skin"
  serviceDuration: string; // e.g. "45 mins" | "1.5 hours"
  basePrice: string; // e.g. "500" or "₹500"
  serviceOptions: ServiceOptions;
  serviceDown: boolean; // true = hidden from customers
  shopId: string; // Admin._id
  createdAt?: string;
}

/** Strip password before sending any Admin document to the client. */
function safeAdmin(admin: any) {
  const { password, ...safe } = admin;
  return safe;
}

// =========================================================================
// ZOD SCHEMAS
// =========================================================================

const OpeningTimingsSchema = z.object({
  monday: z.string().optional(),
  tuesday: z.string().optional(),
  wednesday: z.string().optional(),
  thursday: z.string().optional(),
  friday: z.string().optional(),
  saturday: z.string().optional(),
  sunday: z.string().optional(),
});

const AdminRegisterSchema = z.object({
  email: z.string().email("Valid email is required"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  role: z.literal("user").optional().default("user"),
  shopName: z.string().min(1, "Shop name is required"),
  openingTimings: OpeningTimingsSchema,
  location: z.string().min(1, "Location is required"),
  phone: z.string().min(1, "Phone is required"),
  shopImages: z.array(z.string()).default([]),
});

const AdminLoginSchema = z.object({
  email: z.string().email("Valid email is required"),
  password: z.string().min(1, "Password is required"),
});

const ShopUpdateSchema = z.object({
  shopName: z.string().min(1).optional(),
  openingTimings: OpeningTimingsSchema.optional(),
  location: z.string().min(1).optional(),
  phone: z.string().min(1).optional(),
  shopImages: z.array(z.string()).optional(),
});

const ServiceFeatureSchema = z.object({
  name: z.string().min(1),
  price: z.string(),
  additive: z.boolean(),
  required: z.boolean(),
  oneOrMany: z.number().int().min(1),
});

const ServiceCreateSchema = z.object({
  shopId: z.string().min(1, "shopId is required").optional(),
  serviceName: z.string().min(1, "Service name is required"),
  serviceImages: z.array(z.string()).default([]),
  serviceType: z.string().min(1, "Service type is required"),
  serviceDuration: z.string().min(1, "Duration is required"),
  basePrice: z
    .union([z.string().min(1, "Base price is required"), z.number()])
    .transform((val) => String(val)),
  serviceOptions: z.record(z.array(ServiceFeatureSchema)).default({}),
  serviceDown: z.boolean().default(false),
});

// =========================================================================
// 1. POST /admin/register  (Direct file upload or URL)
// Supports multipart/form-data with "images" field to upload directly to Cloudinary
// =========================================================================
adminRouter.post(
  "/admin/register",
  authRateLimiter,
  upload.array("images", 10),
  async (req: Request, res: Response) => {
    try {
      if (typeof req.body.openingTimings === "string") {
        req.body.openingTimings = parseIfJson(req.body.openingTimings);
      }
      if (typeof req.body.shopImages === "string") {
        req.body.shopImages = parseIfJson(req.body.shopImages);
      } else if (!req.body.shopImages) {
        req.body.shopImages = [];
      }

      const check = AdminRegisterSchema.safeParse(req.body);
      if (!check.success) {
        return res.status(400).json({
          success: false,
          message: check.error.flatten().fieldErrors,
        });
      }

      const data = check.data;

      // Prevent duplicate emails
      const adminsCol = await getAdminsCollection();
      const existing = await adminsCol.findOne({ email: data.email });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: "Admin with this email already exists",
        });
      }

      // Upload raw image files if provided via multipart/form-data
      const files = req.files as Express.Multer.File[];
      let uploadedUrls: string[] = [];
      if (files && files.length > 0) {
        const uploadResults = await uploadShopImages(data.shopName, files);
        uploadedUrls = uploadResults.map((r) => r.secure_url);
      }

      const finalShopImages = [
        ...(Array.isArray(data.shopImages) ? data.shopImages : []),
        ...uploadedUrls,
      ];

      const hashedPassword = await bcrypt.hash(data.password, 12);
      const createdAt = new Date().toISOString();

      const newAdmin: Admin = {
        email: data.email,
        password: hashedPassword,
        role: "user",
        shopName: data.shopName,
        openingTimings: data.openingTimings,
        location: data.location,
        phone: data.phone,
        shopImages: finalShopImages,
        createdAt,
      };

      const insertedDoc = await adminsCol.insertOne(newAdmin as any);

      // Write the generated _id back so safeAdmin() includes it in the response.
      (newAdmin as any)._id = insertedDoc.insertedId.toString();

      return res.status(201).json({
        success: true,
        message:
          "Registration submitted successfully. Admin privileges require manual approval.",
        admin: safeAdmin(newAdmin),
      });
    } catch (error) {
      console.error("Error in admin register:", error);
      return res
        .status(500)
        .json({ success: false, error: "Registration failed" });
    }
  },
);

// =========================================================================
// 2. POST /admin/login  (Public)
// =========================================================================
adminRouter.post(
  "/admin/login",
  authRateLimiter,
  async (req: Request, res: Response) => {
    const check = AdminLoginSchema.safeParse(req.body);
    if (!check.success) {
      return res.status(400).json({
        success: false,
        message: check.error.flatten().fieldErrors,
      });
    }

    const { email, password } = check.data;

    const adminsCol = await getAdminsCollection();
    const admin: any = await adminsCol.findOne({ email });
    if (!admin) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid credentials" });
    }

    const isMatch = await bcrypt.compare(password, admin.password);
    if (!isMatch) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid credentials" });
    }

    // Role check: Strictly check for role === 'admin'
    if (admin.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied: Admin privileges required.",
      });
    }

    const tokens = signAdminTokens({
      id: admin._id,
      email: admin.email,
      role: admin.role,
      shopName: admin.shopName,
    });

    setAuthCookies(res, tokens);

    return res.status(200).json({
      success: true,
      message: "Login successful",
      admin: safeAdmin(admin),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });
  },
);

// =========================================================================
// 3. GET /admin/shop  (Public — Anyone can view the shop)
// Public route for customers (and admin) to view the shop storefront.
// Defaults to env.SHOP_EMAIL ("cherrybrush.in@gmail.com") if no id/query provided.
// Supports: /admin/shop, /admin/shop/:id, /admin/get-shop
// Password is never included.
// =========================================================================
adminRouter.get(
  ["/admin/shop", "/admin/shop/:id", "/admin/get-shop"],
  async (req: Request, res: Response) => {
    const adminsCol = await getAdminsCollection();
    // req.params.id is string | string[] — coerce to string
    const identifier: string =
      (Array.isArray(req.params.id) ? req.params.id[0] : req.params.id) ||
      (req.query.email as string) ||
      (req.query.id as string) ||
      env.SHOP_EMAIL;

    const oid = toObjectId(identifier);
    const admin: any = await adminsCol.findOne({
      $or: [
        { email: identifier },
        { id: identifier },
        ...(oid ? [{ _id: oid }] : []),
      ],
    });
    if (!admin) {
      return res.status(404).json({
        success: false,
        message: `Shop not found for ${identifier}`,
      });
    }

    return res.status(200).json({ success: true, shop: safeAdmin(admin) });
  },
);

// =========================================================================
// 4. PUT /admin/shop  (Protected — Admin only on edit)
// Admin only needs shop access on edit to update shop profile.
// Supports multipart/form-data with "images" field to directly upload to Cloudinary
// =========================================================================
adminRouter.put(
  ["/admin/shop", "/admin/shop/:id"],
  requireAdmin,
  upload.array("images", 10),
  async (req: Request, res: Response) => {
    try {
      if (typeof req.body.openingTimings === "string") {
        req.body.openingTimings = parseIfJson(req.body.openingTimings);
      }
      if (typeof req.body.shopImages === "string") {
        req.body.shopImages = parseIfJson(req.body.shopImages);
      }

      const check = ShopUpdateSchema.safeParse(req.body);
      if (!check.success) {
        return res.status(400).json({
          success: false,
          message: check.error.flatten().fieldErrors,
        });
      }

      const updates = check.data;
      const files = req.files as Express.Multer.File[];

      if (Object.keys(updates).length === 0 && (!files || files.length === 0)) {
        return res.status(400).json({
          success: false,
          message: "No fields or images provided to update",
        });
      }

      const adminsCol = await getAdminsCollection();
      const adminUser = (req as any).admin;
      const targetIdentifier =
        req.params.id ||
        adminUser?.email ||
        adminUser?.adminId ||
        env.SHOP_EMAIL;

      const toid = toObjectId(targetIdentifier);
      const filter: Record<string, any> = {
        $or: [
          { email: targetIdentifier },
          { id: targetIdentifier },
          ...(toid ? [{ _id: toid }] : []),
        ],
      };

      if (files && files.length > 0) {
        const shopName =
          updates.shopName || adminUser?.shopName || "cherrybrush_shop";
        const uploadResults = await uploadShopImages(shopName, files);
        const newUrls = uploadResults.map((r) => r.secure_url);

        const existingShop = await adminsCol.findOne(filter);
        const currentImages = Array.isArray(updates.shopImages)
          ? updates.shopImages
          : existingShop?.shopImages || [];
        updates.shopImages = [...currentImages, ...newUrls];
      }

      const updateResult = await adminsCol.updateOne(filter, {
        $set: { ...updates, updatedAt: new Date().toISOString() },
      });

      if (updateResult.matchedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Shop not found" });
      }

      const updatedShop = await adminsCol.findOne(filter);
      return res.status(200).json({
        success: true,
        message: "Shop updated successfully",
        shop: safeAdmin(updatedShop),
      });
    } catch (error) {
      console.error("Error updating shop:", error);
      return res
        .status(500)
        .json({ success: false, error: "Failed to update shop" });
    }
  },
);

// =========================================================================
// 5. POST /admin/services/create  (Protected — admin only)
// Supports multipart/form-data with "images" field to directly upload to Cloudinary
// =========================================================================
adminRouter.post(
  "/admin/services/create",
  requireAdmin,
  upload.array("images", 10),
  async (req: Request, res: Response) => {
    try {
      if (typeof req.body.serviceOptions === "string") {
        req.body.serviceOptions = parseIfJson(req.body.serviceOptions);
      }
      if (typeof req.body.serviceImages === "string") {
        req.body.serviceImages = parseIfJson(req.body.serviceImages);
      } else if (!req.body.serviceImages) {
        req.body.serviceImages = [];
      }
      if (typeof req.body.serviceDown === "string") {
        req.body.serviceDown = req.body.serviceDown === "true";
      }

      const check = ServiceCreateSchema.safeParse(req.body);
      if (!check.success) {
        return res.status(400).json({
          success: false,
          message: check.error.flatten().fieldErrors,
        });
      }

      const data = check.data;

      const targetShopId = data.shopId || (req as any).admin?.adminId;
      if (!targetShopId) {
        return res.status(400).json({
          success: false,
          message: "shopId is required or you must be logged in as an admin",
        });
      }

      // Verify the shopId points to a real admin
      const adminsCol = await getAdminsCollection();
      const servicesCol = await getServicesCollection();
      const shopOid = toObjectId(targetShopId);
      const shop = await adminsCol.findOne({
        $or: [
          { id: targetShopId },
          ...(shopOid ? [{ _id: shopOid }] : []),
          { email: targetShopId },
        ],
      });
      if (!shop) {
        return res.status(404).json({
          success: false,
          message: "Shop not found for provided shopId",
        });
      }

      const files = req.files as Express.Multer.File[];
      let uploadedUrls: string[] = [];
      if (files && files.length > 0) {
        const uploadResults = await uploadServiceImages(
          data.serviceName,
          files,
        );
        uploadedUrls = uploadResults.map((r) => r.secure_url);
      }

      const finalServiceImages = [
        ...(Array.isArray(data.serviceImages) ? data.serviceImages : []),
        ...uploadedUrls,
      ];

      const createdAt = new Date().toISOString();

      const newService: Service = {
        serviceName: data.serviceName,
        serviceImages: finalServiceImages,
        serviceType: data.serviceType,
        serviceDuration: data.serviceDuration,
        basePrice: data.basePrice,
        serviceOptions: data.serviceOptions,
        serviceDown: data.serviceDown,
        shopId: (shop.id || shop._id || targetShopId).toString(),
        createdAt,
      };

      await servicesCol.insertOne(newService as any);

      return res.status(201).json({ success: true, service: newService });
    } catch (error) {
      console.error("Error creating service:", error);
      return res
        .status(500)
        .json({ success: false, error: "Failed to create service" });
    }
  },
);

// =========================================================================
// 6. POST /admin/upload-shop-images  (Protected — admin only)
// Uploads standalone shop images into: cherrybrush/shops/<shopName>
// =========================================================================
adminRouter.post(
  "/admin/upload-shop-images",
  requireAdmin,
  upload.array("images", 10),
  async (req: Request, res: Response) => {
    try {
      const shopName = (req.body.shopName ||
        (req as any).admin?.shopName ||
        "cherrybrush_shop") as string;
      const files = req.files as Express.Multer.File[];

      if (!files || files.length === 0) {
        return res
          .status(400)
          .json({ success: false, error: "No image files provided" });
      }

      const uploadResults = await uploadShopImages(shopName, files);
      const imageUrls = uploadResults.map((result) => result.secure_url);

      return res.status(200).json({
        success: true,
        shopName,
        imageUrls,
      });
    } catch (error) {
      console.error("Error uploading shop images:", error);
      return res
        .status(500)
        .json({ success: false, error: "Failed to upload shop images" });
    }
  },
);

// =========================================================================
// 7. POST /admin/upload-service-images  (Protected — admin only)
// Uploads standalone service images into: cherrybrush/services/<serviceName>
// =========================================================================
adminRouter.post(
  "/admin/upload-service-images",
  requireAdmin,
  upload.array("images", 10),
  async (req: Request, res: Response) => {
    try {
      const serviceName = (req.body.serviceName ||
        req.query.serviceName ||
        "general_service") as string;
      const files = req.files as Express.Multer.File[];

      if (!files || files.length === 0) {
        return res
          .status(400)
          .json({ success: false, error: "No image files provided" });
      }

      const uploadResults = await uploadServiceImages(serviceName, files);
      const imageUrls = uploadResults.map((result) => result.secure_url);

      return res.status(200).json({
        success: true,
        serviceName,
        imageUrls,
      });
    } catch (error) {
      console.error("Error uploading service images:", error);
      return res
        .status(500)
        .json({ success: false, error: "Failed to upload service images" });
    }
  },
);

// =========================================================================
// 6. GET /admin/services  (Public)
// ?shopId=  — filter by shop (required for frontend slot booking page)
// ?includeDown=true  — admin can pass this to also see downed services
// =========================================================================
adminRouter.get("/admin/services", async (req: Request, res: Response) => {
  const { shopId, includeDown } = req.query;

  const filter: Record<string, any> = {};
  if (shopId) filter.shopId = shopId;

  // By default, hide services that are down (unavailable) from customers.
  // Admins can pass ?includeDown=true to see everything.
  if (includeDown !== "true") {
    filter.serviceDown = { $ne: true };
  }

  const servicesCol = await getServicesCollection();
  const services = await servicesCol
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  return res.status(200).json({ success: true, services });
});

// =========================================================================
// 8. POST /admin/refresh-token  (Public — called when access token expires)
// The frontend sends the refresh token either via the admin_refresh cookie
// (automatic in browsers) or as { refreshToken } in the JSON body (API
// clients). A fresh access + refresh token pair is issued and written back
// into cookies so the frontend never has to touch token storage manually.
// =========================================================================
adminRouter.post(
  "/admin/refresh-token",
  async (req: Request, res: Response) => {
    // Prefer cookie, fall back to JSON body (for non-browser API clients)
    const rawToken: string | undefined =
      req.cookies?.admin_refresh || req.body?.refreshToken;

    if (!rawToken) {
      return res.status(401).json({
        success: false,
        message: "No refresh token provided. Please log in again.",
      });
    }

    const decoded = verifyRefreshToken(rawToken);
    if (!decoded) {
      clearAuthCookies(res); // wipe stale cookies if present
      return res.status(401).json({
        success: false,
        message: "Refresh token invalid or expired. Please log in again.",
      });
    }

    // Confirm the admin still exists in the DB (handles deleted / deactivated accounts)
    const adminsCol = await getAdminsCollection();
    const adminOid = toObjectId(decoded.adminId);
    const admin: any = await adminsCol.findOne({
      $or: [
        ...(adminOid ? [{ _id: adminOid }] : []),
        { id: decoded.adminId },
        { email: decoded.email },
      ],
    });

    if (!admin || admin.role !== "admin") {
      clearAuthCookies(res);
      return res.status(403).json({
        success: false,
        message: "Forbidden: Admin privileges required.",
      });
    }

    const tokens = signAdminTokens({
      id: (admin._id || admin.id).toString(),
      email: admin.email,
      role: admin.role,
      shopName: admin.shopName,
    });

    setAuthCookies(res, tokens);

    return res.status(200).json({
      success: true,
      message: "Tokens refreshed successfully",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    });
  },
);

// =========================================================================
// 9. POST /admin/logout  (Protected — clears auth cookies)
// =========================================================================
adminRouter.post(
  "/admin/logout",
  requireAdmin,
  (req: Request, res: Response) => {
    clearAuthCookies(res);
    return res
      .status(200)
      .json({ success: true, message: "Logged out successfully" });
  },
);

/** Normalize a multipart field that may be undefined, a single string,
 *  a JSON-encoded array string, or string[] into a clean string[]. */
function normalizeStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      const parsed = parseIfJson(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    }
    return [trimmed];
  }
  return [];
}

/** Look up a service by Mongo _id, id, or serviceId. */
async function findServiceById(svcId: string) {
  const servicesCol = await getServicesCollection();
  const svcOid = toObjectId(svcId);
  return servicesCol.findOne({
    $or: [
      ...(svcOid ? [{ _id: svcOid }] : []),
      { id: svcId },
      { serviceId: svcId },
    ],
  });
}

/** Wrap multer upload so file-count/size/type errors return JSON instead of HTML. */
function handleServiceImageUpload(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  upload.array("images", 10)(req, res, (err: any) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || "Invalid image upload",
      });
    }
    next();
  });
}

const ServiceEditSchema = z.object({
  shopId: z.string().trim().optional(),
  serviceName: z.string().trim().min(1, "Service name is required"),
  serviceType: z.string().trim().min(1, "Service type is required"),
  serviceDuration: z.string().trim().min(1, "Service duration is required"),
  basePrice: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => (val === undefined ? "" : String(val).trim())),
  serviceDown: z.boolean(),
  serviceOptions: z.record(z.array(ServiceFeatureSchema)).default({}),
});

// =========================================================================
// 10. POST /admin/services/edit/:svcId  (Protected — admin only)
// Edits an existing service (multipart/form-data with optional "images" files).
// =========================================================================
adminRouter.post(
  "/admin/services/edit/:svcId",
  requireAdmin,
  handleServiceImageUpload,
  async (req: Request, res: Response) => {
    try {
      // Step 1: Verify requester is an authenticated admin
      const adminUser = (req as any).admin;
      if (!adminUser || adminUser.role !== "admin") {
        return res.status(403).json({
          success: false,
          message: "Forbidden: Admin privileges required.",
        });
      }

      // Step 2: Validate :svcId param and optional body ID aliases
      const rawSvcId = Array.isArray(req.params.svcId)
        ? req.params.svcId[0]
        : req.params.svcId;
      const svcId = rawSvcId?.trim();

      if (!svcId) {
        return res.status(400).json({
          success: false,
          message: "Service ID is required",
        });
      }

      for (const alias of ["serviceId", "id", "_id"] as const) {
        const bodyAlias = req.body?.[alias];
        if (
          typeof bodyAlias === "string" &&
          bodyAlias.trim() &&
          bodyAlias.trim() !== svcId
        ) {
          return res.status(400).json({
            success: false,
            message: `Mismatched ${alias}: expected ${svcId}`,
          });
        }
      }

      // Step 3: Check that the service exists before validating/uploading
      const existingService = await findServiceById(svcId);
      if (!existingService) {
        return res.status(404).json({
          success: false,
          message: "Service not found",
        });
      }

      // Step 4: Parse and normalize multipart/form-data fields
      const body: Record<string, any> = { ...req.body };

      // Parse serviceDown ("true" | "false" string or native boolean)
      if (typeof body.serviceDown === "string") {
        const normalizedDown = body.serviceDown.trim().toLowerCase();
        if (normalizedDown === "true") {
          body.serviceDown = true;
        } else if (normalizedDown === "false") {
          body.serviceDown = false;
        } else {
          return res.status(400).json({
            success: false,
            message: "serviceDown must be 'true' or 'false'",
          });
        }
      } else if (typeof body.serviceDown !== "boolean") {
        return res.status(400).json({
          success: false,
          message: "serviceDown is required ('true' or 'false')",
        });
      }

      // Parse serviceOptions; missing/empty clears existing options to {}
      if (
        body.serviceOptions === undefined ||
        body.serviceOptions === "" ||
        body.serviceOptions === "null"
      ) {
        body.serviceOptions = {};
      } else if (typeof body.serviceOptions === "string") {
        try {
          const parsedOptions = JSON.parse(body.serviceOptions);
          body.serviceOptions = parsedOptions === null ? {} : parsedOptions;
        } catch {
          return res.status(400).json({
            success: false,
            message: "Invalid serviceOptions JSON format",
          });
        }
      }

      const check = ServiceEditSchema.safeParse(body);
      if (!check.success) {
        const errorMessage = check.error.issues
          .map((issue) =>
            issue.path.length > 0
              ? `${issue.path.join(".")}: ${issue.message}`
              : issue.message,
          )
          .join("; ");
        return res.status(400).json({
          success: false,
          message: errorMessage || "Invalid service update payload",
        });
      }

      const data = check.data;

      // Step 5: Verify shopId if provided, otherwise retain existing shopId
      let resolvedShopId: string =
        existingService.shopId || adminUser.adminId || "";
      if (data.shopId) {
        const adminsCol = await getAdminsCollection();
        const shopOid = toObjectId(data.shopId);
        const shop = await adminsCol.findOne({
          $or: [
            { id: data.shopId },
            ...(shopOid ? [{ _id: shopOid }] : []),
            { email: data.shopId },
          ],
        });
        if (!shop) {
          return res.status(404).json({
            success: false,
            message: "Shop not found for provided shopId",
          });
        }
        resolvedShopId = (shop.id || shop._id || data.shopId).toString();
      }

      // Step 6: Normalize kept existing URLs and upload any new image files
      const rawKeptImages =
        req.body.existingImages !== undefined
          ? req.body.existingImages
          : req.body.serviceImages;
      const keptExistingUrls = normalizeStringArray(rawKeptImages);

      const files = (req.files as Express.Multer.File[]) || [];
      let newlyUploadedUrls: string[] = [];
      if (files.length > 0) {
        const uploadResults = await uploadServiceImages(
          data.serviceName,
          files,
        );
        newlyUploadedUrls = uploadResults.map((r) => r.secure_url);
      }

      const finalServiceImages = [...keptExistingUrls, ...newlyUploadedUrls];

      // Step 7: Persist updates in MongoDB (including cleared basePrice/options)
      const updatedFields = {
        serviceName: data.serviceName,
        serviceType: data.serviceType,
        serviceDuration: data.serviceDuration,
        basePrice: data.basePrice,
        serviceDown: data.serviceDown,
        serviceImages: finalServiceImages,
        serviceOptions: data.serviceOptions,
        shopId: resolvedShopId,
        updatedAt: new Date().toISOString(),
      };

      const servicesCol = await getServicesCollection();
      const updateResult = await servicesCol.updateOne(
        { _id: existingService._id },
        { $set: updatedFields },
      );

      if (updateResult.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "Service not found",
        });
      }

      const updatedService = await servicesCol.findOne({
        _id: existingService._id,
      });

      return res.status(200).json({
        success: true,
        message: "Service updated successfully",
        service: updatedService,
      });
    } catch (error) {
      console.error("Error editing service:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to edit service",
      });
    }
  },
);

// =========================================================================
// 11. DELETE /admin/services/:svcId  (Protected — admin only)
// Deletes a service and always returns JSON (200 OK) so res.json() succeeds.
// =========================================================================
adminRouter.delete(
  "/admin/services/:svcId",
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      // Step 1: Verify requester is an authenticated admin
      const adminUser = (req as any).admin;
      if (!adminUser || adminUser.role !== "admin") {
        return res.status(403).json({
          success: false,
          message: "Forbidden: Admin privileges required.",
        });
      }

      // Step 2: Validate :svcId param
      const rawSvcId = Array.isArray(req.params.svcId)
        ? req.params.svcId[0]
        : req.params.svcId;
      const svcId = rawSvcId?.trim();

      if (!svcId) {
        return res.status(400).json({
          success: false,
          message: "Service ID is required",
        });
      }

      // Step 3: Check that the service exists
      const existingService = await findServiceById(svcId);
      if (!existingService) {
        return res.status(404).json({
          success: false,
          message: "Service not found",
        });
      }

      // Step 4: Delete the service
      const servicesCol = await getServicesCollection();
      const deleteResult = await servicesCol.deleteOne({
        _id: existingService._id,
      });

      if (deleteResult.deletedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "Service not found",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Service deleted successfully",
      });
    } catch (error) {
      console.error("Error deleting service:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to delete service",
      });
    }
  },
);

export default adminRouter;
