import { Router, Request, Response } from "express";
import { z } from "zod";
import { getBookingsCollection } from "../lib/mongo";
import { requireAdmin } from "../lib/adminAuth";

const bookingRouter: Router = Router();

const bookingsCol = await getBookingsCollection();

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
  customerPhone: string;
  shopId: string; // Admin._id — which shop this booking belongs to
  date: string; // "YYYY-MM-DD"
  timeSlot: string; // e.g. "10:00 AM"
  cart: CartItem[];
  notes?: string;
  status: keyof typeof bookingStatusEnum;
  createdAt?: string;
  deleted?: boolean;
  // No "status" field — only confirmed bookings are ever stored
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
// Validates input, checks for a conflicting slot, then inserts.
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

  // --- Conflict check: same shop + date + timeSlot already booked? ---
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

  await bookingsCol.insertOne(newBooking as any);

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

    const bookings = await bookingsCol
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({ success: true, bookings });
  },
);

export default bookingRouter;
