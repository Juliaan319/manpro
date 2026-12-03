import { NextResponse } from "next/server";
import { actor } from "@/lib/auth";
import { assertRole, duration, labels } from "@/lib/rules";
import { reportWhere } from "@/lib/service";
import { validUsageDuration } from "@/lib/usage-report";
import { db } from "@/lib/db";
import { PDFDocument, StandardFonts } from "pdf-lib";
const reportDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta",
  dateStyle: "short",
  timeStyle: "medium",
});

export async function GET(req: Request) {
  try {
    const u = await actor();
    assertRole(u.role, ["LAB_ADMIN", "HEAD_LAB"]);
    const p = new URL(req.url).searchParams;
    const where = reportWhere(p);
    const kind = p.get("kind") || "attendance";
    const bookings = kind === "requests";
    const csvExport = p.get("format") !== "pdf";
    const hours = (minutes: number) =>
      (minutes / 60).toLocaleString("id-ID", {
        useGrouping: false,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    let totalMinutes = 0;
    let measuredRows = 0;
    let rows: string[][];
    const durationCells = (minutes: number | null) => {
      if (minutes !== null) {
        totalMinutes += minutes;
        measuredRows++;
      }
      return minutes === null ? ["", ""] : [String(minutes), hours(minutes)];
    };
    if (kind === "requests") {
      const records = await db.pCBorrowRequest.findMany({
        where: {
          ...(p.get("q")?.trim()
            ? {
                OR: [
                  {
                    user: {
                      name: {
                        contains: p.get("q")!.trim(),
                        mode: "insensitive" as const,
                      },
                    },
                  },
                  {
                    pc: {
                      code: {
                        contains: p.get("q")!.trim(),
                        mode: "insensitive" as const,
                      },
                    },
                  },
                  {
                    purpose: {
                      contains: p.get("q")!.trim(),
                      mode: "insensitive" as const,
                    },
                  },
                ],
              }
            : {}),
          laboratoryId: p.get("lab") || undefined,
          pcId: p.get("pc") || undefined,
          user: p.get("type")
            ? { userType: p.get("type") as import("@prisma/client").UserType }
            : undefined,
          status:
            (p.get("status") as import("@prisma/client").RequestStatus) ||
            undefined,
          startAt: {
            gte: p.get("from")
              ? new Date(p.get("from") + "T00:00:00+07:00")
              : undefined,
            lte: p.get("to")
              ? new Date(p.get("to") + "T23:59:59.999+07:00")
              : undefined,
          },
        },
        include: { user: true, pc: true, laboratory: true },
        orderBy: { startAt: "desc" },
      });
      rows = [
        [
          "Pengguna",
          "Laboratorium",
          "PC",
          "Mulai (WIB)",
          "Selesai (WIB)",
          "Status",
          "Tujuan",
          ...(csvExport
            ? ["Durasi jadwal (menit)", "Durasi jadwal (jam)"]
            : []),
        ],
        ...records.map((r) => [
          r.user.name,
          r.laboratory.name,
          r.pc.code,
          reportDate.format(r.startAt),
          reportDate.format(r.endAt),
          labels[r.status],
          r.purpose,
          ...(csvExport
            ? durationCells(
                ["APPROVED", "COMPLETED"].includes(r.status) &&
                  r.endAt >= r.startAt
                  ? duration(r.startAt, r.endAt)
                  : null,
              )
            : []),
        ]),
      ];
    } else {
      const records = await db.attendanceSession.findMany({
        where,
        include: { user: true, pc: true, laboratory: true },
        orderBy: { checkIn: "desc" },
      });
      rows = [
        [
          "Pengguna",
          "Laboratorium",
          "PC",
          "Masuk (WIB)",
          "Keluar (WIB)",
          ...(csvExport ? [] : ["Durasi (menit)"]),
          "Status",
          ...(csvExport
            ? ["Durasi tercatat (menit)", "Durasi tercatat (jam)"]
            : []),
        ],
        ...records.map((r) => [
          r.user.name,
          r.laboratory.name,
          r.pc?.code || "-",
          reportDate.format(r.checkIn),
          r.checkOut
            ? reportDate.format(r.checkOut)
            : "Tidak diketahui / aktif",
          ...(csvExport ? [] : [r.durationMinutes?.toString() ?? "-"]),
          labels[r.status],
          ...(csvExport
            ? durationCells(
                validUsageDuration({
                  ...r,
                  checkIn: r.checkIn.toISOString(),
                  checkOut: r.checkOut?.toISOString() ?? null,
                })
                  ? r.durationMinutes
                  : null,
              )
            : []),
        ]),
      ];
    }
    if (p.get("format") === "pdf") {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica);
      let page = pdf.addPage([842, 595]),
        y = 560;
      page.drawText(
        "Universitas Kristen Petra - Laporan " +
          (kind === "requests" ? "Peminjaman" : "Presensi"),
        { x: 30, y, size: 18, font },
      );
      y -= 30;
      for (const row of rows) {
        if (y < 35) {
          page = pdf.addPage([842, 595]);
          y = 560;
        }
        const line = row.join(" | ").replace(/[^\x20-\x7E]/g, " ");
        for (let i = 0; i < line.length; i += 145) {
          if (y < 35) {
            page = pdf.addPage([842, 595]);
            y = 560;
          }
          page.drawText(line.slice(i, i + 145), { x: 30, y, size: 9, font });
          y -= 14;
        }
      }
      return new Response(Buffer.from(await pdf.save()), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'attachment; filename="laporan-ukp.pdf"',
        },
      });
    }
    const columns = rows[0].length;
    const summary = (label: string, detail: string, totals: string[] = []) => [
      label,
      detail,
      ...Array<string>(columns - 2 - totals.length).fill(""),
      ...totals,
    ];
    const period =
      (p.get("from") || "awal data") + " s.d. " + (p.get("to") || "akhir data");
    rows.push(
      Array<string>(columns).fill(""),
      summary("Periode (WIB)", period),
      summary("Jumlah data", String(rows.length - 1)),
      summary("Baris yang dihitung", String(measuredRows)),
      summary(
        bookings ? "TOTAL JAM JADWAL" : "TOTAL JAM PRESENSI",
        bookings
          ? "Reservasi disetujui atau selesai"
          : "Sesi selesai dengan durasi valid",
        [String(totalMinutes), hours(totalMinutes)],
      ),
      summary(
        "Total jam dan menit",
        Math.floor(totalMinutes / 60) +
          " jam " +
          (totalMinutes % 60) +
          " menit",
      ),
    );
    const csv =
      "\uFEFFsep=;\r\n" +
      rows
        .map((row) =>
          row
            .map(
              (v) =>
                '"' +
                (/^\s*[=+@-]/.test(v) && v !== "-" ? "'" : "") +
                v.replaceAll('"', '""') +
                '"',
            )
            .join(";"),
        )
        .join("\r\n");
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="laporan-ukp.csv"',
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Laporan tidak dapat dibuat. Periksa izin dan filter." },
      { status: 403 },
    );
  }
}
