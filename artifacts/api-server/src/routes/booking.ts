import { Router, Request, Response } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import {
  getBookingsCollection,
  getAdminsCollection,
  getCustomersCollection,
  trackBackgroundTask,
} from "../lib/mongo";
import { requireAdmin } from "../lib/adminAuth";
import { env } from "../lib/env";
import { sendBookingNotifications } from "../lib/mailer";

const bookingRouter: Router = Router();

// =========================================================================
// TIME HELPERS
// =========================================================================

/**
 * Parses a timeSlot string (e.g. "10:00 AM", "02:30 PM", "14:00", "10:00 AM - 11:00 AM")
 * into total minutes elapsed from midnight (0 - 1439).
 */
export function parseSlotMinutes(timeSlot: string): number | null {
  const startPart = timeSlot.split(/[-–—]/)[0].trim();
  const match = startPart.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!match) return null;

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const modifier = match[3]?.toUpperCase();

  if (modifier === "PM" && hours < 12) {
    hours += 12;
  } else if (modifier === "AM" && hours === 12) {
    hours = 0;
  }

  return hours * 60 + minutes;
}

/**
 * Checks whether the requested date and time slot has already passed in the local timezone.
 */
export function isSlotInPast(
  dateStr: string,
  timeSlot: string,
  timeZone: string = env.TIMEZONE,
): boolean {
  const now = new Date();

  // Get current YYYY-MM-DD in the local timezone ("en-CA" standard produces YYYY-MM-DD)
  const currentDateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  if (dateStr < currentDateStr) {
    return true;
  }

  if (dateStr > currentDateStr) {
    return false;
  }

  // Booking is for today — compare the slot start time against the current time
  const slotMinutes = parseSlotMinutes(timeSlot);
  if (slotMinutes !== null) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      hour: "numeric",
      minute: "numeric",
    }).formatToParts(now);

    const currentHour = parseInt(
      parts.find((p) => p.type === "hour")?.value ?? "0",
      10,
    );
    const currentMinute = parseInt(
      parts.find((p) => p.type === "minute")?.value ?? "0",
      10,
    );
    const currentMinutes = currentHour * 60 + currentMinute;

    return slotMinutes <= currentMinutes;
  }

  return false;
}

// =========================================================================
// INTERFACES
// =========================================================================

const bookingStatusEnum = {
  CONFIRMED: "CONFIRMED",
  CANCELLED: "CANCELLED",
  COMPLETED: "COMPLETED",
};

export interface CartItem {
  serviceId: string; // references Service._id
  serviceName: string;
  selectedOptions: {
    featureName: string;
    price: string;
    additive: boolean;
  }[];
  totalPrice: number;
}

export interface Booking {
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  shopId: string; // Admin._id — which shop this booking belongs to
  date: string; // "YYYY-MM-DD"
  timeSlot: string; // e.g. "10:00 AM"
  cart: CartItem[];
  notes?: string;
  status: keyof typeof bookingStatusEnum;
  createdAt?: string;
  deleted?: boolean;
}

// =========================================================================
// ZOD SCHEMAS
// =========================================================================

const CartItemSchema = z.object({
  serviceId: z.string().min(1),
  serviceName: z.string().min(1),
  selectedOptions: z
    .array(
      z.object({
        featureName: z.string(),
        price: z.string(),
        additive: z.boolean(),
      }),
    )
    .default([]),
  totalPrice: z.number().min(0),
});

const BookingCreateSchema = z.object({
  customerName: z.string().min(1, "Customer name is required"),
  customerEmail: z
    .string()
    .email("Valid customer email is required")
    .optional(),
  customerPhone: z.string().min(1, "Customer phone is required"),
  shopId: z.string().min(1, "shopId is required"),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
  timeSlot: z.string().min(1, "Time slot is required"),
  cart: z.array(CartItemSchema).min(1, "Cart must have at least one service"),
  notes: z.string().optional(),
});

