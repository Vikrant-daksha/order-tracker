import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./env";
import { isCloudflareWorker } from "./mongo";
import { BUNDLED_EMAIL_TEMPLATES } from "./emailTemplates";
import type { Booking } from "../routes/booking";

function getCurrentDir(): string {
  if (typeof __dirname !== "undefined") return __dirname;
  if (import.meta.url) return path.dirname(fileURLToPath(import.meta.url));
  return process.cwd();
}

let sharedTransporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!env.MAIL_CODE) {
    console.warn(
      "[Mailer] MAIL_CODE is not configured in environment variables. Email notification skipped.",
    );
    return null;
  }

  const create = () =>
    nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465, // true for 465 (SSL), false for 587 (TLS/STARTTLS)
      auth: {
        user: env.MAIL_USER,
        pass: env.MAIL_CODE,
      },
    });

  // In Cloudflare Workers, avoid reusing socket-backed instances across requests
  if (isCloudflareWorker()) {
    return create();
  }

  if (!sharedTransporter) {
    sharedTransporter = create();
  }

  return sharedTransporter;
}

export interface BookingNotificationParams {
  booking: Booking;
  shopName: string;
  adminEmail: string;
  shopPhone?: string;
  shopLocation?: string;
  bookingId?: string;
}

/**
 * Cache templates in memory after the first read.
 */
let cachedAdminTemplate: string | null = null;
let cachedCustomerTemplate: string | null = null;
let cachedCheckIconBuffer: Buffer | null = null;

// Fallback 56x56 transparent white checkmark PNG for environments without local filesystem access
const CHECK_ICON_FALLBACK_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAADgAAAA4CAYAAACohjseAAAC/UlEQVR4AeyXy2oUQRSGe8SF96W+ge6DoAtX+gJ5AxdCXEjETUDdqEG8QDZCVNCdb6AYMBoXrsUnyAPoWrIMTL4fukJNTfV1qtNVoYZzqFNVXafPV3/PdM2J4ph/MmDqAmcFs4KR70B+RCMXqLG8rGDjFkV+QVYwRoGm0+kl/D6+1FRfcgoCdQuoXfwN/of+HdpKSwoQmJuQfMXP48aeMX7SdNw2GUAgBLcFwCnctondceMkAEs4KefCief5ZDLZV+Dz6AFLOCl32gOwCdx7z/jhUNSAwN2gUsH5lBPcKvO11g2wNlXYyRJum6y94VhbRAlowZ1RkY63Us6siQ6wAW6D71zjY2ng1EYF2AJuTUV38WgAh4DTRkQBOBRcFIBDwrUCpICruE7uF7UgpJNX77nv5PT9Wq7zg9L5O0euGat9RClghat/4zq579LXeZDu4kYuwX0jk++E8hi4J8wtbJWAFKAT+lPrDheItxhXYYT9jRzXWK2X+Fla19aAe+kO9u1XApYJp2VrGp0qtimwNyRrBbdDQt9jKbgN5oJZJSC7qBP6C8+dVFgvSOCuk09w52hde8g9g8LpBpWAmuSGb2k3cdc6QwIn5X6QyAcn5V4zF9xqAXU3IHU0qoNU4bq00ku4KuVWuUdw5UwxjYC6kAIE6StCSu6UALp0zsu5Ojjf5s3l6TvQClDJgdQ7yQepR84LOTac6m4NqItLyHXFjs9BxgCnGjsBagGQegFLTXVtN5BLDXAr5Bj0sbSL6gyoxRSoR/WRYscF+Yuxn0VRKCacsXus/TgzMnCnF6BqotBXtFVK+k4oUu4da47UegOqSiClpH5h1a1zwR2pcqaYhQCVBEh9nx4orvC7XDMKnOpZGFBJANC/Df3zUNe4zrG3mftgBsZogwCqcECk0jLxP/wvvszYJ9pRLRigKAD6THsFv0z8hXZ0CwooGsD+43uKY/DggDFA2TVkQHs3UoyzgimqZtecFbR3I8U4K5iianbNWUF7NwaNB0p+7BU8AAAA//9VU9f1AAAABklEQVQDANnr3nFwMAsHAAAAAElFTkSuQmCC";

