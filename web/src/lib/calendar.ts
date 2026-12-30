import type { Plan, PlanOption } from "./rows";

// A locked-in plan as a calendar event: a link that opens Google Calendar with
// it filled in, or an .ics file for Apple Calendar, Outlook and the rest.
// Neither needs access to anyone's calendar.

export interface CalendarEvent {
  uid: string;
  title: string;
  details: string;
  start: Date;
  end: Date;
}

// Plans only have a start time.
const LENGTH_MS = 2 * 3600_000;

/** The winning option as an event, or null if the plan isn't locked in, has no time, or is over. */
export function planEvent(plan: Plan, options: PlanOption[], site: string, now = Date.now()): CalendarEvent | null {
  const won = options.find((o) => o.id === plan.confirmedOptionId);
  if (plan.status !== "confirmed" || !won?.startsAt) return null;
  return eventFor({ uid: String(plan.id), label: won.label, detail: won.detail, start: won.startsAt, link: `${site}/group?chat=${plan.groupId}` }, now);
}

/** A plan option as an event, or null once it's over. */
export function eventFor(o: { uid: string; label: string; detail: string; start: Date; link: string }, now = Date.now()): CalendarEvent | null {
  const end = new Date(o.start.getTime() + LENGTH_MS);
  if (end.getTime() < now) return null;
  // Labels read "What · when" and details "Where and why · who's free". The
  // calendar shows the time itself, and who was free doesn't matter by then.
  const parts = o.label.split(" · ");
  const notes = o.detail.split(" · ").filter((p) => !/^(Everyone's free|Evening or weekend)/.test(p)).join(" · ");
  return {
    uid: `plan-${o.uid}@waggle`,
    title: parts.length > 1 ? parts.slice(0, -1).join(" · ") : o.label,
    details: [notes, `Planned on Waggle: ${o.link}`].filter(Boolean).join("\n\n"),
    start: o.start,
    end,
  };
}

/** 20261231T020000Z */
const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d{3}/g, "");

export function googleCalendarUrl(e: CalendarEvent): string {
  const query = new URLSearchParams({
    action: "TEMPLATE",
    text: e.title,
    dates: `${stamp(e.start)}/${stamp(e.end)}`,
    details: e.details,
  });
  return `https://calendar.google.com/calendar/render?${query}`;
}

const escape = (text: string) => text.replace(/[\\;,]/g, "\\$&").replace(/\r?\n/g, "\\n");

/** Lines hold at most 75 bytes; the rest continues on lines that start with a space. */
function fold(line: string): string {
  const bytes = new TextEncoder();
  let out = "";
  let size = 0;
  for (const ch of line) {
    const n = bytes.encode(ch).length;
    if (size + n > 75) {
      out += "\r\n ";
      size = 1;
    }
    out += ch;
    size += n;
  }
  return out;
}

export function icsFile(e: CalendarEvent, now = new Date()): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Waggle//Plans//EN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${e.uid}`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(e.start)}`,
    `DTEND:${stamp(e.end)}`,
    `SUMMARY:${escape(e.title)}`,
    `DESCRIPTION:${escape(e.details)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].map(fold).join("\r\n");
}

/** Hands the .ics to the browser, which offers to open it in the person's calendar. */
export function downloadIcs(e: CalendarEvent) {
  const url = URL.createObjectURL(new Blob([icsFile(e)], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "waggle-plan.ics";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
