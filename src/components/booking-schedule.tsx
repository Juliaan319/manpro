import { useRef, useState } from "react";
import { CalendarDays, Monitor } from "lucide-react";

type Slot = { pcId: string; startAt: string; endAt: string };
type Day = { day: string; blockedMask: number };
type PC = {
  id: string;
  code: string;
  cpu: string;
  ram: string;
  gpu: string | null;
  status: string;
  laboratory: { active: boolean };
};
const hours = Array.from({ length: 8 }, (_, i) => i + 8);
const hourText = (hour: number) => String(hour).padStart(2, "0") + ":00";
const isoDay = (value: Date) => value.toISOString().slice(0, 10);

export default function BookingSchedule({
  day,
  today,
  now,
  days,
  pcDays,
  availablePCs,
  pcs,
  occupancy,
  admin,
  onDay,
  onReserve,
  onSave,
}: {
  day: string;
  today: string;
  now: string;
  days: Day[];
  pcDays: (Day & { pcId: string })[];
  availablePCs: PC[];
  pcs: PC[];
  occupancy: { pcId: string; startAt: string; endAt: string }[];
  admin: boolean;
  onDay: (day: string) => void;
  onReserve: (slots: Slot[]) => Promise<boolean>;
  onSave: (data: Record<string, unknown>) => Promise<unknown>;
}) {
  const [until, setUntil] = useState("");
  const [blockFrom, setBlockFrom] = useState("");
  const [blockTo, setBlockTo] = useState("");
  const [pcIds, setPcIds] = useState<string[]>([]);
  const [selectedHours, setSelectedHours] = useState<number[]>(hours);
  const [selection, setSelection] = useState<Slot[]>([]);
  const confirmation = useRef<HTMLDialogElement>(null);
  const [reserving, setReserving] = useState(false);
  async function reserveSelection() {
    setReserving(true);
    try {
      if (await onReserve(selection)) {
        confirmation.current?.close();
        setSelection([]);
      }
    } finally {
      setReserving(false);
    }
  }
  const [busy, setBusy] = useState(false);
  const schedule = days.find((d) => d.day === day);
  const week = Array.from({ length: 7 }, (_, index) =>
    isoDay(new Date(Date.parse(day) + index * 86400000)),
  );
  async function save(data: Record<string, unknown>) {
    setBusy(true);
    try {
      await onSave(data);
    } finally {
      setBusy(false);
    }
  }
  const masks = new Map(
    pcDays
      .filter((row) => row.day === day)
      .map((row) => [row.pcId, row.blockedMask]),
  );
  function toggle(blocked: boolean) {
    return save({
      mode: "block",
      from: blockFrom || day,
      to: blockTo || blockFrom || day,
      pcIds,
      hours: selectedHours,
      blocked,
    });
  }
  return (
    <section className="panel booking-schedule">
      <div className="panel-heading">
        <div>
          <h2>
            <CalendarDays size={17} /> Jadwal peminjaman PC
          </h2>
          <p>08:00–16:00 WIB · 60 menit per slot</p>
        </div>
        <label>
          Pilih tanggal
          <input
            type="date"
            min={today}
            value={day}
            onChange={(e) => e.target.value && onDay(e.target.value)}
          />
        </label>
      </div>
      <div className="booking-dates" role="group" aria-label="Pilih hari">
        {week.map((date) => {
          const d = new Date(date + "T12:00:00+07:00");
          return (
            <button
              key={date}
              className={date === day ? "primary" : ""}
              aria-pressed={date === day}
              onClick={() => onDay(date)}
            >
              <span>
                {d.toLocaleDateString("id-ID", {
                  weekday: "short",
                  timeZone: "Asia/Jakarta",
                })}
              </span>
              <strong>
                {d.toLocaleDateString("id-ID", {
                  day: "numeric",
                  month: "short",
                  timeZone: "Asia/Jakarta",
                })}
              </strong>
            </button>
          );
        })}
      </div>
      {admin && (
        <div className="booking-controls">
          <strong>Buka jadwal peminjaman</strong>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save({ mode: "generate", from: day, to: until || day });
            }}
          >
            <label>
              Buka jadwal dari tanggal terpilih sampai
              <input
                type="date"
                min={day}
                value={until || day}
                onChange={(e) => setUntil(e.target.value)}
              />
            </label>
            <button className="primary" disabled={busy}>
              Buat jadwal
            </button>
          </form>
          <fieldset className="booking-block-controls">
            <legend>Blokir atau buka kembali slot PC</legend>
            <div className="row-actions">
              <label>
                Dari tanggal
                <input
                  type="date"
                  min={today}
                  value={blockFrom || day}
                  onChange={(e) => {
                    setBlockFrom(e.target.value);
                    setBlockTo("");
                  }}
                />
              </label>
              <label>
                Sampai tanggal
                <input
                  type="date"
                  min={blockFrom || day}
                  value={blockTo || blockFrom || day}
                  onChange={(e) => setBlockTo(e.target.value)}
                />
              </label>
            </div>
            <fieldset>
              <legend>Pilih satu atau beberapa PC</legend>
              <div className="booking-block-options">
                {availablePCs.map((pc) => (
                  <label key={pc.id}>
                    <input
                      type="checkbox"
                      checked={pcIds.includes(pc.id)}
                      onChange={(e) =>
                        setPcIds(
                          e.target.checked
                            ? [...pcIds, pc.id]
                            : pcIds.filter((id) => id !== pc.id),
                        )
                      }
                    />
                    {pc.code}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>Jam yang diatur</legend>
              <div className="booking-block-options">
                {hours.map((hour) => (
                  <label key={hour}>
                    <input
                      type="checkbox"
                      checked={selectedHours.includes(hour)}
                      onChange={(e) =>
                        setSelectedHours(
                          e.target.checked
                            ? [...selectedHours, hour]
                            : selectedHours.filter((h) => h !== hour),
                        )
                      }
                    />
                    {hourText(hour)}–{hourText(hour + 1)}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="row-actions">
              <button
                disabled={busy || !pcIds.length || !selectedHours.length}
                onClick={() => void toggle(true)}
              >
                Blokir pilihan
              </button>
              <button
                disabled={busy || !pcIds.length || !selectedHours.length}
                onClick={() => void toggle(false)}
              >
                Buka blokir pilihan
              </button>
            </div>
          </fieldset>
        </div>
      )}
      {!pcs.length && (
        <p className="booking-note">Tidak ada PC yang sesuai dengan filter.</p>
      )}
      {pcs.map((pc) => {
        const slots = hours.map((hour) => {
          const start = day + "T" + hourText(hour),
            end = day + "T" + hourText(hour + 1);
          const startTime = Date.parse(start + ":00+07:00"),
            endTime = Date.parse(end + ":00+07:00");
          const reserved = occupancy.some(
            (r) =>
              r.pcId === pc.id &&
              Date.parse(r.startAt) < endTime &&
              Date.parse(r.endAt) > startTime,
          );
          const status = reserved
            ? "Dipesan"
            : (masks.get(pc.id) ?? schedule?.blockedMask ?? 0) &
                (1 << (hour - 8))
              ? "Diblokir"
              : startTime <= Date.parse(now)
                ? "Lewat"
                : !pc.laboratory.active ||
                    ["MAINTENANCE", "UNAVAILABLE", "REMOTE"].includes(pc.status)
                  ? "Tidak tersedia"
                  : "Tersedia";
          return { start, end, status, hour };
        });
        return (
          <article key={pc.id} className="booking-pc">
            <div className="booking-device">
              <Monitor size={25} />
              <div>
                <h3>{pc.code}</h3>
                <p>
                  {pc.gpu || pc.cpu} · {pc.ram}
                </p>
              </div>
              <span>
                {slots.filter((s) => s.status === "Tersedia").length} slot
                tersedia
              </span>
            </div>
            <div className="booking-slots">
              {slots.map((slot) => {
                const matches = (item: Slot) =>
                  item.pcId === pc.id && item.startAt === slot.start;
                const selected = selection.some(matches);
                return (
                  <button
                    key={slot.hour}
                    data-reserved={slot.status === "Dipesan"}
                    aria-pressed={selected}
                    disabled={
                      reserving ||
                      (selected
                        ? false
                        : slot.status !== "Tersedia" || selection.length >= 64)
                    }
                    onClick={() =>
                      setSelection((current) =>
                        selected
                          ? current.filter((item) => !matches(item))
                          : [
                              ...current,
                              {
                                pcId: pc.id,
                                startAt: slot.start,
                                endAt: slot.end,
                              },
                            ],
                      )
                    }
                    aria-label={
                      pc.code +
                      " " +
                      hourText(slot.hour) +
                      (admin ||
                      slot.status === "Tersedia" ||
                      slot.status === "Dipesan"
                        ? " " + slot.status
                        : " Tidak dapat dipilih")
                    }
                  >
                    <strong>
                      {hourText(slot.hour)}–{hourText(slot.hour + 1)}
                    </strong>
                    {(admin ||
                      slot.status === "Tersedia" ||
                      slot.status === "Dipesan") && (
                      <span>
                        {selected && slot.status === "Tersedia"
                          ? "Dipilih"
                          : slot.status}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </article>
        );
      })}
      {selection.length > 0 && (
        <div className="booking-selection-bar">
          <span role="status">{selection.length} slot dipilih</span>
          <button
            className="primary"
            onClick={() => confirmation.current?.showModal()}
          >
            Lanjutkan
          </button>
        </div>
      )}
      <dialog
        className="booking-confirmation"
        ref={confirmation}
        aria-labelledby="booking-confirmation-title"
        onCancel={(event) => {
          if (reserving) event.preventDefault();
        }}
      >
        <div className="dialog-header">
          <h2 id="booking-confirmation-title">Konfirmasi peminjaman PC</h2>
        </div>
        <ul className="booking-confirmation-slots">
          {selection.map((slot) => (
            <li key={slot.pcId + "/" + slot.startAt}>
              <strong>
                {availablePCs.find((pc) => pc.id === slot.pcId)?.code ?? "PC"}
              </strong>
              <span>
                {new Date(slot.startAt + ":00+07:00").toLocaleDateString(
                  "id-ID",
                  {
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                    timeZone: "Asia/Jakarta",
                  },
                )}
                {" · "}
                {slot.startAt.slice(-5)}–{slot.endAt.slice(-5)} WIB
              </span>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          <button
            disabled={reserving}
            onClick={() => confirmation.current?.close()}
          >
            Kembali
          </button>
          <button
            className="primary"
            disabled={reserving}
            onClick={reserveSelection}
          >
            {reserving ? "Menyimpan…" : "Simpan"}
          </button>
        </div>
      </dialog>
    </section>
  );
}