function getTemplateCandidatePaths(filename: string): string[] {
  const currentDir = getCurrentDir();
  return [
    path.join(currentDir, "template", filename),
    path.join(currentDir, "../template", filename),
    path.join(currentDir, "../src/template", filename),
    path.join(process.cwd(), "src/template", filename),
    path.join(process.cwd(), "artifacts/api-server/src/template", filename),
    path.join(process.cwd(), "dist/template", filename),
    path.join(process.cwd(), "api/template", filename),
  ];
}

function getCheckIconBuffer(): Buffer {
  if (cachedCheckIconBuffer) return cachedCheckIconBuffer;

  if (!isCloudflareWorker()) {
    for (const p of getTemplateCandidatePaths("check-icon.png")) {
      try {
        if (fs.existsSync(p)) {
          cachedCheckIconBuffer = fs.readFileSync(p);
          return cachedCheckIconBuffer;
        }
      } catch {
        // Continue to next path
      }
    }
  }

  cachedCheckIconBuffer = Buffer.from(CHECK_ICON_FALLBACK_BASE64, "base64");
  return cachedCheckIconBuffer;
}

function loadTemplate(filename: string): string {
  if (filename.includes("admin") && cachedAdminTemplate) {
    return cachedAdminTemplate;
  }
  if (filename.includes("customer") && cachedCustomerTemplate) {
    return cachedCustomerTemplate;
  }

  // In Cloudflare Workers (no local filesystem), use bundled TS templates
  if (isCloudflareWorker() && BUNDLED_EMAIL_TEMPLATES[filename]) {
    const content = BUNDLED_EMAIL_TEMPLATES[filename];
    if (filename.includes("admin")) cachedAdminTemplate = content;
    if (filename.includes("customer")) cachedCustomerTemplate = content;
    return content;
  }

  for (const p of getTemplateCandidatePaths(filename)) {
    try {
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, "utf-8");
        if (filename.includes("admin")) cachedAdminTemplate = content;
        if (filename.includes("customer")) cachedCustomerTemplate = content;
        return content;
      }
    } catch {
      // Continue to next path
    }
  }

  // Fallback to bundled templates if fs lookup fails in any serverless env
  if (BUNDLED_EMAIL_TEMPLATES[filename]) {
    const content = BUNDLED_EMAIL_TEMPLATES[filename];
    if (filename.includes("admin")) cachedAdminTemplate = content;
    if (filename.includes("customer")) cachedCustomerTemplate = content;
    return content;
  }

  throw new Error(`[Mailer] Could not locate email template: ${filename}`);
}

/**
 * Computes start & end UTC timestamp strings (YYYYMMDDTHHMMSSZ) for .ics and Google Calendar.
 */
export function computeStartAndEndUtc(
  dateStr: string,
  timeSlot: string,
  durationMinutes: number = 60,
  timeZone: string = env.TIMEZONE,
): { start: string; end: string } {
  const [y, m, d] = dateStr.split("-").map(Number);
  const startPart = timeSlot.split(/[-–—]/)[0].trim();
  const match = startPart.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);

  let hours = 10;
  let minutes = 0;

  if (match) {
    hours = parseInt(match[1], 10);
    minutes = parseInt(match[2], 10);
    const period = match[3]?.toUpperCase();
    if (period === "PM" && hours < 12) hours += 12;
    else if (period === "AM" && hours === 12) hours = 0;
  }

  // Calculate local timezone offset in milliseconds (default +05:30 for IST)
  let offsetMs = 5.5 * 60 * 60 * 1000;
  try {
    const dummyDate = new Date(Date.UTC(y, m - 1, d, hours, minutes, 0));
    const utcDate = new Date(
      dummyDate.toLocaleString("en-US", { timeZone: "UTC" }),
    );
    const tzDate = new Date(dummyDate.toLocaleString("en-US", { timeZone }));
    offsetMs = tzDate.getTime() - utcDate.getTime();
  } catch {
    // Fallback to IST
  }

  const startMs = Date.UTC(y, m - 1, d, hours, minutes, 0) - offsetMs;
  const startDate = new Date(startMs);
  const endDate = new Date(startMs + durationMinutes * 60 * 1000);

  const formatUtc = (date: Date) =>
    date.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  return {
    start: formatUtc(startDate),
    end: formatUtc(endDate),
  };
}