// =========================================================================
// 1. POST /bookings/create  (Public)
// Validates input, checks for past time and conflicting slots, then inserts.
// Returns 400 if the slot is in the past.
// Returns 409 if the slot is already taken for that shop + date + time.
// =========================================================================
bookingRouter.post("/bookings/create", async (req: Request, res: Response) => {
  const check = BookingCreateSchema.safeParse(req.body);
  if (!check.success) {
    return res.status(400).json({
      success: false,
      message: check.error.flatten().fieldErrors,
    });
  }

  const data = check.data;

  // --- Slot validation: prevent booking slots in the past ---
  if (isSlotInPast(data.date, data.timeSlot)) {
    return res.status(400).json({
      success: false,
      message:
        "Cannot book a time slot in the past. Please choose an upcoming date and time.",
    });
  }

  // --- Conflict check: same shop + date + timeSlot already booked? ---
  const bookingsCol = await getBookingsCollection();
  const conflict = await bookingsCol.findOne({
    shopId: data.shopId,
    date: data.date,
    timeSlot: data.timeSlot,
    deleted: { $ne: true },
  });

  if (conflict) {
    return res.status(409).json({
      success: false,
      message: "This time slot is already booked. Please choose another.",
    });
  }

  const createdAt = new Date().toISOString();

  const newBooking: Booking = {
    customerName: data.customerName,
    customerEmail: data.customerEmail,
    customerPhone: data.customerPhone,
    shopId: data.shopId,
    date: data.date,
    timeSlot: data.timeSlot,
    cart: data.cart,
    notes: data.notes,
    createdAt,
    deleted: false,
    status: "CONFIRMED",
  };

  const insertedDoc = await bookingsCol.insertOne(newBooking as any);

  // --- Asynchronous Email Notifications (Fire-and-forget) ---
  trackBackgroundTask(
    (async () => {
      try {
        const adminsCol = await getAdminsCollection();
        const customersCol = await getCustomersCollection();
        const adminFilter: any[] = [{ email: data.shopId }];
        if (ObjectId.isValid(data.shopId)) {
          adminFilter.push({ _id: new ObjectId(data.shopId) });
        }
        const admin = await adminsCol.findOne({ $or: adminFilter });

        const adminEmail = admin?.email || env.MAIL_USER;
        const shopName = admin?.shopName || "CherryBrush Salon";
        const shopPhone = admin?.phone;
        const shopLocation = admin?.location;

        // Determine customer email: use booking email if provided, or lookup customer profile by phone
        let targetCustomerEmail = newBooking.customerEmail?.trim();
        if (!targetCustomerEmail && data.customerPhone) {
          try {
            const existingCustomer = await customersCol.findOne({
              $or: [
                { phone: data.customerPhone },
                { "customerData.phone": data.customerPhone },
              ],
            });
            const foundEmail =
              existingCustomer?.email || existingCustomer?.customerData?.email;
            if (foundEmail && typeof foundEmail === "string") {
              targetCustomerEmail = foundEmail.trim();
            }
          } catch {
            // Ignore lookup errors
          }
        }

        await sendBookingNotifications({
          booking: {
            ...newBooking,
            customerEmail: targetCustomerEmail,
          },
          shopName,
          adminEmail,
          shopPhone,
          shopLocation,
          bookingId: insertedDoc.insertedId.toString(),
        });
      } catch (err) {
        console.error("[bookings/create] Email notification error:", err);
      }
    })(),
  );

  return res.status(201).json({
    success: true,
    message: "Booking confirmed!",
    booking: newBooking,
  });
});

// =========================================================================
// 2. GET /bookings/taken-slots  (Public — ZERO customer PII exposed)
// ?date=YYYY-MM-DD  (required)
// ?shopId=          (required)
// Returns only the array of taken timeSlot strings for that day.
// Frontend uses this to grey-out unavailable slots in the calendar UI.
// =========================================================================
bookingRouter.get(
  "/bookings/taken-slots",
  async (req: Request, res: Response) => {
    const { date, shopId } = req.query;

    if (!date || !shopId) {
      return res.status(400).json({
        success: false,
        message:
          "Both 'date' (YYYY-MM-DD) and 'shopId' query params are required",
      });
    }

    const bookingsCol = await getBookingsCollection();
    const bookings = await bookingsCol
      .find({ date, shopId, deleted: { $ne: true } })
      .project({ timeSlot: 1, _id: 0 }) // only send timeSlot — no names, phones, cart
      .toArray();

    return res.status(200).json({
      success: true,
      takenSlots: bookings.map((b) => b.timeSlot),
    });
  },
);

// =========================================================================
// 3. GET /bookings/get-bookings  (Protected — admin only)
// ?date=YYYY-MM-DD  (optional filter)
// ?shopId=          (optional filter)
// Returns full booking documents including customer name, phone, cart.
// =========================================================================
bookingRouter.get(
  "/bookings/get-bookings",
  requireAdmin,
  async (req: Request, res: Response) => {
    const { date, shopId } = req.query;

    const filter: Record<string, any> = { deleted: { $ne: true } };
    if (date) filter.date = date;
    if (shopId) filter.shopId = shopId;

    const bookingsCol = await getBookingsCollection();
    const bookings = await bookingsCol
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({ success: true, bookings });
  },
);

export default bookingRouter;
