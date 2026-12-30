import { downloadIcs, googleCalendarUrl, type CalendarEvent } from "../lib/calendar";

export function AddToCalendar({ event }: { event: CalendarEvent }) {
  return (
    <div className="row-actions wrap">
      <span className="small muted">Add to your calendar:</span>
      <a className="btn btn-secondary btn-sm" href={googleCalendarUrl(event)} target="_blank" rel="noreferrer">Google</a>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadIcs(event)}>Apple or other</button>
    </div>
  );
}