/**
 * Generates an RFC 5545 compliant .ics (iCalendar) invite.
 */
export function generateIcsEvent(params: {
  uid: string;
  summary: string;
  description: string;
  location: string;
  dateStr: string;
  timeSlot: string;
  durationMinutes?: number;
  organizerEmail: string;
  organizerName: string;
  attendeeEmail?: string;
  attendeeName?: string;
}): string {
  const { start, end } = computeStartAndEndUtc(
    params.dateStr,
    params.timeSlot,
    params.durationMinutes || 60,
  );
  const nowUtc =
    new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  const clean = (str: string) => str.replace(/,/g, "\\,").replace(/\n/g, "\\n");

  const lines = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Cherrybrush//Booking System//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${params.uid}@cherrybrush.in`,
    `DTSTAMP:${nowUtc}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${clean(params.summary)}`,
    `DESCRIPTION:${clean(params.description)}`,
    `LOCATION:${clean(params.location)}`,
    `ORGANIZER;CN=${params.organizerName}:mailto:${params.organizerEmail}`,
    params.attendeeEmail
      ? `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=${params.attendeeName || "Customer"}:mailto:${params.attendeeEmail}`
      : "",
    "STATUS:CONFIRMED",
    "SEQUENCE:0",
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter(Boolean);

  return lines.join("\r\n");
}

/**
 * Generates a 1-click Google Calendar web link.
 */
export function generateGoogleCalendarUrl(params: {
  title: string;
  details: string;
  location: string;
  dateStr: string;
  timeSlot: string;
  durationMinutes?: number;
}): string {
  const { start, end } = computeStartAndEndUtc(
    params.dateStr,
    params.timeSlot,
    params.durationMinutes || 60,
  );

  const base = "https://calendar.google.com/calendar/render";
  const searchParams = new URLSearchParams({
    action: "TEMPLATE",
    text: params.title,
    dates: `${start}/${end}`,
    details: params.details,
    location: params.location,
  });

  return `${base}?${searchParams.toString()}`;
}

/**
 * Renders HTML templates by interpolating placeholders and block structures.
 */
