import { PrismaClient } from "@prisma/client";
import { ensureAIInventory } from "./inventory";
import { hash } from "bcryptjs";
const db = new PrismaClient();
async function main() {
  if (process.env.NODE_ENV === "production")
    throw new Error("Seed demo dilarang di produksi.");
  const passwordHash = await hash("LabTrackDemo2026!", 12);
  for (const u of [
    {
      id: "demo-student",
      name: "Andi Pratama",
      email: "c140000001@john.petra.ac.id",
      role: "USER" as const,
      userType: "STUDENT" as const,
      identity: "C140000001",
    },
    {
      id: "demo-admin",
      name: "Maria Santoso",
      email: "admin@labtrack.test",
      role: "LAB_ADMIN" as const,
      userType: "STAFF" as const,
      identity: "NIP-DEMO-001",
    },
    {
      id: "demo-head",
      name: "Budi Wijaya",
      email: "kepala@labtrack.test",
      role: "HEAD_LAB" as const,
      userType: "LECTURER" as const,
      identity: "NIP-DEMO-002",
    },
  ])
    await db.user.upsert({
      where: { id: u.id },
      create: { ...u, passwordHash },
      update: {},
    });
  for (const l of [
    {
      id: "lab-ai",
      code: "AI",
      name: "Laboratorium AI",
      description:
        "Ruang eksplorasi kecerdasan buatan, pembelajaran mesin, dan komputasi GPU.",
      location: "Gedung P · Ruang Laboratorium AI (demo)",
    },
    {
      id: "lab-vr",
      code: "VR",
      name: "Laboratorium VR",
      description:
        "Ruang pengembangan realitas virtual, simulasi interaktif, dan pengalaman imersif.",
      location: "Gedung P · Ruang Laboratorium VR (demo)",
    },
  ])
    await db.laboratory.upsert({ where: { id: l.id }, create: l, update: {} });
  for (const [i, code] of [
    "AI-PC-01",
    "AI-PC-02",
    "AI-PC-03",
    "VR-PC-01",
    "VR-PC-02",
  ].entries())
    await db.pC.upsert({
      where: { code },
      create: {
        id: code.toLowerCase(),
        code,
        laboratoryId: code.startsWith("AI") ? "lab-ai" : "lab-vr",
        name: code.startsWith("AI")
          ? "Stasiun komputasi AI"
          : "Stasiun pengembangan VR",
        description:
          "Spesifikasi contoh pengembangan; verifikasi dengan perangkat fisik.",
        cpu: i < 3 ? "Intel Core i7-13700" : "AMD Ryzen 7 7700",
        ram: "32 GB",
        gpu: i === 2 ? null : i < 3 ? "NVIDIA RTX 4090" : "NVIDIA RTX 4070",
        vram: i === 2 ? null : i < 3 ? 24576 : 12288,
        status: i === 4 ? "MAINTENANCE" : "AVAILABLE",
        monitoring: true,
      },
      update: {},
    });
  await ensureAIInventory(db);
  console.log("Seed selesai: 3 pengguna, 2 laboratorium, 10 PC.");
}
main().finally(() => db.$disconnect());
