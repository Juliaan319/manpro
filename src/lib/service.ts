import { db } from "./db";
import { Role, Prisma } from "@prisma/client";
import { assertRole, interval, duration, attendanceDay } from "./rules";
import { verifyQRTarget } from "./qr";
import { z } from "zod";
type Actor = { id: string; role: Role };
export const requestSchema = z.object({
  pcId: z.string().min(1),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
  purpose: z.string().min(5).max(1000).default("Peminjaman PC"),
});
function slotDay(start: Date) {
  return new Date(+start + 7 * 3600000).toISOString().slice(0, 10);
}

export async function lockBookingSchedule(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(731821)`;
}

export async function saveBookingSchedule(user: Actor, input: unknown) {
  assertRole(user.role, ["LAB_ADMIN"]);
  const daySchema = z.iso.date();
  const data = z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("generate"), from: daySchema, to: daySchema }),
      z.object({
        mode: z.literal("block"),
        from: daySchema,
        to: daySchema,
        pcIds: z.array(z.string().min(1)).min(1).max(50),
        hours: z.array(z.number().int().min(8).max(15)).min(1).max(8),
        blocked: z.boolean(),
      }),
    ])
    .parse(input);
  return db.$transaction(async (tx) => {
    await lockBookingSchedule(tx);
    if (data.mode === "generate") {
      const first = Date.parse(data.from),
        last = Date.parse(data.to);
      const count = (last - first) / 86400000 + 1;
      if (data.from < slotDay(new Date()) || count < 1 || count > 90)
        throw new Error("Pilih rentang mulai hari ini, maksimal 90 hari.");
      return tx.bookingDay.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          day: new Date(first + i * 86400000).toISOString().slice(0, 10),
        })),
        skipDuplicates: true,
      });
    }
    const count = (Date.parse(data.to) - Date.parse(data.from)) / 86400000 + 1;
    if (data.from < slotDay(new Date()) || count < 1 || count > 90)
      throw new Error("Pilih rentang mulai hari ini, maksimal 90 hari.");
    const pcIds = [...new Set(data.pcIds)];
    const pcs = await tx.pC.findMany({
      where: { id: { in: pcIds }, laboratory: { code: { not: "VR" } } },
      select: { id: true },
    });
    if (pcs.length !== pcIds.length) throw new Error("Pilihan PC tidak valid.");
    const first = Date.parse(data.from);
    await tx.bookingDay.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        day: new Date(first + i * 86400000).toISOString().slice(0, 10),
      })),
      skipDuplicates: true,
    });
    const days = await tx.bookingDay.findMany({
      where: { day: { gte: data.from, lte: data.to } },
    });
    const mask = data.hours.reduce((value, h) => value | (1 << (h - 8)), 0);
    const overrides = await tx.bookingPCDay.findMany({
      where: { day: { gte: data.from, lte: data.to }, pcId: { in: pcIds } },
    });
    const bySlot = new Map(
      overrides.map((row) => [row.day + "/" + row.pcId, row.blockedMask]),
    );
    const rows = days.flatMap((day) =>
      pcIds.map((pcId) => {
        const before = bySlot.get(day.day + "/" + pcId) ?? day.blockedMask;
        return {
          day: day.day,
          pcId,
          blockedMask: data.blocked ? before | mask : before & ~mask,
        };
      }),
    );
    await tx.bookingPCDay.deleteMany({
      where: { day: { gte: data.from, lte: data.to }, pcId: { in: pcIds } },
    });
    return tx.bookingPCDay.createMany({ data: rows });
  });
}

export async function reserve(
  user: Actor,
  input: unknown,
  enforceSchedule = true,
) {
  const [request] = await reserveSlots(user, [input], enforceSchedule);
  return request;
}

export async function reserveSlots(
  user: Actor,
  input: unknown,
  enforceSchedule = true,
) {
  assertRole(user.role, ["USER", "LAB_ADMIN"]);
  const slots = z.array(requestSchema).min(1).max(64).parse(input);
  slots.sort((a, b) => a.pcId.localeCompare(b.pcId));
  for (const slot of slots) interval(slot.startAt, slot.endAt);
  if (user.role === "USER") await reconcileNoShows(user.id);
  return db.$transaction(
    async (tx) => {
      await lockBookingSchedule(tx);
      if (user.role === "USER") {
        const penalty = await tx.bookingPenalty.findFirst({
          where: {
            userId: user.id,
            releasedAt: null,
            endsAt: { gt: new Date() },
          },
          orderBy: { endsAt: "desc" },
        });
        if (penalty)
          throw new Error(
            "Peminjaman PC dibatasi sampai " +
              penalty.endsAt.toLocaleString("id-ID", {
                timeZone: "Asia/Jakarta",
              }) +
              " WIB.",
          );
      }
      const requests = [];
      for (const data of slots) {
        interval(data.startAt, data.endAt);
        requests.push(await reserveSlot(tx, user, data, enforceSchedule));
      }
      return requests;
    },
    { timeout: 15000 },
  );
}

async function reserveSlot(
  tx: Prisma.TransactionClient,
  user: Actor,
  data: z.infer<typeof requestSchema>,
  enforceSchedule: boolean,
) {
  if (enforceSchedule) {
    const start = new Date(+data.startAt + 7 * 3600000);
    const hour = start.getUTCHours();
    if (
      hour < 8 ||
      hour > 15 ||
      +data.startAt % 3600000 !== 0 ||
      +data.endAt - +data.startAt !== 3600000
    )
      throw new Error("Pilih satu slot antara 08.00 dan 16.00 WIB.");
    const day = slotDay(data.startAt);
    const schedule = await tx.bookingDay.findUnique({ where: { day } });
    const override = await tx.bookingPCDay.findUnique({
      where: { day_pcId: { day, pcId: data.pcId } },
    });
    if (
      (override?.blockedMask ?? schedule?.blockedMask ?? 0) &
      (1 << (hour - 8))
    )
      throw new Error("Jadwal diblokir.");
  }
  await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${data.pcId} FOR UPDATE`;
  const pc = await tx.pC.findUniqueOrThrow({
    where: { id: data.pcId },
    include: { laboratory: true },
  });
  if (pc.laboratory.code === "VR")
    throw new Error("PC Laboratorium VR tidak tersedia untuk peminjaman PC.");
  if (
    !pc.laboratory.active ||
    ["MAINTENANCE", "UNAVAILABLE", "REMOTE"].includes(pc.status)
  )
    throw new Error("PC atau laboratorium tidak tersedia.");
  if (
    await tx.pCBorrowRequest.count({
      where: {
        pcId: pc.id,
        status: "APPROVED",
        startAt: { lt: data.endAt },
        endAt: { gt: data.startAt },
      },
    })
  )
    throw new Error("Jadwal bertabrakan dengan reservasi disetujui.");
  if (
    await tx.remoteRequest.count({
      where: {
        pcId: pc.id,
        status: "APPROVED",
        startAt: { lt: data.endAt },
        endAt: { gt: data.startAt },
      },
    })
  )
    throw new Error("PC sudah dipesan untuk remote pada jadwal tersebut.");
  return tx.pCBorrowRequest.create({
    data: {
      ...data,
      userId: user.id,
      laboratoryId: pc.laboratoryId,
      ...(enforceSchedule
        ? { status: "APPROVED", reviewedAt: new Date() }
        : {}),
    },
  });
}
export async function review(
  user: Actor,
  id: string,
  approve: boolean,
  reason?: string,
) {
  assertRole(user.role, ["LAB_ADMIN"]);
  if (!approve && (!reason || reason.trim().length < 5))
    throw new Error("Alasan penolakan minimal 5 karakter.");
  return db.$transaction(async (tx) => {
    await lockBookingSchedule(tx);
    const initial = await tx.pCBorrowRequest.findUniqueOrThrow({
      where: { id },
    });
    await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${initial.pcId} FOR UPDATE`;
    const request = await tx.pCBorrowRequest.findUniqueOrThrow({
      where: { id },
      include: { pc: { include: { laboratory: true } } },
    });
    if (request.userId === user.id)
      throw new Error("Tidak dapat meninjau pengajuan sendiri.");
    if (request.status !== "PENDING")
      throw new Error("Pengajuan sudah diproses.");
    if (approve) {
      const days = await tx.bookingDay.findMany({
        where: {
          day: { gte: slotDay(request.startAt), lte: slotDay(request.endAt) },
        },
      });
      for (const day of days) {
        const override = await tx.bookingPCDay.findUnique({
          where: { day_pcId: { day: day.day, pcId: request.pcId } },
        });
        const blockedMask = override?.blockedMask ?? day.blockedMask;

        for (let hour = 8; hour < 16; hour++) {
          const start = Date.parse(
            day.day + "T" + String(hour).padStart(2, "0") + ":00:00+07:00",
          );
          if (
            blockedMask & (1 << (hour - 8)) &&
            +request.startAt < start + 3600000 &&
            +request.endAt > start
          )
            throw new Error("Jam pengajuan sedang diblokir.");
        }
      }
      if (request.pc.laboratory.code === "VR")
        throw new Error(
          "PC Laboratorium VR tidak tersedia untuk peminjaman PC.",
        );
      if (
        await tx.remoteRequest.count({
          where: {
            pcId: request.pcId,
            status: "APPROVED",
            startAt: { lt: request.endAt },
            endAt: { gt: request.startAt },
          },
        })
      )
        throw new Error("Jadwal bertabrakan dengan remote yang disetujui.");
      if (request.endAt <= new Date())
        throw new Error("Pengajuan telah kedaluwarsa.");
      if (
        !request.pc.laboratory.active ||
        ["MAINTENANCE", "UNAVAILABLE", "REMOTE"].includes(request.pc.status)
      )
        throw new Error("PC tidak tersedia.");
      if (
        await tx.pCBorrowRequest.count({
          where: {
            pcId: request.pcId,
            status: "APPROVED",
            startAt: { lt: request.endAt },
            endAt: { gt: request.startAt },
          },
        })
      )
        throw new Error("Jadwal bertabrakan.");
    }
    const result = await tx.pCBorrowRequest.update({
      where: { id },
      data: {
        status: approve ? "APPROVED" : "REJECTED",
        reviewerId: user.id,
        reviewedAt: new Date(),
        rejectionReason: approve ? null : reason,
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: approve ? "APPROVE" : "REJECT",
        entityId: id,
        reason,
      },
    });
    return result;
  });
}
export async function cancel(user: Actor, id: string, reason?: string) {
  assertRole(user.role, ["USER", "LAB_ADMIN"]);
  const admin = user.role === "LAB_ADMIN";
  const cancellationReason = admin
    ? z.string().trim().min(5).max(1000).parse(reason)
    : undefined;
  return db.$transaction(async (tx) => {
    await lockBookingSchedule(tx);
    const initial = await tx.pCBorrowRequest.findUniqueOrThrow({
      where: { id },
    });
    await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${initial.pcId} FOR UPDATE`;
    const result = await tx.pCBorrowRequest.updateMany({
      where: {
        id,
        ...(admin
          ? { endAt: { gt: new Date() } }
          : { userId: user.id, startAt: { gt: new Date() } }),
        status: { in: ["PENDING", "APPROVED"] },
        attendance: { is: null },
      },
      data: { status: "CANCELLED" },
    });
    if (!result.count)
      throw new Error(
        "Reservasi ini tidak dapat dibatalkan. Periksa status, waktu, atau presensinya.",
      );
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "CANCEL_BOOKING",
        entityId: id,
        reason: cancellationReason,
      },
    });
  });
}
export async function checkin(
  user: Actor,
  input: {
    laboratoryId: string;
    purpose: string;
    reservationId?: string;
    qr?: string;
    targetUserId?: string;
  },
) {
  assertRole(user.role, ["USER", "LAB_ADMIN"]);
  const data = z
    .object({
      laboratoryId: z.string().min(1),
      purpose: z.string().min(5).max(1000),
      reservationId: z.string().optional(),
      qr: z.string().optional(),
      targetUserId: z.string().optional(),
    })
    .parse(input);
  if (
    user.role === "LAB_ADMIN" &&
    (!data.targetUserId || !data.reservationId || data.qr)
  )
    throw new Error("Pilih pemesan PC yang jadwalnya berlaku hari ini.");
  if (data.targetUserId) assertRole(user.role, ["LAB_ADMIN"]);
  if (user.role === "USER" && !data.qr)
    throw new Error("Mahasiswa wajib memindai QR laboratorium untuk presensi.");
  const userId = data.targetUserId || user.id;
  return db.$transaction(async (tx) => {
    await lockBookingSchedule(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`;
    const now = new Date();
    const day = attendanceDay(now);
    const lab = await tx.laboratory.findUniqueOrThrow({
      where: { id: data.laboratoryId },
    });
    const qrTarget = data.qr ? verifyQRTarget(data.qr) : undefined;
    if (qrTarget?.kind === "lab" && qrTarget.laboratoryId !== lab.id)
      throw new Error("QR tidak sesuai laboratorium.");
    if (
      qrTarget?.kind === "lab" &&
      qrTarget.version !== undefined &&
      qrTarget.version !== lab.qrVersion
    )
      throw new Error(
        "QR laboratorium sudah diganti. Pindai QR terbaru di laboratorium.",
      );
    const qrPC = qrTarget?.kind === "pc" ? qrTarget.pcId : undefined;
    if (qrPC) {
      const scanned = await tx.pC.findUniqueOrThrow({ where: { id: qrPC } });
      if (scanned.laboratoryId !== lab.id)
        throw new Error("QR tidak sesuai laboratorium.");
    }
    const daily = await tx.attendanceSession.findFirst({
      where: {
        userId,
        laboratoryId: lab.id,
        OR: [
          { attendanceDay: day.key },
          { checkIn: { gte: day.start, lt: day.end } },
        ],
      },
      orderBy: { checkIn: "asc" },
    });
    if (daily) {
      if (!data.qr)
        throw new Error(
          "Presensi hari ini sudah tercatat. Gunakan QR untuk mencatat atau memperbarui waktu keluar.",
        );
      if (daily.status === "CORRECTED")
        throw new Error(
          "Sesi ini sudah dikoreksi pengelola. Hubungi administrator.",
        );
      if (qrPC && daily.pcId && daily.pcId !== qrPC)
        throw new Error("Gunakan QR PC yang terhubung dengan presensi Anda.");
      await tx.$queryRaw`SELECT id FROM "AttendanceSession" WHERE id=${daily.id} FOR UPDATE`;
      const latest = await tx.attendanceSession.findUniqueOrThrow({
        where: { id: daily.id },
      });
      if (latest.status === "CORRECTED")
        throw new Error("Sesi ini sudah dikoreksi pengelola.");
      const end = new Date(
        Math.max(now.getTime(), latest.checkOut?.getTime() || 0),
      );
      const result = await tx.attendanceSession.update({
        where: { id: latest.id },
        data: {
          status: "COMPLETED",
          checkOut: end,
          durationMinutes: duration(latest.checkIn, end),
          attendanceDay: day.key,
        },
      });
      if (latest.reservationId)
        await tx.pCBorrowRequest.update({
          where: { id: latest.reservationId },
          data: { status: "COMPLETED" },
        });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action:
            latest.status === "ACTIVE" ? "QR_CHECKOUT" : "QR_REFRESH_CHECKOUT",
          entityId: latest.id,
          reason: "Scan QR; satu sesi per hari WIB per laboratorium.",
        },
      });
      return result;
    }
    if (
      await tx.attendanceSession.count({ where: { userId, status: "ACTIVE" } })
    )
      throw new Error("Masih ada presensi aktif.");
    if (!lab.active) throw new Error("Laboratorium tidak aktif.");
    let pcId: string | undefined;
    if (data.qr) pcId = qrPC;
    if (data.reservationId) {
      const initial = await tx.pCBorrowRequest.findUniqueOrThrow({
        where: { id: data.reservationId },
      });
      await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${initial.pcId} FOR UPDATE`;
      const r = await tx.pCBorrowRequest.findUniqueOrThrow({
        where: { id: data.reservationId },
      });
      if (
        r.userId !== userId ||
        r.status !== "APPROVED" ||
        r.laboratoryId !== lab.id ||
        (user.role === "LAB_ADMIN" && slotDay(r.startAt) !== day.key) ||
        r.startAt > now ||
        r.endAt <= now
      )
        throw new Error(
          "Reservasi tidak sesuai pengguna, laboratorium, atau waktu.",
        );
      if (pcId && pcId !== r.pcId) throw new Error("PC pada QR berbeda.");
      pcId = r.pcId;
    }
    if (pcId) {
      await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${pcId} FOR UPDATE`;
      const pc = await tx.pC.findUniqueOrThrow({ where: { id: pcId } });
      if (
        pc.laboratoryId !== lab.id ||
        ["MAINTENANCE", "UNAVAILABLE", "REMOTE"].includes(pc.status)
      )
        throw new Error("PC tidak tersedia.");
      if (
        await tx.attendanceSession.count({ where: { pcId, status: "ACTIVE" } })
      )
        throw new Error("PC sedang digunakan.");
      if (
        await tx.remoteRequest.count({
          where: {
            pcId,
            status: "APPROVED",
            startAt: { lte: now },
            endAt: { gt: now },
          },
        })
      )
        throw new Error("PC sedang digunakan untuk remote.");
      const occupying = await tx.pCBorrowRequest.findFirst({
        where: {
          pcId,
          status: "APPROVED",
          startAt: { lte: now },
          endAt: { gt: now },
        },
      });
      if (occupying && occupying.id !== data.reservationId)
        throw new Error("Pilih reservasi aktif Anda sebelum memindai QR.");
    }
    const result = await tx.attendanceSession.create({
      data: {
        userId,
        attendanceDay: day.key,
        laboratoryId: lab.id,
        pcId,
        reservationId: data.reservationId || null,
        purpose: data.purpose,
      },
    });
    if (data.targetUserId)
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: "ASSIST_CHECKIN",
          entityId: result.id,
          reason: data.purpose,
        },
      });
    return result;
  });
}
export async function checkout(
  user: Actor,
  id: string,
  correctionReason?: string,
) {
  assertRole(user.role, ["USER", "LAB_ADMIN"]);
  if (user.role === "USER")
    throw new Error("Pindai kembali QR laboratorium untuk mencatat keluar.");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "AttendanceSession" WHERE id=${id} FOR UPDATE`;
    const s = await tx.attendanceSession.findUniqueOrThrow({ where: { id } });
    if (s.status !== "ACTIVE") throw new Error("Sesi sudah ditutup.");
    const now = new Date();
    const reservation = s.reservationId
      ? await tx.pCBorrowRequest.findUnique({ where: { id: s.reservationId } })
      : null;
    if (
      !correctionReason &&
      (!reservation ||
        reservation.userId !== s.userId ||
        reservation.status !== "APPROVED" ||
        slotDay(reservation.startAt) !== slotDay(now) ||
        slotDay(s.checkIn) !== slotDay(now))
    )
      throw new Error(
        "Bantuan keluar hanya untuk pemesan PC hari ini dengan presensi aktif.",
      );
    if (correctionReason) {
      assertRole(user.role, ["LAB_ADMIN"]);
      if (correctionReason.trim().length < 10)
        throw new Error("Alasan koreksi minimal 10 karakter.");
    }
    const result = await tx.attendanceSession.update({
      where: { id },
      data: correctionReason
        ? {
            status: "CORRECTED",
            correctionReason,
            checkOut: null,
            durationMinutes: null,
          }
        : {
            status: "COMPLETED",
            checkOut: now,
            durationMinutes: duration(s.checkIn, now),
          },
    });
    if (s.reservationId)
      await tx.pCBorrowRequest.update({
        where: { id: s.reservationId },
        data: { status: "COMPLETED" },
      });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: correctionReason
          ? "CORRECT_ATTENDANCE_UNKNOWN_END"
          : "ASSIST_CHECKOUT",
        entityId: id,
        reason: correctionReason,
      },
    });
    return result;
  });
}
export function reportWhere(
  params: URLSearchParams,
): Prisma.AttendanceSessionWhereInput {
  const from = params.get("from"),
    to = params.get("to");
  const q = params.get("q")?.trim();
  return {
    ...(q
      ? {
          OR: [
            { user: { name: { contains: q, mode: "insensitive" as const } } },
            { pc: { code: { contains: q, mode: "insensitive" as const } } },
            { purpose: { contains: q, mode: "insensitive" as const } },
          ],
        }
      : {}),
    laboratoryId: params.get("lab") || undefined,
    pcId: params.get("pc") || undefined,
    user: params.get("type")
      ? {
          userType: z
            .enum(["STUDENT", "LECTURER", "STAFF", "EXTERNAL"])
            .parse(params.get("type")),
        }
      : undefined,
    reservation: params.get("status")
      ? {
          status: z
            .enum([
              "PENDING",
              "APPROVED",
              "REJECTED",
              "CANCELLED",
              "COMPLETED",
              "EXPIRED",
            ])
            .parse(params.get("status")),
        }
      : undefined,
    checkIn: {
      gte: from ? new Date(from + "T00:00:00+07:00") : undefined,
      lte: to ? new Date(to + "T23:59:59.999+07:00") : undefined,
    },
  };
}

