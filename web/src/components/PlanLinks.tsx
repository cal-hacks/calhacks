/** Where a plan option can be booked or read about, and where it is. */
export function PlanLinks({ label, link, mapLink }: { label: string; link: string; mapLink: string }) {
  if (!link && !mapLink) return null;
  return (
    <span className="plan-links small">
      {link && <a href={link} target="_blank" rel="noopener noreferrer" aria-label={`Details and booking for ${label}`}>Details & booking ↗</a>}
      {mapLink && <a href={mapLink} target="_blank" rel="noopener noreferrer" aria-label={`Map for ${label}`}>Map ↗</a>}
    </span>
  );
}