function renderTemplate(
  templateHtml: string,
  data: {
    customerName: string;
    customerPhone: string;
    customerEmail?: string;
    shopName: string;
    location: string;
    phone: string;
    date: string;
    timeSlot: string;
    durationText: string;
    bookingId: string;
    totalAmount: string | number;
    notes?: string;
    websiteUrl: string;
    adminDashboardUrl: string;
    createdAt: string;
    googleCalendarUrl: string;
    cart: {
      serviceName: string;
      selectedOptions?: any[];
      selectedOptionsText: string;
      totalPrice: number;
    }[];
  },
): string {
  let output = templateHtml;

  // 1. Process {{#each cart}} ... {{/each}}
  const eachCartRegex = /\{\{#each cart\}\}([\s\S]*?)\{\{\/each\}\}/g;
  output = output.replace(eachCartRegex, (_match, rowTemplate) => {
    return data.cart
      .map((item) => {
        let row = rowTemplate;
        row = row.replace(/\{\{this\.serviceName\}\}/g, item.serviceName);
        row = row.replace(/\{\{this\.totalPrice\}\}/g, String(item.totalPrice));

        const ifOptionsRegex =
          /\{\{#if this\.selectedOptions\}\}([\s\S]*?)\{\{\/if\}\}/g;
        if (item.selectedOptions && item.selectedOptions.length > 0) {
          row = row.replace(ifOptionsRegex, (_m: any, optContent: string) => {
            return optContent.replace(
              /\{\{this\.selectedOptionsText\}\}/g,
              item.selectedOptionsText,
            );
          });
        } else {
          row = row.replace(ifOptionsRegex, "");
        }
        return row;
      })
      .join("");
  });

  // 2. Process {{#if notes}} ... {{/if}}
  const ifNotesRegex = /\{\{#if notes\}\}([\s\S]*?)\{\{\/if\}\}/g;
  if (data.notes && data.notes.trim() !== "") {
    output = output.replace(ifNotesRegex, (_match, content) => {
      return content.replace(/\{\{notes\}\}/g, data.notes!);
    });
  } else {
    output = output.replace(ifNotesRegex, "");
  }

  // 3. Process simple {{variable}} substitutions
  const variables: Record<string, string> = {
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    customerEmail: data.customerEmail || "Not provided",
    shopName: data.shopName,
    location: data.location,
    phone: data.phone,
    date: data.date,
    timeSlot: data.timeSlot,
    durationText: data.durationText,
    bookingId: data.bookingId,
    totalAmount: String(data.totalAmount),
    websiteUrl: data.websiteUrl,
    adminDashboardUrl: data.adminDashboardUrl,
    createdAt: data.createdAt,
    googleCalendarUrl: data.googleCalendarUrl,
    notes: data.notes || "",
  };

  for (const [key, value] of Object.entries(variables)) {
    const reg = new RegExp(`\\{\\{${key}\\}\\}`, "g");
    output = output.replace(reg, value);
  }

  return output;
}

/**
 * Sends confirmation emails to both customer and shop admin asynchronously.
 * Wrapped to never throw unhandled rejections that could crash the request.
 */
export async function sendBookingNotifications(
  params: BookingNotificationParams,
): Promise<void> {
  const mailer = getTransporter();
  if (!mailer) return;

  const {
    booking,
    shopName,
    adminEmail,
    shopPhone = "",
    shopLocation = "",
  } = params;

  // Compute total and format cart items
  let totalAmount = 0;
  const formattedCart = (booking.cart || []).map((item) => {
    totalAmount += item.totalPrice;
    const selectedOptionsText = (item.selectedOptions || [])
      .map((opt) => `${opt.featureName} (${opt.price})`)
      .join(", ");
    return {
      serviceName: item.serviceName,
      selectedOptions: item.selectedOptions,
      selectedOptionsText,
      totalPrice: item.totalPrice,
    };
  });

  const durationMinutes = formattedCart.length * 45 || 60;
  const durationText = `${durationMinutes} mins`;
  const bookingId =
    params.bookingId || "CB-" + Math.floor(100000 + Math.random() * 900000);
  const websiteUrl =
    env.ALLOWED_ORIGINS.split(",")[0].trim() || "https://cherrybrush.in";
  const adminDashboardUrl = websiteUrl;

  const calendarTitle = `Appointment at ${shopName}: ${booking.customerName}`;
  const calendarDetails = `Appointment with ${booking.customerName} (${booking.customerPhone}). Services: ${formattedCart.map((c) => c.serviceName).join(", ")}. Total: ₹${totalAmount}`;

  const googleCalendarUrl = generateGoogleCalendarUrl({
    title: calendarTitle,
    details: calendarDetails,
    location: shopLocation || shopName,
    dateStr: booking.date,
    timeSlot: booking.timeSlot,
    durationMinutes,
  });

  const icsContent = generateIcsEvent({
    uid: bookingId,
    summary: calendarTitle,
    description: calendarDetails,
    location: shopLocation || shopName,
    dateStr: booking.date,
    timeSlot: booking.timeSlot,
    durationMinutes,
    organizerEmail: env.MAIL_USER,
    organizerName: shopName,
    attendeeEmail: booking.customerEmail,
    attendeeName: booking.customerName,
  });

  const emailPromises: Promise<any>[] = [];

  // 1. Send confirmation to Customer (only if a valid email exists)
  const customerEmail = booking.customerEmail?.trim();
  const hasValidCustomerEmail = Boolean(
    customerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail),
  );

  if (hasValidCustomerEmail && customerEmail) {
    try {
      const rawCustomerTemplate = loadTemplate(
        "customer-appointment-booked.html",
      );
      const customerHtml = renderTemplate(rawCustomerTemplate, {
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        customerEmail,
        shopName,
        location: shopLocation,
        phone: shopPhone,
        date: booking.date,
        timeSlot: booking.timeSlot,
        durationText,
        bookingId,
        totalAmount,
        notes: booking.notes,
        websiteUrl,
        adminDashboardUrl,
        createdAt: booking.createdAt || new Date().toISOString(),
        googleCalendarUrl,
        cart: formattedCart,
      }).replace(/src="check-icon\.png"/g, 'src="cid:check-icon"');

      const customerMailOptions = {
        from: `"${shopName}" <${env.MAIL_USER}>`,
        to: customerEmail,
        subject: `Appointment Confirmed: ${booking.date} at ${booking.timeSlot} – ${shopName}`,
        html: customerHtml,
        attachments: [
          {
            filename: "check-icon.png",
            content: getCheckIconBuffer(),
            contentType: "image/png",
            cid: "check-icon",
            contentDisposition: "inline" as const,
          },
        ],
        icalEvent: {
          filename: "appointment.ics",
          method: "REQUEST",
          content: icsContent,
        },
      };

      emailPromises.push(
        mailer.sendMail(customerMailOptions).then((info) => {
          console.log(
            `[Mailer] Confirmation sent to customer (${customerEmail}): ${info.messageId}`,
          );
        }),
      );
    } catch (err) {
      console.error("[Mailer] Failed to render or send customer email:", err);
    }
  } else {
    console.log(
      `[Mailer] Customer email does not exist or is invalid. Skipping customer confirmation email.`,
    );
  }

  // 2. Send alert to Admin
  if (adminEmail) {
    try {
      const rawAdminTemplate = loadTemplate("admin-appointment-received.html");
      const adminHtml = renderTemplate(rawAdminTemplate, {
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        customerEmail: customerEmail || "Not provided",
        shopName,
        location: shopLocation,
        phone: shopPhone,
        date: booking.date,
        timeSlot: booking.timeSlot,
        durationText,
        bookingId,
        totalAmount,
        notes: booking.notes,
        websiteUrl,
        adminDashboardUrl,
        createdAt: booking.createdAt || new Date().toISOString(),
        googleCalendarUrl,
        cart: formattedCart,
      });

      const adminMailOptions = {
        from: `"Booking System" <${env.MAIL_USER}>`,
        to: adminEmail,
        subject: `🔔 New Appointment: ${booking.customerName} on ${booking.date} (${booking.timeSlot})`,
        html: adminHtml,
        icalEvent: {
          filename: "appointment.ics",
          method: "REQUEST",
          content: icsContent,
        },
      };

      emailPromises.push(
        mailer.sendMail(adminMailOptions).then((info) => {
          console.log(
            `[Mailer] New appointment alert sent to admin (${adminEmail}): ${info.messageId}`,
          );
        }),
      );
    } catch (err) {
      console.error("[Mailer] Failed to render or send admin email:", err);
    }
  }

  try {
    await Promise.all(emailPromises);
  } catch (error) {
    console.error(
      "[Mailer] Failed to dispatch one or more booking emails:",
      error,
    );
  }
}