const penaltyPeriod = 7 * 86400000;

export async function reconcileNoShows(userId?: string) {
  await db.$transaction(
    async (tx) => {
      await lockBookingSchedule(tx);
      const now = new Date();
      const missed = await tx.pCBorrowRequest.findMany({
        where: {
          userId,
          user: { role: "USER" },
          status: "APPROVED",
          attendance: { is: null },
          endAt: { lte: now, gt: new Date(+now - penaltyPeriod) },
        },
        select: {
          id: true,
          userId: true,
          laboratoryId: true,
          startAt: true,
          endAt: true,
        },
      });
      for (const booking of missed) {
        const evidence = await tx.attendanceSession.findFirst({
          where: {
            userId: booking.userId,
            laboratoryId: booking.laboratoryId,
            OR: [
              { checkIn: { gte: booking.startAt, lt: booking.endAt } },
              {
                checkIn: { lt: booking.startAt },
                checkOut: { gt: booking.startAt },
              },
            ],
          },
          select: { id: true },
        });
        await tx.pCBorrowRequest.update({
          where: { id: booking.id },
          data: { status: evidence ? "COMPLETED" : "EXPIRED" },
        });
        if (!evidence)
          await tx.bookingPenalty.create({
            data: {
              reservationId: booking.id,
              userId: booking.userId,
              endsAt: new Date(+booking.endAt + penaltyPeriod),
            },
          });
      }
      await tx.pCBorrowRequest.updateMany({
        where: {
          userId,
          attendance: { is: null },
          endAt: { lte: now },
          status: { in: ["PENDING", "APPROVED"] },
        },
        data: { status: "EXPIRED" },
      });
    },
    { timeout: 15000 },
  );
}

export async function releaseBookingPenalty(user: Actor, input: unknown) {
  assertRole(user.role, ["LAB_ADMIN"]);
  const { userId, reason } = z
    .object({
      userId: z.string().min(1),
      reason: z.string().trim().min(5).max(1000),
    })
    .parse(input);
  await reconcileNoShows(userId);
  return db.$transaction(async (tx) => {
    await lockBookingSchedule(tx);
    const now = new Date();
    const result = await tx.bookingPenalty.updateMany({
      where: { userId, releasedAt: null, endsAt: { gt: now } },
      data: { releasedAt: now },
    });
    if (!result.count) throw new Error("Tidak ada pembatasan aktif.");
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "RELEASE_BOOKING_PENALTY",
        entityId: userId,
        reason,
      },
    });
  });
}
