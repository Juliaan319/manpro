import { canAccessAccount, isInformaticsEmail, studentEmailMessage } from "@/lib/access";
import { NextResponse } from "next/server";
import { actor, rateLimit, studentModeCookie } from "@/lib/auth";
import { db } from "@/lib/db";
import {
  saveBookingSchedule,
  reserve,
  reserveSlots,
  releaseBookingPenalty,
  review,
  cancel,
  checkin,
  checkout,
} from "@/lib/service";
import { assertRole, labels } from "@/lib/rules";
import { z } from "zod";
import { randomBytes, createHash } from "crypto";
export async function POST(req: Request) {
  try {
    const applicationOrigin = new URL(process.env.NEXTAUTH_URL || req.url)
      .origin;
    if (applicationOrigin !== req.headers.get("origin"))
      return NextResponse.json(
        { error: "Asal permintaan tidak valid." },
        { status: 403 },
      );
    const u = await actor();
    await rateLimit("action:" + u.id, 60);
    const { action, ...d } = await req.json();
    let result: unknown;
    switch (action) {
      case "bookingSchedule":
        result = await saveBookingSchedule(u, d);
        break;
      case "releaseBookingPenalty":
        result = await releaseBookingPenalty(u, d);
        break;
      case "reserve":
        result = await reserve(u, d);
        break;
      case "reserveSlots":
        result = await reserveSlots(u, d.slots);
        break;
      case "review":
        result = await review(
          u,
          z.string().parse(d.id),
          z.boolean().parse(d.approve),
          d.reason,
        );
        break;
      case "cancel":
        result = await cancel(u, z.string().parse(d.id), d.reason);
        break;
      case "checkin":
        result = await checkin(u, d);
        break;
      case "checkout":
        result = await checkout(u, z.string().parse(d.id), d.reason);
        break;
      case "profile": {
        const p = z
          .object({
            name: z.string().min(1).max(200).optional(),
            institution: z.string().max(150).optional(),
          })
          .parse(d);
        await db.user.update({
          where: { id: u.id },
          data: {
            institution: p.institution,
            ...(u.role !== "USER" && p.name ? { name: p.name } : {}),
          },
        });
        break;
      }
      case "lab": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const p = z
          .object({
            code: z.string().min(2).max(20),
            name: z.string().min(3),
            description: z.string().min(3),
            location: z.string().min(2),
            active: z.boolean(),
          })
          .parse(d);
        result = await db.$transaction(async (tx) => {
          const lab = d.id
            ? await tx.laboratory.update({
                where: { id: z.string().parse(d.id) },
                data: p,
              })
            : await tx.laboratory.create({ data: p });
          await tx.auditLog.create({
            data: { actorId: u.id, action: "SAVE_LAB", entityId: lab.id },
          });
          return lab;
        });
        break;
      }
      case "pcStatus": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const { id, status } = z
          .object({
            id: z.string().min(1),
            status: z.enum(["AVAILABLE", "UNAVAILABLE"]),
          })
          .parse(d);
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${id} FOR UPDATE`;
          await tx.pC.update({ where: { id }, data: { status } });
          await tx.auditLog.create({
            data: {
              actorId: u.id,
              action: "SET_PC_STATUS",
              entityId: id,
              reason: labels[status],
            },
          });
        });
        break;
      }
      case "pc": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const p = z
          .object({
            code: z.string().min(3),
            laboratoryId: z.string().min(1),
            name: z.string().min(3),
            description: z.string(),
            cpu: z.string().min(2),
            ram: z.string().min(1),
            gpu: z.string().nullable(),
            vram: z.number().int().nonnegative().nullable(),
            status: z.enum([
              "AVAILABLE",
              "RESERVED",
              "IN_USE",
              "REMOTE",
              "MAINTENANCE",
              "UNAVAILABLE",
            ]),
            monitoring: z.boolean(),
          })
          .parse(d);
        result = await db.$transaction(async (tx) => {
          const id = z.string().min(1).optional().parse(d.id);
          let moveReason: string | undefined;
          if (id) {
            await tx.$queryRaw`SELECT id FROM "PC" WHERE id=${id} FOR UPDATE`;
            const existing = await tx.pC.findUniqueOrThrow({
              where: { id },
              include: { laboratory: true },
            });
            if (existing.laboratoryId !== p.laboratoryId) {
              const destination = await tx.laboratory.findUniqueOrThrow({
                where: { id: p.laboratoryId },
              });
              const activeSchedule = {
                pcId: id,
                OR: [
                  { status: "PENDING" as const },
                  { status: "APPROVED" as const, endAt: { gt: new Date() } },
                ],
              };
              const [booking, remote, session] = await Promise.all([
                tx.pCBorrowRequest.findFirst({
                  where: activeSchedule,
                  select: { id: true },
                }),
                tx.remoteRequest.findFirst({
                  where: activeSchedule,
                  select: { id: true },
                }),
                tx.attendanceSession.findFirst({
                  where: { pcId: id, status: "ACTIVE" },
                  select: { id: true },
                }),
              ]);
              if (booking || remote || session) {
                throw new Error(
                  "Selesaikan atau batalkan peminjaman, remote, atau presensi aktif sebelum memindahkan PC.",
                );
              }
              moveReason = existing.laboratory.name + " → " + destination.name;
            }
          }
          const pc = id
            ? await tx.pC.update({ where: { id }, data: p })
            : await tx.pC.create({ data: p });
          await tx.auditLog.create({
            data: {
              actorId: u.id,
              action: "SAVE_PC",
              entityId: pc.id,
              reason: moveReason,
            },
          });
          return pc;
        });
        break;
      }
      case "deleteLab":
      case "deletePC": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const id = z.string().parse(d.id);
        await db.$transaction(async (tx) => {
          if (action === "deleteLab")
            await tx.laboratory.delete({ where: { id } });
          else await tx.pC.delete({ where: { id } });
          await tx.auditLog.create({
            data: { actorId: u.id, action, entityId: id },
          });
        });
        break;
      }
      case "switchStudentMode": {
        const account = await actor(false);
        if (!account.canSwitchMode)
          throw new Error(
            "Mode mahasiswa hanya tersedia untuk admin yang masuk dengan Google Informatika Petra.",
          );
        const enabled = z.boolean().parse(d.enabled);
        const response = NextResponse.json({ ok: true });
        response.cookies.set(studentModeCookie, enabled ? account.id : "", {
          path: "/",
          httpOnly: true,
          sameSite: "lax",
          secure: new URL(applicationOrigin).protocol === "https:",
          maxAge: enabled ? 8 * 60 * 60 : 0,
        });
        return response;
      }
      case "updateUserRole":
      case "deleteUser": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const id = z.string().min(1).parse(d.userId);
        const deleting = action === "deleteUser";
        const role = deleting
          ? undefined
          : z.enum(["USER", "LAB_ADMIN"]).parse(d.role);
        if (deleting && id === u.id)
          throw new Error("Anda tidak dapat menghapus akun sendiri.");
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(731822)`;
          const admin = await tx.user.findUniqueOrThrow({
            where: { id: u.id },
          });
          if (admin.deletedAt || admin.role !== "LAB_ADMIN")
            throw new Error("Akses administrator diperlukan.");
          const target = await tx.user.findUniqueOrThrow({
            where: { id, deletedAt: null },
          });
          if (
            target.role === "LAB_ADMIN" &&
            role !== "LAB_ADMIN" &&
            (await tx.user.count({
              where: { role: "LAB_ADMIN", deletedAt: null },
            })) <= 1
          )
            throw new Error(
              "Portal harus tetap memiliki minimal satu administrator.",
            );
          if (
            role === "USER" &&
            !canAccessAccount({ ...target, role, userType: "STUDENT" })
          )
            throw new Error(studentEmailMessage);
          await tx.user.update({
            where: { id },
            data: deleting
              ? { deletedAt: new Date() }
              : { role, ...(role === "USER" ? { userType: "STUDENT" } : {}) },
          });
          await tx.auditLog.create({
            data: {
              actorId: u.id,
              action: deleting ? "DELETE_USER" : "UPDATE_USER_ROLE",
              entityId: id,
              reason: deleting
                ? target.email
                : target.email +
                  " · " +
                  labels[target.role] +
                  " → " +
                  labels[role!],
            },
          });
        });
        break;
      }
      case "createUser": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const { nrp } = z.object({ nrp: z.string().trim().max(32) }).parse(d);
        const email = nrp.toLowerCase() + "@john.petra.ac.id";
        if (!isInformaticsEmail(email)) throw new Error(studentEmailMessage);
        result = await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${email}, 0))`;
          const existing = await tx.user.findUnique({
            where: { email },
            select: { id: true, deletedAt: true, role: true },
          });
          if (existing?.deletedAt) throw new Error("Akun ini sudah dihapus.");
          if (existing?.role === "LAB_ADMIN")
            throw new Error("NRP ini sudah terdaftar sebagai administrator.");
          const user = await tx.user.upsert({
            where: { email },
            create: {
              name: nrp.toUpperCase(),
              email,
              identity: nrp.toUpperCase(),
              passwordHash: "google-only:" + randomBytes(32).toString("hex"),
              role: "LAB_ADMIN",
              userType: "STUDENT",
            },
            update: { role: "LAB_ADMIN", userType: "STUDENT" },
            select: { id: true },
          });
          await tx.auditLog.create({
            data: {
              actorId: u.id,
              action: existing ? "UPDATE_USER_ROLE" : "CREATE_USER",
              entityId: user.id,
              reason: email + " → Administrator",
            },
          });
          return user;
        });
        break;
      }
      case "device": {
        assertRole(u.role, ["LAB_ADMIN"]);
        const pcId = z.string().parse(d.pcId),
          simulated = z.boolean().parse(d.simulated);
        const secret = randomBytes(32).toString("hex");
        await db.$transaction(async (tx) => {
          await tx.deviceCredential.upsert({
            where: { pcId },
            create: {
              pcId,
              secretHash: createHash("sha256").update(secret).digest("hex"),
              simulated,
            },
            update: {
              secretHash: createHash("sha256").update(secret).digest("hex"),
              simulated,
            },
          });
          await tx.pC.update({
            where: { id: pcId },
            data: { monitoring: true },
          });
          await tx.auditLog.create({
            data: {
              actorId: u.id,
              action: "ROTATE_DEVICE_SECRET",
              entityId: pcId,
              reason: simulated ? "SIMULASI" : "PERANGKAT",
            },
          });
        });
        result = { secret };
        break;
      }
      default:
        throw new Error("Tindakan tidak dikenal.");
    }
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    const message =
      error instanceof z.ZodError
        ? "Isian tidak valid. Periksa semua kolom."
        : error instanceof Error && !("code" in error)
          ? error.message
          : "Operasi gagal. Periksa keunikan kode, relasi data, atau konflik jadwal.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
